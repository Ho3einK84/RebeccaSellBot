import { beforeEach, describe, expect, it, vi } from 'vitest';
import {
  ConfigService,
  ConfigSuspendedByAdminError,
  getDateTokens,
  previewConfigName,
  previewCustomNamingTemplate,
} from '../../src/domain/services/ConfigService.js';
import {
  ConfigLeaseLostError,
  configLockKey,
  withConfigLock,
} from '../../src/domain/services/ConfigLock.js';
import { ConfigTransferService } from '../../src/domain/services/ConfigTransferService.js';
import { getDb, getPool } from '../../src/infra/db.js';
import type {
  RebeccaService,
  RebeccaUserDetail,
} from '../../src/domain/services/RebeccaService.js';
import { RebeccaApiError } from '../../src/domain/services/RebeccaService.js';
import type { RebeccaPanelRegistry } from '../../src/domain/services/RebeccaPanelRegistry.js';
import type { TranslationService } from '../../src/domain/services/TranslationService.js';
import { createMockDb } from './_helpers/mockDb.js';

vi.mock('../../src/infra/db.js', () => ({
  getDb: vi.fn(),
  getPool: vi.fn(),
}));

vi.mock('../../src/infra/logger.js', () => ({
  logger: { error: vi.fn(), info: vi.fn(), warn: vi.fn(), debug: vi.fn() },
}));

const OPAQUE_SUB_URL = 'https://sub.example/sub/aBcdEfGhIjKlMnOpQ';
const CREDENTIAL_SUB_URL = 'https://sub.example/sub/alice/0123456789abcdef0123456789abcdef';

function remoteUser(
  username: string,
  subscriptionUrl: string,
  overrides: Partial<RebeccaUserDetail> = {}
): RebeccaUserDetail {
  return {
    username,
    status: 'active',
    used_traffic: 0,
    lifetime_used_traffic: 0,
    data_limit: 1024,
    expire: null,
    created_at: '2026-01-01T00:00:00Z',
    subscription_url: subscriptionUrl,
    subscription_urls: {},
    links: [],
    proxies: {},
    inbounds: {},
    note: null,
    telegram_id: null,
    sub_updated_at: null,
    online_at: null,
    ip_limit: 0,
    service_id: 1,
    service_name: 'default',
    admin_username: 'admin',
    ...overrides,
  };
}

function mockUnlockedPool() {
  const query = vi.fn(async (sqlText: string, params?: unknown[]) => {
    if (sqlText.includes('INSERT INTO "config_mutation_leases"')) {
      return { rows: [{ owner_id: params?.[1] ?? 'owner' }], rowCount: 1 };
    }
    if (sqlText.includes('DELETE FROM "config_mutation_leases"')) {
      return { rows: [], rowCount: 1 };
    }
    return { rows: [], rowCount: 1 };
  });
  const connect = vi.fn();
  vi.mocked(getPool).mockReturnValue({ query, connect } as never);
  return { query, connect };
}

describe('ConfigService, ConfigLock & ConfigTransferService', () => {
  const getDbMock = vi.mocked(getDb);
  const getPoolMock = vi.mocked(getPool);

  let rebeccaService: {
    getUsers: ReturnType<typeof vi.fn>;
    getUser: ReturnType<typeof vi.fn>;
    enableUser: ReturnType<typeof vi.fn>;
    disableUser: ReturnType<typeof vi.fn>;
    revokeSubscription: ReturnType<typeof vi.fn>;
    resetUserTraffic: ReturnType<typeof vi.fn>;
    deleteUser: ReturnType<typeof vi.fn>;
    getHighestCounters: ReturnType<typeof vi.fn>;
  };
  let service: ConfigService;

  beforeEach(() => {
    vi.clearAllMocks();
    mockUnlockedPool();
    rebeccaService = {
      getUsers: vi.fn(),
      getUser: vi.fn(),
      enableUser: vi.fn(),
      disableUser: vi.fn(),
      revokeSubscription: vi.fn(),
      resetUserTraffic: vi.fn(),
      deleteUser: vi.fn(),
      getHighestCounters: vi.fn(),
    };
    service = new ConfigService(
      rebeccaService as unknown as RebeccaService,
      {} as TranslationService
    );
  });

  describe('ConfigLock row-based lease locking (zero held pool connections)', () => {
    it('computes case-insensitive BigInt keys differentiated by panel and username', () => {
      expect(typeof configLockKey('panel_1', 'user_alpha')).toBe('bigint');
      expect(configLockKey('panel_1', 'alice_vpn')).toBe(configLockKey('panel_1', 'ALICE_VPN'));
      expect(configLockKey('panel_a', 'user_1')).not.toBe(configLockKey('panel_b', 'user_1'));
      expect(configLockKey('panel_a', 'user_1')).not.toBe(configLockKey('panel_a', 'user_2'));
    });

    it('acquires/releases leases via pool.query without holding pool.connect(), rejects contention with CONFIG_MUTATION_BUSY, and survives release errors (C4 regression)', async () => {
      const okPool = mockUnlockedPool();
      await expect(withConfigLock('panel_1', 'alice', async () => 42)).resolves.toBe(42);
      // Zero dedicated connections checked out from main pg.Pool (prevents self-deadlock!)
      expect(okPool.connect).not.toHaveBeenCalled();
      expect(okPool.query).toHaveBeenCalledWith(
        expect.stringContaining('INSERT INTO "config_mutation_leases"'),
        expect.any(Array)
      );
      expect(okPool.query).toHaveBeenCalledWith(
        expect.stringContaining('DELETE FROM "config_mutation_leases"'),
        expect.any(Array)
      );

      await expect(
        withConfigLock('panel_1', 'alice', async () => {
          throw new Error('OPERATION_FAILED');
        })
      ).rejects.toThrow('OPERATION_FAILED');
      expect(okPool.query).toHaveBeenLastCalledWith(
        expect.stringContaining('DELETE FROM "config_mutation_leases"'),
        expect.any(Array)
      );

      // Active lease held by another worker -> 0 rows returned -> CONFIG_MUTATION_BUSY
      const busyQuery = vi.fn().mockResolvedValue({ rows: [], rowCount: 0 });
      getPoolMock.mockReturnValue({ query: busyQuery, connect: vi.fn() } as never);
      await expect(withConfigLock('panel_1', 'alice', async () => 'nope')).rejects.toThrow(
        'CONFIG_MUTATION_BUSY'
      );

      // Release DB error does not mask successful fn() result (lease expires automatically)
      const brokenUnlockQuery = vi.fn(async (q: string, params?: unknown[]) => {
        if (q.includes('INSERT INTO "config_mutation_leases"')) {
          return { rows: [{ owner_id: params?.[1] }], rowCount: 1 };
        }
        throw new Error('DB_DISCONNECTED');
      });
      getPoolMock.mockReturnValue({ query: brokenUnlockQuery, connect: vi.fn() } as never);
      await expect(withConfigLock('panel_1', 'alice', async () => 'ok')).resolves.toBe('ok');
    });

    it('fences lease loss when heartbeat UPDATE RETURNING updates 0 rows and aborts via signal + assertLeaseHeld()', async () => {
      vi.useFakeTimers();
      try {
        let heartbeatCalls = 0;
        const query = vi.fn(async (sqlText: string, params?: unknown[]) => {
          if (sqlText.includes('INSERT INTO "config_mutation_leases"')) {
            return { rows: [{ owner_id: params?.[1] ?? 'owner' }], rowCount: 1 };
          }
          if (sqlText.includes('UPDATE "config_mutation_leases"')) {
            heartbeatCalls += 1;
            // First heartbeat succeeds, second heartbeat sees 0 updated rows (lease reclaimed/expired)
            return heartbeatCalls === 1
              ? { rows: [{ owner_id: params?.[1] ?? 'owner' }], rowCount: 1 }
              : { rows: [], rowCount: 0 };
          }
          return { rows: [], rowCount: 1 };
        });
        getPoolMock.mockReturnValue({ query, connect: vi.fn() } as never);

        let abortedReason: unknown;
        let destructiveCalled = false;

        const runPromise = withConfigLock(
          'panel_1',
          'alice',
          async (lease) => {
            expect(lease.isHeld()).toBe(true);
            expect(() => lease.assertLeaseHeld()).not.toThrow();
            lease.signal.addEventListener('abort', () => {
              abortedReason = lease.signal.reason;
            });

            // Advance through 1st healthy heartbeat (2s)
            await vi.advanceTimersByTimeAsync(2_000);
            expect(lease.isHeld()).toBe(true);

            // Advance through 2nd heartbeat (4s) -> 0 rows updated -> lease lost!
            await vi.advanceTimersByTimeAsync(2_000);
            expect(lease.signal.aborted).toBe(true);
            expect(lease.isHeld()).toBe(false);

            // Fence MUST throw ConfigLeaseLostError before destructive remote mutation
            lease.assertLeaseHeld();
            destructiveCalled = true;
          },
          { leaseMs: 6_000, heartbeatMs: 2_000 }
        );

        await expect(runPromise).rejects.toBeInstanceOf(ConfigLeaseLostError);
        expect(abortedReason).toBeInstanceOf(ConfigLeaseLostError);
        expect(destructiveCalled).toBe(false);
        expect(query).toHaveBeenCalledWith(
          expect.stringContaining('RETURNING "owner_id"'),
          expect.any(Array)
        );
      } finally {
        vi.useRealTimers();
      }
    });
  });

  describe('Subscription claims & cooldown hygiene', () => {
    it('extracts Rebecca-shaped URLs and claims opaque/credential links without consuming cooldown on invalid links', async () => {
      expect(service.extractSubUrl(`لینک من (${CREDENTIAL_SUB_URL}).`)).toBe(CREDENTIAL_SUB_URL);
      expect(service.extractSubUrl('https://example.com/sub/too-short')).toBeNull();
      expect(service.extractSubUrl('http://sub.example/sub/aBcdEfGhIjKlMnOpQ')).toBeNull();

      // Regression: malformed/invalid URL must fail before consuming user cooldown!
      const cooldownFreeDb = createMockDb({
        selectResults: [[], [], []],
        returningResults: [[{ telegramId: 41 }]],
      });
      getDbMock.mockReturnValue(cooldownFreeDb.db as never);
      await expect(service.claimSubLink(41, 'not a subscription link')).resolves.toEqual({
        success: false,
        messageKey: 'claim_failed',
      });

      // Immediately submitting valid credential link succeeds without hitting claim_rate_limited
      rebeccaService.getUser.mockResolvedValue(remoteUser('alice', CREDENTIAL_SUB_URL));
      await expect(service.claimSubLink(41, CREDENTIAL_SUB_URL)).resolves.toMatchObject({
        success: true,
        username: 'alice',
      });
      expect(rebeccaService.getUsers).not.toHaveBeenCalled();

      // Different user claims opaque link via targeted search, then hits cooldown on repeat tap
      const opaqueDb = createMockDb({
        selectResults: [[], []],
        returningResults: [[{ telegramId: 42 }]],
      });
      getDbMock.mockReturnValue(opaqueDb.db as never);
      rebeccaService.getUsers.mockResolvedValue({
        users: [{ username: 'bob' }],
        total: 1,
        status_breakdown: {},
      });
      rebeccaService.getUser.mockResolvedValue(
        remoteUser('bob', 'https://sub.example/sub/primaryCred0123456789', {
          subscription_urls: { key: OPAQUE_SUB_URL },
        })
      );
      await expect(service.claimSubLink(42, OPAQUE_SUB_URL)).resolves.toEqual({
        success: true,
        messageKey: 'claimed_success',
        username: 'bob',
        panelId: 'legacy',
      });
      expect(rebeccaService.getUsers).toHaveBeenCalledWith(0, 10, OPAQUE_SUB_URL, undefined, true);
      expect(opaqueDb.state.insertCalls[0]?.values).toMatchObject({
        telegramId: 42,
        configUsername: 'bob',
        panelStatus: 'active',
        panelDataLimit: 1024,
      });
      expect(opaqueDb.state.updateCalls.some((c) => 'activeSubscriptionCount' in c.set)).toBe(true);

      await expect(service.claimSubLink(42, OPAQUE_SUB_URL)).resolves.toEqual({
        success: false,
        messageKey: 'claim_rate_limited',
      });
    });

    it('fails closed when candidate lacks canonical link or is already claimed', async () => {
      getDbMock.mockReturnValue(createMockDb({ selectResults: [[]] }).db as never);
      rebeccaService.getUsers.mockResolvedValue({
        users: [{ username: 'alice' }],
        total: 1,
        status_breakdown: {},
      });
      rebeccaService.getUser.mockResolvedValue(
        remoteUser('alice', 'https://sub.example/sub/differentCredential012345')
      );
      const mismatchDb = createMockDb({ selectResults: [[]] });
      getDbMock.mockReturnValue(mismatchDb.db as never);
      await expect(service.claimSubLink(43, OPAQUE_SUB_URL)).resolves.toEqual({
        success: false,
        messageKey: 'claim_failed',
      });
      expect(mismatchDb.state.insertCalls).toHaveLength(0);

      const claimedDb = createMockDb({ selectResults: [[], [{ telegramId: 99 }]] });
      getDbMock.mockReturnValue(claimedDb.db as never);
      rebeccaService.getUser.mockResolvedValue(remoteUser('alice', OPAQUE_SUB_URL));
      await expect(service.claimSubLink(44, OPAQUE_SUB_URL)).resolves.toEqual({
        success: false,
        messageKey: 'claim_already_claimed',
      });
      expect(claimedDb.state.insertCalls).toHaveLength(0);
    });
  });

  describe('Lifecycle mutations, incarnation guards & concurrency', () => {
    const localConfig = {
      id: 'uc_1',
      telegramId: 1001,
      panelId: 'panel_a',
      configUsername: 'alice',
      remoteCreatedAt: 'created:2026-01-01T00:00:00Z',
      subUrl: 'https://sub.example/sub/old',
      panelStatus: 'limited',
    };

    function createPanelService() {
      const panels = {
        getService: vi.fn(() => rebeccaService as unknown as RebeccaService),
        resolveTarget: vi.fn().mockResolvedValue({ panelId: 'panel_a', serviceId: 1 }),
        getEnabledPanelIds: vi.fn(() => ['panel_a']),
      } as unknown as RebeccaPanelRegistry;
      return new ConfigService(panels, {} as TranslationService);
    }

    it('reads remote details, toggles config, resets local traffic/limited status, and manages auto-renew', async () => {
      const remote = remoteUser('alice', OPAQUE_SUB_URL, { status: 'disabled' });
      rebeccaService.getUser.mockResolvedValue(remote);
      await expect(
        service.getRemoteConfigDetail({ panelId: 'legacy', configUsername: 'alice' })
      ).resolves.toBe(remote);

      const toggleDb = createMockDb({
        selectResults: [
          [{ ...localConfig, panelId: 'legacy' }],
          [{ ...localConfig, panelId: 'legacy' }],
        ],
        returningResults: [[{ id: 'uc_1' }]],
      });
      getDbMock.mockReturnValue(toggleDb.db as never);
      rebeccaService.enableUser.mockResolvedValue(remoteUser('alice', OPAQUE_SUB_URL));
      await expect(service.toggleConfig('alice')).resolves.toBe('enabled');
      expect(rebeccaService.enableUser).toHaveBeenCalledWith('alice');
      expect(toggleDb.state.updateCalls.some((c) => c.set.panelStatus === 'active')).toBe(true);

      // Regression: resetUsage updates local panelUsedTraffic to 0 and promotes 'limited' -> 'active'
      const resetDb = createMockDb({ selectResults: [[localConfig], [localConfig]] });
      getDbMock.mockReturnValue(resetDb.db as never);
      rebeccaService.getUser.mockResolvedValue(
        remoteUser('alice', OPAQUE_SUB_URL, { status: 'limited', used_traffic: 9_999 })
      );
      rebeccaService.resetUserTraffic.mockResolvedValue(undefined);
      await createPanelService().resetUsage('alice', 'panel_a');
      expect(rebeccaService.resetUserTraffic).toHaveBeenCalledWith('alice');
      expect(
        resetDb.state.updateCalls.some(
          (c) => c.set.panelUsedTraffic === 0 && c.set.panelStatus === 'active'
        )
      ).toBe(true);
      expect(resetDb.state.updateCalls.some((c) => 'activeSubscriptionCount' in c.set)).toBe(true);

      // Auto-renew enable & disable (preserving packageId)
      const autoDb = createMockDb({
        selectResults: [[localConfig], [localConfig]],
        returningResults: [
          [{ autoRenewEnabled: true, autoRenewPackageId: 'pkg_30gb_30d' }],
          [{ autoRenewEnabled: false, autoRenewPackageId: 'pkg_30gb_30d' }],
        ],
      });
      getDbMock.mockReturnValue(autoDb.db as never);
      await expect(service.setAutoRenew(1001, 'uc_1', true, 'pkg_30gb_30d')).resolves.toEqual({
        autoRenewEnabled: true,
        autoRenewPackageId: 'pkg_30gb_30d',
      });
      await expect(service.setAutoRenew(1001, 'uc_1', false)).resolves.toEqual({
        autoRenewEnabled: false,
        autoRenewPackageId: 'pkg_30gb_30d',
      });
      expect(autoDb.state.updateCalls[1]?.set).toEqual({ autoRenewEnabled: false });
    });

    it('enforces incarnation verification, legacy backfill, stale mark, and concurrent lock contention', async () => {
      const panelSvc = createPanelService();

      // Revoke incarnation mismatch marks local row stale & avoids remote call
      const staleDb = createMockDb({ selectResults: [[localConfig], [localConfig]] });
      getDbMock.mockReturnValue(staleDb.db as never);
      rebeccaService.getUser.mockResolvedValue(
        remoteUser('alice', OPAQUE_SUB_URL, { created_at: '2026-02-01T00:00:00Z' })
      );
      await expect(panelSvc.revokeSubscription('alice', 'panel_a')).rejects.toThrow(
        'CONFIG_INCARNATION_MISMATCH'
      );
      expect(rebeccaService.revokeSubscription).not.toHaveBeenCalled();
      expect(staleDb.state.updateCalls.some((c) => c.set.panelStatus === 'deleted')).toBe(true);

      // Legacy NULL fingerprint fails closed if unverified, or backfills when subUrl matches
      const legacyUnverifiedRow = {
        ...localConfig,
        remoteCreatedAt: null,
        subUrl: 'https://old/sub',
      };
      const legacyUnverifiedDb = createMockDb({
        selectResults: [[legacyUnverifiedRow], [legacyUnverifiedRow], []],
      });
      getDbMock.mockReturnValue(legacyUnverifiedDb.db as never);
      rebeccaService.getUser.mockResolvedValue(
        remoteUser('alice', 'https://new/sub', { created_at: '2026-02-01T00:00:00Z' })
      );
      await expect(panelSvc.resetUsage('alice', 'panel_a')).rejects.toThrow(
        'CONFIG_INCARNATION_UNVERIFIED'
      );
      expect(rebeccaService.resetUserTraffic).not.toHaveBeenCalled();

      const legacyMatch = {
        ...localConfig,
        remoteCreatedAt: null,
        subUrl: 'https://sub.example/sub/same-secret',
      };
      const backfillDb = createMockDb({
        selectResults: [[legacyMatch], [legacyMatch]],
        returningResults: [[{ remoteCreatedAt: 'created:2026-01-01T00:00:00Z' }]],
      });
      getDbMock.mockReturnValue(backfillDb.db as never);
      rebeccaService.getUser.mockResolvedValue(remoteUser('alice', legacyMatch.subUrl));
      rebeccaService.resetUserTraffic.mockResolvedValue(undefined);
      await expect(panelSvc.resetUsage('alice', 'panel_a')).resolves.toBeUndefined();
      expect(legacyMatch.remoteCreatedAt).toBe('created:2026-01-01T00:00:00Z');

      // Concurrent row lease across two revokeSubscription calls
      let heldOwner: string | null = null;
      getPoolMock.mockReturnValue({
        query: vi.fn(async (sqlText: string, params?: unknown[]) => {
          if (sqlText.includes('INSERT INTO "config_mutation_leases"')) {
            if (heldOwner) return { rows: [], rowCount: 0 };
            heldOwner = String(params?.[1] ?? 'owner');
            return { rows: [{ owner_id: heldOwner }], rowCount: 1 };
          }
          if (sqlText.includes('DELETE FROM "config_mutation_leases"')) {
            if (heldOwner === params?.[1]) heldOwner = null;
            return { rows: [], rowCount: 1 };
          }
          return { rows: [], rowCount: 1 };
        }),
      } as never);
      const concDb = createMockDb({
        selectResults: [[localConfig], [localConfig], [localConfig]],
        returningResults: [[{ id: 'uc_1' }]],
      });
      getDbMock.mockReturnValue(concDb.db as never);
      rebeccaService.getUser.mockResolvedValue(remoteUser('alice', OPAQUE_SUB_URL));
      let finishRevoke!: (v: RebeccaUserDetail) => void;
      rebeccaService.revokeSubscription.mockImplementationOnce(
        () =>
          new Promise<RebeccaUserDetail>((resolve) => {
            finishRevoke = resolve;
          })
      );
      const first = panelSvc.revokeSubscription('alice', 'panel_a');
      await vi.waitFor(() => expect(rebeccaService.revokeSubscription).toHaveBeenCalledTimes(1));
      await expect(panelSvc.revokeSubscription('alice', 'panel_a')).rejects.toThrow(
        'CONFIG_MUTATION_BUSY'
      );
      finishRevoke(remoteUser('alice', 'https://sub.example/sub/rotated'));
      await expect(first).resolves.toBe('https://sub.example/sub/rotated');

      // Complete deletion, 404 convergence, recreated-user preservation, and lock busy rejection
      mockUnlockedPool();
      const delDb = createMockDb({
        selectResults: [[{ ...localConfig, panelId: 'legacy' }]],
        returningResults: [[{ configUsername: 'alice', telegramId: 1001 }]],
      });
      getDbMock.mockReturnValue(delDb.db as never);
      rebeccaService.deleteUser.mockResolvedValueOnce({ username: 'alice', status: 'deleted' });
      await expect(service.deleteConfigCompletely('alice')).resolves.toBe(true);
      expect(rebeccaService.deleteUser).toHaveBeenCalledWith('alice');

      const del404Db = createMockDb({
        selectResults: [[{ ...localConfig, panelId: 'legacy' }]],
        returningResults: [[{ configUsername: 'alice', telegramId: 1001 }]],
      });
      getDbMock.mockReturnValue(del404Db.db as never);
      rebeccaService.deleteUser.mockRejectedValueOnce(
        new RebeccaApiError(404, 'DELETE /api/user/alice', '{}')
      );
      await expect(service.deleteConfigCompletely('alice')).resolves.toBe(true);

      const delRecreateDb = createMockDb({
        selectResults: [[{ ...localConfig, panelId: 'legacy' }]],
        returningResults: [[{ configUsername: 'alice', telegramId: 1001 }]],
      });
      getDbMock.mockReturnValue(delRecreateDb.db as never);
      rebeccaService.deleteUser.mockClear();
      rebeccaService.getUser.mockResolvedValueOnce(
        remoteUser('alice', OPAQUE_SUB_URL, { created_at: '2026-02-01T00:00:00Z' })
      );
      await expect(service.deleteConfigCompletely('alice')).resolves.toBe(true);
      expect(rebeccaService.deleteUser).not.toHaveBeenCalled();
      expect(delRecreateDb.state.deleteCalls).toHaveLength(2);
      expect(delRecreateDb.state.updateCalls.some((c) => c.set.conditionActive === false)).toBe(
        true
      );
    });

    it('enforces ConfigSuspendedByAdminError for admin/void_receipt disables and negative effective balance, while allowing admin or authorized user enables', async () => {
      const panelSvc = createPanelService();

      // 1. Admin / void_receipt disable persists disabledReason in user_configs
      const voidDisableDb = createMockDb({
        selectResults: [[localConfig], [localConfig]],
        returningResults: [[{ id: 'uc_1' }]],
      });
      getDbMock.mockReturnValue(voidDisableDb.db as never);
      rebeccaService.getUser.mockResolvedValue(remoteUser('alice', OPAQUE_SUB_URL));
      rebeccaService.disableUser.mockResolvedValue(
        remoteUser('alice', OPAQUE_SUB_URL, { status: 'disabled' })
      );
      await panelSvc.disableConfig('alice', 'panel_a', { actor: 'void_receipt' });
      expect(
        voidDisableDb.state.updateCalls.some(
          (c) => c.set.panelStatus === 'disabled' && c.set.disabledReason === 'void_receipt'
        )
      ).toBe(true);

      // 2. User cannot re-enable a config disabled by admin or void_receipt
      for (const reason of ['admin', 'void_receipt'] as const) {
        rebeccaService.enableUser.mockClear();
        const suspended = { ...localConfig, panelStatus: 'disabled', disabledReason: reason };
        const blockedDb = createMockDb({ selectResults: [[suspended], [suspended]] });
        getDbMock.mockReturnValue(blockedDb.db as never);
        const err = await panelSvc
          .enableConfig('alice', 'panel_a', { actor: 'user' })
          .catch((e: unknown) => e);
        expect(err).toBeInstanceOf(ConfigSuspendedByAdminError);
        expect((err as ConfigSuspendedByAdminError).reason).toBe(reason);
        expect(rebeccaService.enableUser).not.toHaveBeenCalled();
      }

      // 3. User cannot downgrade an admin-disabled config to disabledReason='user'
      rebeccaService.disableUser.mockClear();
      const adminDisabled = { ...localConfig, panelStatus: 'disabled', disabledReason: 'admin' };
      const downgradeDb = createMockDb({ selectResults: [[adminDisabled], [adminDisabled]] });
      getDbMock.mockReturnValue(downgradeDb.db as never);
      rebeccaService.getUser.mockResolvedValue(
        remoteUser('alice', OPAQUE_SUB_URL, { status: 'disabled' })
      );
      await expect(
        panelSvc.disableConfig('alice', 'panel_a', { actor: 'user' })
      ).rejects.toBeInstanceOf(ConfigSuspendedByAdminError);
      expect(rebeccaService.disableUser).not.toHaveBeenCalled();

      // 4. User cannot enable even a user-disabled config when effective balance (balance + creditLimit) < 0
      rebeccaService.enableUser.mockClear();
      const userDisabled = { ...localConfig, panelStatus: 'disabled', disabledReason: 'user' };
      const negBalDb = createMockDb({
        selectResults: [
          [userDisabled],
          [userDisabled],
          [{ balance: -80_000, groupId: 'grp_vip', groupExpiresAt: null }],
          [{ id: 'grp_vip', name: 'VIP', isDefault: false, creditLimit: 50_000 }],
        ],
      });
      getDbMock.mockReturnValue(negBalDb.db as never);
      const negErr = await panelSvc
        .enableConfig('alice', 'panel_a', { actor: 'user' })
        .catch((e: unknown) => e);
      expect(negErr).toBeInstanceOf(ConfigSuspendedByAdminError);
      expect((negErr as ConfigSuspendedByAdminError).reason).toBe('negative_balance');
      expect(rebeccaService.enableUser).not.toHaveBeenCalled();

      // 5. User CAN enable user-disabled config when VIP creditLimit covers negative balance (-30k + 50k >= 0), clearing disabledReason
      const okVipDb = createMockDb({
        selectResults: [
          [userDisabled],
          [userDisabled],
          [{ balance: -30_000, groupId: 'grp_vip', groupExpiresAt: null }],
          [{ id: 'grp_vip', name: 'VIP', isDefault: false, creditLimit: 50_000 }],
        ],
        returningResults: [[{ id: 'uc_1' }]],
      });
      getDbMock.mockReturnValue(okVipDb.db as never);
      rebeccaService.getUser.mockResolvedValue(
        remoteUser('alice', OPAQUE_SUB_URL, { status: 'disabled' })
      );
      rebeccaService.enableUser.mockResolvedValue(
        remoteUser('alice', OPAQUE_SUB_URL, { status: 'active' })
      );
      await expect(panelSvc.toggleConfig('alice', 'panel_a', { actor: 'user' })).resolves.toBe(
        'enabled'
      );
      expect(
        okVipDb.state.updateCalls.some(
          (c) => c.set.panelStatus === 'active' && c.set.disabledReason === null
        )
      ).toBe(true);

      // 6. Admin CAN re-enable a void_receipt suspended config and clears disabledReason
      const adminEnableDb = createMockDb({
        selectResults: [[adminDisabled], [adminDisabled]],
        returningResults: [[{ id: 'uc_1' }]],
      });
      getDbMock.mockReturnValue(adminEnableDb.db as never);
      await panelSvc.enableConfig('alice', 'panel_a', { actor: 'admin' });
      expect(
        adminEnableDb.state.updateCalls.some(
          (c) => c.set.panelStatus === 'active' && c.set.disabledReason === null
        )
      ).toBe(true);
    });
  });

  describe('Naming, counter sync & ConfigTransferService', () => {
    it('syncs highest counters including prefix_date_counter & prefix_telegramid_number patterns and guards failed panels', async () => {
      const dt = getDateTokens();
      expect(
        previewConfigName(
          {
            getSetting: vi.fn((k: string, fb?: string) => {
              if (k === 'naming_mode') return 'custom';
              if (k === 'naming_prefix') return 'reb';
              if (k === 'custom_naming_template') return '{prefix}_{year}_{month}_{counter}';
              return fb ?? '';
            }),
          },
          12345,
          5
        )
      ).toBe(`reb_${dt.year}_${dt.month}_5`);

      // Templates with {random4}/{random6}/{random8} and no {counter} must NOT append _{counter}
      const randTemplateSettings = {
        getSetting: vi.fn((k: string, fb?: string) => {
          if (k === 'naming_mode') return 'custom';
          if (k === 'naming_prefix') return 'h';
          if (k === 'custom_naming_template') return '{prefix}_{telegram_id}_{random4}';
          return fb ?? '';
        }),
      };
      const previewInitial = previewConfigName(randTemplateSettings);
      expect(previewInitial).toBe('h_6698253699_8f2d');
      const previewRefreshed = previewConfigName(randTemplateSettings, 2784218178, 4);
      expect(previewRefreshed).toMatch(/^h_2784218178_[a-f0-9]{4}$/u);
      expect(previewRefreshed).not.toBe('h_2784218178_8f2d');
      expect(previewRefreshed).not.toMatch(/_4$/u);

      // previewCustomNamingTemplate reports autoCounterAppended & truncation accurately
      const noCounterPreview = previewCustomNamingTemplate('{prefix}_{jyear}', 'sky', 12345, 7);
      expect(noCounterPreview.preview).toBe(`sky_${dt.jyear}_7`);
      expect(noCounterPreview.autoCounterAppended).toBe(true);
      expect(noCounterPreview.truncated).toBe(false);

      const randomPreview = previewCustomNamingTemplate('{prefix}-{random6}', 'sky');
      expect(randomPreview.preview).toBe('sky-a7f9b2');
      expect(randomPreview.autoCounterAppended).toBe(false);
      expect(randomPreview.truncated).toBe(false);

      const longPreview = previewCustomNamingTemplate(
        '{prefix}_{telegram_id}_{year}_{month}_{day}_{counter}',
        'very_long_brand_prefix',
        6698253699,
        12
      );
      expect(longPreview.preview.length).toBeLessThanOrEqual(32);
      expect(longPreview.preview.endsWith('_12')).toBe(true);
      expect(longPreview.truncated).toBe(true);

      const randCustomSvc = new ConfigService(
        rebeccaService as unknown as RebeccaService,
        randTemplateSettings as unknown as TranslationService
      );
      const generatedRandName = await randCustomSvc.generateConfigName(2784218178);
      expect(generatedRandName).toMatch(/^h_2784218178_[a-f0-9]{4}$/u);

      // Counter sync passes regex when mode is prefix_date_counter or prefix_telegramid_number
      const syncDateDb = createMockDb({
        returningResults: [[{ currentCount: 11 }], [{ currentCount: 1 }], [{ currentCount: 1 }]],
      });
      getDbMock.mockReturnValue(syncDateDb.db as never);
      rebeccaService.getHighestCounters.mockResolvedValue({
        prefix_number: 2,
        telegramid_number: 3,
        custom: 10,
      });
      const dateSvc = new ConfigService(
        rebeccaService as unknown as RebeccaService,
        {
          getSetting: vi.fn((k: string, fb?: string) => {
            if (k === 'naming_mode') return 'prefix_date_counter';
            if (k === 'naming_prefix') return 'reb';
            return fb ?? '';
          }),
        } as unknown as TranslationService
      );
      await expect(dateSvc.syncCounters()).resolves.toBe(10);
      const passedPatterns = rebeccaService.getHighestCounters.mock.calls[0]?.[0] as
        Record<string, RegExp> | undefined;
      expect(passedPatterns?.custom).toBeInstanceOf(RegExp);
      expect(passedPatterns?.custom.test(`reb_${dt.date}_10`)).toBe(true);

      // prefix_telegramid_number also passes dedicated pattern to getHighestCounters
      rebeccaService.getHighestCounters.mockClear();
      const tidDb = createMockDb({ returningResults: [[{ currentCount: 1 }]] });
      getDbMock.mockReturnValue(tidDb.db as never);
      const tidSvc = new ConfigService(
        rebeccaService as unknown as RebeccaService,
        {
          getSetting: vi.fn((k: string, fb?: string) => {
            if (k === 'naming_mode') return 'prefix_telegramid_number';
            if (k === 'naming_prefix') return 'reb';
            return fb ?? '';
          }),
        } as unknown as TranslationService
      );
      await tidSvc.syncCounters();
      const tidPatterns = rebeccaService.getHighestCounters.mock.calls[0]?.[0] as
        Record<string, RegExp> | undefined;
      expect(tidPatterns?.custom.test('reb_6698253699_10')).toBe(true);

      // Multi-panel isolation & exhaustion check
      const healthyCounters = vi.fn().mockResolvedValue({
        prefix_number: 9,
        telegramid_number: 4,
        custom: 7,
      });
      const unavailableCounters = vi.fn().mockRejectedValue(new Error('panel unavailable'));
      const multiPanels = {
        getEnabledPanelIds: vi.fn(() => ['panel_a', 'panel_b']),
        resolveTarget: vi.fn(),
        getService: vi.fn((id: string) => ({
          getHighestCounters: id === 'panel_a' ? healthyCounters : unavailableCounters,
        })),
      } as unknown as RebeccaPanelRegistry;
      const multiDb = createMockDb({
        returningResults: [[{ currentCount: 10 }]],
      });
      getDbMock.mockReturnValue(multiDb.db as never);
      const multiSvc = new ConfigService(multiPanels, {
        getSetting: vi.fn((k: string, fb?: string) => {
          if (k === 'naming_mode') return 'prefix_number';
          if (k === 'naming_prefix') return 'rebecca';
          return fb ?? '';
        }),
      } as unknown as TranslationService);
      await expect(multiSvc.syncCounters()).resolves.toBe(9);
      await expect(multiSvc.generateConfigName(42, 'panel_a')).resolves.toBe('rebecca_10');
      await expect(multiSvc.generateConfigName(42, 'panel_b')).rejects.toThrow(
        'CONFIG_COUNTER_SYNC_FAILED:panel_b'
      );

      // Exhausted counter fails closed
      getDbMock.mockReturnValue(createMockDb({ returningResults: [[]] }).db as never);
      await expect(multiSvc.generateConfigName(42, 'panel_a')).rejects.toThrow(
        'CONFIG_COUNTER_EXHAUSTED'
      );
    });

    it('skips manually created Rebecca panel usernames in counter modes and resyncs on contiguous collisions', async () => {
      // Case 1: Admin manually created moj_177 directly on Rebecca panel after startup sync.
      const singleSkipGetUser = vi.fn(async (username: string) => {
        if (username === 'moj_177') {
          return { username: 'moj_177', status: 'active' };
        }
        throw new RebeccaApiError(404, `/api/user/${username}`, 'not_found', 'Not found');
      });
      const singleSkipCounters = vi.fn().mockResolvedValue({
        prefix_number: 176,
        telegramid_number: 0,
        custom: 0,
      });
      const singlePanels = {
        getEnabledPanelIds: vi.fn(() => ['legacy']),
        resolveTarget: vi.fn(),
        getService: vi.fn(() => ({
          getHighestCounters: singleSkipCounters,
          getUser: singleSkipGetUser,
        })),
      } as unknown as RebeccaPanelRegistry;
      const singleDb = createMockDb({
        returningResults: [[{ currentCount: 177 }], [{ currentCount: 178 }]],
      });
      getDbMock.mockReturnValue(singleDb.db as never);
      const singleSvc = new ConfigService(singlePanels, {
        getSetting: vi.fn((k: string, fb?: string) => {
          if (k === 'naming_mode') return 'prefix_number';
          if (k === 'naming_prefix') return 'moj';
          return fb ?? '';
        }),
      } as unknown as TranslationService);

      await singleSvc.syncCounters('legacy');
      expect(singleSkipCounters).toHaveBeenCalledTimes(1);

      await expect(singleSvc.generateConfigName(7085922830, 'legacy')).resolves.toBe('moj_178');
      expect(singleSkipGetUser).toHaveBeenCalledWith('moj_177');
      expect(singleSkipGetUser).toHaveBeenCalledWith('moj_178');
      // Single collision skips directly without needing a full panel rescan
      expect(singleSkipCounters).toHaveBeenCalledTimes(1);

      // Case 2: Large contiguous block of manually created panel users (moj_177..moj_220)
      // triggers one live syncCounters(panelId) jump past the block.
      const blockGetUser = vi.fn(async (username: string) => {
        const match = /^moj_(\d+)$/u.exec(username);
        const num = match ? Number(match[1]) : 0;
        if (num >= 177 && num <= 220) {
          return { username, status: 'active' };
        }
        throw new RebeccaApiError(404, `/api/user/${username}`, 'not_found', 'Not found');
      });
      const blockCounters = vi
        .fn()
        .mockResolvedValueOnce({ prefix_number: 176, telegramid_number: 0, custom: 0 })
        .mockResolvedValueOnce({ prefix_number: 220, telegramid_number: 0, custom: 0 });
      const blockPanels = {
        getEnabledPanelIds: vi.fn(() => ['legacy']),
        resolveTarget: vi.fn(),
        getService: vi.fn(() => ({
          getHighestCounters: blockCounters,
          getUser: blockGetUser,
        })),
      } as unknown as RebeccaPanelRegistry;
      const blockDb = createMockDb({
        returningResults: [
          [{ currentCount: 177 }],
          [{ currentCount: 178 }],
          [{ currentCount: 179 }],
          [{ currentCount: 180 }],
          [{ currentCount: 221 }],
        ],
      });
      getDbMock.mockReturnValue(blockDb.db as never);
      const blockSvc = new ConfigService(blockPanels, {
        getSetting: vi.fn((k: string, fb?: string) => {
          if (k === 'naming_mode') return 'prefix_number';
          if (k === 'naming_prefix') return 'moj';
          return fb ?? '';
        }),
      } as unknown as TranslationService);

      await blockSvc.syncCounters('legacy');
      await expect(blockSvc.generateConfigName(7085922830, 'legacy')).resolves.toBe('moj_221');
      expect(blockCounters).toHaveBeenCalledTimes(2);
      expect(blockGetUser).toHaveBeenCalledWith('moj_221');
    });

    it('enforces self-transfer rejection (even with allowAdminOverride), advisory lock, and incarnation verification', async () => {
      const mockPanels = {
        getService: vi.fn(() => rebeccaService as unknown as RebeccaService),
        getEnabledPanelIds: vi.fn(() => ['legacy']),
        resolveTarget: vi.fn().mockResolvedValue({ panelId: 'legacy', serviceId: 1 }),
      } as unknown as RebeccaPanelRegistry;
      const transferService = new ConfigTransferService(mockPanels);

      // Self-transfer when config belongs to destination user is rejected even when allowAdminOverride=true
      const selfCfg = {
        id: 'uc_self',
        telegramId: 2002,
        panelId: 'legacy',
        configUsername: 'alice',
        remoteCreatedAt: 'created:2026-01-01T00:00:00Z',
      };
      getDbMock.mockReturnValue(
        createMockDb({
          selectResults: [[{ telegramId: 2002, isBanned: false }], [selfCfg]],
        }).db as never
      );
      await expect(
        transferService.transfer({
          configId: 'uc_self',
          fromTelegramId: 1001,
          toTelegramId: 2002,
          actorTelegramId: 9999,
          allowAdminOverride: true,
        })
      ).rejects.toThrow('TRANSFER_TO_SELF');

      // Lease lock contention & incarnation mismatch reject cleanly
      getPoolMock.mockReturnValue({
        query: vi.fn().mockResolvedValue({ rows: [], rowCount: 0 }),
      } as never);
      const otherCfg = { ...selfCfg, telegramId: 1001 };
      getDbMock.mockReturnValue(
        createMockDb({
          selectResults: [[{ telegramId: 2002, isBanned: false }], [otherCfg], [otherCfg]],
        }).db as never
      );
      await expect(
        transferService.transfer({
          configId: 'uc_self',
          fromTelegramId: 1001,
          toTelegramId: 2002,
          actorTelegramId: 1001,
        })
      ).rejects.toThrow('CONFIG_MUTATION_BUSY');

      mockUnlockedPool();
      rebeccaService.getUser.mockResolvedValue(
        remoteUser('alice', OPAQUE_SUB_URL, { created_at: '2026-02-01T00:00:00Z' })
      );
      getDbMock.mockReturnValue(
        createMockDb({
          selectResults: [[{ telegramId: 2002, isBanned: false }], [otherCfg], [otherCfg]],
        }).db as never
      );
      await expect(
        transferService.transfer({
          configId: 'uc_self',
          fromTelegramId: 1001,
          toTelegramId: 2002,
          actorTelegramId: 1001,
        })
      ).rejects.toThrow('CONFIG_INCARNATION_MISMATCH');
    });
  });
});
