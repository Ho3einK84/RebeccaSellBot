import crypto from 'node:crypto';
import { and, desc, eq, inArray, sql } from 'drizzle-orm';
import { getDb } from '../../infra/db.js';
import {
  auditLogs,
  configReconciliationIssues,
  userConfigs,
  userGroups,
  users,
} from '../../infra/schema.js';
import type { ConfigService } from './ConfigService.js';
import type { ConfigReconciliationService } from './ConfigReconciliationService.js';
import type { TranslationService } from './TranslationService.js';
import type { RebeccaPanelRegistry } from './RebeccaPanelRegistry.js';
import { RebeccaApiError } from './RebeccaService.js';
import type { PromoService } from './PromoService.js';
import type { InventoryService } from './InventoryService.js';
import type { ReferralService } from './ReferralService.js';
import {
  listManualReviewIntents,
  resolveManualReviewIntent,
  type ManualReviewResolutionResult,
} from '../../jobs/reconciler.js';
import { runDataPruningSweep } from '../../jobs/dataPruning.js';

export interface ExpiredCleanupPreviewParams {
  statuses?: string[];
  minDaysExpired?: number;
  panelId?: string;
  excludeVipGroups?: boolean;
  limit?: number;
}

export interface ExpiredCleanupCandidate {
  id: string;
  telegramId: number;
  panelId: string;
  serviceId: number;
  configUsername: string;
  panelStatus: string | null;
  panelExpire: number | null;
  panelDataLimit: number | null;
  panelUsedTraffic: number | null;
  daysExpired: number | null;
  userGroupId: string | null;
}

const CLEANUP_SETTING_KEYS = [
  'expired_cleanup_enabled',
  'expired_cleanup_grace_days',
  'expired_cleanup_include_limited',
  'expired_cleanup_exclude_vip',
] as const;

export class CleanupService {
  constructor(
    private readonly deps: {
      configService?: ConfigService;
      configReconciliationService?: ConfigReconciliationService;
      translationService?: TranslationService;
      panelRegistry?: RebeccaPanelRegistry;
      promoService?: PromoService;
      inventoryService?: Pick<InventoryService, 'commitInTransaction' | 'releaseInTransaction'>;
      referralService?: ReferralService;
    }
  ) {}

  async previewExpiredConfigs(params: ExpiredCleanupPreviewParams = {}): Promise<{
    candidates: ExpiredCleanupCandidate[];
    totalBytesFreed: number;
    settings: Record<string, string>;
  }> {
    const allowedStatuses = new Set(['expired', 'limited', 'disabled', 'on_hold']);
    const statuses = (params.statuses?.length ? params.statuses : ['expired', 'limited']).filter(
      (s) => allowedStatuses.has(s)
    );
    const effectiveStatuses = statuses.length > 0 ? statuses : ['expired', 'limited'];
    const minDays = Math.max(0, Math.trunc(params.minDaysExpired ?? 0));
    const limit = Math.max(1, Math.min(params.limit ?? 200, 500));

    const db = getDb();
    const vipGroupIds = new Set<string>();
    if (params.excludeVipGroups) {
      const groups = await db.select().from(userGroups);
      for (const g of groups) {
        if (!g.isDefault) vipGroupIds.add(g.id);
      }
    }

    const rows = await db
      .select({
        id: userConfigs.id,
        telegramId: userConfigs.telegramId,
        panelId: userConfigs.panelId,
        serviceId: userConfigs.serviceId,
        configUsername: userConfigs.configUsername,
        panelStatus: userConfigs.panelStatus,
        panelExpire: userConfigs.panelExpire,
        panelDataLimit: userConfigs.panelDataLimit,
        panelUsedTraffic: userConfigs.panelUsedTraffic,
        userGroupId: users.groupId,
      })
      .from(userConfigs)
      .leftJoin(users, eq(userConfigs.telegramId, users.telegramId))
      .where(
        and(
          inArray(userConfigs.panelStatus, effectiveStatuses),
          ...(params.panelId ? [eq(userConfigs.panelId, params.panelId)] : [])
        )
      )
      .orderBy(desc(userConfigs.updatedAt))
      .limit(limit);

    const nowSec = Math.floor(Date.now() / 1000);
    const candidates: ExpiredCleanupCandidate[] = [];
    let totalBytesFreed = 0;

    for (const r of rows) {
      if (params.excludeVipGroups && r.userGroupId && vipGroupIds.has(r.userGroupId)) {
        continue;
      }
      const daysExpired =
        r.panelExpire && r.panelExpire > 0 && r.panelExpire < nowSec
          ? Math.floor((nowSec - r.panelExpire) / 86_400)
          : null;
      if (minDays > 0 && r.panelStatus === 'expired') {
        if (daysExpired === null || daysExpired < minDays) continue;
      }
      candidates.push({
        id: r.id,
        telegramId: r.telegramId,
        panelId: r.panelId,
        serviceId: r.serviceId,
        configUsername: r.configUsername,
        panelStatus: r.panelStatus,
        panelExpire: r.panelExpire,
        panelDataLimit: r.panelDataLimit,
        panelUsedTraffic: r.panelUsedTraffic,
        daysExpired,
        userGroupId: r.userGroupId ?? null,
      });
      if (r.panelDataLimit && r.panelDataLimit > 0) {
        totalBytesFreed += r.panelDataLimit;
      }
    }

    const settings: Record<string, string> = {};
    if (this.deps.translationService) {
      for (const key of CLEANUP_SETTING_KEYS) {
        settings[key] = this.deps.translationService.getSetting(key, '');
      }
    }

    return { candidates, totalBytesFreed, settings };
  }

  async executeExpiredCleanup(params: {
    configIds: string[];
    verifyLivePanel?: boolean;
    actorTelegramId: number;
  }): Promise<{ deleted: number; skipped: number; failed: number }> {
    if (!this.deps.configService) throw new Error('CONFIG_SERVICE_UNAVAILABLE');
    const uniqueIds = Array.from(new Set(params.configIds.filter(Boolean))).slice(0, 100);
    const verifyLive = params.verifyLivePanel !== false;

    let deleted = 0;
    let skipped = 0;
    let failed = 0;

    for (const id of uniqueIds) {
      const cfg = await this.deps.configService.getConfigById(id);
      if (!cfg) {
        skipped += 1;
        continue;
      }
      try {
        if (verifyLive) {
          const live = await this.deps.configService.getRemoteConfigDetail(cfg).catch(() => null);
          // Safety guard: never delete a service that became active on Rebecca since last sync!
          if (live && live.status === 'active') {
            skipped += 1;
            continue;
          }
        }
        await this.deps.configService.deleteConfigCompletely(cfg.configUsername, cfg.panelId);
        deleted += 1;
      } catch {
        failed += 1;
      }
    }

    await getDb()
      .insert(auditLogs)
      .values({
        id: `aud_${Date.now()}_${crypto.randomBytes(3).toString('hex')}`,
        actorTelegramId: params.actorTelegramId,
        action: 'admin_cleanup_expired_configs',
        entityType: 'cleanup',
        entityId: 'expired_configs',
        metadata: JSON.stringify({
          requested: uniqueIds.length,
          deleted,
          skipped,
          failed,
          verifyLive,
        }),
      });

    return { deleted, skipped, failed };
  }

  async updateCleanupSettings(
    updates: Record<string, string>,
    actorTelegramId: number
  ): Promise<void> {
    if (!this.deps.translationService) throw new Error('TRANSLATION_SERVICE_UNAVAILABLE');
    const allowed = new Set<string>(CLEANUP_SETTING_KEYS);
    const filtered: Record<string, string> = {};
    for (const [k, v] of Object.entries(updates)) {
      if (allowed.has(k) && typeof v === 'string') {
        filtered[k] = v.trim();
      }
    }
    if (Object.keys(filtered).length > 0) {
      await this.deps.translationService.updateSettings(filtered);
      await getDb()
        .insert(auditLogs)
        .values({
          id: `aud_${Date.now()}_${crypto.randomBytes(3).toString('hex')}`,
          actorTelegramId,
          action: 'admin_update_cleanup_settings',
          entityType: 'settings',
          entityId: 'expired_cleanup',
          metadata: JSON.stringify(filtered),
        });
    }
  }

  async listOrphans(status: 'open' | 'ignored' | 'resolved' = 'open', limit = 100) {
    const db = getDb();
    const rows = await db
      .select()
      .from(configReconciliationIssues)
      .where(eq(configReconciliationIssues.status, status))
      .orderBy(desc(configReconciliationIssues.lastSeenAt))
      .limit(Math.max(1, Math.min(limit, 200)));

    // Suggest probable owner Telegram ID from numeric tokens inside configUsername (e.g. u6698253699_1)
    const suggestedIds = new Set<number>();
    const parsedByIssue = new Map<string, number>();
    for (const row of rows) {
      const match = /(?:^|[_-])(\d{6,14})(?:$|[_-])/u.exec(row.configUsername);
      if (match) {
        const candidateId = Number(match[1]);
        if (Number.isSafeInteger(candidateId) && candidateId > 0) {
          suggestedIds.add(candidateId);
          parsedByIssue.set(row.id, candidateId);
        }
      }
    }

    const validOwnerIds = new Set<number>();
    if (suggestedIds.size > 0) {
      const foundUsers = await db
        .select({ telegramId: users.telegramId })
        .from(users)
        .where(inArray(users.telegramId, Array.from(suggestedIds)));
      for (const u of foundUsers) validOwnerIds.add(u.telegramId);
    }

    return rows.map((r) => {
      const candidate = parsedByIssue.get(r.id);
      return {
        ...r,
        suggestedOwnerTelegramId: candidate && validOwnerIds.has(candidate) ? candidate : null,
      };
    });
  }

  async scanOrphans() {
    if (!this.deps.configReconciliationService) {
      throw new Error('RECONCILIATION_SERVICE_UNAVAILABLE');
    }
    const result = await this.deps.configReconciliationService.scan();
    const issues = await this.listOrphans('open');
    const scanned = (result.localMissingRemote ?? 0) + (result.remoteUnbound ?? 0);
    return { scanned, issues };
  }

  async resolveOrphan(params: {
    issueId: string;
    action: 'bind' | 'ignore' | 'delete';
    targetTelegramId?: number;
    actorTelegramId: number;
  }): Promise<void> {
    if (!this.deps.configReconciliationService) {
      throw new Error('RECONCILIATION_SERVICE_UNAVAILABLE');
    }
    const db = getDb();
    const [issue] = await db
      .select()
      .from(configReconciliationIssues)
      .where(eq(configReconciliationIssues.id, params.issueId))
      .limit(1);
    if (!issue) throw new Error('ORPHAN_ISSUE_NOT_FOUND');

    if (params.action === 'ignore') {
      await this.deps.configReconciliationService.ignoreIssue(issue.id, params.actorTelegramId);
      return;
    }

    if (params.action === 'bind') {
      if (!params.targetTelegramId || !Number.isSafeInteger(params.targetTelegramId)) {
        throw new Error('TARGET_TELEGRAM_ID_REQUIRED');
      }
      await this.deps.configReconciliationService.assignRemoteUnbound(
        issue.id,
        params.targetTelegramId,
        params.actorTelegramId
      );
      return;
    }

    // action === 'delete'
    if (issue.kind === 'remote_unbound') {
      if (!this.deps.panelRegistry) {
        throw new Error('PANEL_REGISTRY_UNAVAILABLE');
      }
      try {
        await this.deps.panelRegistry.getService(issue.panelId).deleteUser(issue.configUsername);
      } catch (err) {
        if (!(err instanceof RebeccaApiError && err.status === 404)) {
          throw err;
        }
      }
      const now = new Date();
      await db
        .update(configReconciliationIssues)
        .set({ status: 'resolved', resolvedAt: now, lastSeenAt: now })
        .where(eq(configReconciliationIssues.id, issue.id));
      await db.insert(auditLogs).values({
        id: `aud_${Date.now()}_${crypto.randomBytes(3).toString('hex')}`,
        actorTelegramId: params.actorTelegramId,
        action: 'orphan_remote_service_deleted',
        entityType: 'config_reconciliation_issue',
        entityId: issue.id,
        metadata: JSON.stringify({
          panelId: issue.panelId,
          configUsername: issue.configUsername,
        }),
      });
    } else {
      await this.deps.configReconciliationService.removeLocalMissing(
        issue.id,
        params.actorTelegramId
      );
    }
  }

  async listManualReview() {
    return listManualReviewIntents(100);
  }

  async resolveManualReview(params: {
    intentId: string;
    resolution: 'complete' | 'refund_release';
    note?: string;
    actorTelegramId: number;
  }): Promise<ManualReviewResolutionResult> {
    return resolveManualReviewIntent({
      intentId: params.intentId,
      resolution: params.resolution,
      note: params.note,
      actorTelegramId: params.actorTelegramId,
      panels: this.deps.panelRegistry,
      promoService: this.deps.promoService,
      inventoryService: this.deps.inventoryService,
      referralService: this.deps.referralService,
    });
  }

  async runManualDataPrune(actorTelegramId: number) {
    const summary = await runDataPruningSweep(new Date());
    await getDb()
      .insert(auditLogs)
      .values({
        id: `aud_${Date.now()}_${crypto.randomBytes(3).toString('hex')}`,
        actorTelegramId,
        action: 'admin_manual_data_prune',
        entityType: 'maintenance',
        entityId: 'data_pruning',
        metadata: JSON.stringify({
          totalDeleted: summary.totalDeleted,
          deletedByTable: summary.deletedByTable,
        }),
      });
    return {
      success: true,
      summary: summary.deletedByTable,
      totalDeleted: summary.totalDeleted,
    };
  }
}

export { sql };
