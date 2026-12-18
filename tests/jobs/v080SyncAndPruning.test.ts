import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const hoisted = vi.hoisted(() => ({
  getDb: vi.fn(),
  getPool: vi.fn(),
}));

vi.mock('../../src/infra/db.js', () => ({
  getDb: hoisted.getDb,
  getPool: hoisted.getPool,
}));

vi.mock('../../src/infra/logger.js', () => ({
  logger: { error: vi.fn(), info: vi.fn(), warn: vi.fn(), debug: vi.fn() },
}));

import {
  SUBSCRIPTION_SYNC_HEARTBEAT_MS,
  hasConfigLifecycleChanged,
  syncSubscriptionStatuses,
} from '../../src/jobs/reconciler.js';
import {
  ConfigReconciliationService,
  RECONCILIATION_ISSUE_HEARTBEAT_MS,
} from '../../src/domain/services/ConfigReconciliationService.js';
import { resolveDataPruningConfig, runDataPruningSweep } from '../../src/jobs/dataPruning.js';
import {
  launchDetachedTelegramTask,
  waitForDetachedTelegramTasks,
} from '../../src/telegram/detachedTasks.js';
import type { RebeccaPanelRegistry } from '../../src/domain/services/RebeccaPanelRegistry.js';
import type { RebeccaService } from '../../src/domain/services/RebeccaService.js';
import { createMockDb, extractSqlText } from '../domain/_helpers/mockDb.js';

describe('v0.8.0 Sync Diff-Guards, Orphan Upsert Write-Amp Reduction & Expanded Data Pruning', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  afterEach(() => {
    delete process.env.PRUNE_INVENTORY_RESERVATIONS_DAYS;
    delete process.env.PRUNE_PENDING_USERNAME_GRANTS_DAYS;
    delete process.env.PRUNE_CHANNEL_POSTS_DAYS;
    delete process.env.PRUNE_RECONCILIATION_ISSUES_DAYS;
    delete process.env.PRUNE_ANALYTICS_DAYS;
  });

  it('skips redundant user_configs UPDATE in syncSubscriptionStatuses when fields are unchanged within 1h heartbeat, and updates when changed or past 1h', async () => {
    const now = new Date();
    const recentSync = new Date(now.getTime() - 10 * 60 * 1000); // 10 min ago (< 1h)
    const staleSync = new Date(now.getTime() - SUBSCRIPTION_SYNC_HEARTBEAT_MS - 60_000); // > 1h ago

    const unchangedConfig = {
      id: 'uc_unchanged',
      telegramId: 101,
      panelId: 'p1',
      serviceId: 1,
      configUsername: 'u_unchanged',
      remoteUserId: 1001,
      subUrl: 'https://sub.example/u_unchanged',
      panelStatus: 'active',
      panelDataLimit: 10 * 1024 ** 3,
      panelUsedTraffic: 2 * 1024 ** 3,
      panelExpire: 1_900_000_000,
      panelOnHoldExpireDuration: null,
      limitedSince: null,
      remoteCreatedAt: 'created:2026-01-01T00:00:00Z',
      lastSyncedAt: recentSync,
      createdAt: new Date('2026-01-01T00:00:00Z'),
    };
    const trafficChangedConfig = {
      ...unchangedConfig,
      id: 'uc_traffic',
      telegramId: 102,
      configUsername: 'u_traffic',
      remoteUserId: 1002,
      subUrl: 'https://sub.example/u_traffic',
      panelUsedTraffic: 1 * 1024 ** 3,
    };
    const heartbeatDueConfig = {
      ...unchangedConfig,
      id: 'uc_heartbeat',
      telegramId: 103,
      configUsername: 'u_heartbeat',
      remoteUserId: 1003,
      subUrl: 'https://sub.example/u_heartbeat',
      lastSyncedAt: staleSync,
    };

    const panelService = {
      getUsers: vi.fn().mockResolvedValue({
        users: [
          {
            id: 1001,
            username: 'u_unchanged',
            status: 'active',
            data_limit: 10 * 1024 ** 3,
            used_traffic: 2 * 1024 ** 3,
            expire: 1_900_000_000,
            on_hold_expire_duration: null,
            created_at: '2026-01-01T00:00:00Z',
            subscription_url: 'https://sub.example/u_unchanged',
          },
          {
            id: 1002,
            username: 'u_traffic',
            status: 'active',
            data_limit: 10 * 1024 ** 3,
            used_traffic: 3 * 1024 ** 3, // changed!
            expire: 1_900_000_000,
            on_hold_expire_duration: null,
            created_at: '2026-01-01T00:00:00Z',
            subscription_url: 'https://sub.example/u_traffic',
          },
          {
            id: 1003,
            username: 'u_heartbeat',
            status: 'active',
            data_limit: 10 * 1024 ** 3,
            used_traffic: 2 * 1024 ** 3,
            expire: 1_900_000_000,
            on_hold_expire_duration: null,
            created_at: '2026-01-01T00:00:00Z',
            subscription_url: 'https://sub.example/u_heartbeat',
          },
        ],
        total: 3,
        status_breakdown: { active: 3 },
      }),
      getUser: vi.fn(),
    } as unknown as RebeccaService;

    const { db, state } = createMockDb({
      selectResults: [[unchangedConfig, trafficChangedConfig, heartbeatDueConfig]],
    });
    hoisted.getDb.mockReturnValue(db as never);

    const synced = await syncSubscriptionStatuses(panelService, 50);
    // Only uc_traffic (traffic changed) and uc_heartbeat (lastSyncedAt > 1h) should write!
    expect(synced).toBe(2);
    // None of them changed panelStatus -> 0 redundant UPDATE users queries!
    const userCountUpdates = state.updateCalls.filter((c) => 'activeSubscriptionCount' in c.set);
    expect(userCountUpdates).toHaveLength(0);
    // Exactly 2 user_configs updates (unchanged row skipped)
    expect(state.updateCalls).toHaveLength(2);

    // Pure helper sanity check
    expect(
      hasConfigLifecycleChanged(unchangedConfig, {
        panelStatus: 'active',
        panelDataLimit: 10 * 1024 ** 3,
        panelUsedTraffic: 2 * 1024 ** 3,
        panelExpire: 1_900_000_000,
        panelOnHoldExpireDuration: null,
        limitedSince: null,
        subUrl: 'https://sub.example/u_unchanged',
      })
    ).toBe(false);
    expect(hasConfigLifecycleChanged(unchangedConfig, { panelStatus: 'limited' })).toBe(true);
  });

  it('skips redundant config_reconciliation_issues upserts for unchanged open/ignored rows within 6h while preserving counts and resolving stale rows safely', async () => {
    const now = new Date();
    const recentSeen = new Date(now.getTime() - 15 * 60 * 1000); // 15 min ago
    const oldSeen = new Date(now.getTime() - RECONCILIATION_ISSUE_HEARTBEAT_MS - 60_000); // > 6h ago

    const panelService = {
      getUsers: vi.fn().mockResolvedValue({
        users: [
          {
            id: 501,
            username: 'ignored_unchanged',
            status: 'active',
            created_at: '2026-01-01T00:00:00Z',
            subscription_url: 'https://sub.example/a',
          },
          {
            id: 502,
            username: 'open_unchanged',
            status: 'active',
            created_at: '2026-01-02T00:00:00Z',
            subscription_url: 'https://sub.example/b',
          },
          {
            id: 503,
            username: 'ignored_heartbeat_due',
            status: 'active',
            created_at: '2026-01-03T00:00:00Z',
            subscription_url: 'https://sub.example/c',
          },
        ],
        total: 3,
        status_breakdown: { active: 3 },
      }),
      getUser: vi.fn(),
    };

    const existingIssues = [
      {
        kind: 'remote_unbound',
        configUsername: 'ignored_unchanged',
        status: 'ignored',
        remoteUserId: 501,
        localConfigId: null,
        localOwnerTelegramId: null,
        remoteCreatedAt: 'created:2026-01-01T00:00:00Z',
        lastSeenAt: recentSeen,
      },
      {
        kind: 'remote_unbound',
        configUsername: 'open_unchanged',
        status: 'open',
        remoteUserId: 502,
        localConfigId: null,
        localOwnerTelegramId: null,
        remoteCreatedAt: 'created:2026-01-02T00:00:00Z',
        lastSeenAt: recentSeen,
      },
      {
        kind: 'remote_unbound',
        configUsername: 'ignored_heartbeat_due',
        status: 'ignored',
        remoteUserId: 503,
        localConfigId: null,
        localOwnerTelegramId: null,
        remoteCreatedAt: 'created:2026-01-03T00:00:00Z',
        lastSeenAt: oldSeen,
      },
    ];

    const { db, state } = createMockDb({
      selectResults: [[], existingIssues],
      returningResults: [[{ status: 'ignored' }]],
    });
    hoisted.getDb.mockReturnValue(db as never);

    const recon = new ConfigReconciliationService({
      getEnabledPanelIds: () => ['p1'],
      getService: () => panelService as unknown as RebeccaService,
      resolveTarget: vi.fn(),
    } as unknown as RebeccaPanelRegistry);

    const summary = await recon.scan({ serviceScoped: false });
    expect(summary).toEqual({
      localMissingRemote: 0,
      remoteUnbound: 1,
      remoteIgnored: 2,
      failedPanels: [],
    });

    // Only the 1 heartbeat-due issue was written via INSERT ON CONFLICT; the 2 unchanged rows skipped!
    expect(state.insertCalls).toHaveLength(1);
    const insertedValues = state.insertCalls[0]?.values as Array<{ configUsername: string }>;
    expect(insertedValues).toHaveLength(1);
    expect(insertedValues[0]?.configUsername).toBe('ignored_heartbeat_due');

    // Stale resolution query must exclude currently seen usernames (`not in`) so skipped rows are NEVER wrongly resolved
    const remoteResolveUpdate = state.updateCalls.find((u) => {
      const sqlTxt = extractSqlText(u.where).toLowerCase();
      return (
        u.set.status === 'resolved' &&
        sqlTxt.includes('config_username') &&
        sqlTxt.includes('not in')
      );
    });
    expect(remoteResolveUpdate).toBeDefined();
  });

  it('prunes all 5 new operational tables safely with env-configurable retention while preserving active leases & lifetime per-user inventory caps', async () => {
    process.env.PRUNE_INVENTORY_RESERVATIONS_DAYS = '45';
    process.env.PRUNE_PENDING_USERNAME_GRANTS_DAYS = '75';
    process.env.PRUNE_CHANNEL_POSTS_DAYS = '120';
    process.env.PRUNE_RECONCILIATION_ISSUES_DAYS = '21';
    process.env.PRUNE_ANALYTICS_DAYS = '365';

    const cfg = resolveDataPruningConfig();
    expect(cfg.inventoryReservationsDays).toBe(45);
    expect(cfg.pendingUsernameGrantsDays).toBe(75);
    expect(cfg.channelPostsDays).toBe(120);
    expect(cfg.reconciliationIssuesDays).toBe(21);
    expect(cfg.analyticsDays).toBe(365);

    const capturedSql: string[] = [];
    hoisted.getDb.mockReturnValue({
      execute: vi.fn(async (query: unknown) => {
        capturedSql.push(extractSqlText(query));
        return { rowCount: 3 };
      }),
    });

    const summary = await runDataPruningSweep(new Date('2026-12-18T03:30:00Z'), {
      batchSize: 100,
    });

    expect(summary.deletedByTable.inventory_reservations).toBe(3);
    expect(summary.deletedByTable.pending_username_grants).toBe(3);
    expect(summary.deletedByTable.channel_posts).toBe(3);
    expect(summary.deletedByTable.config_reconciliation_issues).toBe(3);
    expect(summary.deletedByTable.analytics_daily_events).toBe(3);

    const invSql = capturedSql.find((q) => q.includes('"inventory_reservations"')) ?? '';
    expect(invSql).toContain("'released', 'refunded'");
    expect(invSql).toContain("'committed'");
    expect(invSql).toContain('max_purchases_per_user');
    expect(invSql).not.toContain("'reserved'");

    const pugSql = capturedSql.find((q) => q.includes('"pending_username_grants"')) ?? '';
    expect(pugSql).toContain('"claimed_at" IS NOT NULL');
    expect(pugSql).toContain('"expires_at" IS NOT NULL');

    const cpSql = capturedSql.find((q) => q.includes('"channel_posts"')) ?? '';
    expect(cpSql).toContain("'published', 'failed', 'deleted'");
    expect(cpSql).not.toContain("'draft'");
    expect(cpSql).not.toContain("'scheduled'");

    const reconSql = capturedSql.find((q) => q.includes('"config_reconciliation_issues"')) ?? '';
    expect(reconSql).toContain(`"status" = 'resolved'`);
    expect(reconSql).not.toContain('"panel_id"');

    const analyticsSql = capturedSql.find((q) => q.includes('"analytics_daily_events"')) ?? '';
    expect(analyticsSql).toContain('"event_date" <');
  });

  it('tracks and drains in-flight detached Telegram tasks gracefully without unhandled rejections', async () => {
    let releaseTask: (() => void) | undefined;
    const started = launchDetachedTelegramTask('v080_drain_test', async () => {
      await new Promise<void>((resolve) => {
        releaseTask = resolve;
      });
    });
    expect(started).toBe(true);
    // Duplicate key rejected while running
    expect(launchDetachedTelegramTask('v080_drain_test', async () => undefined)).toBe(false);

    // Timeout returns false while still running
    await expect(waitForDetachedTelegramTasks(15)).resolves.toBe(false);

    // Releasing settles drain cleanly
    releaseTask?.();
    await expect(waitForDetachedTelegramTasks(500)).resolves.toBe(true);

    // Failing detached task does not cause unhandled rejection and still drains cleanly
    launchDetachedTelegramTask('v080_fail_test', async () => {
      throw new Error('detached boom');
    });
    await expect(waitForDetachedTelegramTasks(500)).resolves.toBe(true);
  });
});
