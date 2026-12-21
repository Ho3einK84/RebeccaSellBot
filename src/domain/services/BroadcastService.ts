import crypto from 'node:crypto';
import { and, asc, count, desc, eq, inArray, lt, sql } from 'drizzle-orm';
import { getDb } from '../../infra/db.js';
import {
  auditLogs,
  broadcastJobs,
  broadcastRecipients,
  purchaseIntents,
  trialClaims,
  userConfigs,
  userGroups,
  users,
} from '../../infra/schema.js';

export const BROADCAST_AUDIENCES = [
  'all',
  'active_subscription',
  'no_subscription',
  'no_purchase_30d',
  'no_active_subscription',
  'expiring_soon',
  'trial_unconverted',
  'has_balance',
] as const;
export type BroadcastAudience = (typeof BROADCAST_AUDIENCES)[number];
export type BroadcastParseMode = 'HTML' | 'Markdown' | 'plain';
export type BroadcastMediaType = 'none' | 'photo' | 'video';
export type BroadcastJob = typeof broadcastJobs.$inferSelect;

export interface RichBroadcastButton {
  text: string;
  kind: 'url' | 'shop' | 'trial' | 'webapp' | 'wallet';
  url?: string;
}

export interface BroadcastAudienceFilterOptions {
  groupId?: string | null;
  panelId?: string | null;
  localeFilter?: 'fa' | 'en' | null;
}

export function serializeRichButtons(rows?: RichBroadcastButton[][] | null): string | null {
  if (!Array.isArray(rows) || rows.length === 0) return null;
  const cleaned: RichBroadcastButton[][] = [];
  for (const row of rows.slice(0, 6)) {
    if (!Array.isArray(row)) continue;
    const validRow: RichBroadcastButton[] = [];
    for (const btn of row.slice(0, 4)) {
      if (!btn || typeof btn.text !== 'string' || !btn.text.trim()) continue;
      const kind = btn.kind;
      if (!['url', 'shop', 'trial', 'webapp', 'wallet'].includes(kind)) continue;
      if (kind === 'url') {
        const u = typeof btn.url === 'string' ? btn.url.trim() : '';
        if (!/^https?:\/\/|^tg:\/\//iu.test(u)) continue;
        validRow.push({ text: btn.text.trim().slice(0, 64), kind: 'url', url: u });
      } else {
        validRow.push({ text: btn.text.trim().slice(0, 64), kind });
      }
    }
    if (validRow.length > 0) cleaned.push(validRow);
  }
  return cleaned.length > 0 ? JSON.stringify(cleaned) : null;
}

export function parseRichButtons(raw?: string | null): RichBroadcastButton[][] {
  if (!raw) return [];
  try {
    const parsed: unknown = JSON.parse(raw);
    if (!Array.isArray(parsed)) return [];
    const serialized = serializeRichButtons(parsed as RichBroadcastButton[][]);
    return serialized ? (JSON.parse(serialized) as RichBroadcastButton[][]) : [];
  } catch {
    return [];
  }
}

const RUNNABLE_STATUSES = ['queued', 'running', 'cancel_requested'] as const;
const STALE_CLAIM_MS = 10 * 60 * 1000;

/** Durable audience snapshots and progress state for Telegram broadcasts. */
export class BroadcastService {
  private readonly jobQueuedHooks: Array<(jobId: string) => void> = [];

  registerJobQueuedHook(hook: (jobId: string) => void): void {
    this.jobQueuedHooks.push(hook);
  }

  private notifyJobQueued(jobId: string): void {
    for (const hook of this.jobQueuedHooks) {
      try {
        hook(jobId);
      } catch {
        // hook errors must not break job creation
      }
    }
  }
  async countAudience(
    audience: BroadcastAudience,
    groupIdOrFilters?: string | null | BroadcastAudienceFilterOptions
  ): Promise<number> {
    const filters: BroadcastAudienceFilterOptions =
      typeof groupIdOrFilters === 'object' && groupIdOrFilters !== null
        ? groupIdOrFilters
        : { groupId: groupIdOrFilters };
    const combined = buildCombinedAudienceSql(audience, filters);
    const [row] = await getDb()
      .select({ value: count() })
      .from(users)
      .where(and(eq(users.isBanned, false), combined));
    return row?.value ?? 0;
  }

  async createJob(params: {
    actorTelegramId: number;
    audience: BroadcastAudience;
    message: string;
    groupId?: string | null;
    panelId?: string | null;
    localeFilter?: 'fa' | 'en' | null;
    parseMode?: BroadcastParseMode;
    mediaType?: BroadcastMediaType;
    mediaFileId?: string | null;
    buttons?: RichBroadcastButton[][] | null;
    buttonsJson?: string | null;
    disableNotification?: boolean;
    pinMessage?: boolean;
    scheduledAt?: Date | null;
    idempotencyKey?: string | null;
  }): Promise<BroadcastJob> {
    const parseMode: BroadcastParseMode =
      params.parseMode === 'Markdown' || params.parseMode === 'plain' ? params.parseMode : 'HTML';
    const mediaType: BroadcastMediaType =
      params.mediaType === 'photo' || params.mediaType === 'video' ? params.mediaType : 'none';
    const mediaFileId =
      mediaType !== 'none' && params.mediaFileId?.trim() ? params.mediaFileId.trim() : null;
    if (mediaType !== 'none' && !mediaFileId) {
      throw new Error('MISSING_MEDIA_FILE_ID');
    }
    assertMessage(params.message, mediaType, parseMode);
    const cleanGroupId = normalizeGroupFilterId(params.groupId);
    const cleanPanelId = normalizeGroupFilterId(params.panelId);
    const cleanLocale: 'fa' | 'en' | null =
      params.localeFilter === 'fa' || params.localeFilter === 'en' ? params.localeFilter : null;
    const buttonsJson =
      params.buttons !== undefined
        ? serializeRichButtons(params.buttons)
        : params.buttonsJson
          ? serializeRichButtons(parseRichButtons(params.buttonsJson))
          : null;
    const scheduledAt =
      params.scheduledAt instanceof Date && !Number.isNaN(params.scheduledAt.getTime())
        ? params.scheduledAt
        : null;

    const db = getDb();
    const trimmedKey =
      typeof params.idempotencyKey === 'string' && params.idempotencyKey.trim()
        ? params.idempotencyKey.trim().slice(0, 128)
        : null;
    const jobId = trimmedKey
      ? (() => {
          const hex = crypto
            .createHash('sha256')
            .update(`broadcast:${params.actorTelegramId}:${trimmedKey}`)
            .digest('hex');
          return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-5${hex.slice(13, 16)}-a${hex.slice(17, 20)}-${hex.slice(20, 32)}`;
        })()
      : crypto.randomUUID();
    return db
      .transaction(async (tx) => {
        if (trimmedKey) {
          const [inserted] = await tx
            .insert(broadcastJobs)
            .values({
              id: jobId,
              actorTelegramId: params.actorTelegramId,
              audience: params.audience,
              groupId: cleanGroupId,
              panelId: cleanPanelId,
              localeFilter: cleanLocale,
              parseMode,
              mediaType: mediaFileId ? mediaType : 'none',
              mediaFileId,
              buttonsJson,
              disableNotification: Boolean(params.disableNotification),
              pinMessage: Boolean(params.pinMessage),
              scheduledAt,
              message: params.message,
              status: 'queued',
            })
            .onConflictDoNothing({ target: broadcastJobs.id })
            .returning();

          if (!inserted) {
            const [existing] = await tx
              .select()
              .from(broadcastJobs)
              .where(eq(broadcastJobs.id, jobId))
              .limit(1);
            if (existing) return existing;
            throw new Error('BROADCAST_CREATE_FAILED');
          }
        } else {
          await tx.insert(broadcastJobs).values({
            id: jobId,
            actorTelegramId: params.actorTelegramId,
            audience: params.audience,
            groupId: cleanGroupId,
            panelId: cleanPanelId,
            localeFilter: cleanLocale,
            parseMode,
            mediaType: mediaFileId ? mediaType : 'none',
            mediaFileId,
            buttonsJson,
            disableNotification: Boolean(params.disableNotification),
            pinMessage: Boolean(params.pinMessage),
            scheduledAt,
            message: params.message,
            status: 'queued',
          });
        }

        const combinedCondition = buildCombinedAudienceSql(params.audience, {
          groupId: cleanGroupId,
          panelId: cleanPanelId,
          localeFilter: cleanLocale,
        });
        await tx.execute(sql`
        INSERT INTO ${broadcastRecipients} (
          "job_id",
          "telegram_id",
          "status",
          "attempts",
          "updated_at"
        )
        SELECT
          ${jobId}::uuid,
          ${users.telegramId},
          'pending',
          0,
          NOW()
        FROM ${users}
        WHERE ${users.isBanned} = false AND ${combinedCondition}
        ON CONFLICT DO NOTHING
      `);

        const [recipientRow] = await tx
          .select({ value: count() })
          .from(broadcastRecipients)
          .where(eq(broadcastRecipients.jobId, jobId));
        const recipientCount = recipientRow?.value ?? 0;
        const terminal = recipientCount === 0;
        const [job] = await tx
          .update(broadcastJobs)
          .set({
            recipientCount,
            status: terminal ? 'completed' : 'queued',
            completedAt: terminal ? new Date() : null,
            updatedAt: new Date(),
          })
          .where(eq(broadcastJobs.id, jobId))
          .returning();
        if (!job) throw new Error('BROADCAST_JOB_CREATE_FAILED');

        await tx.insert(auditLogs).values({
          id: `audit_${Date.now()}_${crypto.randomBytes(3).toString('hex')}`,
          actorTelegramId: params.actorTelegramId,
          action: 'broadcast_queued',
          entityType: 'broadcast',
          entityId: jobId,
          metadata: JSON.stringify({
            audience: params.audience,
            groupId: cleanGroupId,
            panelId: cleanPanelId,
            localeFilter: cleanLocale,
            mediaType: mediaFileId ? mediaType : 'none',
            scheduledAt: scheduledAt ? scheduledAt.toISOString() : null,
            recipientCount,
            messageLength: params.message.length,
          }),
        });
        return job;
      })
      .then((job) => {
        if (job.status === 'queued' && (!job.scheduledAt || job.scheduledAt <= new Date())) {
          this.notifyJobQueued(job.id);
        }
        return job;
      });
  }

  async getJob(jobId: string): Promise<BroadcastJob | undefined> {
    const [job] = await getDb()
      .select()
      .from(broadcastJobs)
      .where(eq(broadcastJobs.id, jobId))
      .limit(1);
    return job;
  }

  async listRecentJobs(
    page = 1,
    pageSize = 5
  ): Promise<{
    items: BroadcastJob[];
    total: number;
    page: number;
    totalPages: number;
    activeCount: number;
  }> {
    const db = getDb();
    const safeLimit = Math.max(1, Math.min(Math.trunc(pageSize) || 5, 20));
    const requestedPage = Math.max(1, Math.trunc(page) || 1);

    const [[totalRow], [activeRow]] = await Promise.all([
      db.select({ value: count() }).from(broadcastJobs),
      db
        .select({ value: count() })
        .from(broadcastJobs)
        .where(inArray(broadcastJobs.status, RUNNABLE_STATUSES)),
    ]);

    const total = Number(totalRow?.value ?? 0);
    const activeCount = Number(activeRow?.value ?? 0);
    const totalPages = Math.max(1, Math.ceil(total / safeLimit));
    const safePage = Math.min(requestedPage, totalPages);

    const items = await db
      .select()
      .from(broadcastJobs)
      .orderBy(desc(broadcastJobs.createdAt))
      .limit(safeLimit)
      .offset((safePage - 1) * safeLimit);

    return { items, total, page: safePage, totalPages, activeCount };
  }

  async nextRunnableJob(): Promise<BroadcastJob | undefined> {
    const nowIso = new Date().toISOString();
    const [job] = await getDb()
      .select()
      .from(broadcastJobs)
      .where(
        and(
          inArray(broadcastJobs.status, RUNNABLE_STATUSES),
          sql`(${broadcastJobs.scheduledAt} IS NULL OR ${broadcastJobs.scheduledAt} <= CAST(${nowIso} AS timestamp) OR ${broadcastJobs.status} != 'queued')`
        )
      )
      .orderBy(asc(broadcastJobs.createdAt))
      .limit(1);
    return job;
  }

  async markRunning(jobId: string): Promise<BroadcastJob | undefined> {
    const now = new Date();
    const [updated] = await getDb()
      .update(broadcastJobs)
      .set({ status: 'running', startedAt: now, updatedAt: now })
      .where(and(eq(broadcastJobs.id, jobId), eq(broadcastJobs.status, 'queued')))
      .returning();
    if (updated) return updated;
    return this.getJob(jobId);
  }

  async requestCancel(jobId: string, actorTelegramId: number): Promise<boolean> {
    const db = getDb();
    const cancelled = await db.transaction(async (tx) => {
      const [job] = await tx
        .update(broadcastJobs)
        .set({ status: 'cancel_requested', updatedAt: new Date() })
        .where(
          and(eq(broadcastJobs.id, jobId), inArray(broadcastJobs.status, ['queued', 'running']))
        )
        .returning({ id: broadcastJobs.id });
      if (!job) return false;
      await tx.insert(auditLogs).values({
        id: `audit_${Date.now()}_${crypto.randomBytes(3).toString('hex')}`,
        actorTelegramId,
        action: 'broadcast_cancel_requested',
        entityType: 'broadcast',
        entityId: jobId,
      });
      return true;
    });
    if (cancelled) {
      this.notifyJobQueued(jobId);
    }
    return cancelled;
  }

  async requeueStaleClaims(now = new Date()): Promise<number> {
    const cutoff = new Date(now.getTime() - STALE_CLAIM_MS);
    const rows = await getDb()
      .update(broadcastRecipients)
      .set({ status: 'pending', claimedAt: null, updatedAt: now })
      .where(
        and(eq(broadcastRecipients.status, 'sending'), lt(broadcastRecipients.claimedAt, cutoff))
      )
      .returning({ telegramId: broadcastRecipients.telegramId });
    return rows.length;
  }

  /** Immediately release unprocessed `'sending'` rows back to `'pending'` on graceful shutdown. */
  async releaseClaimedRecipients(jobId: string, telegramIds: number[]): Promise<number> {
    if (telegramIds.length === 0) return 0;
    const now = new Date();
    const rows = await getDb()
      .update(broadcastRecipients)
      .set({ status: 'pending', claimedAt: null, updatedAt: now })
      .where(
        and(
          eq(broadcastRecipients.jobId, jobId),
          eq(broadcastRecipients.status, 'sending'),
          inArray(broadcastRecipients.telegramId, telegramIds)
        )
      )
      .returning({ telegramId: broadcastRecipients.telegramId });
    return rows.length;
  }

  async claimBatch(jobId: string, requestedLimit = 20): Promise<number[]> {
    const limit = Math.max(1, Math.min(Math.floor(requestedLimit), 100));
    const db = getDb();
    return db.transaction(async (tx) => {
      const candidates = await tx
        .select({ telegramId: broadcastRecipients.telegramId })
        .from(broadcastRecipients)
        .where(and(eq(broadcastRecipients.jobId, jobId), eq(broadcastRecipients.status, 'pending')))
        .orderBy(asc(broadcastRecipients.telegramId))
        .limit(limit);
      if (candidates.length === 0) return [];
      const ids = candidates.map((row) => row.telegramId);
      const claimed = await tx
        .update(broadcastRecipients)
        .set({
          status: 'sending',
          attempts: sql`${broadcastRecipients.attempts} + 1`,
          claimedAt: new Date(),
          updatedAt: new Date(),
        })
        .where(
          and(
            eq(broadcastRecipients.jobId, jobId),
            eq(broadcastRecipients.status, 'pending'),
            inArray(broadcastRecipients.telegramId, ids)
          )
        )
        .returning({ telegramId: broadcastRecipients.telegramId });
      return claimed.map((row) => row.telegramId);
    });
  }

  async markRecipientSent(jobId: string, telegramId: number): Promise<boolean> {
    return this.finishRecipient(jobId, telegramId, 'sent');
  }

  async markRecipientFailed(jobId: string, telegramId: number, error: unknown): Promise<boolean> {
    return this.finishRecipient(jobId, telegramId, 'failed', errorMessage(error));
  }

  async finalizeCompleted(jobId: string): Promise<boolean> {
    const db = getDb();
    return db.transaction(async (tx) => {
      const [remaining] = await tx
        .select({ value: count() })
        .from(broadcastRecipients)
        .where(
          and(
            eq(broadcastRecipients.jobId, jobId),
            inArray(broadcastRecipients.status, ['pending', 'sending'])
          )
        );
      if ((remaining?.value ?? 0) > 0) return false;
      const [job] = await tx
        .update(broadcastJobs)
        .set({ status: 'completed', completedAt: new Date(), updatedAt: new Date() })
        .where(and(eq(broadcastJobs.id, jobId), eq(broadcastJobs.status, 'running')))
        .returning({ actorTelegramId: broadcastJobs.actorTelegramId });
      if (!job) return false;
      await tx.insert(auditLogs).values({
        id: `audit_${Date.now()}_${crypto.randomBytes(3).toString('hex')}`,
        actorTelegramId: job.actorTelegramId,
        action: 'broadcast_completed',
        entityType: 'broadcast',
        entityId: jobId,
      });
      return true;
    });
  }

  async finalizeCancelled(jobId: string): Promise<boolean> {
    const db = getDb();
    return db.transaction(async (tx) => {
      const [job] = await tx
        .select({ actorTelegramId: broadcastJobs.actorTelegramId })
        .from(broadcastJobs)
        .where(and(eq(broadcastJobs.id, jobId), eq(broadcastJobs.status, 'cancel_requested')))
        .limit(1);
      if (!job) return false;

      const [remaining] = await tx
        .select({ value: count() })
        .from(broadcastRecipients)
        .where(
          and(
            eq(broadcastRecipients.jobId, jobId),
            inArray(broadcastRecipients.status, ['pending', 'sending'])
          )
        );
      // Cancellation can race the final delivery batch. If nothing remains,
      // report the truthful terminal state: the broadcast actually completed.
      if ((remaining?.value ?? 0) === 0) {
        const [completed] = await tx
          .update(broadcastJobs)
          .set({ status: 'completed', completedAt: new Date(), updatedAt: new Date() })
          .where(and(eq(broadcastJobs.id, jobId), eq(broadcastJobs.status, 'cancel_requested')))
          .returning({ id: broadcastJobs.id });
        if (!completed) return false;
        await tx.insert(auditLogs).values({
          id: `audit_${Date.now()}_${crypto.randomBytes(3).toString('hex')}`,
          actorTelegramId: job.actorTelegramId,
          action: 'broadcast_completed',
          entityType: 'broadcast',
          entityId: jobId,
          metadata: JSON.stringify({ cancellationArrivedAfterDelivery: true }),
        });
        return true;
      }

      await tx
        .update(broadcastRecipients)
        .set({ status: 'cancelled', claimedAt: null, updatedAt: new Date() })
        .where(
          and(
            eq(broadcastRecipients.jobId, jobId),
            inArray(broadcastRecipients.status, ['pending', 'sending'])
          )
        );
      const [updated] = await tx
        .update(broadcastJobs)
        .set({ status: 'cancelled', completedAt: new Date(), updatedAt: new Date() })
        .where(and(eq(broadcastJobs.id, jobId), eq(broadcastJobs.status, 'cancel_requested')))
        .returning({ id: broadcastJobs.id });
      if (!updated) return false;
      await tx.insert(auditLogs).values({
        id: `audit_${Date.now()}_${crypto.randomBytes(3).toString('hex')}`,
        actorTelegramId: job.actorTelegramId,
        action: 'broadcast_cancelled',
        entityType: 'broadcast',
        entityId: jobId,
      });
      return true;
    });
  }

  private async finishRecipient(
    jobId: string,
    telegramId: number,
    status: 'sent' | 'failed',
    lastError?: string
  ): Promise<boolean> {
    const db = getDb();
    return db.transaction(async (tx) => {
      const [recipient] = await tx
        .update(broadcastRecipients)
        .set({
          status,
          sentAt: status === 'sent' ? new Date() : null,
          claimedAt: null,
          lastError: lastError?.slice(0, 1_000) ?? null,
          updatedAt: new Date(),
        })
        .where(
          and(
            eq(broadcastRecipients.jobId, jobId),
            eq(broadcastRecipients.telegramId, telegramId),
            eq(broadcastRecipients.status, 'sending')
          )
        )
        .returning({ telegramId: broadcastRecipients.telegramId });
      if (!recipient) return false;
      await tx
        .update(broadcastJobs)
        .set({
          ...(status === 'sent'
            ? { sentCount: sql`${broadcastJobs.sentCount} + 1` }
            : { failedCount: sql`${broadcastJobs.failedCount} + 1` }),
          updatedAt: new Date(),
        })
        .where(eq(broadcastJobs.id, jobId));
      return true;
    });
  }
}

function audienceCondition(audience: BroadcastAudience, panelId: string | null = null) {
  const panelClause = panelId ? sql` AND ${userConfigs.panelId} = ${panelId}` : sql``;
  const notDeletedClause = sql` AND (${userConfigs.panelStatus} IS NULL OR ${userConfigs.panelStatus} != 'deleted')`;

  switch (audience) {
    case 'all':
      return sql`TRUE`;
    case 'active_subscription':
      return sql`EXISTS (
        SELECT 1 FROM ${userConfigs}
        WHERE ${userConfigs.telegramId} = ${users.telegramId}
          AND ${userConfigs.panelStatus} = 'active'${panelClause}
      )`;
    case 'no_subscription':
      return sql`NOT EXISTS (
        SELECT 1 FROM ${userConfigs}
        WHERE ${userConfigs.telegramId} = ${users.telegramId}${notDeletedClause}${panelClause}
      )`;
    case 'no_purchase_30d':
      return sql`NOT EXISTS (
        SELECT 1 FROM ${purchaseIntents}
        WHERE ${purchaseIntents.telegramId} = ${users.telegramId}
          AND ${purchaseIntents.status} = 'completed'
          AND ${purchaseIntents.createdAt} >= NOW() - INTERVAL '30 days'
      )`;
    case 'no_active_subscription':
      return sql`EXISTS (
          SELECT 1 FROM ${userConfigs}
          WHERE ${userConfigs.telegramId} = ${users.telegramId}${notDeletedClause}${panelClause}
        ) AND NOT EXISTS (
          SELECT 1 FROM ${userConfigs}
          WHERE ${userConfigs.telegramId} = ${users.telegramId}
            AND ${userConfigs.panelStatus} = 'active'${panelClause}
        )`;
    case 'expiring_soon': {
      const nowSec = Math.floor(Date.now() / 1000);
      const inThreeDaysSec = nowSec + 3 * 86_400;
      return sql`EXISTS (
        SELECT 1 FROM ${userConfigs}
        WHERE ${userConfigs.telegramId} = ${users.telegramId}
          AND ${userConfigs.panelStatus} = 'active'
          AND ${userConfigs.panelExpire} IS NOT NULL
          AND ${userConfigs.panelExpire} > ${nowSec}
          AND ${userConfigs.panelExpire} <= ${inThreeDaysSec}${panelClause}
      )`;
    }
    case 'trial_unconverted':
      return sql`EXISTS (
        SELECT 1 FROM ${trialClaims}
        WHERE ${trialClaims.telegramId} = ${users.telegramId}
          AND ${trialClaims.status} = 'completed'
      ) AND NOT EXISTS (
        SELECT 1 FROM ${purchaseIntents}
        WHERE ${purchaseIntents.telegramId} = ${users.telegramId}
          AND ${purchaseIntents.status} = 'completed'
      )`;
    case 'has_balance':
      return sql`${users.balance} > 0`;
  }
  const exhaustive: never = audience;
  throw new Error(`Unsupported broadcast audience: ${String(exhaustive)}`);
}

function buildCombinedAudienceSql(
  audience: BroadcastAudience,
  filters: BroadcastAudienceFilterOptions
) {
  const cleanPanelId = normalizeGroupFilterId(filters.panelId);
  const audienceCorrelatesPanel =
    audience === 'active_subscription' ||
    audience === 'expiring_soon' ||
    audience === 'no_active_subscription' ||
    audience === 'no_subscription';

  const clauses = [audienceCondition(audience, audienceCorrelatesPanel ? cleanPanelId : null)];
  const cleanGroupId = normalizeGroupFilterId(filters.groupId);
  const groupCond = groupFilterCondition(cleanGroupId);
  if (groupCond) clauses.push(groupCond);

  if (cleanPanelId && !audienceCorrelatesPanel) {
    clauses.push(sql`EXISTS (
      SELECT 1 FROM ${userConfigs}
      WHERE ${userConfigs.telegramId} = ${users.telegramId}
        AND ${userConfigs.panelId} = ${cleanPanelId}
        AND (${userConfigs.panelStatus} IS NULL OR ${userConfigs.panelStatus} != 'deleted')
    )`);
  }

  if (filters.localeFilter === 'fa' || filters.localeFilter === 'en') {
    clauses.push(sql`${users.locale} = ${filters.localeFilter}`);
  }

  return clauses.length === 1 ? clauses[0]! : sql.join(clauses, sql` AND `);
}

function normalizeGroupFilterId(groupId?: string | null): string | null {
  const clean = typeof groupId === 'string' ? groupId.trim() : '';
  return clean.length > 0 ? clean : null;
}

/**
 * Filter users by effective group membership. If `groupId` is the default group,
 * ungrouped users and users with expired group memberships are transparently included.
 */
function groupFilterCondition(groupId: string | null) {
  if (!groupId) return undefined;
  return sql`(
    (${users.groupId} = ${groupId} AND (${users.groupExpiresAt} IS NULL OR ${users.groupExpiresAt} > NOW()))
    OR (
      EXISTS (
        SELECT 1 FROM ${userGroups}
        WHERE ${userGroups.id} = ${groupId} AND ${userGroups.isDefault} = true
      )
      AND (
        ${users.groupId} IS NULL
        OR (${users.groupExpiresAt} IS NOT NULL AND ${users.groupExpiresAt} <= NOW())
      )
    )
  )`;
}

function visibleMessageLength(message: string, parseMode: BroadcastParseMode): number {
  if (parseMode !== 'HTML') return [...message].length;
  const plain = message
    .replace(
      /<\/?(?:b|strong|i|em|u|ins|s|strike|del|code|pre|a|blockquote|tg-spoiler)(?:\s+[^>]*)?>/giu,
      ''
    )
    .replace(/&(?:amp|lt|gt|quot);/gu, 'x');
  return [...plain].length;
}

function assertMessage(
  message: string,
  mediaType: BroadcastMediaType = 'none',
  parseMode: BroadcastParseMode = 'HTML'
): void {
  const trimmed = message.trim();
  const rawLength = [...trimmed].length;
  if (rawLength === 0 || rawLength > 4_096) throw new Error('INVALID_BROADCAST_MESSAGE');
  if (mediaType !== 'none' && visibleMessageLength(trimmed, parseMode) > 1_024) {
    throw new Error('INVALID_BROADCAST_CAPTION');
  }
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? `${error.name}: ${error.message}` : String(error);
}
