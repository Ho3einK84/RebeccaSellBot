import { beforeEach, describe, expect, it, vi } from 'vitest';
import { ConfigReconciliationService } from '../../src/domain/services/ConfigReconciliationService.js';
import { RebeccaApiError } from '../../src/domain/services/RebeccaService.js';
import { getDb, getPool } from '../../src/infra/db.js';
import type { RebeccaPanelRegistry } from '../../src/domain/services/RebeccaPanelRegistry.js';
import type { RebeccaService } from '../../src/domain/services/RebeccaService.js';
import { createMockDb } from './_helpers/mockDb.js';

vi.mock('../../src/infra/db.js', () => ({ getDb: vi.fn(), getPool: vi.fn() }));
vi.mock('../../src/infra/logger.js', () => ({
  logger: { error: vi.fn(), info: vi.fn(), warn: vi.fn(), debug: vi.fn() },
}));

describe('ConfigReconciliationService', () => {
  const getDbMock = vi.mocked(getDb);
  const getPoolMock = vi.mocked(getPool);
  let panelAService: { getUsers: ReturnType<typeof vi.fn>; getUser: ReturnType<typeof vi.fn> };
  let panelBService: { getUsers: ReturnType<typeof vi.fn>; getUser: ReturnType<typeof vi.fn> };
  let service: ConfigReconciliationService;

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
    panelAService = { getUsers: vi.fn(), getUser: vi.fn() };
    panelBService = { getUsers: vi.fn(), getUser: vi.fn() };
    const registry = {
      getEnabledPanelIds: vi.fn(() => ['panel_a', 'panel_b']),
      getService: vi.fn(
        (id: string) =>
          (id === 'panel_b' ? panelBService : panelAService) as unknown as RebeccaService
      ),
      resolveTarget: vi.fn().mockResolvedValue({ panelId: 'panel_a', serviceId: 1 }),
    } as unknown as RebeccaPanelRegistry;
    service = new ConfigReconciliationService(registry);
  });

  it('reconciles live & missing bindings per panel, recomputes affected activeSubscriptionCount, and isolates failed panels', async () => {
    const localMissing = {
      id: 'uc_missing',
      telegramId: 101,
      panelId: 'panel_a',
      configUsername: 'gone_cfg',
      subUrl: 'https://sub.example/gone',
      remoteCreatedAt: 'created:2026-01-01T00:00:00Z',
    };
    const localHealthy = {
      id: 'uc_ok',
      telegramId: 102,
      panelId: 'panel_a',
      configUsername: 'live_cfg',
      subUrl: 'https://sub.example/live',
      remoteCreatedAt: 'created:2026-01-01T00:00:00Z',
    };

    panelAService.getUsers.mockResolvedValueOnce({
      users: [
        {
          username: 'live_cfg',
          status: 'active',
          used_traffic: 100,
          data_limit: 1024,
          expire: null,
          created_at: '2026-01-01T00:00:00Z',
          subscription_url: 'https://sub.example/live',
        },
        {
          username: 'orphan_cfg',
          status: 'active',
          used_traffic: 0,
          data_limit: 1024,
          expire: null,
          created_at: '2026-01-05T00:00:00Z',
          subscription_url: 'https://sub.example/orphan',
        },
      ],
      total: 2,
      status_breakdown: {},
    });
    panelBService.getUsers.mockRejectedValueOnce(new Error('panel_b timeout'));

    const { db, state } = createMockDb({
      selectResults: [[localMissing, localHealthy]],
      returningResults: [[{ status: 'open' }], [{ status: 'open' }]],
    });
    getDbMock.mockReturnValue(db as never);

    const summary = await service.scan();
    expect(summary).toEqual({
      localMissingRemote: 1,
      remoteUnbound: 1,
      remoteIgnored: 0,
      failedPanels: ['panel_b'],
    });

    // Both affected users (101 for missing -> deleted, 102 for live -> active) get activeSubscriptionCount recomputed
    const countUpdates = state.updateCalls.filter((c) => 'activeSubscriptionCount' in c.set);
    expect(countUpdates).toHaveLength(2);
    expect(state.updateCalls.some((c) => c.set.panelStatus === 'deleted')).toBe(true);
    expect(state.updateCalls.some((c) => c.set.panelStatus === 'active')).toBe(true);
  });

  it('throws ORPHAN_SCAN_ALL_PANELS_FAILED when every enabled panel fails', async () => {
    panelAService.getUsers.mockRejectedValueOnce(new Error('down A'));
    panelBService.getUsers.mockRejectedValueOnce(new Error('down B'));

    await expect(service.scan()).rejects.toThrow('ORPHAN_SCAN_ALL_PANELS_FAILED');
  });

  it('paginates issues cleanly and resolves removeLocalMissing, assignRemoteUnbound, and ignoreIssue', async () => {
    const issueMissing = {
      id: 'cri_1',
      panelId: 'panel_a',
      kind: 'local_missing_remote' as const,
      configUsername: 'missing_user',
      localConfigId: 'uc_miss',
      localOwnerTelegramId: 301,
      status: 'open' as const,
    };
    const issueUnbound = {
      id: 'cri_2',
      panelId: 'panel_a',
      kind: 'remote_unbound' as const,
      configUsername: 'unbound_user',
      remoteCreatedAt: 'created:2026-01-01T00:00:00Z',
      status: 'open' as const,
    };

    const listDb = createMockDb({
      selectResults: [[{ value: 2 }], [issueMissing, issueUnbound]],
    });
    getDbMock.mockReturnValue(listDb.db as never);
    await expect(service.listIssues(9, 100)).resolves.toMatchObject({
      issues: [issueMissing, issueUnbound],
      total: 2,
      page: 1,
      totalPages: 1,
    });
    expect(listDb.state.selectCalls[1]?.limit).toBe(25);

    // removeLocalMissing removes local row after 404 verification & updates activeSubscriptionCount
    const removeDb = createMockDb({
      selectResults: [[issueMissing]],
      returningResults: [[{ id: 'uc_miss' }], [{ id: 'cri_1' }]],
    });
    getDbMock.mockReturnValue(removeDb.db as never);
    panelAService.getUser.mockRejectedValueOnce(
      new RebeccaApiError(404, '/api/user/missing_user', '')
    );
    await expect(service.removeLocalMissing('cri_1', 999)).resolves.toBe(true);
    expect(removeDb.state.deleteCalls.length).toBeGreaterThanOrEqual(2);
    expect(removeDb.state.updateCalls.some((c) => 'activeSubscriptionCount' in c.set)).toBe(true);

    // assignRemoteUnbound validates target user, binds config, marks issue resolved, and updates count
    const assignDb = createMockDb({
      selectResults: [[issueUnbound], [{ telegramId: 302, isBanned: false }], []],
    });
    getDbMock.mockReturnValue(assignDb.db as never);
    panelAService.getUser.mockResolvedValueOnce({
      username: 'unbound_user',
      status: 'active',
      created_at: '2026-01-01T00:00:00Z',
      subscription_url: 'https://sub.example/unbound',
    });
    await expect(service.assignRemoteUnbound('cri_2', 302, 999)).resolves.toMatchObject({
      configUsername: 'unbound_user',
      configId: expect.stringMatching(/^uc_/u),
    });
    expect(assignDb.state.insertCalls.map((c) => c.values)).toContainEqual(
      expect.objectContaining({ telegramId: 302, configUsername: 'unbound_user' })
    );

    // ignoreIssue records audit trail
    const ignoreDb = createMockDb({
      returningResults: [[{ configUsername: 'unbound_user' }]],
    });
    getDbMock.mockReturnValue(ignoreDb.db as never);
    await expect(service.ignoreIssue('cri_2', 999)).resolves.toBe(true);
    expect(ignoreDb.state.insertCalls[0]?.values).toMatchObject({
      action: 'orphan_issue_ignored',
      entityId: 'cri_2',
    });
  });

  it('establishes remote baseline across unbound remote users non-destructively', async () => {
    const baselineDb = createMockDb({
      selectResults: [[], []],
    });
    getDbMock.mockReturnValue(baselineDb.db as never);
    panelAService.getUsers.mockResolvedValueOnce({
      users: [
        {
          username: 'legacy_panel_a',
          status: 'active',
          created_at: '2026-01-01T00:00:00Z',
          subscription_url: 'https://sub.example/a',
        },
      ],
      total: 1,
      status_breakdown: {},
    });
    panelBService.getUsers.mockResolvedValueOnce({
      users: [],
      total: 0,
      status_breakdown: {},
    });

    await expect(service.establishRemoteBaseline(999)).resolves.toEqual({
      remoteTotal: 1,
      alreadyBound: 0,
      ignoredUnbound: 1,
    });
    expect(
      baselineDb.state.insertCalls.flatMap((c) => (Array.isArray(c.values) ? c.values : [c.values]))
    ).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ configUsername: 'legacy_panel_a', status: 'ignored' }),
        expect.objectContaining({ action: 'orphan_remote_baseline_established' }),
      ])
    );
  });

  it('aggregates queue summary, fetches live remote snapshot, unignores issues, and bulk-cleans missing local records', async () => {
    const summaryDb = createMockDb({
      selectResults: [
        [
          { kind: 'remote_unbound', status: 'open', value: 4 },
          { kind: 'local_missing_remote', status: 'open', value: 7 },
          { kind: 'remote_unbound', status: 'ignored', value: 120 },
        ],
      ],
    });
    getDbMock.mockReturnValue(summaryDb.db as never);
    await expect(service.getQueueSummary()).resolves.toEqual({
      openTotal: 11,
      remoteUnbound: 4,
      localMissingRemote: 7,
      ignored: 120,
    });

    panelAService.getUser.mockResolvedValueOnce({
      username: 'orphan_live',
      status: 'active',
      used_traffic: 5 * 1024 ** 3,
      data_limit: 50 * 1024 ** 3,
      expire: 1_800_000_000,
      online_at: '2026-11-21T13:50:00Z',
      created_at: '2026-11-01T00:00:00Z',
      note: 'VIP customer 6698253699',
      service_id: 2,
    });
    await expect(service.getRemoteServiceSnapshot('panel_a', 'orphan_live')).resolves.toEqual({
      status: 'active',
      usedTraffic: 5 * 1024 ** 3,
      dataLimit: 50 * 1024 ** 3,
      expire: 1_800_000_000,
      onlineAt: '2026-11-21T13:50:00Z',
      createdAt: '2026-11-01T00:00:00Z',
      note: 'VIP customer 6698253699',
      serviceId: 2,
    });

    const reopenDb = createMockDb({
      returningResults: [[{ configUsername: 'orphan_live' }]],
    });
    getDbMock.mockReturnValue(reopenDb.db as never);
    await expect(service.unignoreIssue('cri_ignored', 999)).resolves.toBe(true);
    expect(reopenDb.state.insertCalls[0]?.values).toMatchObject({
      action: 'orphan_issue_reopened',
      entityId: 'cri_ignored',
    });

    const bulkDb = createMockDb({
      selectResults: [
        [{ id: 'cri_m1' }],
        [
          {
            id: 'cri_m1',
            panelId: 'panel_a',
            kind: 'local_missing_remote',
            configUsername: 'gone_1',
            localConfigId: 'uc_g1',
            localOwnerTelegramId: 501,
            status: 'open',
          },
        ],
      ],
      returningResults: [[{ id: 'uc_g1' }], [{ id: 'cri_m1' }]],
    });
    getDbMock.mockReturnValue(bulkDb.db as never);
    panelAService.getUser.mockRejectedValueOnce(new RebeccaApiError(404, '/api/user/gone_1', ''));
    await expect(service.removeAllLocalMissing(999)).resolves.toEqual({
      removed: 1,
      reappeared: 0,
      failed: 0,
    });
  });

  it('resolves stale ignored remote observations and prunes old resolved rows during scan', async () => {
    panelAService.getUsers.mockResolvedValueOnce({
      users: [],
      total: 0,
      status_breakdown: {},
    });
    panelBService.getUsers.mockResolvedValueOnce({
      users: [],
      total: 0,
      status_breakdown: {},
    });

    const { db, state } = createMockDb({
      selectResults: [[], []],
    });
    getDbMock.mockReturnValue(db as never);

    await expect(service.scan()).resolves.toEqual({
      localMissingRemote: 0,
      remoteUnbound: 0,
      remoteIgnored: 0,
      failedPanels: [],
    });

    // Both panels issue a stale-resolution update and a retention delete
    expect(state.updateCalls.filter((c) => c.set.status === 'resolved')).toHaveLength(2);
    expect(state.deleteCalls).toHaveLength(2);
  });
});
