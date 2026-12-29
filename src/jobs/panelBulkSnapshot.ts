import {
  hasValidRemoteUserId,
  RebeccaOriginDownError,
  rebeccaGetUser,
  type RebeccaService,
  type RebeccaUserDetail,
} from '../domain/services/RebeccaService.js';
import { getRebeccaService } from '../domain/services/RebeccaPanelAccess.js';
import type { RebeccaPanelRegistry } from '../domain/services/RebeccaPanelRegistry.js';

export interface PanelLookupCandidate {
  panelId: string;
  configUsername: string;
  remoteUserId?: number | null;
  serviceId?: number | null;
}

export interface BulkPanelSnapshot {
  byId: Map<number, RebeccaUserDetail>;
  byUsername: Map<string, RebeccaUserDetail[]>;
}

const BULK_PAGE_LIMIT = 200;
const BATCH_IDS_LIMIT = 100;
const MAX_SERVICE_SCOPED_QUERIES = 5;

function indexUsersIntoSnapshot(
  users: ReadonlyArray<{ id?: number | null; username: string }>,
  byId: Map<number, RebeccaUserDetail>,
  byUsername: Map<string, RebeccaUserDetail[]>
): void {
  for (const user of users) {
    const detail = user as unknown as RebeccaUserDetail;
    if (hasValidRemoteUserId(user.id)) {
      byId.set(user.id, detail);
    }
    const bucket = byUsername.get(user.username) ?? [];
    bucket.push(detail);
    byUsername.set(user.username, bucket);
  }
}

/**
 * Shared bulk/service-scoped remote lookup helper for cron workers.
 *
 * Eliminates N+1 per-config `GET /api/user/{username}` loops by:
 * 1. Using `getUsersByIds` when candidates have valid numeric `remoteUserId`s.
 * 2. Using service-scoped `listServiceUsers(serviceId)` when candidates belong
 *    to a bounded set of services (<= 5).
 * 3. Falling back to paginated `getUsers(..., links=false)` cached per panel
 *    across pages of the same sweep.
 *
 * For single-candidate pages (length < 2), skips bulk fetches so we never scan
 * an entire panel for one user.
 */
export class PanelBulkSnapshotLoader {
  private readonly panelWideCache = new Map<string, BulkPanelSnapshot | null>();
  private readonly serviceScopedCache = new Map<string, BulkPanelSnapshot | null>();

  constructor(
    private readonly panels:
      | (Pick<RebeccaPanelRegistry, 'getService'> & Partial<Pick<RebeccaPanelRegistry, 'getPanel'>>)
      | RebeccaService,
    private readonly downPanels: Set<string>
  ) {}

  async loadForPanelPage(
    panelId: string,
    pageCandidates: readonly PanelLookupCandidate[],
    signal?: AbortSignal
  ): Promise<BulkPanelSnapshot | null> {
    if (this.downPanels.has(panelId) || pageCandidates.length < 2) {
      return null;
    }

    const service = getRebeccaService(this.panels, panelId);

    // Strategy 1: Batch by numeric remoteUserId when every candidate on this page has one.
    const ids = [
      ...new Set(
        pageCandidates
          .map((c) => c.remoteUserId)
          .filter((id): id is number => hasValidRemoteUserId(id))
      ),
    ];
    if (
      ids.length > 0 &&
      pageCandidates.every((c) => hasValidRemoteUserId(c.remoteUserId)) &&
      typeof service.getUsersByIds === 'function'
    ) {
      const byId = new Map<number, RebeccaUserDetail>();
      const byUsername = new Map<string, RebeccaUserDetail[]>();
      try {
        for (let i = 0; i < ids.length; i += BATCH_IDS_LIMIT) {
          if (signal?.aborted) return null;
          const chunk = ids.slice(i, i + BATCH_IDS_LIMIT);
          const res = await service.getUsersByIds(chunk, false);
          if (!res || !Array.isArray(res.users)) return null;
          indexUsersIntoSnapshot(res.users, byId, byUsername);
        }
        return { byId, byUsername };
      } catch (err) {
        if (err instanceof RebeccaOriginDownError) {
          this.downPanels.add(panelId);
        }
        return null;
      }
    }

    // Strategy 2: Reuse cached panel-wide snapshot if already fetched in this cycle.
    if (this.panelWideCache.has(panelId)) {
      return this.panelWideCache.get(panelId)!;
    }

    // Strategy 3: Service-scoped user listing when candidates cover a small set of serviceIds.
    const distinctServiceIds = [
      ...new Set(
        pageCandidates
          .map((c) => c.serviceId)
          .filter(
            (sid): sid is number => typeof sid === 'number' && Number.isSafeInteger(sid) && sid > 0
          )
      ),
    ];
    const allHaveServiceId =
      distinctServiceIds.length > 0 &&
      distinctServiceIds.length <= MAX_SERVICE_SCOPED_QUERIES &&
      pageCandidates.every(
        (c) =>
          typeof c.serviceId === 'number' && Number.isSafeInteger(c.serviceId) && c.serviceId > 0
      );

    if (allHaveServiceId && typeof service.listServiceUsers === 'function') {
      const byId = new Map<number, RebeccaUserDetail>();
      const byUsername = new Map<string, RebeccaUserDetail[]>();
      try {
        for (const sid of distinctServiceIds) {
          const cacheKey = `${panelId}:${sid}`;
          let svcSnapshot = this.serviceScopedCache.get(cacheKey);
          if (svcSnapshot === undefined) {
            const svcById = new Map<number, RebeccaUserDetail>();
            const svcByUsername = new Map<string, RebeccaUserDetail[]>();
            let offset = 0;
            for (;;) {
              if (signal?.aborted) return null;
              const page = await service.listServiceUsers(sid, {
                offset,
                limit: BULK_PAGE_LIMIT,
                links: false,
              });
              if (!page || !Array.isArray(page.users)) {
                this.serviceScopedCache.set(cacheKey, null);
                return null;
              }
              indexUsersIntoSnapshot(page.users, svcById, svcByUsername);
              offset += page.users.length;
              if (page.users.length === 0 || offset >= page.total) break;
            }
            svcSnapshot = { byId: svcById, byUsername: svcByUsername };
            this.serviceScopedCache.set(cacheKey, svcSnapshot);
          }
          if (svcSnapshot === null) return null;
          for (const [id, user] of svcSnapshot.byId) {
            byId.set(id, user);
          }
          for (const [username, list] of svcSnapshot.byUsername) {
            const bucket = byUsername.get(username) ?? [];
            bucket.push(...list);
            byUsername.set(username, bucket);
          }
        }
        return { byId, byUsername };
      } catch (err) {
        if (err instanceof RebeccaOriginDownError) {
          this.downPanels.add(panelId);
        }
        return null;
      }
    }

    // Strategy 4: Panel-wide paginated listing cached for the rest of the cycle.
    if (typeof service.getUsers !== 'function') {
      this.panelWideCache.set(panelId, null);
      return null;
    }

    const byId = new Map<number, RebeccaUserDetail>();
    const byUsername = new Map<string, RebeccaUserDetail[]>();
    try {
      let offset = 0;
      for (;;) {
        if (signal?.aborted) return null;
        const page = await service.getUsers(offset, BULK_PAGE_LIMIT, undefined, undefined, false);
        if (!page || !Array.isArray(page.users)) {
          this.panelWideCache.set(panelId, null);
          return null;
        }
        indexUsersIntoSnapshot(page.users, byId, byUsername);
        offset += page.users.length;
        if (page.users.length === 0 || offset >= page.total) break;
      }
      const snapshot: BulkPanelSnapshot = { byId, byUsername };
      this.panelWideCache.set(panelId, snapshot);
      return snapshot;
    } catch (err) {
      if (err instanceof RebeccaOriginDownError) {
        this.downPanels.add(panelId);
      }
      this.panelWideCache.set(panelId, null);
      return null;
    }
  }

  async resolveCandidate(
    candidate: PanelLookupCandidate,
    snapshot: BulkPanelSnapshot | null
  ): Promise<RebeccaUserDetail> {
    if (snapshot) {
      if (hasValidRemoteUserId(candidate.remoteUserId)) {
        const byIdMatch = snapshot.byId.get(candidate.remoteUserId);
        if (byIdMatch) return byIdMatch;
      } else {
        const matches = snapshot.byUsername.get(candidate.configUsername);
        if (matches && matches.length === 1) {
          return matches[0]!;
        }
      }
    }
    return rebeccaGetUser(getRebeccaService(this.panels, candidate.panelId), {
      username: candidate.configUsername,
      remoteUserId: candidate.remoteUserId,
    });
  }
}
