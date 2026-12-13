import { beforeEach, describe, expect, it, vi } from 'vitest';
import Fastify from 'fastify';
import jwt from '@fastify/jwt';
import { getDb, getPool } from '../../src/infra/db.js';
import {
  ConfigIncarnationMismatchError,
  ConfigIncarnationUnverifiedError,
  matchRemoteCandidateForConfig,
  verifyOrEstablishConfigIncarnation,
} from '../../src/domain/services/ConfigIncarnation.js';
import { ConfigService } from '../../src/domain/services/ConfigService.js';
import { ConfigReconciliationService } from '../../src/domain/services/ConfigReconciliationService.js';
import { RebeccaPanelRegistry } from '../../src/domain/services/RebeccaPanelRegistry.js';
import {
  RebeccaApiError,
  RebeccaService,
  type RebeccaUserDetail,
} from '../../src/domain/services/RebeccaService.js';
import { RebeccaWebhookService } from '../../src/domain/services/RebeccaWebhookService.js';
import { isRemoteOutcomeIndeterminate } from '../../src/domain/services/WalletSupport.js';
import { runNotifierSweep } from '../../src/jobs/notifier.js';
import { syncSubscriptionStatuses } from '../../src/jobs/reconciler.js';
import { registerAdminRoutes } from '../../src/webapp/server/routes/adminRoutes.js';
import { registerUserConfigRoutes } from '../../src/webapp/server/routes/user/configRoutes.js';
import { createMockDb } from './_helpers/mockDb.js';

vi.mock('../../src/infra/db.js', () => ({ getDb: vi.fn(), getPool: vi.fn() }));
vi.mock('../../src/infra/logger.js', () => ({
  logger: { error: vi.fn(), info: vi.fn(), warn: vi.fn(), debug: vi.fn() },
}));

function makeRemote(overrides: Partial<RebeccaUserDetail> = {}): RebeccaUserDetail {
  return {
    id: 101,
    username: 'ali_1',
    status: 'active',
    used_traffic: 100,
    lifetime_used_traffic: 100,
    data_limit: 50 * 1024 ** 3,
    data_limit_reset_strategy: 'no_reset',
    expire: Math.floor(Date.now() / 1000) + 86_400 * 30,
    created_at: '2026-05-01T00:00:00Z',
    subscription_url: 'https://panel.example.com/sub/tok101',
    subscription_urls: { default: 'https://panel.example.com/sub/tok101' },
    links: [],
    proxies: {},
    inbounds: {},
    note: null,
    telegram_id: null,
    sub_updated_at: null,
    online_at: null,
    ip_limit: 0,
    speed_limit_kbps: 0,
    service_id: 12,
    service_name: 'Main',
    admin_username: 'owner',
    ...overrides,
  };
}

describe('v0.7.0 Rebecca API v0.3.0 Domain, Jobs & Routes Upgrade', () => {
  const getDbMock = vi.mocked(getDb);
  const getPoolMock = vi.mocked(getPool);

  beforeEach(() => {
    vi.clearAllMocks();
    getPoolMock.mockReturnValue({
      query: vi.fn(async (sqlText: string, params?: unknown[]) => {
        if (sqlText.includes('INSERT INTO "config_mutation_leases"')) {
          return { rows: [{ owner_id: params?.[1] }], rowCount: 1 };
        }
        return { rows: [], rowCount: 1 };
      }),
    } as never);
  });

  describe('1. Identity, remote_user_id backfill, and 409 recovery', () => {
    it('rejects mismatched remoteUserId, backfills remoteUserId on verified incarnation, and matches 409 candidates fail-closed', async () => {
      const cfg = {
        id: 'uc_1',
        telegramId: 500,
        panelId: 'p1',
        configUsername: 'dup',
        remoteUserId: 101 as number | null,
        subUrl: 'https://panel.example.com/sub/tok101',
        remoteCreatedAt: 'created:2026-05-01T00:00:00Z',
      };

      await expect(
        verifyOrEstablishConfigIncarnation(cfg, makeRemote({ id: 999 }))
      ).rejects.toBeInstanceOf(ConfigIncarnationMismatchError);

      // Opportunistic backfill when remoteUserId is null and created_at matches
      const legacyCfg = { ...cfg, remoteUserId: null as number | null };
      const { db, state } = createMockDb({
        returningResults: [[{ remoteUserId: 101 }]],
      });
      getDbMock.mockReturnValue(db as never);
      await expect(
        verifyOrEstablishConfigIncarnation(legacyCfg, makeRemote({ id: 101 }))
      ).resolves.toBe('created:2026-05-01T00:00:00Z');
      expect(legacyCfg.remoteUserId).toBe(101);
      expect(state.updateCalls.some((c) => c.set.remoteUserId === 101)).toBe(true);

      // Deterministic 409 candidate matching (single fingerprint match succeeds; ambiguous returns null)
      const candidates = [
        makeRemote({ id: 101, username: 'dup', created_at: '2026-05-01T00:00:00Z' }),
        makeRemote({ id: 202, username: 'dup', created_at: '2026-06-01T00:00:00Z' }),
      ];
      const matched = await matchRemoteCandidateForConfig(
        { ...cfg, remoteUserId: null },
        candidates
      );
      expect(matched?.id).toBe(101);

      const ambiguous = await matchRemoteCandidateForConfig(
        { ...cfg, remoteUserId: null, remoteCreatedAt: null, subUrl: null },
        candidates
      );
      expect(ambiguous).toBeNull();
    });

    it('recovers from 409 ambiguous_username in ConfigService.getRemoteConfigDetail and fails closed if ambiguous', async () => {
      const mockService = {
        getUser: vi
          .fn()
          .mockRejectedValueOnce(
            new RebeccaApiError(409, '/api/user/dup', JSON.stringify({ detail: 'Multiple users' }))
          ),
        getUserById: vi.fn().mockResolvedValueOnce(makeRemote({ id: 101, username: 'dup' })),
        resolveAmbiguousUsernameBySearch: vi
          .fn()
          .mockResolvedValueOnce([
            makeRemote({ id: 101, username: 'dup', created_at: '2026-05-01T00:00:00Z' }),
            makeRemote({ id: 202, username: 'dup', created_at: '2026-06-01T00:00:00Z' }),
          ]),
      };
      const { db } = createMockDb({ returningResults: [[{ remoteUserId: 101 }]] });
      getDbMock.mockReturnValue(db as never);

      const configService = new ConfigService(
        {
          getService: () => mockService,
          getEnabledPanelIds: () => ['p1'],
          resolveTarget: vi.fn(),
        } as unknown as RebeccaPanelRegistry,
        { getSetting: (_k: string, d: string) => d } as never
      );

      const detail = await configService.getRemoteConfigDetail({
        id: 'uc_1',
        telegramId: 500,
        panelId: 'p1',
        configUsername: 'dup',
        remoteUserId: null,
        remoteCreatedAt: 'created:2026-05-01T00:00:00Z',
        subUrl: 'https://panel.example.com/sub/tok101',
      });
      expect(detail.id).toBe(101);
      expect(mockService.getUserById).toHaveBeenCalledWith(101);

      // Ambiguous case fails closed with ConfigIncarnationUnverifiedError
      mockService.getUser.mockRejectedValueOnce(
        new RebeccaApiError(409, '/api/user/dup', JSON.stringify({ detail: 'Multiple users' }))
      );
      mockService.resolveAmbiguousUsernameBySearch.mockResolvedValueOnce([
        makeRemote({ id: 101, username: 'dup', created_at: '2026-05-01T00:00:00Z' }),
        makeRemote({ id: 202, username: 'dup', created_at: '2026-06-01T00:00:00Z' }),
      ]);
      await expect(
        configService.getRemoteConfigDetail({
          id: 'uc_2',
          telegramId: 500,
          panelId: 'p1',
          configUsername: 'dup',
          remoteUserId: null,
          remoteCreatedAt: null,
          subUrl: null,
        })
      ).rejects.toBeInstanceOf(ConfigIncarnationUnverifiedError);
    });

    it('treats 409 as unavailable in resolveCustomConfigName and distinguishes 409 classes in WalletSupport', async () => {
      const mockService = {
        getUser: vi
          .fn()
          .mockRejectedValueOnce(
            new RebeccaApiError(409, '/api/user/shop_ali', JSON.stringify({ detail: 'Ambiguous' }))
          )
          .mockRejectedValueOnce(new RebeccaApiError(404, '/api/user/shop_ali_abc', '')),
      };
      const { db } = createMockDb({
        selectResults: [[], [], [], [], [], []],
      });
      getDbMock.mockReturnValue(db as never);

      const configService = new ConfigService(
        {
          getService: () => mockService,
          getEnabledPanelIds: () => ['p1'],
          resolveTarget: vi.fn().mockResolvedValue({ panelId: 'p1', serviceId: 1 }),
        } as unknown as RebeccaPanelRegistry,
        { getSetting: (_k: string, d: string) => (d === 'rebecca' ? 'shop' : d) } as never
      );

      const resolved = await configService.resolveCustomConfigName('ali', 'p1');
      expect(resolved).toMatch(/^shop_ali_[a-z0-9]{3}$/u);

      // WalletSupport 409 classification
      expect(
        isRemoteOutcomeIndeterminate(
          new RebeccaApiError(409, '/api/user', JSON.stringify({ detail: 'User already exists' }))
        )
      ).toBe(true);
      expect(
        isRemoteOutcomeIndeterminate(
          new RebeccaApiError(
            409,
            '/api/user/dup',
            JSON.stringify({ detail: 'Multiple users found; use by-id' })
          )
        )
      ).toBe(false);
    });
  });

  describe('2. ConfigService edit (serviceId, speedLimitKbps, resetStrategy, PATCH rename) & batch sync', () => {
    it('uses PATCH /api/users/by-id/:id on rename and updates local config_username + notification_deliveries', async () => {
      const localRow = {
        id: 'uc_10',
        telegramId: 700,
        panelId: 'p1',
        serviceId: 12,
        configUsername: 'old_name',
        remoteUserId: 555,
        subUrl: 'https://panel.example.com/sub/tok555',
        remoteCreatedAt: 'created:2026-05-01T00:00:00Z',
        panelStatus: 'active',
        disabledReason: null,
      };
      const mockService = {
        getUser: vi.fn(),
        getUserById: vi
          .fn()
          .mockResolvedValueOnce(makeRemote({ id: 555, username: 'old_name', service_id: 12 })),
        patchUserById: vi.fn().mockResolvedValueOnce(
          makeRemote({
            id: 555,
            username: 'new_name',
            service_id: 14,
            speed_limit_kbps: 15000,
            data_limit_reset_strategy: 'month',
          })
        ),
        updateUser: vi.fn(),
      };
      const { db, state } = createMockDb({
        selectResults: [
          [localRow], // initial lookup
          [localRow], // locked re-read
          [{ serviceId: 14 }], // target service check
          [], // rename conflict check
          [], // active purchase check
          [], // active refund check
          [], // active trial check
          [{ serviceId: 14 }], // post-update service validation
        ],
      });
      getDbMock.mockReturnValue(db as never);

      const configService = new ConfigService(
        {
          getService: () => mockService,
          getEnabledPanelIds: () => ['p1'],
          resolveTarget: vi.fn(),
        } as unknown as RebeccaPanelRegistry,
        { getSetting: (_k: string, d: string) => d } as never
      );

      const updated = await configService.adminUpdateConfig({
        telegramId: 700,
        configUsername: 'old_name',
        panelId: 'p1',
        serviceId: 14,
        newUsername: 'new_name',
        speedLimitKbps: 15000,
        dataLimitResetStrategy: 'month',
        actorTelegramId: 1,
      });

      expect(updated.username).toBe('new_name');
      expect(mockService.patchUserById).toHaveBeenCalledWith(
        555,
        expect.objectContaining({
          username: 'new_name',
          service_id: 14,
          speed_limit_kbps: 15000,
          data_limit_reset_strategy: 'month',
        })
      );
      expect(mockService.updateUser).not.toHaveBeenCalled();
      expect(state.updateCalls.some((c) => c.set.configUsername === 'new_name')).toBe(true);
    });

    it('batches owner config refreshes into 1 getUsersByIds call per panel', async () => {
      const cfg1 = {
        id: 'uc_1',
        telegramId: 800,
        panelId: 'p1',
        serviceId: 12,
        configUsername: 'u_1',
        remoteUserId: 11,
        subUrl: 'https://sub/1',
        remoteCreatedAt: 'created:2026-05-01T00:00:00Z',
      };
      const cfg2 = {
        id: 'uc_2',
        telegramId: 800,
        panelId: 'p1',
        serviceId: 12,
        configUsername: 'u_2',
        remoteUserId: 22,
        subUrl: 'https://sub/2',
        remoteCreatedAt: 'created:2026-05-01T00:00:00Z',
      };
      const mockService = {
        getUsersByIds: vi.fn().mockResolvedValueOnce({
          users: [
            makeRemote({ id: 11, username: 'u_1', used_traffic: 500 }),
            makeRemote({ id: 22, username: 'u_2', used_traffic: 900 }),
          ],
          total: 2,
          status_breakdown: { active: 2 },
        }),
        getUser: vi.fn(),
        getUserById: vi.fn(),
      };
      const { db } = createMockDb({
        selectResults: [[cfg1], [cfg2]],
      });
      getDbMock.mockReturnValue(db as never);

      const configService = new ConfigService(
        {
          getService: () => mockService,
          getEnabledPanelIds: () => ['p1'],
          resolveTarget: vi.fn(),
        } as unknown as RebeccaPanelRegistry,
        { getSetting: (_k: string, d: string) => d } as never
      );

      const result = await configService.batchRefreshOwnerConfigs(800, [
        cfg1 as never,
        cfg2 as never,
      ]);
      expect(result).toEqual({ syncedCount: 2, failedCount: 0 });
      expect(mockService.getUsersByIds).toHaveBeenCalledTimes(1);
      expect(mockService.getUsersByIds).toHaveBeenCalledWith([11, 22], false);
      expect(mockService.getUser).not.toHaveBeenCalled();
    });
  });

  describe('3. PanelRegistry: /api/admin testConnection, service sync, & telemetry', () => {
    it('tests connection via /api/admin, syncs services non-destructively, and falls back to myaccount/nodes for resellers', async () => {
      const registry = new RebeccaPanelRegistry(
        { serviceId: 1 },
        'test_secret_32_bytes_min_len_1234'
      );
      const mockService = {
        resetCircuitBreaker: vi.fn(),
        getCurrentAdmin: vi.fn().mockResolvedValueOnce({
          username: 'reseller_1',
          role: 'reseller',
          status: 'disabled',
        }),
        getUsers: vi.fn(),
        listServices: vi.fn().mockResolvedValueOnce({
          services: [
            {
              id: 12,
              name: 'NL-VIP',
              description: null,
              usage_coefficient: 1,
              used_traffic: 0,
              lifetime_used_traffic: 0,
              host_count: 2,
              user_count: 10,
              has_hosts: true,
              broken: false,
            },
            {
              id: 13,
              name: 'Broken-Svc',
              description: null,
              usage_coefficient: 1,
              used_traffic: 0,
              lifetime_used_traffic: 0,
              host_count: 0,
              user_count: 0,
              has_hosts: false,
              broken: true,
            },
          ],
          total: 2,
        }),
        getSystemStats: vi
          .fn()
          .mockRejectedValueOnce(new RebeccaApiError(403, '/api/system', '{"detail":"Forbidden"}')),
        listNodes: vi
          .fn()
          .mockRejectedValueOnce(new RebeccaApiError(403, '/api/nodes', '{"detail":"Forbidden"}')),
        getMyAccountNodes: vi.fn().mockResolvedValueOnce({
          node_usages: [{ node_id: 4, node_name: 'NL-4', used_traffic: 12345 }],
        }),
      };

      (registry as unknown as { clients: Map<string, unknown>; panels: unknown[] }).clients.set(
        'p1',
        mockService
      );
      (registry as unknown as { panels: unknown[] }).panels = [
        {
          id: 'p1',
          name: 'Panel 1',
          enabled: true,
          isDefault: true,
          credentialConfigured: true,
          credentialMode: 'password',
          maxConfigs: null,
          stockRemaining: null,
          dailyCreateLimit: null,
          services: [
            {
              serviceId: 12,
              name: 'NL-VIP',
              enabled: true,
              isDefault: true,
              maxConfigs: null,
              stockRemaining: null,
              dailyCreateLimit: null,
            },
          ],
        },
      ];

      // Disabled admin fails testConnection even with HTTP 200
      const testRes = await registry.testConnection('p1');
      expect(testRes.ok).toBe(false);
      expect(testRes.adminStatus).toBe('disabled');
      expect(testRes.legacyPasswordAuth).toBe(true);

      // Sync services adds #13 without deleting #12 and reports broken/noHost
      const { db, state } = createMockDb({
        selectResults: [
          [{ id: 'p1', name: 'Panel 1' }], // requirePanelRow
          [{ panelId: 'p1', serviceId: 12, name: 'NL-VIP', isDefault: true }], // existing services in tx
          [{ id: 'p1', name: 'Panel 1', enabled: false, isDefault: true }], // reload panels
          [{ panelId: 'p1', serviceId: 12, name: 'NL-VIP', enabled: true, isDefault: true }], // reload services
        ],
      });
      getDbMock.mockReturnValue(db as never);
      const reloadSpy = vi.spyOn(registry, 'reload').mockResolvedValueOnce();

      const syncRes = await registry.syncPanelServicesFromRemote('p1');
      expect(syncRes.added).toBe(1);
      expect(syncRes.totalRemote).toBe(2);
      expect(syncRes.brokenServices).toEqual([13]);
      expect(syncRes.noHostServices).toEqual([13]);
      expect(state.deleteCalls).toHaveLength(0);
      expect(reloadSpy).toHaveBeenCalledTimes(1);

      // Telemetry reseller fallback
      const telemetry = await registry.getPanelTelemetry('p1');
      expect(telemetry.system).toBeNull();
      expect(telemetry.nodeSource).toBe('myaccount_nodes');
      expect(telemetry.accountNodes).toEqual([
        { node_id: 4, node_name: 'NL-4', used_traffic: 12345 },
      ]);
    });
  });

  describe('4. Rename detection, Notifier N+1 elimination, & Webhook user.id matching', () => {
    it('syncs remote rename in ConfigReconciliationService and syncSubscriptionStatuses instead of flagging deleted', async () => {
      const localRow = {
        id: 'uc_r1',
        telegramId: 901,
        panelId: 'p1',
        serviceId: 12,
        configUsername: 'before_rename',
        remoteUserId: 777,
        subUrl: 'https://panel.example.com/sub/tok777',
        remoteCreatedAt: 'created:2026-05-01T00:00:00Z',
        createdAt: new Date('2026-05-01T00:00:00Z'),
      };
      const renamedRemote = makeRemote({
        id: 777,
        username: 'after_rename',
        created_at: '2026-05-01T00:00:00Z',
      });
      const panelService = {
        getUsers: vi.fn().mockResolvedValue({
          users: [renamedRemote],
          total: 1,
          status_breakdown: { active: 1 },
        }),
        getUser: vi.fn(),
        getUserById: vi.fn(),
      };
      const recon = new ConfigReconciliationService({
        getEnabledPanelIds: () => ['p1'],
        getService: () => panelService as unknown as RebeccaService,
        resolveTarget: vi.fn(),
      } as unknown as RebeccaPanelRegistry);

      const { db, state } = createMockDb({ selectResults: [[localRow]] });
      getDbMock.mockReturnValue(db as never);
      const summary = await recon.scan({ serviceScoped: false });
      expect(summary.localMissingRemote).toBe(0);
      expect(summary.remoteUnbound).toBe(0);
      expect(state.updateCalls.some((c) => c.set.configUsername === 'after_rename')).toBe(true);

      // Same for syncSubscriptionStatuses
      const syncDb = createMockDb({
        selectResults: [
          [{ ...localRow, configUsername: 'before_rename' }],
          [], // collision check -> no collision
        ],
      });
      getDbMock.mockReturnValue(syncDb.db as never);
      const synced = await syncSubscriptionStatuses(panelService as unknown as RebeccaService, 50);
      expect(synced).toBe(1);
      expect(syncDb.state.updateCalls.some((c) => c.set.configUsername === 'after_rename')).toBe(
        true
      );
    });

    it('eliminates N+1 in runNotifierSweep using 1 bulk getUsers call for 5 configs on 1 panel', async () => {
      const configs = [1, 2, 3, 4, 5].map((n) => ({
        configId: `uc_${n}`,
        panelId: 'p1',
        serviceId: 12,
        configUsername: `u_${n}`,
        remoteUserId: 1000 + n,
        telegramId: 5000 + n,
      }));
      const mockService = {
        getUsers: vi.fn().mockResolvedValueOnce({
          users: configs.map((c, idx) =>
            makeRemote({
              id: c.remoteUserId,
              username: c.configUsername,
              data_limit: 10 * 1024 ** 3,
              used_traffic: idx === 0 ? 9.5 * 1024 ** 3 : 1 * 1024 ** 3,
            })
          ),
          total: 5,
          status_breakdown: { active: 5 },
        }),
        getUser: vi.fn(),
      };
      const deliveryStore = {
        listConfigs: vi.fn().mockResolvedValue(configs),
        reserve: vi.fn().mockResolvedValue(true),
        deactivate: vi.fn().mockResolvedValue(undefined),
        release: vi.fn().mockResolvedValue(undefined),
      };
      const sendMessage = vi.fn().mockResolvedValue({ message_id: 1 });
      const ts = {
        getSettingNum: (_k: string, d: number) => d,
        resolveLocale: () => 'en' as const,
        get: (k: string) => k,
        getMessage: (k: string) => k,
      };

      await runNotifierSweep(
        { getService: () => mockService as unknown as RebeccaService },
        ts as never,
        { sendMessage } as never,
        deliveryStore
      );

      expect(mockService.getUsers).toHaveBeenCalledTimes(1);
      expect(mockService.getUser).not.toHaveBeenCalled();
      expect(sendMessage).toHaveBeenCalledTimes(1);
    });

    it('matches and rejects Rebecca webhooks using numeric user.id', async () => {
      const sendMessage = vi.fn().mockResolvedValue({});
      const webhookService = new RebeccaWebhookService({
        panels: {} as RebeccaPanelRegistry,
        translationService: {
          resolveLocale: () => 'en',
          get: (k: string) => k,
        } as never,
        telegramApi: { sendMessage },
        secret: 'wh_secret_123',
      });

      // Matches renamed user via user.id = 888
      const matchDb = createMockDb({
        selectResults: [
          [
            {
              configId: 'uc_888',
              panelId: 'p1',
              serviceId: 12,
              configUsername: 'old_local_name',
              remoteUserId: 888,
              userLabel: null,
              panelStatus: 'active',
              remoteCreatedAt: 'created:2026-05-01T00:00:00Z',
              telegramId: 3001,
              autoRenewEnabled: false,
              autoRenewPackageId: null,
              autoRenewPrice: null,
              isBanned: false,
              locale: 'en',
            },
          ],
        ],
      });
      getDbMock.mockReturnValue(matchDb.db as never);
      const okRes = await webhookService.handleWebhook(
        {
          username: 'new_remote_name',
          action: 'user_limited',
          panelId: 'p1',
          user: { id: 888, created_at: '2026-05-01T00:00:00Z' },
        },
        'wh_secret_123'
      );
      expect(okRes.matchedConfigs).toBe(1);
      expect(sendMessage).toHaveBeenCalledTimes(1);

      // Rejects when user.id disagrees with stored remoteUserId
      const mismatchDb = createMockDb({
        selectResults: [
          [
            {
              configId: 'uc_888',
              panelId: 'p1',
              serviceId: 12,
              configUsername: 'same_name',
              remoteUserId: 888,
              userLabel: null,
              panelStatus: 'active',
              remoteCreatedAt: null,
              telegramId: 3001,
              autoRenewEnabled: false,
              autoRenewPackageId: null,
              autoRenewPrice: null,
              isBanned: false,
              locale: 'en',
            },
          ],
        ],
      });
      getDbMock.mockReturnValue(mismatchDb.db as never);
      const rejectRes = await webhookService.handleWebhook(
        {
          username: 'same_name',
          action: 'user_limited',
          panelId: 'p1',
          user: { id: 999 },
        },
        'wh_secret_123'
      );
      expect(rejectRes.matchedConfigs).toBe(0);
    });
  });

  describe('5. WebApp Admin & User API Routes (v0.7.0 endpoints)', () => {
    it('serves remote-services, services/sync, telemetry, and enriched limits warnings', async () => {
      const app = Fastify();
      await app.register(jwt, { secret: 'secret_for_tests_32_chars_minimum!' });
      const adminToken = app.jwt.sign({ telegramId: 1, role: 'admin' });
      const authHeaders = { authorization: `Bearer ${adminToken}` };

      const panelRegistry = {
        getPanel: vi.fn().mockReturnValue({
          id: 'p1',
          name: 'Main Panel',
          enabled: true,
          credentialMode: 'password',
          services: [{ serviceId: 12, name: 'VIP', enabled: true, isDefault: true }],
        }),
        getService: vi.fn().mockReturnValue({
          getAdminLimitsSnapshot: vi.fn().mockResolvedValue({
            fetchedAt: new Date().toISOString(),
            username: 'admin',
            role: 'full_access',
            status: 'active',
            expire: null,
            trafficBasis: 'used_traffic',
            dataLimit: null,
            usedTraffic: 0,
            remainingData: null,
            usersLimit: null,
            currentUsersCount: 1,
            remainingUsers: null,
            useServiceTrafficLimits: false,
            allowedServices: [12],
            userPermissions: { create: true, manage_speed_limit: true },
            serviceLimits: [],
          }),
        }),
        listRemotePanelServices: vi.fn().mockResolvedValue([
          {
            id: 12,
            name: 'VIP',
            description: null,
            usage_coefficient: 1,
            used_traffic: 0,
            lifetime_used_traffic: 0,
            host_count: 0,
            user_count: 1,
            has_hosts: false,
            broken: true,
            alreadyImported: true,
            localName: 'VIP',
            localEnabled: true,
            localIsDefault: true,
          },
        ]),
        syncPanelServicesFromRemote: vi.fn().mockResolvedValue({
          added: 2,
          updated: 0,
          totalRemote: 3,
          brokenServices: [12],
          noHostServices: [12],
          services: [],
        }),
        getPanelTelemetry: vi.fn().mockResolvedValue({
          fetchedAt: new Date().toISOString(),
          panelId: 'p1',
          panelName: 'Main Panel',
          credentialMode: 'password',
          system: { version: 'dev-8e9113a', online_users: 42, xray_running: true },
          nodes: [],
          accountNodes: [],
          nodeSource: 'nodes',
        }),
      };

      registerAdminRoutes(
        app,
        {
          walletService: {} as never,
          userService: {} as never,
          panelRegistry: panelRegistry as never,
          adminIds: [1],
        },
        'secret_for_tests_32_chars_minimum!'
      );

      const limitsRes = await app.inject({
        method: 'GET',
        url: '/api/admin/panels/p1/limits',
        headers: authHeaders,
      });
      expect(limitsRes.statusCode).toBe(200);
      const limitsBody = limitsRes.json();
      expect(limitsBody.warnings.map((w: { reason: string }) => w.reason)).toEqual(
        expect.arrayContaining(['legacy_password_auth', 'service_broken:12'])
      );

      const remoteSvcRes = await app.inject({
        method: 'GET',
        url: '/api/admin/panels/p1/remote-services',
        headers: authHeaders,
      });
      expect(remoteSvcRes.statusCode).toBe(200);
      expect(remoteSvcRes.json().services).toHaveLength(1);

      const syncRes = await app.inject({
        method: 'POST',
        url: '/api/admin/panels/p1/services/sync',
        headers: authHeaders,
        payload: { updateExistingNames: false },
      });
      expect(syncRes.statusCode).toBe(200);
      expect(syncRes.json().added).toBe(2);

      const telRes = await app.inject({
        method: 'GET',
        url: '/api/admin/panels/p1/telemetry',
        headers: authHeaders,
      });
      expect(telRes.statusCode).toBe(200);
      expect(telRes.json().system.online_users).toBe(42);
      await app.close();
    });

    it('exposes isOnline, speedLimitKbps, dataLimitResetStrategy, nextPlans and uses batchRefreshOwnerConfigs on sync-all', async () => {
      const app = Fastify();
      app.decorateRequest('userSession', null);
      app.addHook('onRequest', async (req) => {
        req.userSession = {
          telegramId: 500,
          role: 'user',
          exp: Math.floor(Date.now() / 1000) + 300,
        };
      });

      const cfg = {
        id: 'uc_1',
        telegramId: 500,
        panelId: 'p1',
        serviceId: 12,
        configUsername: 'ali_1',
        remoteUserId: 101,
      };
      const configService = {
        listConfigsForOwner: vi.fn().mockResolvedValue([cfg]),
        batchRefreshOwnerConfigs: vi.fn().mockResolvedValue({ syncedCount: 1, failedCount: 0 }),
        getOwnedConfigById: vi.fn().mockResolvedValue(cfg),
        getRemoteConfigUsage: vi.fn().mockResolvedValue({ username: 'ali_1', usages: [] }),
        getRemoteConfigDetail: vi.fn().mockResolvedValue(
          makeRemote({
            is_online: true,
            speed_limit_kbps: 10000,
            data_limit_reset_strategy: 'month',
            sub_last_user_agent: 'Happ/1.0',
            next_plans: [{ id: 1, data_limit: 1024, expire: null, duration: 86400 }],
          })
        ),
        getRemoteConfigOnlineIps: vi.fn().mockResolvedValue({ ips: ['9.9.9.9'] }),
      };

      registerUserConfigRoutes(
        app,
        {
          configService: configService as never,
          userService: {} as never,
          walletService: {} as never,
          pricingService: {} as never,
          panelRegistry: {} as never,
        } as never,
        {
          standard: { max: 100, timeWindow: '1 minute' },
          action6: { max: 100, timeWindow: '1 minute' },
          action10: { max: 100, timeWindow: '1 minute' },
          action30: { max: 100, timeWindow: '1 minute' },
        } as never
      );

      const syncAllRes = await app.inject({ method: 'POST', url: '/api/user/configs/sync-all' });
      expect(syncAllRes.statusCode).toBe(200);
      expect(syncAllRes.json()).toEqual({ success: true, total: 1, synced: 1, failed: 0 });
      expect(configService.batchRefreshOwnerConfigs).toHaveBeenCalledTimes(1);

      const usageRes = await app.inject({ method: 'GET', url: '/api/user/configs/uc_1/usage' });
      expect(usageRes.statusCode).toBe(200);
      const usageBody = usageRes.json();
      expect(usageBody.isOnline).toBe(true);
      expect(usageBody.speedLimitKbps).toBe(10000);
      expect(usageBody.dataLimitResetStrategy).toBe('month');
      expect(usageBody.subLastUserAgent).toBe('Happ/1.0');
      expect(usageBody.nextPlans).toHaveLength(1);
      await app.close();
    });
  });

  describe('6. Adversarial v0.7.0 hardening & security regressions', () => {
    it('resolveAmbiguousUsernameBySearch uses exact username filter, preserves case-insensitive collisions, and falls back to search', async () => {
      const mockClient = {
        resetCircuitBreaker: vi.fn(),
        getUsers: vi
          .fn()
          .mockResolvedValueOnce({
            users: [
              makeRemote({ id: 10, username: 'Ali' }),
              makeRemote({ id: 20, username: 'ali' }),
            ],
            total: 2,
            status_breakdown: { active: 2 },
          })
          .mockResolvedValueOnce({ users: [], total: 0, status_breakdown: {} })
          .mockResolvedValueOnce({
            users: [
              makeRemote({ id: 30, username: 'LegacyUser' }),
              makeRemote({ id: 31, username: 'legacyuser_extra' }),
            ],
            total: 2,
            status_breakdown: { active: 2 },
          }),
      };
      const service = new RebeccaService(mockClient as never);

      const exactMatches = await service.resolveAmbiguousUsernameBySearch('ali');
      expect(mockClient.getUsers).toHaveBeenNthCalledWith(1, {
        offset: 0,
        limit: 100,
        usernames: ['ali'],
        links: false,
      });
      // Both case-insensitive collisions ('Ali' and 'ali') are preserved for incarnation matching.
      expect(exactMatches.map((u) => u.id)).toEqual([10, 20]);

      // Falls back to `search` if `usernames` returns 0
      const fallbackMatches = await service.resolveAmbiguousUsernameBySearch('legacyuser');
      expect(mockClient.getUsers).toHaveBeenNthCalledWith(3, {
        offset: 0,
        limit: 100,
        search: 'legacyuser',
        links: false,
      });
      expect(fallbackMatches.map((u) => u.id)).toEqual([30]);
    });

    it('resolveAmbiguousUsernameBySearch falls back to search on HTTP 409 from exact username filter and re-throws non-409 errors', async () => {
      const mockClient = {
        resetCircuitBreaker: vi.fn(),
        getUsers: vi
          .fn()
          .mockRejectedValueOnce(
            new RebeccaApiError(
              409,
              '/api/users?offset=0&limit=100&username=reassigned&links=false',
              JSON.stringify({ detail: 'Username was reassigned' })
            )
          )
          .mockResolvedValueOnce({
            users: [
              makeRemote({ id: 40, username: 'Reassigned' }),
              makeRemote({ id: 41, username: 'reassigned_extra' }),
            ],
            total: 2,
            status_breakdown: { active: 2 },
          })
          .mockRejectedValueOnce(
            new RebeccaApiError(
              403,
              '/api/users?offset=0&limit=100&username=forbidden&links=false',
              '{"detail":"Forbidden"}'
            )
          ),
      };
      const service = new RebeccaService(mockClient as never);

      const recovered = await service.resolveAmbiguousUsernameBySearch('reassigned');
      expect(mockClient.getUsers).toHaveBeenNthCalledWith(1, {
        offset: 0,
        limit: 100,
        usernames: ['reassigned'],
        links: false,
      });
      expect(mockClient.getUsers).toHaveBeenNthCalledWith(2, {
        offset: 0,
        limit: 100,
        search: 'reassigned',
        links: false,
      });
      expect(recovered.map((u) => u.id)).toEqual([40]);

      // Non-409 errors must propagate without triggering the fallback search query
      await expect(service.resolveAmbiguousUsernameBySearch('forbidden')).rejects.toMatchObject({
        status: 403,
      });
      expect(mockClient.getUsers).toHaveBeenCalledTimes(3);
    });

    it('matchRemoteCandidateForConfig ignores candidates with empty created_at instead of aborting 409 recovery', async () => {
      const cfg = {
        id: 'uc_empty_created',
        telegramId: 500,
        panelId: 'p1',
        configUsername: 'dup',
        remoteUserId: null as number | null,
        subUrl: 'https://panel.example.com/sub/tok101',
        remoteCreatedAt: 'created:2026-05-01T00:00:00Z',
      };

      const matched = await matchRemoteCandidateForConfig(cfg, [
        makeRemote({ id: 201, username: 'dup', created_at: '' }),
        makeRemote({ id: 202, username: 'dup', created_at: '   ' }),
        makeRemote({ id: 101, username: 'dup', created_at: '2026-05-01T00:00:00Z' }),
      ]);
      expect(matched?.id).toBe(101);

      const noneMatched = await matchRemoteCandidateForConfig(cfg, [
        makeRemote({ id: 201, username: 'dup', created_at: '' }),
      ]);
      expect(noneMatched).toBeNull();
    });

    it('batchRefreshOwnerConfigs uses migrateNotificationDeliveriesOnRename (delete colliding target before scoped update) on rename', async () => {
      const cfg = {
        id: 'uc_batch_rename',
        telegramId: 801,
        panelId: 'p1',
        serviceId: 12,
        configUsername: 'batch_old',
        remoteUserId: 66,
        subUrl: 'https://sub/66',
        remoteCreatedAt: 'created:2026-05-01T00:00:00Z',
      };
      const mockService = {
        getUsersByIds: vi.fn().mockResolvedValueOnce({
          users: [makeRemote({ id: 66, username: 'batch_new', used_traffic: 300 })],
          total: 1,
          status_breakdown: { active: 1 },
        }),
        getUser: vi.fn(),
        getUserById: vi.fn(),
      };
      const { db, state } = createMockDb({
        selectResults: [
          [cfg], // getOwnedConfigById inside lock
          [], // userConfigs username collision check -> no collision
        ],
      });
      getDbMock.mockReturnValue(db as never);

      const configService = new ConfigService(
        {
          getService: () => mockService,
          getEnabledPanelIds: () => ['p1'],
          resolveTarget: vi.fn(),
        } as unknown as RebeccaPanelRegistry,
        { getSetting: (_k: string, d: string) => d } as never
      );

      const result = await configService.batchRefreshOwnerConfigs(801, [cfg as never]);
      expect(result).toEqual({ syncedCount: 1, failedCount: 0 });
      // migrateNotificationDeliveriesOnRename deletes colliding target rows before updating source rows
      expect(state.deleteCalls).toHaveLength(1);
      expect(state.updateCalls.filter((c) => c.set.configUsername === 'batch_new')).toHaveLength(2);
    });

    it('getRemoteConfigOnlineIps refuses to backfill mismatched incarnation and getRemoteConfigUsage recovers 409', async () => {
      const mockService = {
        getUserOnlineIps: vi
          .fn()
          .mockRejectedValueOnce(new RebeccaApiError(404, '/api/user/ali/ips', '')),
        getUserOnlineIpsById: vi.fn(),
        getUser: vi
          .fn()
          .mockResolvedValueOnce(
            makeRemote({ id: 9999, username: 'ali', created_at: '2026-12-01T00:00:00Z' })
          )
          .mockRejectedValueOnce(
            new RebeccaApiError(409, '/api/user/dup', JSON.stringify({ detail: 'Multiple users' }))
          ),
        getUserUsage: vi
          .fn()
          .mockRejectedValueOnce(
            new RebeccaApiError(
              409,
              '/api/user/dup/usage',
              JSON.stringify({ detail: 'Multiple users' })
            )
          ),
        getUserUsageById: vi.fn().mockResolvedValueOnce({
          username: 'dup',
          usages: [{ node_id: 1, node_name: 'DE', used_traffic: 42 }],
        }),
        getUserById: vi
          .fn()
          .mockResolvedValueOnce(
            makeRemote({ id: 101, username: 'dup', created_at: '2026-05-01T00:00:00Z' })
          ),
        resolveAmbiguousUsernameBySearch: vi
          .fn()
          .mockResolvedValueOnce([
            makeRemote({ id: 101, username: 'dup', created_at: '2026-05-01T00:00:00Z' }),
            makeRemote({ id: 202, username: 'dup', created_at: '2026-06-01T00:00:00Z' }),
          ]),
      };
      const { db, state } = createMockDb({ returningResults: [[{ remoteUserId: 101 }]] });
      getDbMock.mockReturnValue(db as never);

      const configService = new ConfigService(
        {
          getService: () => mockService,
          getEnabledPanelIds: () => ['p1'],
          resolveTarget: vi.fn(),
        } as unknown as RebeccaPanelRegistry,
        { getSetting: (_k: string, d: string) => d } as never
      );

      // Must reject recreated user without backfilling remote_user_id or calling getUserOnlineIpsById
      await expect(
        configService.getRemoteConfigOnlineIps({
          id: 'uc_ali',
          telegramId: 500,
          panelId: 'p1',
          configUsername: 'ali',
          remoteUserId: null,
          remoteCreatedAt: 'created:2026-01-01T00:00:00Z',
          subUrl: 'https://panel.example.com/sub/old',
        })
      ).rejects.toBeInstanceOf(ConfigIncarnationMismatchError);
      expect(mockService.getUserOnlineIpsById).not.toHaveBeenCalled();
      expect(state.updateCalls.some((c) => c.set.remoteUserId === 9999)).toBe(false);

      // getRemoteConfigUsage recovers from 409 ambiguous_username via by-id
      const usage = await configService.getRemoteConfigUsage({
        id: 'uc_dup',
        telegramId: 500,
        panelId: 'p1',
        configUsername: 'dup',
        remoteUserId: null,
        remoteCreatedAt: 'created:2026-05-01T00:00:00Z',
        subUrl: 'https://panel.example.com/sub/tok101',
      });
      expect(usage.usages[0]?.used_traffic).toBe(42);
      expect(mockService.getUserUsageById).toHaveBeenCalledWith(101, undefined);
    });

    it('runNotifierSweep isolates duplicate usernames and skips mismatched incarnations', async () => {
      const mockService = {
        getUsers: vi.fn().mockResolvedValueOnce({
          users: [
            makeRemote({
              id: 100,
              username: 'dup',
              created_at: '2026-01-01T00:00:00Z',
              data_limit: 10 * 1024 ** 3,
              used_traffic: 9.5 * 1024 ** 3, // low traffic -> should alert ONLY owner of id=100
            }),
            makeRemote({
              id: 200,
              username: 'dup',
              created_at: '2026-06-01T00:00:00Z',
              data_limit: 10 * 1024 ** 3,
              used_traffic: 1 * 1024 ** 3, // healthy -> must NOT suppress id=100 alert!
            }),
          ],
          total: 2,
          status_breakdown: { active: 2 },
        }),
        getUser: vi.fn(),
      };
      const deliveryStore = {
        listConfigs: vi.fn().mockResolvedValue([
          {
            configId: 'uc_dup_owner',
            panelId: 'p1',
            serviceId: 12,
            configUsername: 'dup',
            remoteUserId: null,
            remoteCreatedAt: 'created:2026-01-01T00:00:00Z',
            telegramId: 5001,
          },
          {
            configId: 'uc_dup_ambiguous',
            panelId: 'p1',
            serviceId: 12,
            configUsername: 'dup',
            remoteUserId: null,
            remoteCreatedAt: null,
            subUrl: null,
            telegramId: 5002,
          },
        ]),
        reserve: vi.fn().mockResolvedValue(true),
        deactivate: vi.fn().mockResolvedValue(undefined),
        release: vi.fn().mockResolvedValue(undefined),
      };
      const sendMessage = vi.fn().mockResolvedValue({ message_id: 1 });
      const ts = {
        getSettingNum: (_k: string, d: number) => d,
        resolveLocale: () => 'en' as const,
        get: (k: string) => k,
        getMessage: (k: string) => k,
      };

      await runNotifierSweep(
        { getService: () => mockService as unknown as RebeccaService },
        ts as never,
        { sendMessage } as never,
        deliveryStore
      );

      // Owner of verified incarnation (5001) gets the alert; ambiguous legacy row (5002) does not.
      expect(sendMessage).toHaveBeenCalledTimes(1);
      expect(sendMessage.mock.calls[0]?.[0]).toBe(5001);
    });

    it('syncPanelServicesFromRemote records an audit_logs entry when actorTelegramId is provided', async () => {
      const registry = new RebeccaPanelRegistry(
        { serviceId: 1 },
        'test_secret_32_bytes_min_len_1234'
      );
      const mockService = {
        listServices: vi.fn().mockResolvedValueOnce({
          services: [
            {
              id: 21,
              name: 'DE-Edge',
              description: null,
              usage_coefficient: 1,
              used_traffic: 0,
              lifetime_used_traffic: 0,
              host_count: 2,
              user_count: 5,
              has_hosts: true,
              broken: false,
            },
          ],
          total: 1,
        }),
      };
      (registry as unknown as { clients: Map<string, unknown> }).clients.set('p1', mockService);
      (registry as unknown as { panels: unknown[] }).panels = [
        { id: 'p1', name: 'P1', enabled: true, isDefault: true, services: [] },
      ];
      const { db, state } = createMockDb({
        selectResults: [[{ id: 'p1', name: 'P1' }], []],
      });
      getDbMock.mockReturnValue(db as never);
      vi.spyOn(registry, 'reload').mockResolvedValueOnce();

      await registry.syncPanelServicesFromRemote('p1', { actorTelegramId: 42 });
      expect(
        state.insertCalls.some((c) => {
          const v = c.values as Record<string, unknown>;
          return v.action === 'admin_panel_services_sync' && v.actorTelegramId === 42;
        })
      ).toBe(true);
    });
  });
});
