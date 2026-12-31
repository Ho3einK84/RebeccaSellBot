import fs from 'node:fs/promises';
import path from 'node:path';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import type { FastifyInstance } from 'fastify';
import { createMockDb } from './_helpers/mockDb.js';

const hoistedDb = vi.hoisted(() => ({
  getDb: vi.fn(),
  getPool: vi.fn(),
  isDatabaseInitialized: vi.fn(() => false),
}));

vi.mock('../../src/infra/db.js', () => ({
  getDb: hoistedDb.getDb,
  getPool: hoistedDb.getPool,
  isDatabaseInitialized: hoistedDb.isDatabaseInitialized,
}));

vi.mock('../../src/domain/services/ConfigLock.js', () => ({
  ConfigLeaseLostError: class ConfigLeaseLostError extends Error {},
  ConfigMutationBusyError: class ConfigMutationBusyError extends Error {},
  withConfigLock: vi.fn(
    async (
      _panelId: string,
      _username: string,
      fn: (lease: { assertLeaseHeld: () => void }) => unknown
    ) => fn({ assertLeaseHeld: () => undefined })
  ),
}));

import {
  PricingService,
  parsePackageOptionsJson,
} from '../../src/domain/services/PricingService.js';
import { ConfigService } from '../../src/domain/services/ConfigService.js';
import { BulkGiftService } from '../../src/domain/services/BulkGiftService.js';
import { ConfigReconciliationService } from '../../src/domain/services/ConfigReconciliationService.js';
import { determineRenewalOutcome, syncSubscriptionStatuses } from '../../src/jobs/reconciler.js';
import {
  runExpiredConfigCleanupCycle,
  type ExpiredConfigCandidate,
} from '../../src/jobs/expiredConfigCleanup.js';
import { createWebAppServer } from '../../src/webapp/server/server.js';
import {
  TEST_BOT_TOKEN,
  createMockUserServices,
  createResettableRateLimitStore,
  createSignedInitData,
  createTestConfig,
  withWebAppClientHeaders,
} from '../webapp/helpers/webappTestHarness.js';

describe('v0.9.5 Phase 2 — Parity, Audit Explorer & Rebecca API Capabilities', () => {
  beforeEach(() => {
    hoistedDb.getDb.mockReset();
    hoistedDb.getPool.mockReset();
    hoistedDb.isDatabaseInitialized.mockReturnValue(false);
  });

  it('1) PricingService parses and validates optional package Rebecca fields (ipLimit, speedLimitKbps, dataLimitResetStrategy)', () => {
    const validJson = JSON.stringify([
      {
        id: 'vip_50g',
        name: 'VIP 50GB',
        gbAmount: 50,
        durationDays: 30,
        price: 150000,
        enabled: true,
        ipLimit: 3,
        speedLimitKbps: 50000,
        dataLimitResetStrategy: 'month',
      },
      {
        id: 'plain_20g',
        name: 'Plain 20GB',
        gbAmount: 20,
        durationDays: 30,
        price: 70000,
        enabled: true,
      },
    ]);

    const translationService = {
      getSetting: vi.fn((key: string, fallback = '') =>
        key === 'packages_json' ? validJson : fallback
      ),
      getSettingNum: vi.fn((_k: string, fb: number) => fb),
    } as never;

    const pricing = new PricingService(translationService);
    const pkgs = pricing.getPackages(undefined, undefined, true);
    expect(pkgs).toHaveLength(2);
    expect(pkgs[0]).toMatchObject({
      id: 'vip_50g',
      ipLimit: 3,
      speedLimitKbps: 50000,
      dataLimitResetStrategy: 'month',
    });
    expect(pkgs[1]!.ipLimit).toBeUndefined();
    expect(pkgs[1]!.speedLimitKbps).toBeUndefined();
    expect(pkgs[1]!.dataLimitResetStrategy).toBeUndefined();

    // Invalid Rebecca constraints fail closed instead of silently persisting corrupt limits
    expect(
      parsePackageOptionsJson(
        JSON.stringify([
          {
            id: 'bad_ip',
            name: 'Bad IP',
            gbAmount: 20,
            durationDays: 30,
            price: 70000,
            ipLimit: 9999,
          },
        ])
      )
    ).toBeUndefined();
    expect(
      parsePackageOptionsJson(
        JSON.stringify([
          {
            id: 'bad_speed',
            name: 'Bad Speed',
            gbAmount: 20,
            durationDays: 30,
            price: 70000,
            speedLimitKbps: -10,
          },
        ])
      )
    ).toBeUndefined();
    expect(
      parsePackageOptionsJson(
        JSON.stringify([
          {
            id: 'bad_reset',
            name: 'Bad Reset',
            gbAmount: 20,
            durationDays: 30,
            price: 70000,
            dataLimitResetStrategy: 'hourly',
          },
        ])
      )
    ).toBeUndefined();
  });

  it('2) reconciler determineRenewalOutcome accurately reconciles native useNextPlan intents', () => {
    const intent = {
      id: 'pi_next_1',
      telegramId: 1001,
      panelId: 'default',
      serviceId: 1,
      configUsername: 'u1001_1',
      type: 'renew_config',
      useNextPlan: true,
      gbAmount: 50,
      durationDays: 30,
      previousDataLimit: 50 * 1024 ** 3,
      previousUsedTraffic: 10 * 1024 ** 3,
      previousExpire: 1_800_000_000,
      previousNextPlansCount: 0,
      expectedNextPlansCount: 1,
      rolloverQuota: true,
      createdAt: new Date(),
    } as never;

    expect(
      determineRenewalOutcome(intent, {
        id: 55,
        username: 'u1001_1',
        status: 'active',
        data_limit: 50 * 1024 ** 3,
        used_traffic: 10 * 1024 ** 3,
        expire: 1_800_000_000,
        next_plans: [{ id: 1, data_limit: 50 * 1024 ** 3, duration: 30 * 86400 }],
      } as never)
    ).toBe('applied');

    expect(
      determineRenewalOutcome(intent, {
        id: 55,
        username: 'u1001_1',
        status: 'active',
        data_limit: 50 * 1024 ** 3,
        used_traffic: 10 * 1024 ** 3,
        expire: 1_800_000_000,
        next_plans: [],
      } as never)
    ).toBe('not_applied');
  });

  it('3) ConfigService panelSupportsNextPlan & activateNextPlan work cleanly under lock', async () => {
    const activateNextPlanRef = vi.fn(async () => ({
      id: 77,
      username: 'cfg_next_1',
      status: 'active',
      data_limit: 50 * 1024 ** 3,
      used_traffic: 0,
      expire: Math.floor(Date.now() / 1000) + 30 * 86400,
      subscription_url: 'https://sub.example/cfg_next_1',
      next_plans: [],
      created_at: '2026-01-01T00:00:00Z',
    }));
    const getUserById = vi.fn(async () => ({
      id: 77,
      username: 'cfg_next_1',
      status: 'active',
      data_limit: 20 * 1024 ** 3,
      used_traffic: 5 * 1024 ** 3,
      expire: Math.floor(Date.now() / 1000) + 5 * 86400,
      subscription_url: 'https://sub.example/cfg_next_1',
      next_plans: [{ id: 9, data_limit: 50 * 1024 ** 3, duration: 30 * 86400 }],
      created_at: '2026-01-01T00:00:00Z',
    }));

    const panelService = {
      getAdminLimitsSnapshot: vi.fn(async () => ({
        role: 'reseller',
        userPermissions: { allow_next_plan: true },
      })),
      getUserById,
      getUser: getUserById,
      activateNextPlanRef,
    };
    const panels = {
      getService: vi.fn(() => panelService),
      getEnabledPanelIds: vi.fn(() => ['default']),
      resolveTarget: vi.fn(),
      listPanels: vi.fn(() => []),
      getPanel: vi.fn(),
    };
    const ts = {
      getSetting: vi.fn((_k: string, fb = '') => fb),
    };

    const configRow = {
      id: 'uc_next_1',
      telegramId: 9001,
      panelId: 'default',
      serviceId: 1,
      configUsername: 'cfg_next_1',
      remoteUserId: 77,
      subUrl: 'https://sub.example/cfg_next_1',
      remoteCreatedAt: 'created:2026-01-01T00:00:00Z',
      panelStatus: 'active',
      panelDataLimit: 20 * 1024 ** 3,
      panelUsedTraffic: 5 * 1024 ** 3,
      panelExpire: Math.floor(Date.now() / 1000) + 5 * 86400,
    };

    const mockDb = createMockDb({ selectResults: [[configRow], [configRow]] });
    hoistedDb.getDb.mockReturnValue(mockDb.db);

    const cfgService = new ConfigService(panels as never, ts as never);
    expect(await cfgService.panelSupportsNextPlan('default')).toBe(true);

    const updated = await cfgService.activateNextPlan('cfg_next_1', 'default');
    expect(activateNextPlanRef).toHaveBeenCalledWith({
      username: 'cfg_next_1',
      remoteUserId: 77,
    });
    expect(updated.next_plans).toEqual([]);
  });

  it('4) BulkGiftService batches eligible active configs via runBulkUserAction (/api/users/actions)', async () => {
    const runBulkUserAction = vi.fn(async () => ({ affected: 2 }));
    const panelService = {
      runBulkUserAction,
      getUserById: vi.fn(),
      updateUserById: vi.fn(),
    };
    const panels = {
      getService: vi.fn(() => panelService),
      getEnabledPanelIds: vi.fn(() => ['p1']),
      resolveTarget: vi.fn(),
      listPanels: vi.fn(() => []),
    };

    const expireTs = Math.floor(Date.now() / 1000) + 864000;
    const mockDb = createMockDb({
      selectResults: [
        [
          {
            config: {
              id: 'uc_1',
              telegramId: 1001,
              panelId: 'p1',
              configUsername: 'u1',
              remoteUserId: 11,
              panelStatus: 'active',
              panelDataLimit: 10 * 1024 ** 3,
              panelExpire: expireTs,
            },
            isBanned: false,
          },
          {
            config: {
              id: 'uc_2',
              telegramId: 1002,
              panelId: 'p1',
              configUsername: 'u2',
              remoteUserId: 12,
              panelStatus: 'active',
              panelDataLimit: 20 * 1024 ** 3,
              panelExpire: expireTs,
            },
            isBanned: false,
          },
        ],
        [{ status: 'running' }], // live bulkGiftJobs cancel check
        [
          {
            config: {
              id: 'uc_1',
              telegramId: 1001,
              panelId: 'p1',
              configUsername: 'u1',
              remoteUserId: 11,
              panelStatus: 'active',
              panelDataLimit: 10 * 1024 ** 3,
              panelExpire: expireTs,
            },
            isBanned: false,
          },
          {
            config: {
              id: 'uc_2',
              telegramId: 1002,
              panelId: 'p1',
              configUsername: 'u2',
              remoteUserId: 12,
              panelStatus: 'active',
              panelDataLimit: 20 * 1024 ** 3,
              panelExpire: expireTs,
            },
            isBanned: false,
          },
        ], // lock-time re-read under config locks
      ],
      returningResults: [[{ configId: 'uc_1' }], [{ configId: 'uc_2' }]],
    });
    hoistedDb.getDb.mockReturnValue(mockDb.db);

    const svc = new BulkGiftService(panels as never);
    const items = [
      {
        id: 'bgi_1',
        jobId: 'bg_1',
        configId: 'uc_1',
        telegramId: 1001,
        panelId: 'p1',
        configUsername: 'u1',
        attempts: 1,
      },
      {
        id: 'bgi_2',
        jobId: 'bg_1',
        configId: 'uc_2',
        telegramId: 1002,
        panelId: 'p1',
        configUsername: 'u2',
        attempts: 1,
      },
    ];

    const job = {
      id: 'bg_1',
      actorTelegramId: 12345,
      giftGb: 5,
      giftDays: 0,
      serviceId: null,
      notifyUsers: false,
    } as never;

    const bulkRes = await svc.tryApplyBatchViaBulkAction(job, items as never);
    expect(bulkRes.handled).toHaveLength(2);
    expect(bulkRes.remaining).toHaveLength(0);
    expect(runBulkUserAction).toHaveBeenCalledTimes(1);
    expect(runBulkUserAction).toHaveBeenCalledWith(
      {
        action: 'add_data_limit',
        user_ids: [11, 12],
        data_limit_delta: 5 * 1024 ** 3,
      },
      undefined
    );
  });

  it('5) expiredConfigCleanup routes Stage-3 deletes strictly through locked deleteConfigCompletely (no unlocked bulk delete bypass)', async () => {
    const now = new Date('2026-06-01T12:00:00Z');
    const expiredTs = Math.floor(new Date('2026-04-01T00:00:00Z').getTime() / 1000);
    const runBulkUserAction = vi.fn(async () => ({ affected: 2 }));
    const deleteConfigCompletely = vi.fn(async () => true);

    const panelService = {
      getUsers: vi.fn(async () => ({
        users: [
          { id: 201, username: 'exp_a', status: 'expired', expire: expiredTs },
          { id: 202, username: 'exp_b', status: 'expired', expire: expiredTs },
        ],
        total: 2,
      })),
      getUser: vi.fn(),
      getUserById: vi.fn(),
      runBulkUserAction,
    };
    const candidates: ExpiredConfigCandidate[] = [
      {
        id: 'uc_exp_a',
        telegramId: 1001,
        panelId: 'p1',
        serviceId: 1,
        configUsername: 'exp_a',
        remoteUserId: 201,
        panelStatus: 'expired',
        panelExpire: expiredTs,
        cleanupHoldUntil: null,
        isBanned: true,
      },
      {
        id: 'uc_exp_b',
        telegramId: 1002,
        panelId: 'p1',
        serviceId: 1,
        configUsername: 'exp_b',
        remoteUserId: 202,
        panelStatus: 'expired',
        panelExpire: expiredTs,
        cleanupHoldUntil: null,
        isBanned: true,
      },
    ];
    const store = {
      listExpiredCandidates: vi.fn(async () => candidates),
      syncLocalConfigCache: vi.fn(async () => undefined),
      reserveWarning: vi.fn(async () => true),
      releaseWarning: vi.fn(async () => undefined),
      clearWarnings: vi.fn(async () => undefined),
      deactivateNotifications: vi.fn(async () => undefined),
      hasActiveIntents: vi.fn(async () => false),
      recordCleanupAudit: vi.fn(async () => undefined),
    };
    const ts = {
      getSetting: vi.fn((key: string, fb = '') => {
        if (key === 'expired_cleanup_enabled') return 'true';
        if (key === 'expired_cleanup_enabled_at') return '2026-01-01T00:00:00Z';
        return fb;
      }),
      getSettingBool: vi.fn((key: string, fb = false) =>
        key === 'expired_cleanup_enabled' ? true : fb
      ),
      getSettingNum: vi.fn((key: string, fb: number) => {
        if (key === 'expired_cleanup_grace_days') return 30;
        return fb;
      }),
      resolveLocale: vi.fn(() => 'fa' as const),
      get: vi.fn((k: string) => k),
    };

    const summary = await runExpiredConfigCleanupCycle(
      {
        panels: { getService: vi.fn(() => panelService as never) },
        configService: { deleteConfigCompletely } as never,
        translationService: ts as never,
        telegramApi: { sendMessage: vi.fn() } as never,
        store,
      },
      now
    );

    expect(summary.deleted).toBe(2);
    expect(runBulkUserAction).not.toHaveBeenCalled();
    expect(deleteConfigCompletely).toHaveBeenCalledWith(
      'exp_a',
      'p1',
      expect.objectContaining({
        checkActiveIntents: true,
        abortIfLocal: expect.any(Function),
        abortIfRemote: expect.any(Function),
      })
    );
    expect(deleteConfigCompletely).toHaveBeenCalledWith(
      'exp_b',
      'p1',
      expect.objectContaining({
        checkActiveIntents: true,
        abortIfLocal: expect.any(Function),
        abortIfRemote: expect.any(Function),
      })
    );
  });

  it('6) ConfigReconciliationService & syncSubscriptionStatuses prefer listServiceUsers (/api/v2/services/:id/users)', async () => {
    const listServiceUsers = vi.fn(async (serviceId: number) => ({
      users: [
        {
          id: 301,
          username: `svc_${serviceId}_user`,
          status: 'active',
          service_id: serviceId,
          used_traffic: 1024,
          data_limit: 10 * 1024 ** 3,
          expire: Math.floor(Date.now() / 1000) + 86400,
        },
      ],
      total: 1,
    }));
    const getUsers = vi.fn(async () => ({ users: [], total: 0 }));

    const panelService = { listServiceUsers, getUsers };
    const panelDef = {
      id: 'p1',
      name: 'Panel 1',
      enabled: true,
      services: [{ serviceId: 7, name: 'Main', enabled: true, isDefault: true }],
    };
    const panels = {
      getEnabledPanelIds: vi.fn(() => ['p1']),
      resolveTarget: vi.fn(),
      getPanel: vi.fn((id: string) => (id === 'p1' ? panelDef : undefined)),
      listPanels: vi.fn(() => [panelDef]),
      getService: vi.fn(() => panelService),
    };

    const mockDb = createMockDb({ selectResults: [[], []] });
    hoistedDb.getDb.mockReturnValue(mockDb.db);

    const recon = new ConfigReconciliationService(panels as never);
    const scanRes = await recon.scan();
    expect(scanRes.failedPanels).toEqual([]);
    expect(listServiceUsers).toHaveBeenCalledWith(7, expect.objectContaining({ offset: 0 }));
    expect(getUsers).not.toHaveBeenCalled();

    // Now test syncSubscriptionStatuses prefers listServiceUsers too
    listServiceUsers.mockClear();
    const syncDb = createMockDb({
      selectResults: [
        [
          {
            id: 'uc_sync_1',
            telegramId: 1001,
            panelId: 'p1',
            serviceId: 7,
            configUsername: 'svc_7_user',
            remoteUserId: 301,
            remoteCreatedAt: null,
            subUrl: null,
            panelStatus: 'active',
            panelDataLimit: 10 * 1024 ** 3,
            panelUsedTraffic: 0,
            panelExpire: Math.floor(Date.now() / 1000) + 86400,
          },
        ],
        [{ status: 'running' }], // live bulkGiftJobs cancel check
      ],
      returningResults: [[{ configId: 'uc_1' }], [{ configId: 'uc_2' }]],
    });
    hoistedDb.getDb.mockReturnValue(syncDb.db);
    await syncSubscriptionStatuses(panels as never);
    expect(listServiceUsers).toHaveBeenCalledWith(7, expect.objectContaining({ offset: 0 }));
  });

  it('7) ModulesTab Zone 2 retains deferred bot-only modules (zero Support/Tickets module, Bot Texts & Audit Explorer in Zone 1)', async () => {
    const modulesPath = path.resolve(
      process.cwd(),
      'webapp/src/features/admin/modules/ModulesTab.tsx'
    );
    const source = await fs.readFile(modulesPath, 'utf8');
    const zone2Start = source.indexOf('const comingSoonGroups');
    const zone2End = source.indexOf('const totalActiveTools');
    expect(zone2Start).toBeGreaterThan(-1);
    expect(zone2End).toBeGreaterThan(zone2Start);

    const zone2Block = source.slice(zone2Start, zone2End);
    for (const id of [
      "id: 'trial'",
      "id: 'wheel'",
      "id: 'general-settings'",
      "id: 'admins-support'",
    ]) {
      expect(zone2Block).toContain(id);
    }
    // Audit Explorer, Bot Texts Editor & unified Report Group/Backups must live in Zone 1, NEVER in Zone 2
    expect(zone2Block).not.toContain('audit-explorer');
    expect(zone2Block).not.toContain("id: 'bot-texts'");
    expect(zone2Block).not.toContain("id: 'backups'");
    expect(source.slice(0, zone2Start)).toContain("id: 'audit-explorer'");
    expect(source.slice(0, zone2Start)).toContain("id: 'bot-texts'");
    expect(source.slice(0, zone2Start)).toContain("id: 'report-group'");
    // No Support/Tickets module anywhere in ModulesTab
    expect(source).not.toMatch(/tickets|support-tickets|supportDesk/iu);
  });

  describe('8) Phase 2 WebApp Admin & User API Routes', () => {
    let app: FastifyInstance;
    const rateLimits = createResettableRateLimitStore();

    const listGlobalAuditLogs = vi.fn(async () => ({
      logs: [
        {
          id: 'aud_1',
          actorTelegramId: 12345,
          action: 'admin_config_transferred',
          entityType: 'user_config',
          entityId: 'uc_1',
          targetTelegramId: 55555,
          metadata: JSON.stringify({ configUsername: 'alice_1' }),
          createdAt: new Date('2026-05-01T10:00:00Z'),
          actorProfile: { telegramId: 12345, username: 'rootadmin', firstName: 'Root' },
          targetProfile: { telegramId: 55555, username: 'alice', firstName: 'Alice' },
        },
      ],
      total: 1,
      page: 1,
      totalPages: 1,
      availableActions: ['admin_config_transferred'],
      availableActors: [{ telegramId: 12345, username: 'rootadmin', firstName: 'Root' }],
    }));

    const ownedConfig = {
      id: 'uc_1',
      telegramId: 55555,
      panelId: 'default',
      serviceId: 1,
      configUsername: 'alice_1',
      userLabel: 'Phone',
      subUrl: 'https://sub.example/alice_1',
      panelStatus: 'active',
      panelDataLimit: 50 * 1024 ** 3,
      panelUsedTraffic: 10 * 1024 ** 3,
      panelExpire: Math.floor(Date.now() / 1000) + 15 * 86400,
      autoRenewEnabled: false,
      createdAt: new Date(),
    };

    const claimSubLink = vi.fn(async () => ({
      success: true,
      username: 'claimed_u1',
      panelId: 'default',
      messageKey: 'claim_success',
    }));
    const activateNextPlan = vi.fn(async () => ({
      status: 'active',
      data_limit: 100 * 1024 ** 3,
      used_traffic: 0,
      expire: Math.floor(Date.now() / 1000) + 30 * 86400,
      next_plans: [],
    }));
    const panelSupportsNextPlan = vi.fn(async () => true);
    const configTransfer = vi.fn(async () => ({
      configId: 'uc_1',
      configUsername: 'alice_1',
      panelId: 'default',
      fromTelegramId: 55555,
      toTelegramId: 66666,
    }));

    const base = createMockUserServices();
    Object.assign(base.mockUserService, {
      listGlobalAuditLogs,
      findTransferRecipient: vi.fn(async () => ({
        telegramId: 66666,
        username: 'bob',
        firstName: 'Bob',
        isBanned: false,
      })),
    });
    Object.assign(base.mockConfigService, {
      listConfigsForOwner: vi.fn(async () => [ownedConfig]),
      getOwnedConfigById: vi.fn(async (tid: number, id: string) =>
        tid === 55555 && id === 'uc_1' ? ownedConfig : undefined
      ),
      getConfigById: vi.fn(async (id: string) => (id === 'uc_1' ? ownedConfig : undefined)),
      getOwnedConfigByUsername: vi.fn(async (tid: number, u: string) =>
        tid === 55555 && u === 'alice_1' ? ownedConfig : undefined
      ),
      getRemoteConfigDetail: vi.fn(async () => ({
        id: 55,
        username: 'alice_1',
        status: 'active',
        online_at: new Date().toISOString(),
        is_online: true,
        ip_limit: 2,
        speed_limit_kbps: 20000,
        data_limit_reset_strategy: 'month',
        next_plans: [{ id: 1, data_limit: 50 * 1024 ** 3, duration: 30 * 86400 }],
      })),
      getRemoteConfigUsage: vi.fn(async () => ({
        usages: [{ node_id: 1, node_name: 'NL-1', used_traffic: 4_000_000 }],
      })),
      getRemoteConfigOnlineIps: vi.fn(async () => ({ ips: ['1.2.3.4'] })),
      claimSubLink,
      extractSubUrl: vi.fn((s: string) => s),
      activateNextPlan,
      panelSupportsNextPlan,
    });
    base.mockServices.configTransferService = {
      transfer: configTransfer,
    } as never;
    const pkg50 = {
      id: 'p_50g',
      name: '50GB Monthly',
      gbAmount: 50,
      durationDays: 30,
      price: 100000,
      enabled: true,
      ipLimit: 2,
      speedLimitKbps: 50000,
      dataLimitResetStrategy: 'month' as const,
    };
    Object.assign(base.mockPricingService, {
      getPackages: vi.fn(() => [pkg50]),
      getPackageById: vi.fn(() => pkg50),
    });
    Object.assign(base.mockPurchaseCheckoutService, {
      create: vi.fn(async (input: Record<string, unknown>) => ({
        id: 'co_nextplan1234',
        telegramId: input.telegramId,
        kind: input.kind,
        configId: input.configId ?? null,
        packageId: (input.pkg as { id: string }).id,
        packageName: (input.pkg as { name: string }).name,
        panelId: 'default',
        serviceId: 1,
        amount: (input.pkg as { price: number }).price,
        quotedAmount: input.quotedAmount,
        gbAmount: (input.pkg as { gbAmount: number }).gbAmount,
        durationDays: (input.pkg as { durationDays: number }).durationDays,
        useNextPlan: Boolean(input.useNextPlan),
        promoCode: null,
        requestedUsername: null,
        expiresAt: new Date(Date.now() + 900_000),
      })),
      claim: vi.fn(async () => ({
        id: 'co_nextplan1234',
        telegramId: 55555,
        kind: 'renew_config',
        configId: 'uc_1',
        packageId: 'p_50g',
        packageName: '50GB Monthly',
        panelId: 'default',
        serviceId: 1,
        amount: 100000,
        quotedAmount: 100000,
        gbAmount: 50,
        durationDays: 30,
        useNextPlan: true,
        promoCode: null,
        requestedUsername: null,
        expiresAt: new Date(Date.now() + 900_000),
      })),
      complete: vi.fn(async () => undefined),
      fail: vi.fn(async () => undefined),
    });
    Object.assign(base.mockWalletService, {
      executePurchaseSaga: vi.fn(async () => ({
        configUsername: 'alice_1',
        subUrl: 'https://sub.example/alice_1',
        queuedAsNextPlan: true,
        nextPlansCount: 1,
      })),
      getAvailableBalance: vi.fn(async () => 400000),
    });

    beforeAll(async () => {
      app = withWebAppClientHeaders(
        await createWebAppServer(createTestConfig(), base.mockServices, {
          serveStatic: false,
          rateLimitStore: rateLimits.Store,
        })
      );
    });

    afterAll(async () => {
      if (app) await app.close();
    });

    beforeEach(() => {
      vi.clearAllMocks();
      rateLimits.reset();
      base.mockUserService.findProfile.mockResolvedValue({
        telegramId: 55555,
        username: 'alice',
        firstName: 'Alice',
        balance: 500000,
        reservedBalance: 0,
        locale: 'fa',
      });
    });

    async function authSessionCookie(userId: number): Promise<string> {
      const initData = createSignedInitData({ userId, botToken: TEST_BOT_TOKEN });
      const res = await app.inject({
        method: 'POST',
        url: '/api/auth/telegram-validate',
        payload: { initData },
      });
      expect(res.statusCode).toBe(200);
      const sessionCookie = res.cookies.find((c) => c.name === 'session');
      expect(sessionCookie?.value).toBeTruthy();
      return sessionCookie!.value;
    }

    it('serves GET /api/admin/audit-logs, admin dossier usage, transfer, and activate-next-plan', async () => {
      const adminSession = await authSessionCookie(12345);

      const auditRes = await app.inject({
        method: 'GET',
        url: '/api/admin/audit-logs?action=admin_config_transferred&category=services&search=alice&page=1',
        cookies: { session: adminSession },
      });
      expect(auditRes.statusCode).toBe(200);
      const auditJson = auditRes.json();
      expect(auditJson.logs).toHaveLength(1);
      expect(auditJson.items).toHaveLength(1);
      expect(auditJson.limit).toBeGreaterThan(0);
      expect(listGlobalAuditLogs).toHaveBeenCalledWith(
        expect.objectContaining({
          action: 'admin_config_transferred',
          category: 'services',
          search: 'alice',
          page: 1,
        })
      );

      const usageRes = await app.inject({
        method: 'GET',
        url: '/api/admin/users/55555/configs/alice_1/usage?panelId=default',
        cookies: { session: adminSession },
      });
      expect(usageRes.statusCode).toBe(200);
      expect(usageRes.json()).toMatchObject({
        configUsername: 'alice_1',
        isOnline: true,
        onlineIps: ['1.2.3.4'],
        nodes: [{ nodeId: 1, nodeName: 'NL-1', usedTraffic: 4_000_000 }],
      });

      const transferRes = await app.inject({
        method: 'POST',
        url: '/api/admin/users/55555/configs/alice_1/transfer',
        cookies: { session: adminSession },
        payload: { toTelegramId: 66666, panelId: 'default' },
      });
      expect(transferRes.statusCode).toBe(200);
      expect(transferRes.json()).toMatchObject({
        success: true,
        fromTelegramId: 55555,
        toTelegramId: 66666,
      });
      expect(configTransfer).toHaveBeenCalledWith(
        expect.objectContaining({
          configId: 'uc_1',
          fromTelegramId: 55555,
          toTelegramId: 66666,
          actorTelegramId: 12345,
        })
      );

      const actRes = await app.inject({
        method: 'POST',
        url: '/api/admin/users/55555/configs/alice_1/activate-next-plan',
        cookies: { session: adminSession },
        payload: { panelId: 'default' },
      });
      expect(actRes.statusCode).toBe(200);
      expect(actRes.json().success).toBe(true);
      expect(activateNextPlan).toHaveBeenCalledWith('alice_1', 'default', { actor: 'admin' });
    });

    it('serves User Portal claim, renewal-options canUseNextPlan, next_plans checkout/confirm, and activate-next-plan', async () => {
      const userSession = await authSessionCookie(55555);

      const claimRes = await app.inject({
        method: 'POST',
        url: '/api/user/configs/claim',
        cookies: { session: userSession },
        payload: { subUrl: 'https://sub.example/claimed_u1' },
      });
      expect(claimRes.statusCode).toBe(200);
      expect(claimRes.json()).toMatchObject({ success: true, username: 'claimed_u1' });

      const renewOptRes = await app.inject({
        method: 'GET',
        url: '/api/user/configs/uc_1/renewal-options',
        cookies: { session: userSession },
      });
      expect(renewOptRes.statusCode).toBe(200);
      expect(renewOptRes.json().canUseNextPlan).toBe(true);
      expect(renewOptRes.json().packages[0]).toMatchObject({
        ipLimit: 2,
        speedLimitKbps: 50000,
        dataLimitResetStrategy: 'month',
      });

      const checkoutRes = await app.inject({
        method: 'POST',
        url: '/api/user/checkout',
        cookies: { session: userSession },
        payload: {
          kind: 'renew_config',
          configId: 'uc_1',
          packageId: 'p_50g',
          useNextPlan: true,
        },
      });
      expect(checkoutRes.statusCode).toBe(201);
      expect(checkoutRes.json().useNextPlan).toBe(true);

      const confirmRes = await app.inject({
        method: 'POST',
        url: '/api/user/checkout/co_nextplan1234/confirm',
        cookies: { session: userSession },
      });
      expect(confirmRes.statusCode).toBe(200);
      expect(confirmRes.json()).toMatchObject({
        success: true,
        queuedAsNextPlan: true,
        nextPlansCount: 1,
      });
      expect(base.mockServices.walletService.executePurchaseSaga).toHaveBeenCalledWith(
        expect.objectContaining({
          type: 'renew_config',
          useNextPlan: true,
          ipLimit: 2,
          speedLimitKbps: 50000,
          dataLimitResetStrategy: 'month',
        })
      );

      const userActivateRes = await app.inject({
        method: 'POST',
        url: '/api/user/configs/uc_1/activate-next-plan',
        cookies: { session: userSession },
      });
      expect(userActivateRes.statusCode).toBe(200);
      expect(userActivateRes.json().success).toBe(true);
    });
  });
});
