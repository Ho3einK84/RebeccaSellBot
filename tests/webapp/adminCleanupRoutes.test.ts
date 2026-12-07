import { afterEach, describe, expect, it, vi } from 'vitest';
import { createWebAppServer } from '../../src/webapp/server/server.js';
import {
  createMockBaseServices,
  createSignedInitData,
  createTestConfig,
  withWebAppClientHeaders,
} from './helpers/webappTestHarness.js';

const VALID_UUID = '11111111-2222-4333-8444-555555555555';
const VALID_UUID_2 = '22222222-3333-4444-8555-666666666666';

async function authenticateAdmin(app: Awaited<ReturnType<typeof createWebAppServer>>) {
  const res = await app.inject({
    method: 'POST',
    url: '/api/auth/telegram-validate',
    payload: { initData: createSignedInitData({ userId: 12345 }) },
  });
  expect(res.statusCode).toBe(200);
  const cookie = res.cookies.find((c) => c.name === 'session');
  expect(cookie?.value).toBeTruthy();
  return cookie!.value;
}

describe('Admin Cleanup & Orphans Routes', () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('serves enriched orphans list with queue summary, live snapshots, reopen, bulk resolve, baseline & clean-local-missing', async () => {
    const { mockServices } = createMockBaseServices();
    const cleanupService = {
      listOrphans: vi.fn().mockResolvedValue([
        {
          id: VALID_UUID,
          kind: 'remote_unbound',
          panelId: 'main',
          configUsername: 'u999000111_1',
          localConfigId: null,
          localOwnerTelegramId: null,
          status: 'open',
          firstSeenAt: '2026-12-06T10:00:00.000Z',
          lastSeenAt: '2026-12-07T10:00:00.000Z',
          suggestedOwnerTelegramId: 999000111,
          suggestedOwner: {
            telegramId: 999000111,
            firstName: 'Sara',
            lastName: null,
            username: 'sara',
            isBanned: false,
          },
          localOwner: null,
        },
      ]),
      getOrphanSummary: vi.fn().mockResolvedValue({
        openTotal: 3,
        remoteUnbound: 2,
        localMissingRemote: 1,
        ignored: 4,
        resolved: 10,
      }),
      getOrphanSnapshot: vi.fn().mockResolvedValue({
        snapshot: {
          status: 'active',
          usedTraffic: 1024 * 1024 * 500,
          dataLimit: 1024 * 1024 * 1024 * 20,
          expire: 1799999999,
          onlineAt: '2026-12-07T09:00:00.000Z',
          createdAt: '2026-11-01T09:00:00.000Z',
          note: 'owner 999000111',
          serviceId: 1,
        },
        noteSuggestedOwner: {
          telegramId: 999000111,
          firstName: 'Sara',
          lastName: null,
          username: 'sara',
          isBanned: false,
        },
      }),
      resolveOrphan: vi.fn().mockResolvedValue(undefined),
      bulkResolveOrphans: vi.fn().mockResolvedValue({ succeeded: 2, skipped: 0, failed: 0 }),
      establishOrphanBaseline: vi
        .fn()
        .mockResolvedValue({ remoteTotal: 20, alreadyBound: 15, ignoredUnbound: 5 }),
      cleanAllLocalMissingOrphans: vi
        .fn()
        .mockResolvedValue({ removed: 1, reappeared: 0, failed: 0 }),
    };
    mockServices.cleanupService = cleanupService as never;

    const app = withWebAppClientHeaders(
      await createWebAppServer(createTestConfig(), mockServices, { serveStatic: false })
    );

    try {
      const session = await authenticateAdmin(app);

      // 1. GET /api/admin/cleanup/orphans returns issues + summary
      const listRes = await app.inject({
        method: 'GET',
        url: '/api/admin/cleanup/orphans?status=open',
        cookies: { session },
      });
      expect(listRes.statusCode).toBe(200);
      expect(listRes.json()).toMatchObject({
        issues: [{ id: VALID_UUID, suggestedOwnerTelegramId: 999000111 }],
        summary: {
          openTotal: 3,
          remoteUnbound: 2,
          localMissingRemote: 1,
          ignored: 4,
          resolved: 10,
        },
      });

      // 2. GET /api/admin/cleanup/orphans/:id/snapshot validates UUID & returns snapshot
      const badSnap = await app.inject({
        method: 'GET',
        url: '/api/admin/cleanup/orphans/not-a-uuid/snapshot',
        cookies: { session },
      });
      expect(badSnap.statusCode).toBe(400);

      const snapRes = await app.inject({
        method: 'GET',
        url: `/api/admin/cleanup/orphans/${VALID_UUID}/snapshot`,
        cookies: { session },
      });
      expect(snapRes.statusCode).toBe(200);
      expect(snapRes.json().snapshot.status).toBe('active');
      expect(snapRes.json().noteSuggestedOwner.telegramId).toBe(999000111);

      // 3. POST /api/admin/cleanup/orphans/:id/resolve supports reopen + maps domain errors
      const reopenRes = await app.inject({
        method: 'POST',
        url: `/api/admin/cleanup/orphans/${VALID_UUID}/resolve`,
        cookies: { session },
        payload: { action: 'reopen' },
      });
      expect(reopenRes.statusCode).toBe(200);
      expect(cleanupService.resolveOrphan).toHaveBeenCalledWith({
        issueId: VALID_UUID,
        action: 'reopen',
        targetTelegramId: undefined,
        actorTelegramId: 12345,
      });

      cleanupService.resolveOrphan.mockRejectedValueOnce(new Error('ORPHAN_TARGET_NOT_FOUND'));
      const missingUserRes = await app.inject({
        method: 'POST',
        url: `/api/admin/cleanup/orphans/${VALID_UUID}/resolve`,
        cookies: { session },
        payload: { action: 'bind', targetTelegramId: 888888 },
      });
      expect(missingUserRes.statusCode).toBe(404);

      cleanupService.resolveOrphan.mockRejectedValueOnce(new Error('ORPHAN_TARGET_BANNED'));
      const bannedUserRes = await app.inject({
        method: 'POST',
        url: `/api/admin/cleanup/orphans/${VALID_UUID}/resolve`,
        cookies: { session },
        payload: { action: 'bind', targetTelegramId: 888888 },
      });
      expect(bannedUserRes.statusCode).toBe(400);

      // 4. POST /api/admin/cleanup/orphans/bulk-resolve
      const bulkBad = await app.inject({
        method: 'POST',
        url: '/api/admin/cleanup/orphans/bulk-resolve',
        cookies: { session },
        payload: { ids: ['bad'], action: 'ignore' },
      });
      expect(bulkBad.statusCode).toBe(400);

      const bulkOk = await app.inject({
        method: 'POST',
        url: '/api/admin/cleanup/orphans/bulk-resolve',
        cookies: { session },
        payload: { ids: [VALID_UUID, VALID_UUID_2], action: 'ignore' },
      });
      expect(bulkOk.statusCode).toBe(200);
      expect(bulkOk.json()).toEqual({ succeeded: 2, skipped: 0, failed: 0 });
      expect(cleanupService.bulkResolveOrphans).toHaveBeenCalledWith({
        issueIds: [VALID_UUID, VALID_UUID_2],
        action: 'ignore',
        actorTelegramId: 12345,
      });

      // 5. POST /api/admin/cleanup/orphans/baseline
      const baselineRes = await app.inject({
        method: 'POST',
        url: '/api/admin/cleanup/orphans/baseline',
        cookies: { session },
      });
      expect(baselineRes.statusCode).toBe(200);
      expect(baselineRes.json()).toEqual({ remoteTotal: 20, alreadyBound: 15, ignoredUnbound: 5 });

      // 6. POST /api/admin/cleanup/orphans/clean-local-missing
      const cleanLocalRes = await app.inject({
        method: 'POST',
        url: '/api/admin/cleanup/orphans/clean-local-missing',
        cookies: { session },
      });
      expect(cleanLocalRes.statusCode).toBe(200);
      expect(cleanLocalRes.json()).toEqual({ removed: 1, reappeared: 0, failed: 0 });
    } finally {
      await app.close();
    }
  });
});
