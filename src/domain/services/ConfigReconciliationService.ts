import crypto from 'node:crypto';
import {
  and,
  asc,
  count,
  eq,
  ilike,
  inArray,
  isNull,
  lt,
  notInArray,
  or,
  sql,
  type SQL,
} from 'drizzle-orm';
import { getDb } from '../../infra/db.js';
import {
  auditLogs,
  configReconciliationIssues,
  notificationDeliveries,
  pendingUsernameGrants,
  purchaseIntents,
  rebeccaPanelServices,
  refundIntents,
  trialClaims,
  userConfigs,
  users,
} from '../../infra/schema.js';
import type { RebeccaUsersResponse } from './RebeccaService.js';
import {
  hasValidRemoteUserId,
  RebeccaApiError,
  rebeccaGetUser,
  rebeccaResolveAmbiguousUsername,
} from './RebeccaService.js';
import type { RebeccaPanelRegistry } from './RebeccaPanelRegistry.js';
import type { RebeccaService } from './RebeccaService.js';
import {
  normalizeRebeccaPanelAccess,
  type NormalizedRebeccaPanelAccess,
} from './RebeccaPanelAccess.js';
import {
  activeConfigCountSql,
  deletedConfigLifecycle,
  hasConfigLifecycleChanged,
  isConfigSyncHeartbeatDue,
  observedConfigLifecycle,
} from './ConfigLifecycle.js';
import { withConfigLock } from './ConfigLock.js';
import { remoteFingerprint } from './RebeccaOwnership.js';
import {
  ConfigIncarnationMismatchError,
  ConfigIncarnationUnverifiedError,
  matchRemoteCandidateForConfig,
  migrateNotificationDeliveriesOnRename,
  selectBulkRemoteCandidate,
  verifyOrEstablishConfigIncarnation,
} from './ConfigIncarnation.js';
import { logger } from '../../infra/logger.js';

export type ConfigReconciliationIssue = typeof configReconciliationIssues.$inferSelect;

export type OrphanIssueFilter = 'all' | 'remote' | 'local' | 'ignored';

export type OrphanQueueSummary = {
  openTotal: number;
  remoteUnbound: number;
  localMissingRemote: number;
  ignored: number;
};

export type RemoteOrphanSnapshot = {
  status: string;
  usedTraffic: number;
  dataLimit: number | null;
  expire: number | null;
  onlineAt: string | null;
  createdAt: string | null;
  note: string | null;
  serviceId: number | null;
};

const RESOLVED_ISSUE_RETENTION_MS = 14 * 24 * 60 * 60 * 1000;
export const RECONCILIATION_ISSUE_HEARTBEAT_MS = 6 * 60 * 60 * 1000; // 6 hours
const UPSERT_BATCH_SIZE = 100;
const MAX_DIFF_GUARD_SEEN_KEYS = 10_000;

type ExistingIssueSnapshot = {
  kind: string;
  configUsername: string;
  status: string;
  remoteUserId: number | null;
  localConfigId: string | null;
  localOwnerTelegramId: number | null;
  remoteCreatedAt: string | null;
  lastSeenAt: Date | string | null;
};

export interface ReconciliationScanOptions {
  /**
   * When true (default), limit `remote_unbound` orphan detection to Rebecca
   * `service_id` values configured on each panel in this bot so shared panels
   * hosting other bots/services do not flood the orphan queue.
   */
  serviceScoped?: boolean;
  signal?: AbortSignal;
}

/** Detect and administratively repair drift between Rebecca and local ownership. */
export class ConfigReconciliationService {
  private readonly panels: NormalizedRebeccaPanelAccess;
  private readonly invalidationHooks: Array<(telegramId: number) => void> = [];

  constructor(panels: RebeccaPanelRegistry | RebeccaService) {
    this.panels = normalizeRebeccaPanelAccess(panels);
  }

  registerInvalidationHook(hook: (telegramId: number) => void): void {
    this.invalidationHooks.push(hook);
  }

  private notifyInvalidation(telegramId: number): void {
    for (const hook of this.invalidationHooks) {
      try {
        hook(telegramId);
      } catch {
        // hook errors must not break reconciliation
      }
    }
  }

  private resolveAllowedServiceIds(panelId: string, serviceScoped: boolean): Set<number> | null {
    if (!serviceScoped) return null;
    const panel = this.panels.getPanel?.(panelId);
    if (!panel || panel.services.length === 0) return null;
    return new Set(panel.services.map((s) => s.serviceId));
  }

  async scan(options: ReconciliationScanOptions = {}): Promise<{
    localMissingRemote: number;
    remoteUnbound: number;
    remoteIgnored: number;
    failedPanels: string[];
  }> {
    const serviceScoped = options.serviceScoped ?? true;
    const signal = options.signal;
    let localMissingRemote = 0;
    let remoteUnbound = 0;
    let remoteIgnored = 0;
    const panelIds = this.panels.getEnabledPanelIds();
    const failedPanels: string[] = [];
    for (const panelId of panelIds) {
      if (signal?.aborted) break;
      try {
        const scanStartedAt = new Date();
        const allowedServiceIds = this.resolveAllowedServiceIds(panelId, serviceScoped);
        // Snapshot each panel before mutating its observations. A failed panel
        // cannot generate false missing-remote issues for another panel.
        const remoteUsers = await this.listAllRemoteUsers(panelId, signal, allowedServiceIds);
        if (signal?.aborted) break;
        const localConfigs = await getDb()
          .select()
          .from(userConfigs)
          .where(eq(userConfigs.panelId, panelId));
        const existingIssueRows = await getDb()
          .select({
            kind: configReconciliationIssues.kind,
            configUsername: configReconciliationIssues.configUsername,
            status: configReconciliationIssues.status,
            remoteUserId: configReconciliationIssues.remoteUserId,
            localConfigId: configReconciliationIssues.localConfigId,
            localOwnerTelegramId: configReconciliationIssues.localOwnerTelegramId,
            remoteCreatedAt: configReconciliationIssues.remoteCreatedAt,
            lastSeenAt: configReconciliationIssues.lastSeenAt,
          })
          .from(configReconciliationIssues)
          .where(
            and(
              eq(configReconciliationIssues.panelId, panelId),
              inArray(configReconciliationIssues.status, ['open', 'ignored'])
            )
          );
        const existingIssueMap = new Map<string, ExistingIssueSnapshot>();
        for (const row of existingIssueRows) {
          existingIssueMap.set(`${row.kind}\0${row.configUsername}`, row);
        }
        const localResult = await this.reconcileLocalBindings(
          panelId,
          localConfigs,
          remoteUsers,
          scanStartedAt,
          allowedServiceIds !== null,
          existingIssueMap
        );
        localMissingRemote += localResult.missing;
        const remoteResult = await this.reconcileRemoteBindings(
          panelId,
          localConfigs,
          remoteUsers,
          scanStartedAt,
          allowedServiceIds,
          existingIssueMap
        );
        remoteUnbound += remoteResult.open;
        remoteIgnored += remoteResult.ignored;
        await this.resolveStaleObservations(panelId, scanStartedAt, {
          seenByKind: {
            ...(localResult.seenUsernames
              ? { local_missing_remote: localResult.seenUsernames }
              : {}),
            ...(remoteResult.seenUsernames ? { remote_unbound: remoteResult.seenUsernames } : {}),
          },
        });
      } catch (err) {
        failedPanels.push(panelId);
        logger.warn({ err, panelId }, 'Orphan reconciliation deferred for Rebecca panel');
      }
    }
    if (panelIds.length > 0 && failedPanels.length === panelIds.length) {
      throw new Error('ORPHAN_SCAN_ALL_PANELS_FAILED');
    }
    return { localMissingRemote, remoteUnbound, remoteIgnored, failedPanels };
  }

  async getQueueSummary(): Promise<OrphanQueueSummary> {
    const rows = await getDb()
      .select({
        kind: configReconciliationIssues.kind,
        status: configReconciliationIssues.status,
        value: count(),
      })
      .from(configReconciliationIssues)
      .where(sql`${configReconciliationIssues.status} IN ('open', 'ignored')`)
      .groupBy(configReconciliationIssues.kind, configReconciliationIssues.status);

    let remoteUnbound = 0;
    let localMissingRemote = 0;
    let ignored = 0;
    for (const row of rows) {
      const num = Number(row.value) || 0;
      if (row.status === 'ignored') {
        ignored += num;
      } else if (row.status === 'open') {
        if (row.kind === 'remote_unbound') remoteUnbound += num;
        else if (row.kind === 'local_missing_remote') localMissingRemote += num;
      }
    }
    return {
      openTotal: remoteUnbound + localMissingRemote,
      remoteUnbound,
      localMissingRemote,
      ignored,
    };
  }

  async listIssues(
    requestedPage = 1,
    pageSize = 8,
    options?: { filter?: OrphanIssueFilter; search?: string }
  ): Promise<{
    issues: ConfigReconciliationIssue[];
    total: number;
    page: number;
    totalPages: number;
  }> {
    const db = getDb();
    const safeSize = Math.max(1, Math.min(Math.floor(pageSize), 25));
    const whereClause = this.buildListIssuesWhere(options);
    const [[totalRow]] = await Promise.all([
      db.select({ value: count() }).from(configReconciliationIssues).where(whereClause),
    ]);
    const total = totalRow?.value ?? 0;
    const totalPages = Math.max(1, Math.ceil(total / safeSize));
    const page = Math.min(Math.max(1, Math.floor(requestedPage)), totalPages);
    const issues = await db
      .select()
      .from(configReconciliationIssues)
      .where(whereClause)
      .orderBy(asc(configReconciliationIssues.firstSeenAt))
      .limit(safeSize)
      .offset((page - 1) * safeSize);
    return { issues, total, page, totalPages };
  }

  private buildListIssuesWhere(options?: {
    filter?: OrphanIssueFilter;
    search?: string;
  }): SQL | undefined {
    const filter = options?.filter ?? 'all';
    const rawSearch = options?.search?.trim() ?? '';
    const conditions: SQL[] = [];

    if (filter === 'remote') {
      conditions.push(eq(configReconciliationIssues.status, 'open'));
      conditions.push(eq(configReconciliationIssues.kind, 'remote_unbound'));
    } else if (filter === 'local') {
      conditions.push(eq(configReconciliationIssues.status, 'open'));
      conditions.push(eq(configReconciliationIssues.kind, 'local_missing_remote'));
    } else if (filter === 'ignored') {
      conditions.push(eq(configReconciliationIssues.status, 'ignored'));
    } else if (rawSearch.length > 0) {
      conditions.push(sql`${configReconciliationIssues.status} IN ('open', 'ignored')`);
    } else {
      conditions.push(eq(configReconciliationIssues.status, 'open'));
    }

    if (rawSearch.length > 0) {
      const escaped = rawSearch.replace(/[\\%_]/g, '\\$&');
      const numericId =
        /^[1-9]\d{4,14}$/u.test(rawSearch) && Number.isSafeInteger(Number(rawSearch))
          ? Number(rawSearch)
          : undefined;
      if (numericId !== undefined) {
        conditions.push(
          or(
            ilike(configReconciliationIssues.configUsername, `%${escaped}%`),
            eq(configReconciliationIssues.localOwnerTelegramId, numericId)
          )!
        );
      } else {
        conditions.push(ilike(configReconciliationIssues.configUsername, `%${escaped}%`));
      }
    }

    return conditions.length === 1 ? conditions[0] : and(...conditions);
  }

  async getRemoteServiceSnapshot(
    panelId: string,
    configUsername: string,
    remoteUserId?: number | null
  ): Promise<RemoteOrphanSnapshot | null> {
    try {
      const remote = await rebeccaGetUser(this.panels.getService(panelId), {
        username: configUsername,
        remoteUserId,
      });
      if (!remote || remote.status === 'deleted') return null;
      return {
        status: remote.status,
        usedTraffic: remote.used_traffic ?? 0,
        dataLimit: remote.data_limit ?? null,
        expire: remote.expire ?? null,
        onlineAt: remote.online_at ?? null,
        createdAt: remote.created_at ?? null,
        note: remote.note?.trim() ? remote.note.trim() : null,
        serviceId: remote.service_id ?? null,
      };
    } catch {
      return null;
    }
  }

  async getIssue(issueId: string): Promise<ConfigReconciliationIssue | undefined> {
    const [issue] = await getDb()
      .select()
      .from(configReconciliationIssues)
      .where(eq(configReconciliationIssues.id, issueId))
      .limit(1);
    return issue;
  }

  private async assertNoActiveConfigReferences(
    panelId: string,
    configUsername: string
  ): Promise<void> {
    const db = getDb();
    const [activePurchase] = await db
      .select({ id: purchaseIntents.id })
      .from(purchaseIntents)
      .where(
        and(
          eq(purchaseIntents.panelId, panelId),
          eq(purchaseIntents.configUsername, configUsername),
          inArray(purchaseIntents.status, [
            'pending',
            'reconciliation_required',
            'needs_manual_review',
          ])
        )
      )
      .limit(1);
    if (activePurchase) throw new Error('ORPHAN_CONFIG_HAS_ACTIVE_REFERENCES');

    const [activeRefund] = await db
      .select({ id: refundIntents.id })
      .from(refundIntents)
      .where(
        and(
          eq(refundIntents.panelId, panelId),
          eq(refundIntents.configUsername, configUsername),
          inArray(refundIntents.status, ['pending', 'reconciliation_required'])
        )
      )
      .limit(1);
    if (activeRefund) throw new Error('ORPHAN_CONFIG_HAS_ACTIVE_REFERENCES');

    const [activeTrial] = await db
      .select({ telegramId: trialClaims.telegramId })
      .from(trialClaims)
      .where(
        and(
          eq(trialClaims.panelId, panelId),
          eq(trialClaims.configUsername, configUsername),
          inArray(trialClaims.status, ['pending', 'compensating', 'review_required'])
        )
      )
      .limit(1);
    if (activeTrial) throw new Error('ORPHAN_CONFIG_HAS_ACTIVE_REFERENCES');

    const [unclaimedGrant] = await db
      .select({ id: pendingUsernameGrants.id })
      .from(pendingUsernameGrants)
      .where(
        and(
          eq(pendingUsernameGrants.assignedConfigPanelId, panelId),
          eq(pendingUsernameGrants.assignedConfigUsername, configUsername),
          isNull(pendingUsernameGrants.claimedAt)
        )
      )
      .limit(1);
    if (unclaimedGrant) throw new Error('ORPHAN_CONFIG_HAS_ACTIVE_REFERENCES');
  }

  async removeLocalMissing(issueId: string, actorTelegramId: number): Promise<boolean> {
    const db = getDb();
    const [issue] = await db
      .select()
      .from(configReconciliationIssues)
      .where(
        and(
          eq(configReconciliationIssues.id, issueId),
          eq(configReconciliationIssues.kind, 'local_missing_remote'),
          eq(configReconciliationIssues.status, 'open')
        )
      )
      .limit(1);
    if (!issue) return false;

    const removed = await withConfigLock(issue.panelId, issue.configUsername, async (lease) => {
      await this.assertNoActiveConfigReferences(issue.panelId, issue.configUsername);

      // Re-check immediately before removing the local binding. A remote account
      // with the same username only cancels the issue when it is provably the
      // SAME incarnation; a recreated username must not keep a stale local owner.
      try {
        const remote = await rebeccaGetUser(this.panels.getService(issue.panelId), {
          username: issue.configUsername,
          remoteUserId: issue.remoteUserId,
        });
        if (remote.status !== 'deleted') {
          const [local] = await db
            .select()
            .from(userConfigs)
            .where(
              issue.localConfigId
                ? eq(userConfigs.id, issue.localConfigId)
                : and(
                    eq(userConfigs.panelId, issue.panelId),
                    eq(userConfigs.configUsername, issue.configUsername)
                  )
            )
            .limit(1);
          if (local) {
            try {
              await verifyOrEstablishConfigIncarnation(local, remote);
              await db
                .update(configReconciliationIssues)
                .set({ status: 'resolved', resolvedAt: new Date(), lastSeenAt: new Date() })
                .where(eq(configReconciliationIssues.id, issue.id));
              throw new Error('ORPHAN_REMOTE_REAPPEARED');
            } catch (err) {
              if (
                err instanceof ConfigIncarnationMismatchError ||
                err instanceof ConfigIncarnationUnverifiedError
              ) {
                // This is exactly the stale/recreated case the issue represents;
                // continue and remove only the local binding below.
              } else {
                throw err;
              }
            }
          }
        }
      } catch (err) {
        if (!(err instanceof RebeccaApiError && err.status === 404)) throw err;
      }

      lease.assertLeaseHeld();
      return db.transaction(async (tx) => {
        const deleteCondition = issue.localConfigId
          ? and(
              eq(userConfigs.id, issue.localConfigId),
              ...(issue.localOwnerTelegramId
                ? [eq(userConfigs.telegramId, issue.localOwnerTelegramId)]
                : [])
            )
          : and(
              eq(userConfigs.panelId, issue.panelId),
              eq(userConfigs.configUsername, issue.configUsername),
              ...(issue.localOwnerTelegramId
                ? [eq(userConfigs.telegramId, issue.localOwnerTelegramId)]
                : [])
            );
        const [deleted] = await tx
          .delete(userConfigs)
          .where(deleteCondition)
          .returning({ id: userConfigs.id });
        if (!deleted) throw new Error('ORPHAN_LOCAL_BINDING_CHANGED');

        await tx
          .delete(notificationDeliveries)
          .where(
            and(
              eq(notificationDeliveries.panelId, issue.panelId),
              eq(notificationDeliveries.configUsername, issue.configUsername)
            )
          );
        const [resolved] = await tx
          .update(configReconciliationIssues)
          .set({ status: 'resolved', resolvedAt: new Date(), lastSeenAt: new Date() })
          .where(
            and(
              eq(configReconciliationIssues.id, issue.id),
              eq(configReconciliationIssues.status, 'open')
            )
          )
          .returning({ id: configReconciliationIssues.id });
        if (!resolved) throw new Error('ORPHAN_ISSUE_CHANGED');

        if (issue.localOwnerTelegramId) {
          await tx
            .update(users)
            .set({
              activeSubscriptionCount: activeConfigCountSql(issue.localOwnerTelegramId),
              updatedAt: new Date(),
            })
            .where(eq(users.telegramId, issue.localOwnerTelegramId));
        }
        await tx.insert(auditLogs).values({
          id: `audit_${Date.now()}_${crypto.randomBytes(3).toString('hex')}`,
          actorTelegramId,
          action: 'orphan_local_binding_removed',
          entityType: 'config_reconciliation_issue',
          entityId: issue.id,
          targetTelegramId: issue.localOwnerTelegramId,
          metadata: JSON.stringify({
            panelId: issue.panelId,
            configUsername: issue.configUsername,
          }),
        });
        return true;
      });
    });

    if (removed && issue.localOwnerTelegramId) {
      this.notifyInvalidation(issue.localOwnerTelegramId);
    }
    return removed;
  }

  async assignRemoteUnbound(
    issueId: string,
    targetTelegramId: number,
    actorTelegramId: number
  ): Promise<{ configId: string; configUsername: string } | null> {
    const db = getDb();
    const [issue] = await db
      .select()
      .from(configReconciliationIssues)
      .where(
        and(
          eq(configReconciliationIssues.id, issueId),
          eq(configReconciliationIssues.kind, 'remote_unbound'),
          sql`${configReconciliationIssues.status} IN ('open', 'ignored')`
        )
      )
      .limit(1);
    if (!issue) return null;

    const assigned = await withConfigLock(issue.panelId, issue.configUsername, async (lease) => {
      const [target] = await db
        .select({ telegramId: users.telegramId, isBanned: users.isBanned })
        .from(users)
        .where(eq(users.telegramId, targetTelegramId))
        .limit(1);
      if (!target) throw new Error('ORPHAN_TARGET_NOT_FOUND');
      if (target.isBanned) throw new Error('ORPHAN_TARGET_BANNED');

      await this.assertNoActiveConfigReferences(issue.panelId, issue.configUsername);

      const remote = await rebeccaGetUser(this.panels.getService(issue.panelId), {
        username: issue.configUsername,
        remoteUserId: issue.remoteUserId,
      });
      if (remote.status === 'deleted') throw new Error('ORPHAN_REMOTE_DELETED');
      if (
        hasValidRemoteUserId(issue.remoteUserId) &&
        hasValidRemoteUserId(remote.id) &&
        issue.remoteUserId !== remote.id
      ) {
        throw new Error('ORPHAN_REMOTE_CHANGED');
      }
      const remoteCreatedAt = remoteFingerprint(remote);
      if (issue.remoteCreatedAt && issue.remoteCreatedAt !== remoteCreatedAt) {
        await this.upsertIssue({
          panelId: issue.panelId,
          kind: 'remote_unbound',
          configUsername: remote.username || issue.configUsername,
          remoteUserId: hasValidRemoteUserId(remote.id) ? remote.id : null,
          remoteCreatedAt,
          seenAt: new Date(),
        });
        throw new Error('ORPHAN_REMOTE_CHANGED');
      }

      let resolvedServiceId = (await this.panels.resolveTarget(issue.panelId)).serviceId;
      if (remote.service_id && remote.service_id !== resolvedServiceId) {
        const [knownService] = await db
          .select({ serviceId: rebeccaPanelServices.serviceId })
          .from(rebeccaPanelServices)
          .where(
            and(
              eq(rebeccaPanelServices.panelId, issue.panelId),
              eq(rebeccaPanelServices.serviceId, remote.service_id)
            )
          )
          .limit(1);
        if (knownService) {
          resolvedServiceId = knownService.serviceId;
        }
      }

      const configId = `uc_${Date.now()}_${crypto.randomBytes(2).toString('hex')}`;
      const subUrl = remote.subscription_url || Object.values(remote.subscription_urls ?? {})[0];
      const observedAt = new Date();

      lease.assertLeaseHeld();
      return db.transaction(async (tx) => {
        const [existing] = await tx
          .select({ id: userConfigs.id })
          .from(userConfigs)
          .where(
            and(
              eq(userConfigs.panelId, issue.panelId),
              eq(userConfigs.configUsername, issue.configUsername)
            )
          )
          .limit(1);
        if (existing) throw new Error('ORPHAN_ALREADY_BOUND');

        await tx.insert(userConfigs).values({
          id: configId,
          telegramId: targetTelegramId,
          panelId: issue.panelId,
          serviceId: resolvedServiceId,
          configUsername: remote.username || issue.configUsername,
          ...(hasValidRemoteUserId(remote.id)
            ? { remoteUserId: remote.id }
            : hasValidRemoteUserId(issue.remoteUserId)
              ? { remoteUserId: issue.remoteUserId }
              : {}),
          subUrl,
          isClaimed: true,
          claimedAt: observedAt,
          remoteCreatedAt,
          ...observedConfigLifecycle(remote, observedAt),
        });
        await tx
          .update(configReconciliationIssues)
          .set({ status: 'resolved', resolvedAt: observedAt, lastSeenAt: observedAt })
          .where(eq(configReconciliationIssues.id, issue.id));
        await tx
          .update(users)
          .set({
            activeSubscriptionCount: activeConfigCountSql(targetTelegramId),
            updatedAt: observedAt,
          })
          .where(eq(users.telegramId, targetTelegramId));
        await tx.insert(auditLogs).values({
          id: `audit_${Date.now()}_${crypto.randomBytes(3).toString('hex')}`,
          actorTelegramId,
          action: 'orphan_remote_service_assigned',
          entityType: 'config_reconciliation_issue',
          entityId: issue.id,
          targetTelegramId,
          metadata: JSON.stringify({
            panelId: issue.panelId,
            configUsername: issue.configUsername,
            configId,
          }),
        });
        return { configId, configUsername: issue.configUsername };
      });
    });

    this.notifyInvalidation(targetTelegramId);
    return assigned;
  }

  async ignoreIssue(issueId: string, actorTelegramId: number): Promise<boolean> {
    const [updated] = await getDb()
      .update(configReconciliationIssues)
      .set({ status: 'ignored', resolvedAt: new Date(), lastSeenAt: new Date() })
      .where(
        and(
          eq(configReconciliationIssues.id, issueId),
          eq(configReconciliationIssues.status, 'open')
        )
      )
      .returning({ configUsername: configReconciliationIssues.configUsername });
    if (!updated) return false;
    await getDb()
      .insert(auditLogs)
      .values({
        id: `audit_${Date.now()}_${crypto.randomBytes(3).toString('hex')}`,
        actorTelegramId,
        action: 'orphan_issue_ignored',
        entityType: 'config_reconciliation_issue',
        entityId: issueId,
        metadata: JSON.stringify({ configUsername: updated.configUsername }),
      });
    return true;
  }

  async unignoreIssue(issueId: string, actorTelegramId: number): Promise<boolean> {
    const [updated] = await getDb()
      .update(configReconciliationIssues)
      .set({ status: 'open', resolvedAt: null, lastSeenAt: new Date() })
      .where(
        and(
          eq(configReconciliationIssues.id, issueId),
          eq(configReconciliationIssues.status, 'ignored')
        )
      )
      .returning({ configUsername: configReconciliationIssues.configUsername });
    if (!updated) return false;
    await getDb()
      .insert(auditLogs)
      .values({
        id: `audit_${Date.now()}_${crypto.randomBytes(3).toString('hex')}`,
        actorTelegramId,
        action: 'orphan_issue_reopened',
        entityType: 'config_reconciliation_issue',
        entityId: issueId,
        metadata: JSON.stringify({ configUsername: updated.configUsername }),
      });
    return true;
  }

  async removeAllLocalMissing(actorTelegramId: number): Promise<{
    removed: number;
    reappeared: number;
    failed: number;
  }> {
    const openLocalIssues = await getDb()
      .select({ id: configReconciliationIssues.id })
      .from(configReconciliationIssues)
      .where(
        and(
          eq(configReconciliationIssues.kind, 'local_missing_remote'),
          eq(configReconciliationIssues.status, 'open')
        )
      )
      .orderBy(asc(configReconciliationIssues.firstSeenAt));

    let removed = 0;
    let reappeared = 0;
    let failed = 0;
    for (const row of openLocalIssues) {
      try {
        const ok = await this.removeLocalMissing(row.id, actorTelegramId);
        if (ok) removed += 1;
      } catch (err) {
        if (err instanceof Error && err.message === 'ORPHAN_REMOTE_REAPPEARED') {
          reappeared += 1;
        } else {
          failed += 1;
        }
      }
    }
    return { removed, reappeared, failed };
  }

  /**
   * Treat every currently-unbound Rebecca service as pre-existing/manual.
   *
   * This is deliberately non-destructive: no Rebecca service or local binding
   * is deleted, created, or reassigned. The Rebecca `created_at` value is kept
   * as an incarnation fingerprint, so if a service is later deleted and a new
   * service reuses the same username, the new incarnation is surfaced again.
   */
  async establishRemoteBaseline(
    actorTelegramId: number,
    options: ReconciliationScanOptions = {}
  ): Promise<{
    remoteTotal: number;
    alreadyBound: number;
    ignoredUnbound: number;
  }> {
    const serviceScoped = options.serviceScoped ?? true;
    let remoteTotal = 0;
    let alreadyBound = 0;
    let ignoredUnbound = 0;
    for (const panelId of this.panels.getEnabledPanelIds()) {
      if (options.signal?.aborted) break;
      const establishedAt = new Date();
      const allowedServiceIds = this.resolveAllowedServiceIds(panelId, serviceScoped);
      const remoteUsers = await this.listAllRemoteUsers(panelId, options.signal, allowedServiceIds);
      if (options.signal?.aborted) break;
      // Legacy-incarnation verification needs the old local subscription URL
      // and owner metadata as continuity evidence. Load the complete binding
      // rather than only username/fingerprint so safe rows can be upgraded in
      // place while ambiguous rows remain fail-closed.
      const localConfigs = await getDb()
        .select()
        .from(userConfigs)
        .where(eq(userConfigs.panelId, panelId));
      const currentRemoteById = new Map<number, RebeccaUsersResponse['users'][number]>();
      const currentRemoteByUsername = new Map<string, RebeccaUsersResponse['users']>();
      for (const remote of remoteUsers) {
        if (remote.status === 'deleted') continue;
        if (hasValidRemoteUserId(remote.id)) currentRemoteById.set(remote.id, remote);
        const bucket = currentRemoteByUsername.get(remote.username) ?? [];
        bucket.push(remote);
        currentRemoteByUsername.set(remote.username, bucket);
      }
      for (const local of localConfigs) {
        if (local.remoteCreatedAt?.startsWith('created:')) continue;
        const remote = selectBulkRemoteCandidate(local, {
          byId: currentRemoteById,
          byUsername: currentRemoteByUsername,
        });
        if (!remote) continue;
        try {
          local.remoteCreatedAt = await this.verifyReconciliationIncarnation(
            panelId,
            local,
            remote
          );
        } catch (err) {
          if (isRemoteIncarnationUnavailableError(err)) {
            logger.warn(
              { panelId, configUsername: local.configUsername },
              'Skipping baseline incarnation check for remote user without incarnation fingerprint'
            );
            continue;
          }
          if (
            !(err instanceof ConfigIncarnationMismatchError) &&
            !(err instanceof ConfigIncarnationUnverifiedError)
          ) {
            throw err;
          }
        }
      }
      const boundById = new Map<number, typeof userConfigs.$inferSelect>();
      const boundByUsername = new Map<string, typeof userConfigs.$inferSelect>();
      for (const config of localConfigs) {
        if (hasValidRemoteUserId(config.remoteUserId)) boundById.set(config.remoteUserId, config);
        boundByUsername.set(config.configUsername, config);
      }
      const currentRemote = remoteUsers.filter((remote) => {
        if (remote.status === 'deleted') return false;
        if (
          allowedServiceIds &&
          typeof remote.service_id === 'number' &&
          !allowedServiceIds.has(remote.service_id)
        ) {
          return false;
        }
        return true;
      });
      const unbound: Array<{ remote: RebeccaUsersResponse['users'][number]; fingerprint: string }> =
        [];
      for (const remote of currentRemote) {
        let fingerprint: string;
        try {
          fingerprint = remoteFingerprint(remote);
        } catch (err) {
          if (isRemoteIncarnationUnavailableError(err)) {
            logger.warn(
              { panelId, configUsername: remote.username },
              'Skipping baseline record because remote incarnation fingerprint is unavailable'
            );
            continue;
          }
          throw err;
        }
        const local =
          (hasValidRemoteUserId(remote.id) ? boundById.get(remote.id) : undefined) ??
          boundByUsername.get(remote.username);
        if (!local || local.remoteCreatedAt == null || local.remoteCreatedAt !== fingerprint) {
          unbound.push({ remote, fingerprint });
        }
      }

      if (options.signal?.aborted) break;

      // Deduplicate by username so panels carrying multiple remote accounts with
      // the same username never trigger PostgreSQL 21000 (`ON CONFLICT DO UPDATE
      // command cannot affect row a second time`) within one batch INSERT.
      const dedupedUnboundMap = new Map<
        string,
        { remote: RebeccaUsersResponse['users'][number]; fingerprint: string }
      >();
      for (const entry of unbound) {
        dedupedUnboundMap.set(entry.remote.username, entry);
      }
      const dedupedUnbound = Array.from(dedupedUnboundMap.values());

      await getDb().transaction(async (tx) => {
        for (let i = 0; i < dedupedUnbound.length; i += UPSERT_BATCH_SIZE) {
          const chunk = dedupedUnbound.slice(i, i + UPSERT_BATCH_SIZE);
          await tx
            .insert(configReconciliationIssues)
            .values(
              chunk.map(({ remote, fingerprint }) => ({
                panelId,
                kind: 'remote_unbound' as const,
                configUsername: remote.username,
                remoteUserId: hasValidRemoteUserId(remote.id) ? remote.id : null,
                remoteCreatedAt: fingerprint,
                status: 'ignored' as const,
                firstSeenAt: establishedAt,
                lastSeenAt: establishedAt,
                resolvedAt: establishedAt,
              }))
            )
            .onConflictDoUpdate({
              target: [
                configReconciliationIssues.panelId,
                configReconciliationIssues.kind,
                configReconciliationIssues.configUsername,
              ],
              set: {
                localConfigId: null,
                localOwnerTelegramId: null,
                remoteUserId: sql`excluded.remote_user_id`,
                remoteCreatedAt: sql`excluded.remote_created_at`,
                status: 'ignored',
                lastSeenAt: establishedAt,
                resolvedAt: establishedAt,
              },
            });
        }

        await tx.insert(auditLogs).values({
          id: `audit_${Date.now()}_${crypto.randomBytes(3).toString('hex')}`,
          actorTelegramId,
          action: 'orphan_remote_baseline_established',
          entityType: 'config_reconciliation_baseline',
          entityId: `${panelId}:${establishedAt.toISOString()}`,
          metadata: JSON.stringify({
            panelId,
            serviceScoped,
            remoteTotal: currentRemote.length,
            alreadyBound: currentRemote.length - unbound.length,
            ignoredUnbound: unbound.length,
          }),
        });
      });

      if (options.signal?.aborted) break;

      // Close stale open remote-only observations that were not part of this
      // complete Rebecca snapshot. Local→missing observations are untouched here.
      await this.resolveStaleObservations(panelId, establishedAt, { includeLocalMissing: false });
      remoteTotal += currentRemote.length;
      alreadyBound += currentRemote.length - unbound.length;
      ignoredUnbound += unbound.length;
    }

    return { remoteTotal, alreadyBound, ignoredUnbound };
  }

  private async listAllRemoteUsers(
    panelId: string,
    signal?: AbortSignal,
    allowedServiceIds?: Set<number> | null
  ): Promise<RebeccaUsersResponse['users']> {
    const byKey = new Map<string, RebeccaUsersResponse['users'][number]>();
    const service = this.panels.getService(panelId);
    const limit = 200;

    const recordPage = (usersPage: RebeccaUsersResponse['users']) => {
      for (const user of usersPage) {
        const key = hasValidRemoteUserId(user.id) ? `id:${user.id}` : `u:${user.username}`;
        byKey.set(key, user);
      }
    };

    if (allowedServiceIds && allowedServiceIds.size > 0 && allowedServiceIds.size <= 10) {
      let useServiceEndpoint = typeof service.listServiceUsers === 'function';
      for (const serviceId of allowedServiceIds) {
        let offset = 0;
        for (;;) {
          if (signal?.aborted) break;
          let page: RebeccaUsersResponse;
          if (useServiceEndpoint) {
            try {
              page = await service.listServiceUsers(serviceId, { offset, limit, links: false });
            } catch (err) {
              if (
                err instanceof RebeccaApiError &&
                (err.status === 404 || err.status === 405 || err.status === 501)
              ) {
                useServiceEndpoint = false;
                page = await service.getUsers(offset, limit, undefined, undefined, false, {
                  serviceId,
                });
              } else {
                throw err;
              }
            }
          } else {
            page = await service.getUsers(offset, limit, undefined, undefined, false, {
              serviceId,
            });
          }
          recordPage(page.users);
          offset += page.users.length;
          if (page.users.length === 0 || offset >= page.total) break;
        }
        if (signal?.aborted) break;
      }
      return Array.from(byKey.values());
    }

    let offset = 0;
    for (;;) {
      if (signal?.aborted) break;
      const page = await service.getUsers(offset, limit, undefined, undefined, false);
      recordPage(page.users);
      offset += page.users.length;
      if (page.users.length === 0 || offset >= page.total) break;
    }
    return Array.from(byKey.values());
  }

  private async reconcileLocalBindings(
    panelId: string,
    localConfigs: Array<typeof userConfigs.$inferSelect>,
    remoteUsers: RebeccaUsersResponse['users'],
    scanStartedAt: Date,
    serviceFilteredScan = false,
    existingIssueMap?: Map<string, ExistingIssueSnapshot>
  ): Promise<{ missing: number; seenUsernames: Set<string> | null }> {
    const db = getDb();
    const service = this.panels.getService(panelId);
    const remoteById = new Map<number, RebeccaUsersResponse['users'][number]>();
    const remoteByUsername = new Map<string, RebeccaUsersResponse['users']>();
    for (const user of remoteUsers) {
      if (hasValidRemoteUserId(user.id)) remoteById.set(user.id, user);
      const bucket = remoteByUsername.get(user.username) ?? [];
      bucket.push(user);
      remoteByUsername.set(user.username, bucket);
    }
    const localUsernames = new Set(localConfigs.map((cfg) => cfg.configUsername));
    const affectedTelegramIds = new Set<number>();
    const missingIssuesToUpsert: UpsertIssueInput[] = [];
    const healedLocalUsernames: string[] = [];
    let missing = 0;
    for (const config of localConfigs) {
      let remote: RebeccaUsersResponse['users'][number] | undefined = selectBulkRemoteCandidate(
        config,
        { byId: remoteById, byUsername: remoteByUsername }
      );

      // If the panel scan was filtered by allowed service IDs, confirm an absent
      // local config individually before marking it deleted (e.g. moved service).
      if (!remote && serviceFilteredScan) {
        try {
          const direct = await rebeccaGetUser(service, {
            username: config.configUsername,
            remoteUserId: config.remoteUserId,
          });
          remote = direct;
        } catch (err) {
          if (
            err instanceof RebeccaApiError &&
            err.status === 409 &&
            !hasValidRemoteUserId(config.remoteUserId)
          ) {
            const candidates = await rebeccaResolveAmbiguousUsername(
              service,
              config.configUsername
            );
            const matched = await matchRemoteCandidateForConfig(config, candidates, service);
            if (matched) {
              remote = matched;
            }
          } else if (!(err instanceof RebeccaApiError && err.status === 404)) {
            throw err;
          }
        }
      }

      let isVerified = false;
      let skipUnavailableIncarnation = false;
      if (remote && remote.status !== 'deleted') {
        try {
          config.remoteCreatedAt = await this.verifyReconciliationIncarnation(
            panelId,
            config,
            remote
          );
          isVerified = true;
        } catch (err) {
          if (isRemoteIncarnationUnavailableError(err)) {
            logger.warn(
              { panelId, configUsername: config.configUsername },
              'Skipping local reconciliation record because remote incarnation fingerprint is unavailable'
            );
            skipUnavailableIncarnation = true;
          } else if (
            !(err instanceof ConfigIncarnationMismatchError) &&
            !(err instanceof ConfigIncarnationUnverifiedError)
          ) {
            throw err;
          }
        }
      }
      if (skipUnavailableIncarnation) continue;
      if (!remote || remote.status === 'deleted' || !isVerified) {
        // Protect purchases created AFTER remote pagination started from being
        // falsely marked `deleted` simply because their page was fetched earlier.
        if (
          !remote &&
          config.createdAt instanceof Date &&
          config.createdAt.getTime() > scanStartedAt.getTime()
        ) {
          continue;
        }
        missing += 1;
        if (config.panelStatus !== 'deleted') {
          affectedTelegramIds.add(config.telegramId);
          await db
            .update(userConfigs)
            .set(deletedConfigLifecycle(scanStartedAt))
            .where(
              and(
                eq(userConfigs.id, config.id),
                or(isNull(userConfigs.lastSyncedAt), lt(userConfigs.lastSyncedAt, scanStartedAt))
              )
            );
        }
        missingIssuesToUpsert.push({
          panelId,
          kind: 'local_missing_remote',
          configUsername: config.configUsername,
          remoteUserId: config.remoteUserId ?? null,
          localConfigId: config.id,
          localOwnerTelegramId: config.telegramId,
          seenAt: scanStartedAt,
        });
        continue;
      }

      // Detect and safely synchronize verified remote username renames (matched via remote_user_id).
      let renamedFrom: string | null = null;
      let renamedTo: string | null = null;
      if (
        hasValidRemoteUserId(remote.id) &&
        hasValidRemoteUserId(config.remoteUserId) &&
        remote.id === config.remoteUserId &&
        remote.username &&
        remote.username !== config.configUsername &&
        !localUsernames.has(remote.username)
      ) {
        renamedFrom = config.configUsername;
        renamedTo = remote.username;
        localUsernames.delete(config.configUsername);
        localUsernames.add(remote.username);
        config.configUsername = remote.username;
      }

      healedLocalUsernames.push(config.configUsername);
      if (renamedFrom) healedLocalUsernames.push(renamedFrom);
      const nextRemoteUserId =
        hasValidRemoteUserId(remote.id) && !hasValidRemoteUserId(config.remoteUserId)
          ? remote.id
          : undefined;
      const lifecyclePayload = {
        ...(renamedTo ? { configUsername: renamedTo } : {}),
        ...(nextRemoteUserId !== undefined ? { remoteUserId: nextRemoteUserId } : {}),
        ...observedConfigLifecycle(remote, scanStartedAt, config),
        subUrl: remote.subscription_url || config.subUrl,
      };
      const lifecycleChanged = hasConfigLifecycleChanged(config, lifecyclePayload);
      const heartbeatDue = isConfigSyncHeartbeatDue(config.lastSyncedAt, scanStartedAt);
      if (lifecycleChanged || heartbeatDue) {
        if (
          (config.panelStatus ?? null) !== (lifecyclePayload.panelStatus ?? null) ||
          Boolean(renamedTo) ||
          nextRemoteUserId !== undefined
        ) {
          affectedTelegramIds.add(config.telegramId);
        }
        await db
          .update(userConfigs)
          .set(lifecyclePayload)
          .where(
            and(
              eq(userConfigs.id, config.id),
              or(isNull(userConfigs.lastSyncedAt), lt(userConfigs.lastSyncedAt, scanStartedAt))
            )
          );
      }
      if (renamedFrom && renamedTo) {
        await migrateNotificationDeliveriesOnRename(db, {
          telegramId: config.telegramId,
          panelId,
          fromUsername: renamedFrom,
          toUsername: renamedTo,
          observedAt: scanStartedAt,
        });
        logger.info(
          { panelId, configId: config.id, remoteUserId: remote.id, renamedFrom, renamedTo },
          'Synchronized remote username rename during reconciliation scan'
        );
      }
    }

    const canDiffGuardLocal = missingIssuesToUpsert.length <= MAX_DIFF_GUARD_SEEN_KEYS;
    if (missingIssuesToUpsert.length > 0) {
      await this.batchUpsertIssues(
        missingIssuesToUpsert,
        canDiffGuardLocal ? existingIssueMap : undefined
      );
    }

    const healedCandidates = existingIssueMap
      ? healedLocalUsernames.filter((username) =>
          existingIssueMap.has(`local_missing_remote\0${username}`)
        )
      : healedLocalUsernames;
    for (let i = 0; i < healedCandidates.length; i += UPSERT_BATCH_SIZE) {
      const chunk = healedCandidates.slice(i, i + UPSERT_BATCH_SIZE);
      await db
        .update(configReconciliationIssues)
        .set({ status: 'resolved', resolvedAt: scanStartedAt, lastSeenAt: scanStartedAt })
        .where(
          and(
            eq(configReconciliationIssues.kind, 'local_missing_remote'),
            eq(configReconciliationIssues.panelId, panelId),
            inArray(configReconciliationIssues.configUsername, chunk),
            sql`${configReconciliationIssues.status} IN ('open', 'ignored')`
          )
        );
    }

    const countUpdatedAt = new Date();
    for (const telegramId of affectedTelegramIds) {
      await db
        .update(users)
        .set({
          activeSubscriptionCount: activeConfigCountSql(telegramId),
          updatedAt: countUpdatedAt,
        })
        .where(eq(users.telegramId, telegramId));
      this.notifyInvalidation(telegramId);
    }
    return {
      missing,
      seenUsernames: canDiffGuardLocal
        ? new Set(missingIssuesToUpsert.map((item) => item.configUsername))
        : null,
    };
  }

  private async reconcileRemoteBindings(
    panelId: string,
    localConfigs: Array<typeof userConfigs.$inferSelect>,
    remoteUsers: RebeccaUsersResponse['users'],
    scanStartedAt: Date,
    allowedServiceIds: Set<number> | null,
    existingIssueMap?: Map<string, ExistingIssueSnapshot>
  ): Promise<{ open: number; ignored: number; seenUsernames: Set<string> | null }> {
    const db = getDb();
    const boundById = new Map<number, typeof userConfigs.$inferSelect>();
    const boundByUsername = new Map<string, typeof userConfigs.$inferSelect>();
    for (const config of localConfigs) {
      if (hasValidRemoteUserId(config.remoteUserId)) boundById.set(config.remoteUserId, config);
      boundByUsername.set(config.configUsername, config);
    }
    const resolvedRemoteUsernames: string[] = [];
    const unboundIssuesToUpsert: UpsertIssueInput[] = [];

    for (const remote of remoteUsers) {
      if (remote.status === 'deleted') continue;
      if (
        allowedServiceIds &&
        typeof remote.service_id === 'number' &&
        !allowedServiceIds.has(remote.service_id)
      ) {
        continue;
      }
      let fingerprint: string;
      try {
        fingerprint = remoteFingerprint(remote);
      } catch (err) {
        if (isRemoteIncarnationUnavailableError(err)) {
          logger.warn(
            { panelId, configUsername: remote.username },
            'Skipping remote reconciliation record because incarnation fingerprint is unavailable'
          );
          continue;
        }
        throw err;
      }
      const local =
        (hasValidRemoteUserId(remote.id) ? boundById.get(remote.id) : undefined) ??
        boundByUsername.get(remote.username);
      const isBoundMatch =
        local && local.remoteCreatedAt != null && local.remoteCreatedAt === fingerprint;
      if (isBoundMatch) {
        resolvedRemoteUsernames.push(remote.username);
        continue;
      }
      unboundIssuesToUpsert.push({
        panelId,
        kind: 'remote_unbound',
        configUsername: remote.username,
        remoteUserId: hasValidRemoteUserId(remote.id) ? remote.id : null,
        remoteCreatedAt: fingerprint,
        seenAt: scanStartedAt,
      });
    }

    // Only resolve `remote_unbound` issues for usernames that have ZERO remaining
    // unbound remote records on this panel; otherwise duplicate-username users where
    // one record is bound and another is ignored would be flipped to `resolved` and
    // immediately reopened on every scan.
    const unboundUsernameSet = new Set(unboundIssuesToUpsert.map((item) => item.configUsername));
    const strictlyResolvedUsernames = resolvedRemoteUsernames.filter(
      (username) => !unboundUsernameSet.has(username)
    );
    const resolvedCandidates = existingIssueMap
      ? strictlyResolvedUsernames.filter((username) =>
          existingIssueMap.has(`remote_unbound\0${username}`)
        )
      : strictlyResolvedUsernames;
    for (let i = 0; i < resolvedCandidates.length; i += UPSERT_BATCH_SIZE) {
      const chunk = resolvedCandidates.slice(i, i + UPSERT_BATCH_SIZE);
      await db
        .update(configReconciliationIssues)
        .set({ status: 'resolved', resolvedAt: scanStartedAt, lastSeenAt: scanStartedAt })
        .where(
          and(
            eq(configReconciliationIssues.kind, 'remote_unbound'),
            eq(configReconciliationIssues.panelId, panelId),
            inArray(configReconciliationIssues.configUsername, chunk),
            sql`${configReconciliationIssues.status} IN ('open', 'ignored')`
          )
        );
    }

    let open = 0;
    let ignored = 0;
    const canDiffGuardRemote = unboundIssuesToUpsert.length <= MAX_DIFF_GUARD_SEEN_KEYS;
    if (unboundIssuesToUpsert.length > 0) {
      const statuses = await this.batchUpsertIssues(
        unboundIssuesToUpsert,
        canDiffGuardRemote ? existingIssueMap : undefined
      );
      for (const status of statuses) {
        if (status === 'ignored') ignored += 1;
        else open += 1;
      }
    }
    return {
      open,
      ignored,
      seenUsernames: canDiffGuardRemote
        ? new Set(unboundIssuesToUpsert.map((item) => item.configUsername))
        : null,
    };
  }

  private async verifyReconciliationIncarnation(
    panelId: string,
    config: typeof userConfigs.$inferSelect,
    remote: RebeccaUsersResponse['users'][number]
  ): Promise<string> {
    try {
      return await verifyOrEstablishConfigIncarnation(config, remote);
    } catch (err) {
      if (!(err instanceof ConfigIncarnationUnverifiedError)) throw err;

      // List responses do not include Rebecca's ownership note. Most legacy
      // rows are proven from their cached subscription URL without this extra
      // request; only ambiguous rows pay for one detail lookup so a purchase or
      // trial marker can still recover a legitimate pre-migration binding.
      const detail = await rebeccaGetUser(this.panels.getService(panelId), {
        username: config.configUsername,
        remoteUserId: config.remoteUserId ?? remote.id,
      });
      return verifyOrEstablishConfigIncarnation(config, detail);
    }
  }

  private async resolveStaleObservations(
    panelId: string,
    scanStartedAt: Date,
    options: {
      includeLocalMissing?: boolean;
      seenByKind?: {
        local_missing_remote?: Set<string>;
        remote_unbound?: Set<string>;
      };
    } = {}
  ): Promise<void> {
    const includeLocalMissing = options.includeLocalMissing ?? true;
    const db = getDb();
    // Resolve stale `remote_unbound` observations no longer present in the
    // complete Rebecca scan, and stale `local_missing_remote` ghost issues
    // whose local `user_configs` row has since been removed.
    const kinds = includeLocalMissing
      ? (['remote_unbound', 'local_missing_remote'] as const)
      : (['remote_unbound'] as const);

    if (options.seenByKind) {
      const kindPredicates: SQL[] = [];
      for (const kind of kinds) {
        const seen = options.seenByKind[kind];
        if (seen && seen.size > 0) {
          kindPredicates.push(
            and(
              eq(configReconciliationIssues.kind, kind),
              notInArray(configReconciliationIssues.configUsername, [...seen])
            )!
          );
        } else {
          kindPredicates.push(eq(configReconciliationIssues.kind, kind));
        }
      }
      const kindCondition =
        kindPredicates.length === 1 ? kindPredicates[0]! : or(...kindPredicates)!;
      await db
        .update(configReconciliationIssues)
        .set({ status: 'resolved', resolvedAt: scanStartedAt })
        .where(
          and(
            kindCondition,
            eq(configReconciliationIssues.panelId, panelId),
            sql`${configReconciliationIssues.status} IN ('open', 'ignored')`,
            lt(configReconciliationIssues.lastSeenAt, scanStartedAt)
          )
        );
    } else {
      await db
        .update(configReconciliationIssues)
        .set({ status: 'resolved', resolvedAt: scanStartedAt })
        .where(
          and(
            inArray(configReconciliationIssues.kind, [...kinds]),
            eq(configReconciliationIssues.panelId, panelId),
            sql`${configReconciliationIssues.status} IN ('open', 'ignored')`,
            lt(configReconciliationIssues.lastSeenAt, scanStartedAt)
          )
        );
    }

    // Prune historical resolved rows once past retention so the table stays
    // bounded to live observations instead of growing with panel churn.
    const pruneCutoff = new Date(scanStartedAt.getTime() - RESOLVED_ISSUE_RETENTION_MS);
    await db
      .delete(configReconciliationIssues)
      .where(
        and(
          eq(configReconciliationIssues.panelId, panelId),
          eq(configReconciliationIssues.status, 'resolved'),
          lt(configReconciliationIssues.resolvedAt, pruneCutoff)
        )
      );
  }

  private async batchUpsertIssues(
    items: UpsertIssueInput[],
    existingIssueMap?: Map<string, ExistingIssueSnapshot>
  ): Promise<Array<'open' | 'ignored' | 'resolved'>> {
    if (items.length === 0) return [];
    // Deduplicate by the unique conflict key `(panelId, kind, configUsername)`
    // so duplicate-username remote users on a Rebecca panel never cause PG 21000
    // (`ON CONFLICT DO UPDATE command cannot affect row a second time`).
    // When an existing ignored/open issue matches one of the incoming fingerprints
    // (or otherwise deterministically by lowest remoteUserId/fingerprint), keep that
    // entry so API ordering jitter never flips an ignored duplicate-username issue back to open.
    const dedupedMap = new Map<string, UpsertIssueInput>();
    for (const item of items) {
      const key = `${item.panelId}\0${item.kind}\0${item.configUsername}`;
      const existing = existingIssueMap?.get(`${item.kind}\0${item.configUsername}`);
      const prev = dedupedMap.get(key);
      if (!prev) {
        dedupedMap.set(key, item);
        continue;
      }
      if (existing && (existing.status === 'ignored' || existing.status === 'open')) {
        const prevMatchesExisting =
          (existing.remoteCreatedAt ?? null) === (prev.remoteCreatedAt ?? null);
        const itemMatchesExisting =
          (existing.remoteCreatedAt ?? null) === (item.remoteCreatedAt ?? null);
        if (prevMatchesExisting && !itemMatchesExisting) {
          continue;
        }
        if (itemMatchesExisting && !prevMatchesExisting) {
          dedupedMap.set(key, item);
          continue;
        }
      }
      const prevId = prev.remoteUserId ?? Number.MAX_SAFE_INTEGER;
      const itemId = item.remoteUserId ?? Number.MAX_SAFE_INTEGER;
      if (
        itemId < prevId ||
        (itemId === prevId && (item.remoteCreatedAt ?? '') < (prev.remoteCreatedAt ?? ''))
      ) {
        dedupedMap.set(key, item);
      }
    }
    const dedupedItems = Array.from(dedupedMap.values());
    const results: Array<'open' | 'ignored' | 'resolved'> = new Array(dedupedItems.length);
    const itemsToWrite: Array<{ index: number; item: UpsertIssueInput }> = [];

    for (let idx = 0; idx < dedupedItems.length; idx += 1) {
      const item = dedupedItems[idx]!;
      const existing = existingIssueMap?.get(`${item.kind}\0${item.configUsername}`);
      if (
        existing &&
        (existing.status === 'open' || existing.status === 'ignored') &&
        !hasReconciliationIssueChanged(existing, item)
      ) {
        results[idx] = existing.status;
        continue;
      }
      itemsToWrite.push({ index: idx, item });
    }

    for (let i = 0; i < itemsToWrite.length; i += UPSERT_BATCH_SIZE) {
      const chunk = itemsToWrite.slice(i, i + UPSERT_BATCH_SIZE);
      const rows = await getDb()
        .insert(configReconciliationIssues)
        .values(
          chunk.map(({ item: params }) => ({
            panelId: params.panelId,
            kind: params.kind,
            configUsername: params.configUsername,
            remoteUserId: params.remoteUserId ?? null,
            localConfigId: params.localConfigId ?? null,
            localOwnerTelegramId: params.localOwnerTelegramId ?? null,
            remoteCreatedAt: params.remoteCreatedAt ?? null,
            status: 'open' as const,
            firstSeenAt: params.seenAt,
            lastSeenAt: params.seenAt,
          }))
        )
        .onConflictDoUpdate({
          target: [
            configReconciliationIssues.panelId,
            configReconciliationIssues.kind,
            configReconciliationIssues.configUsername,
          ],
          set: {
            remoteUserId: sql`excluded.remote_user_id`,
            localConfigId: sql`excluded.local_config_id`,
            localOwnerTelegramId: sql`excluded.local_owner_telegram_id`,
            remoteCreatedAt: sql`excluded.remote_created_at`,
            lastSeenAt: sql`excluded.last_seen_at`,
            resolvedAt: sql`CASE
              WHEN ${configReconciliationIssues.status} = 'ignored'
                AND (
                  ${configReconciliationIssues.kind} <> 'remote_unbound'
                  OR ${configReconciliationIssues.remoteCreatedAt} IS NOT DISTINCT FROM excluded.remote_created_at
                )
              THEN ${configReconciliationIssues.resolvedAt}
              ELSE NULL
            END`,
            status: sql`CASE
              WHEN ${configReconciliationIssues.status} = 'ignored'
                AND (
                  ${configReconciliationIssues.kind} <> 'remote_unbound'
                  OR ${configReconciliationIssues.remoteCreatedAt} IS NOT DISTINCT FROM excluded.remote_created_at
                )
              THEN 'ignored'
              ELSE 'open'
            END`,
          },
        })
        .returning({ status: configReconciliationIssues.status });
      for (let idx = 0; idx < chunk.length; idx += 1) {
        const status = rows[idx]?.status ?? 'open';
        results[chunk[idx]!.index] = status as 'open' | 'ignored' | 'resolved';
      }
    }
    return results;
  }

  private async upsertIssue(params: UpsertIssueInput): Promise<'open' | 'ignored' | 'resolved'> {
    const [status] = await this.batchUpsertIssues([params]);
    return status ?? 'open';
  }
}

type UpsertIssueInput = {
  panelId: string;
  kind: 'local_missing_remote' | 'remote_unbound';
  configUsername: string;
  remoteUserId?: number | null;
  localConfigId?: string;
  localOwnerTelegramId?: number;
  remoteCreatedAt?: string | null;
  seenAt: Date;
};

function hasReconciliationIssueChanged(
  existing: ExistingIssueSnapshot,
  incoming: UpsertIssueInput
): boolean {
  if ((existing.remoteUserId ?? null) !== (incoming.remoteUserId ?? null)) return true;
  if ((existing.localConfigId ?? null) !== (incoming.localConfigId ?? null)) return true;
  if ((existing.localOwnerTelegramId ?? null) !== (incoming.localOwnerTelegramId ?? null)) {
    return true;
  }
  if ((existing.remoteCreatedAt ?? null) !== (incoming.remoteCreatedAt ?? null)) return true;
  const lastSeenMs =
    existing.lastSeenAt instanceof Date
      ? existing.lastSeenAt.getTime()
      : existing.lastSeenAt
        ? new Date(existing.lastSeenAt).getTime()
        : Number.NaN;
  if (!Number.isFinite(lastSeenMs)) return true;
  return incoming.seenAt.getTime() - lastSeenMs >= RECONCILIATION_ISSUE_HEARTBEAT_MS;
}

function isRemoteIncarnationUnavailableError(err: unknown): boolean {
  return err instanceof Error && err.message === 'REMOTE_INCARNATION_UNAVAILABLE';
}
