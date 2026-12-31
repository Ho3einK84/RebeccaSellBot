/**
 * BulkGiftService — durable, restart-safe, cancellable, and idempotent campaign
 * engine for gifting traffic (GB) and/or validity days across Rebecca services.
 *
 * Layering: interacts with panels exclusively via RebeccaPanelRegistry / RebeccaService
 * under per-config PostgreSQL advisory locks (`withConfigLock`). Never imports grammY.
 */
import crypto from 'node:crypto';
import { and, asc, count, desc, eq, inArray, lt, sql } from 'drizzle-orm';
import { getDb } from '../../infra/db.js';
import {
  auditLogs,
  BULK_GIFT_TARGET_STATUSES,
  bulkGiftItems,
  bulkGiftJobs,
  userConfigs,
  users,
  type BulkGiftItemRow,
  type BulkGiftJobRow,
  type BulkGiftTargetStatus,
} from '../../infra/schema.js';
import { logger } from '../../infra/logger.js';
import { ConfigMutationBusyError, withConfigLock } from './ConfigLock.js';
import { isRemoteOutcomeIndeterminate } from './WalletSupport.js';
import {
  ConfigIncarnationMismatchError,
  ConfigIncarnationUnverifiedError,
  verifyOrEstablishConfigIncarnation,
} from './ConfigIncarnation.js';
import {
  activeConfigCountSql,
  normalizeDataLimit,
  observedConfigLifecycle,
} from './ConfigLifecycle.js';
import {
  hasValidRemoteUserId,
  RebeccaApiError,
  rebeccaGetUser,
  rebeccaUpdateUser,
  type RebeccaService,
  type RebeccaUpdateUserPayload,
  type RebeccaUserDetail,
} from './RebeccaService.js';
import type { RebeccaPanelRegistry } from './RebeccaPanelRegistry.js';
import {
  normalizeRebeccaPanelAccess,
  type NormalizedRebeccaPanelAccess,
} from './RebeccaPanelAccess.js';

export { BULK_GIFT_TARGET_STATUSES, type BulkGiftTargetStatus };
export type BulkGiftJob = BulkGiftJobRow;
export type BulkGiftItem = BulkGiftItemRow;

export interface BulkGiftFilter {
  targetStatuses: readonly BulkGiftTargetStatus[];
  panelId?: string | null;
  serviceId?: number | null;
}

export interface CreateBulkGiftJobParams extends BulkGiftFilter {
  actorTelegramId: number;
  giftGb: number;
  giftDays: number;
  notifyMessage?: string | null;
  /** Optional deterministic idempotency token preventing duplicate jobs on double-click. */
  referenceId?: string;
}

export interface BulkGiftPreviewResult {
  configCount: number;
  userCount: number;
}

export type BulkGiftMutationPlan =
  | { action: 'already_applied'; reason: string }
  | { action: 'skip'; reason: string }
  | {
      action: 'update';
      payload: RebeccaUpdateUserPayload;
      previousDataLimit: number | null;
      newDataLimit: number | null;
      previousExpire: number | null;
      newExpire: number | null;
      previousOnHoldDuration: number | null;
      newOnHoldDuration: number | null;
    };

export interface ApplyBulkGiftItemOutcome {
  status: 'applied' | 'skipped' | 'failed';
  reason?: string;
  alreadyApplied?: boolean;
  newDataLimit?: number | null;
  newExpire?: number | null;
  newOnHoldDuration?: number | null;
}

export class BulkGiftError extends Error {
  constructor(
    public readonly code:
      | 'INVALID_GIFT_AMOUNT'
      | 'INVALID_TARGET_STATUSES'
      | 'INVALID_PANEL_FILTER'
      | 'INVALID_SERVICE_FILTER'
      | 'INVALID_NOTIFY_MESSAGE'
      | 'BULK_GIFT_JOB_CREATE_FAILED',
    message?: string
  ) {
    super(message ?? code);
    this.name = 'BulkGiftError';
  }
}

export const MAX_BULK_GIFT_GB = 10_000;
export const MAX_BULK_GIFT_DAYS = 3_650;
export const MAX_BULK_GIFT_MESSAGE_LENGTH = 3_800;

const BYTES_PER_GB = 1024 * 1024 * 1024;
const SECONDS_PER_DAY = 86_400;
const RUNNABLE_STATUSES = ['queued', 'running', 'cancel_requested'] as const;
const STALE_CLAIM_MS = 10 * 60 * 1000;
const VALID_TARGET_STATUS_SET = new Set<string>(BULK_GIFT_TARGET_STATUSES);

export function normalizeBulkGiftStatuses(
  raw: readonly string[] | undefined | null
): BulkGiftTargetStatus[] {
  if (!Array.isArray(raw)) return [];
  const unique: BulkGiftTargetStatus[] = [];
  for (const item of raw) {
    const trimmed = typeof item === 'string' ? item.trim().toLowerCase() : '';
    if (VALID_TARGET_STATUS_SET.has(trimmed) && !unique.includes(trimmed as BulkGiftTargetStatus)) {
      unique.push(trimmed as BulkGiftTargetStatus);
    }
  }
  return unique;
}

export function parseBulkGiftStatusesJson(raw: string): BulkGiftTargetStatus[] {
  try {
    const parsed = JSON.parse(raw);
    return normalizeBulkGiftStatuses(Array.isArray(parsed) ? parsed : []);
  } catch {
    return [];
  }
}

/**
 * Pure deterministic calculation of the panel update needed to apply a bulk gift
 * to a single live Rebecca user.
 *
 * Guarantees:
 * - Crash-recovery idempotency: if a prior attempt already wrote planned target
 *   values and the live panel already meets/exceeds them, never double-gifts.
 * - `on_hold` services add days to `on_hold_expire_duration` while preserving `on_hold` status.
 * - Unlimited traffic (`data_limit == null`) and never-expiring (`expire == null`) plans
 *   are never accidentally downgraded to finite limits.
 * - `limited` services reactivate to `active` when gifted traffic lifts `data_limit > used_traffic`.
 * - `disabled` and `deleted` services are skipped safely.
 */
export function computeBulkGiftMutation(
  remote: Pick<
    RebeccaUserDetail,
    'status' | 'data_limit' | 'used_traffic' | 'expire' | 'on_hold_expire_duration'
  >,
  gift: { giftGb: number; giftDays: number },
  item: Pick<
    BulkGiftItem,
    'attempts' | 'newDataLimit' | 'newExpire' | 'newOnHoldDuration' | 'previousOnHoldDuration'
  >,
  nowSec = Math.floor(Date.now() / 1000)
): BulkGiftMutationPlan {
  const existingLimit = normalizeDataLimit(remote.data_limit) ?? null;
  const existingExpire =
    typeof remote.expire === 'number' && Number.isSafeInteger(remote.expire) && remote.expire > 0
      ? remote.expire
      : null;
  const existingOnHold =
    remote.status === 'on_hold' &&
    typeof remote.on_hold_expire_duration === 'number' &&
    Number.isSafeInteger(remote.on_hold_expire_duration) &&
    remote.on_hold_expire_duration > 0
      ? remote.on_hold_expire_duration
      : null;

  // Crash-recovery idempotency check: if a previous attempt recorded planned
  // mutations before crashing after PUT, verify whether the panel already has them.
  const hasRecordedPlan =
    item.attempts > 1 &&
    (item.newDataLimit != null || item.newExpire != null || item.newOnHoldDuration != null);
  if (hasRecordedPlan) {
    const limitDone =
      item.newDataLimit == null || (existingLimit !== null && existingLimit >= item.newDataLimit);
    const expireDone =
      item.newExpire == null || (existingExpire !== null && existingExpire >= item.newExpire - 120);
    const onHoldDone =
      item.newOnHoldDuration == null ||
      (existingOnHold !== null && existingOnHold >= item.newOnHoldDuration) ||
      // If an on_hold config activated between attempts, do not add days a second time.
      (remote.status === 'active' && existingExpire !== null);

    if (limitDone && expireDone && onHoldDone) {
      return { action: 'already_applied', reason: 'ALREADY_APPLIED_ON_PANEL' };
    }
  }

  if (remote.status === 'deleted' || remote.status === 'disabled' || remote.status === 'expired') {
    return { action: 'skip', reason: `REMOTE_STATUS_${remote.status.toUpperCase()}` };
  }

  const payload: RebeccaUpdateUserPayload = {};
  let newDataLimit: number | null = null;
  let newExpire: number | null = null;
  let newOnHoldDuration: number | null = null;

  if (gift.giftGb > 0 && existingLimit !== null && existingLimit > 0) {
    const rawLimit = existingLimit + gift.giftGb * BYTES_PER_GB;
    newDataLimit = Number.isSafeInteger(rawLimit) ? rawLimit : Number.MAX_SAFE_INTEGER;
    payload.data_limit = newDataLimit;
  }

  if (gift.giftDays > 0) {
    const addSeconds = gift.giftDays * SECONDS_PER_DAY;
    if (remote.status === 'on_hold') {
      // Preserve unlimited/never-expiring on_hold services (`existingOnHold === null`)
      // rather than downgrading them to a finite duration.
      if (existingOnHold !== null) {
        const rawOnHold = existingOnHold + addSeconds;
        newOnHoldDuration = Number.isSafeInteger(rawOnHold) ? rawOnHold : Number.MAX_SAFE_INTEGER;
        payload.on_hold_expire_duration = newOnHoldDuration;
        payload.status = 'on_hold';
      }
    } else if (existingExpire !== null) {
      const baseExpire = Math.max(existingExpire, nowSec);
      const rawExpire = baseExpire + addSeconds;
      newExpire = Number.isSafeInteger(rawExpire) ? rawExpire : Number.MAX_SAFE_INTEGER;
      payload.expire = newExpire;
    }
  }

  if (
    payload.data_limit === undefined &&
    payload.expire === undefined &&
    payload.on_hold_expire_duration === undefined
  ) {
    return { action: 'skip', reason: 'NO_APPLICABLE_LIMIT_OR_EXPIRY' };
  }

  // Reactivate limited services when the gifted volume lifts quota above used traffic.
  if (remote.status === 'limited' && newDataLimit !== null && newDataLimit > remote.used_traffic) {
    const effectiveExpire = newExpire ?? existingExpire;
    if (effectiveExpire === null || effectiveExpire > nowSec) {
      payload.status = 'active';
    }
  }

  return {
    action: 'update',
    payload,
    previousDataLimit: existingLimit,
    newDataLimit,
    previousExpire: existingExpire,
    newExpire,
    previousOnHoldDuration: existingOnHold,
    newOnHoldDuration,
  };
}

function deterministicUuidFromReference(referenceId: string): string {
  const bytes = crypto
    .createHash('sha256')
    .update(`RebeccaSellBot:bulk_gift:${referenceId}`)
    .digest()
    .subarray(0, 16);
  bytes[6] = (bytes[6]! & 0x0f) | 0x50;
  bytes[8] = (bytes[8]! & 0x3f) | 0x80;
  const hex = bytes.toString('hex');
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20, 32)}`;
}

export class BulkGiftService {
  private readonly panels: NormalizedRebeccaPanelAccess;
  private readonly jobQueuedHooks: Array<(jobId: string) => void> = [];
  private readonly invalidationHooks: Array<(telegramId: number) => void> = [];

  constructor(panels: RebeccaPanelRegistry | RebeccaService) {
    this.panels = normalizeRebeccaPanelAccess(panels);
  }

  registerJobQueuedHook(hook: (jobId: string) => void): void {
    this.jobQueuedHooks.push(hook);
  }

  registerInvalidationHook(hook: (telegramId: number) => void): void {
    this.invalidationHooks.push(hook);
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

  private notifyInvalidation(telegramId: number): void {
    for (const hook of this.invalidationHooks) {
      try {
        hook(telegramId);
      } catch {
        // hook errors must not break bulk gift updates
      }
    }
  }

  async previewTargets(filter: BulkGiftFilter): Promise<BulkGiftPreviewResult> {
    const normalized = validateFilter(filter);
    const whereClause = buildTargetWhereSql(normalized);
    const db = getDb();
    const [row] = await db
      .select({
        configCount: count(userConfigs.id),
        userCount: sql<number>`COUNT(DISTINCT ${userConfigs.telegramId})::integer`,
      })
      .from(userConfigs)
      .innerJoin(users, eq(users.telegramId, userConfigs.telegramId))
      .where(whereClause);

    return {
      configCount: Number(row?.configCount ?? 0),
      userCount: Number(row?.userCount ?? 0),
    };
  }

  async createJob(params: CreateBulkGiftJobParams): Promise<BulkGiftJob> {
    const giftGb = Math.trunc(params.giftGb);
    const giftDays = Math.trunc(params.giftDays);
    if (
      !Number.isSafeInteger(giftGb) ||
      !Number.isSafeInteger(giftDays) ||
      giftGb < 0 ||
      giftDays < 0 ||
      giftGb > MAX_BULK_GIFT_GB ||
      giftDays > MAX_BULK_GIFT_DAYS ||
      (giftGb === 0 && giftDays === 0)
    ) {
      throw new BulkGiftError(
        'INVALID_GIFT_AMOUNT',
        'Provide a valid positive GB amount (0..10000) and/or days (0..3650)'
      );
    }

    const filter = validateFilter({
      targetStatuses: params.targetStatuses,
      panelId: params.panelId,
      serviceId: params.serviceId,
    });

    const trimmedMsg =
      typeof params.notifyMessage === 'string' && params.notifyMessage.trim().length > 0
        ? params.notifyMessage.trim()
        : null;
    if (trimmedMsg && [...trimmedMsg].length > MAX_BULK_GIFT_MESSAGE_LENGTH) {
      throw new BulkGiftError(
        'INVALID_NOTIFY_MESSAGE',
        `Notification message cannot exceed ${MAX_BULK_GIFT_MESSAGE_LENGTH} characters`
      );
    }

    const db = getDb();
    const trimmedRef = params.referenceId?.trim();
    const jobId = trimmedRef ? deterministicUuidFromReference(trimmedRef) : crypto.randomUUID();
    const statusesJson = JSON.stringify(filter.targetStatuses);

    return db
      .transaction(async (tx) => {
        if (trimmedRef) {
          const [inserted] = await tx
            .insert(bulkGiftJobs)
            .values({
              id: jobId,
              actorTelegramId: params.actorTelegramId,
              giftGb,
              giftDays,
              targetStatuses: statusesJson,
              panelId: filter.panelId,
              serviceId: filter.serviceId,
              notifyMessage: trimmedMsg,
              status: 'queued',
            })
            .onConflictDoNothing({ target: bulkGiftJobs.id })
            .returning();

          if (!inserted) {
            const [existing] = await tx
              .select()
              .from(bulkGiftJobs)
              .where(eq(bulkGiftJobs.id, jobId))
              .limit(1);
            if (existing) return existing;
            throw new BulkGiftError('BULK_GIFT_JOB_CREATE_FAILED');
          }
        } else {
          await tx.insert(bulkGiftJobs).values({
            id: jobId,
            actorTelegramId: params.actorTelegramId,
            giftGb,
            giftDays,
            targetStatuses: statusesJson,
            panelId: filter.panelId,
            serviceId: filter.serviceId,
            notifyMessage: trimmedMsg,
            status: 'queued',
          });
        }

        const statusList = sql.join(
          filter.targetStatuses.map((s) => sql`${s}`),
          sql`, `
        );
        const panelCondition = filter.panelId
          ? sql`AND ${userConfigs.panelId} = ${filter.panelId}`
          : sql``;
        const serviceCondition =
          filter.serviceId !== null
            ? sql`AND ${userConfigs.serviceId} = ${filter.serviceId}`
            : sql``;

        await tx.execute(sql`
        INSERT INTO ${bulkGiftItems} (
          "job_id",
          "config_id",
          "telegram_id",
          "panel_id",
          "service_id",
          "config_username",
          "status",
          "attempts",
          "updated_at"
        )
        SELECT
          ${jobId}::uuid,
          ${userConfigs.id},
          ${userConfigs.telegramId},
          ${userConfigs.panelId},
          ${userConfigs.serviceId},
          ${userConfigs.configUsername},
          'pending',
          0,
          NOW()
        FROM ${userConfigs}
        INNER JOIN ${users} ON ${users.telegramId} = ${userConfigs.telegramId}
        WHERE ${users.isBanned} = false
          AND ${userConfigs.panelStatus} IN (${statusList})
          ${panelCondition}
          ${serviceCondition}
        ON CONFLICT DO NOTHING
      `);

        const [itemRow] = await tx
          .select({ value: count() })
          .from(bulkGiftItems)
          .where(eq(bulkGiftItems.jobId, jobId));
        const totalCount = Number(itemRow?.value ?? 0);
        const terminal = totalCount === 0;
        const now = new Date();

        const [job] = await tx
          .update(bulkGiftJobs)
          .set({
            totalCount,
            status: terminal ? 'completed' : 'queued',
            completedAt: terminal ? now : null,
            updatedAt: now,
          })
          .where(eq(bulkGiftJobs.id, jobId))
          .returning();
        if (!job) throw new BulkGiftError('BULK_GIFT_JOB_CREATE_FAILED');

        await tx.insert(auditLogs).values({
          id: `audit_${Date.now()}_${crypto.randomBytes(3).toString('hex')}`,
          actorTelegramId: params.actorTelegramId,
          action: 'bulk_gift_queued',
          entityType: 'bulk_gift',
          entityId: jobId,
          metadata: JSON.stringify({
            giftGb,
            giftDays,
            targetStatuses: filter.targetStatuses,
            panelId: filter.panelId,
            serviceId: filter.serviceId,
            totalCount,
            hasNotifyMessage: Boolean(trimmedMsg),
          }),
        });

        return job;
      })
      .then((job) => {
        if (job.status === 'queued') {
          this.notifyJobQueued(job.id);
        }
        return job;
      });
  }

  async getJob(jobId: string): Promise<BulkGiftJob | undefined> {
    const [job] = await getDb()
      .select()
      .from(bulkGiftJobs)
      .where(eq(bulkGiftJobs.id, jobId))
      .limit(1);
    return job;
  }

  async listRecentJobs(
    page = 1,
    pageSize = 5
  ): Promise<{
    items: BulkGiftJob[];
    total: number;
    page: number;
    totalPages: number;
    activeCount: number;
  }> {
    const db = getDb();
    const safeLimit = Math.max(1, Math.min(Math.trunc(pageSize) || 5, 20));
    const requestedPage = Math.max(1, Math.trunc(page) || 1);

    const [[totalRow], [activeRow]] = await Promise.all([
      db.select({ value: count() }).from(bulkGiftJobs),
      db
        .select({ value: count() })
        .from(bulkGiftJobs)
        .where(inArray(bulkGiftJobs.status, RUNNABLE_STATUSES)),
    ]);

    const total = Number(totalRow?.value ?? 0);
    const activeCount = Number(activeRow?.value ?? 0);
    const totalPages = Math.max(1, Math.ceil(total / safeLimit));
    const safePage = Math.min(requestedPage, totalPages);

    const items = await db
      .select()
      .from(bulkGiftJobs)
      .orderBy(desc(bulkGiftJobs.createdAt))
      .limit(safeLimit)
      .offset((safePage - 1) * safeLimit);

    return { items, total, page: safePage, totalPages, activeCount };
  }

  async nextRunnableJob(): Promise<BulkGiftJob | undefined> {
    const [job] = await getDb()
      .select()
      .from(bulkGiftJobs)
      .where(inArray(bulkGiftJobs.status, RUNNABLE_STATUSES))
      .orderBy(asc(bulkGiftJobs.createdAt))
      .limit(1);
    return job;
  }

  async markRunning(jobId: string): Promise<BulkGiftJob | undefined> {
    const now = new Date();
    const [updated] = await getDb()
      .update(bulkGiftJobs)
      .set({ status: 'running', startedAt: now, updatedAt: now })
      .where(and(eq(bulkGiftJobs.id, jobId), eq(bulkGiftJobs.status, 'queued')))
      .returning();
    if (updated) return updated;
    return this.getJob(jobId);
  }

  async requestCancel(jobId: string, actorTelegramId: number): Promise<boolean> {
    const db = getDb();
    const cancelled = await db.transaction(async (tx) => {
      const [job] = await tx
        .update(bulkGiftJobs)
        .set({ status: 'cancel_requested', updatedAt: new Date() })
        .where(and(eq(bulkGiftJobs.id, jobId), inArray(bulkGiftJobs.status, ['queued', 'running'])))
        .returning({ id: bulkGiftJobs.id });
      if (!job) return false;
      await tx.insert(auditLogs).values({
        id: `audit_${Date.now()}_${crypto.randomBytes(3).toString('hex')}`,
        actorTelegramId,
        action: 'bulk_gift_cancel_requested',
        entityType: 'bulk_gift',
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
      .update(bulkGiftItems)
      .set({ status: 'pending', claimedAt: null, updatedAt: now })
      .where(and(eq(bulkGiftItems.status, 'processing'), lt(bulkGiftItems.claimedAt, cutoff)))
      .returning({ configId: bulkGiftItems.configId });
    return rows.length;
  }

  /** Immediately release unprocessed `'processing'` items back to `'pending'` on graceful shutdown. */
  async releaseClaimedItems(jobId: string, configIds: string[]): Promise<number> {
    if (configIds.length === 0) return 0;
    const now = new Date();
    const rows = await getDb()
      .update(bulkGiftItems)
      .set({ status: 'pending', claimedAt: null, updatedAt: now })
      .where(
        and(
          eq(bulkGiftItems.jobId, jobId),
          eq(bulkGiftItems.status, 'processing'),
          inArray(bulkGiftItems.configId, configIds)
        )
      )
      .returning({ configId: bulkGiftItems.configId });
    return rows.length;
  }

  async claimBatch(jobId: string, requestedLimit = 10): Promise<BulkGiftItem[]> {
    const limit = Math.max(1, Math.min(Math.floor(requestedLimit), 50));
    const db = getDb();
    return db.transaction(async (tx) => {
      const candidates = await tx
        .select({ configId: bulkGiftItems.configId })
        .from(bulkGiftItems)
        .where(and(eq(bulkGiftItems.jobId, jobId), eq(bulkGiftItems.status, 'pending')))
        .orderBy(asc(bulkGiftItems.configId))
        .limit(limit);
      if (candidates.length === 0) return [];
      const ids = candidates.map((row) => row.configId);
      const now = new Date();
      return tx
        .update(bulkGiftItems)
        .set({
          status: 'processing',
          attempts: sql`${bulkGiftItems.attempts} + 1`,
          claimedAt: now,
          updatedAt: now,
        })
        .where(
          and(
            eq(bulkGiftItems.jobId, jobId),
            eq(bulkGiftItems.status, 'pending'),
            inArray(bulkGiftItems.configId, ids)
          )
        )
        .returning();
    });
  }

  /**
   * Optional batch fast-path using Rebecca's `/api/users/actions` (`runBulkUserAction`)
   * for groups of `>= 2` first-attempt active configs on the same panel with valid
   * `remoteUserId`s when the campaign applies a pure uniform time or traffic delta.
   * Any ineligible, unverified, or partially handled items are returned in `remaining`
   * so the caller falls back cleanly to per-item `applyGiftToItem`.
   */
  async tryApplyBatchViaBulkAction(
    job: BulkGiftJob,
    batch: BulkGiftItem[]
  ): Promise<{
    handled: Array<{ item: BulkGiftItem; outcome: ApplyBulkGiftItemOutcome }>;
    remaining: BulkGiftItem[];
  }> {
    if (batch.length < 2) {
      return { handled: [], remaining: batch };
    }
    // Bulk user action supports single-axis uniform deltas (days OR data_limit_delta).
    const isDaysOnly = job.giftDays > 0 && job.giftGb === 0;
    const isGbOnly = job.giftGb > 0 && job.giftDays === 0;
    if (!isDaysOnly && !isGbOnly) {
      return { handled: [], remaining: batch };
    }

    const db = getDb();
    const configIds = batch.map((i) => i.configId);
    const localRows = await db
      .select({
        config: userConfigs,
        isBanned: users.isBanned,
      })
      .from(userConfigs)
      .innerJoin(users, eq(userConfigs.telegramId, users.telegramId))
      .where(inArray(userConfigs.id, configIds));
    const localById = new Map(localRows.map((r) => [r.config.id, r]));

    const eligibleByPanel = new Map<
      string,
      Array<{ item: BulkGiftItem; local: typeof userConfigs.$inferSelect; remoteUserId: number }>
    >();
    const remaining: BulkGiftItem[] = [];

    for (const item of batch) {
      const row = localById.get(item.configId);
      const local = row?.config;
      const canBatch =
        item.attempts === 1 &&
        Boolean(local) &&
        !row?.isBanned &&
        local!.disabledReason !== 'admin' &&
        local!.disabledReason !== 'void_receipt' &&
        hasValidRemoteUserId(local?.remoteUserId) &&
        local!.panelStatus === 'active' &&
        (isDaysOnly
          ? typeof local!.panelExpire === 'number' && local!.panelExpire > 0
          : typeof local!.panelDataLimit === 'number' && local!.panelDataLimit > 0);
      if (!canBatch || !local || !hasValidRemoteUserId(local.remoteUserId)) {
        remaining.push(item);
        continue;
      }
      const list = eligibleByPanel.get(item.panelId) ?? [];
      list.push({ item, local, remoteUserId: local.remoteUserId });
      eligibleByPanel.set(item.panelId, list);
    }

    const handled: Array<{ item: BulkGiftItem; outcome: ApplyBulkGiftItemOutcome }> = [];

    for (const [panelId, entries] of eligibleByPanel) {
      let service: RebeccaService;
      try {
        service = this.panels.getService(panelId);
      } catch (err) {
        logger.warn(
          { err, panelId, count: entries.length },
          'BulkGiftService: panel unavailable for bulk fast-path; deferring items'
        );
        remaining.push(...entries.map((e) => e.item));
        continue;
      }
      if (entries.length < 2 || typeof service.runBulkUserAction !== 'function') {
        remaining.push(...entries.map((e) => e.item));
        continue;
      }

      // Acquire per-config advisory locks in deterministic sorted order for small chunks
      // (<= 10) so bulk fast-path never races with WalletPurchaseSaga or RefundService.
      const sortedEntries = [...entries].sort((a, b) =>
        a.local.configUsername.localeCompare(b.local.configUsername)
      );
      const CHUNK_SIZE = 10;
      const acquireChunkLocks = async <T>(
        chunk: typeof sortedEntries,
        index: number,
        fn: () => Promise<T>
      ): Promise<T> => {
        if (index >= chunk.length) return fn();
        const entry = chunk[index]!;
        return withConfigLock(panelId, entry.local.configUsername, () =>
          acquireChunkLocks(chunk, index + 1, fn)
        );
      };

      const recordBulkApplied = async (
        entry: (typeof sortedEntries)[number],
        now: Date,
        prevLimit: number | null,
        newDataLimit: number | null,
        prevExpire: number | null,
        newExpire: number | null
      ): Promise<boolean> => {
        entry.item.telegramId = entry.local.telegramId;
        const transitioned = await db.transaction(async (tx) => {
          const [updatedItem] = await tx
            .update(bulkGiftItems)
            .set({
              status: 'applied',
              telegramId: entry.local.telegramId,
              previousDataLimit: prevLimit,
              newDataLimit,
              previousExpire: prevExpire,
              newExpire,
              appliedAt: now,
              updatedAt: now,
            })
            .where(
              and(
                eq(bulkGiftItems.jobId, job.id),
                eq(bulkGiftItems.configId, entry.item.configId),
                eq(bulkGiftItems.status, 'processing')
              )
            )
            .returning({ configId: bulkGiftItems.configId });
          if (!updatedItem) {
            return false;
          }
          await tx
            .update(userConfigs)
            .set({
              ...(newDataLimit !== null ? { panelDataLimit: newDataLimit } : {}),
              ...(newExpire !== null ? { panelExpire: newExpire } : {}),
              lastSyncedAt: now,
              updatedAt: now,
            })
            .where(eq(userConfigs.id, entry.local.id));
          await tx
            .update(users)
            .set({
              activeSubscriptionCount: activeConfigCountSql(entry.local.telegramId),
              updatedAt: now,
            })
            .where(eq(users.telegramId, entry.local.telegramId));
          await tx
            .update(bulkGiftJobs)
            .set({
              appliedCount: sql`${bulkGiftJobs.appliedCount} + 1`,
              updatedAt: now,
            })
            .where(eq(bulkGiftJobs.id, job.id));
          await tx.insert(auditLogs).values({
            id: `audit_${Date.now()}_${crypto.randomBytes(3).toString('hex')}`,
            actorTelegramId: job.actorTelegramId,
            action: 'bulk_gift_applied',
            entityType: 'user_config',
            entityId: entry.local.id,
            targetTelegramId: entry.local.telegramId,
            metadata: JSON.stringify({
              jobId: job.id,
              panelId: entry.local.panelId,
              configUsername: entry.local.configUsername,
              giftGb: job.giftGb,
              giftDays: job.giftDays,
              viaBulkAction: true,
            }),
          });
          return true;
        });
        if (!transitioned) {
          return false;
        }
        this.notifyInvalidation(entry.local.telegramId);
        handled.push({
          item: entry.item,
          outcome: {
            status: 'applied',
            newDataLimit,
            newExpire,
          },
        });
        return true;
      };

      const recordBulkAppliedSafe = async (
        entry: (typeof sortedEntries)[number],
        now: Date,
        prevLimit: number | null,
        newDataLimit: number | null,
        prevExpire: number | null,
        newExpire: number | null
      ): Promise<void> => {
        try {
          await recordBulkApplied(entry, now, prevLimit, newDataLimit, prevExpire, newExpire);
        } catch (dbErr) {
          // Remote mutation already succeeded; do NOT push back into `remaining`
          // for blind re-application. Persist planned targets best-effort so
          // stale-claim recovery detects ALREADY_APPLIED_ON_PANEL idempotently.
          logger.error(
            { err: dbErr, jobId: job.id, configId: entry.item.configId },
            'BulkGiftService: remote bulk gift succeeded but local DB commit failed'
          );
          await db
            .update(bulkGiftItems)
            .set({
              previousDataLimit: prevLimit,
              newDataLimit,
              previousExpire: prevExpire,
              newExpire,
              lastError: 'DB_COMMIT_FAILED_AFTER_BULK_ACTION',
              updatedAt: now,
            })
            .where(
              and(
                eq(bulkGiftItems.jobId, job.id),
                eq(bulkGiftItems.configId, entry.item.configId),
                eq(bulkGiftItems.status, 'processing')
              )
            )
            .catch(() => undefined);
          handled.push({
            item: entry.item,
            outcome: { status: 'failed', reason: 'DB_COMMIT_FAILED_AFTER_BULK_ACTION' },
          });
        }
      };

      const verifyChunkLiveState = async (
        chunk: typeof sortedEntries,
        now: Date,
        nowSec: number
      ): Promise<void> => {
        for (const entry of chunk) {
          const prevLimit = normalizeDataLimit(entry.local.panelDataLimit) ?? null;
          const prevExpire = entry.local.panelExpire ?? null;
          const expectedLimit =
            isGbOnly && prevLimit !== null
              ? Math.min(Number.MAX_SAFE_INTEGER, prevLimit + job.giftGb * BYTES_PER_GB)
              : prevLimit;
          const expectedExpire =
            isDaysOnly && prevExpire !== null
              ? Math.max(prevExpire, nowSec) + job.giftDays * SECONDS_PER_DAY
              : prevExpire;
          try {
            const live = await rebeccaGetUser(service, {
              username: entry.local.configUsername,
              remoteUserId: entry.remoteUserId,
            });
            const liveLimit = normalizeDataLimit(live.data_limit) ?? null;
            const liveExpire = live.expire ?? null;
            const alreadyApplied = isGbOnly
              ? expectedLimit !== null && liveLimit !== null && liveLimit >= expectedLimit
              : expectedExpire !== null &&
                liveExpire !== null &&
                liveExpire >= expectedExpire - 120;
            if (alreadyApplied) {
              await recordBulkAppliedSafe(entry, now, prevLimit, liveLimit, prevExpire, liveExpire);
              continue;
            }
            // Live state confirmed the bulk delta was NOT applied -> safe for per-item fallback.
            remaining.push(entry.item);
          } catch (probeErr) {
            // Cannot prove whether remote applied the delta -> persist planned values and
            // defer to crash-recovery retry (`attempts >= 2`) instead of double-gifting now.
            logger.warn(
              { err: probeErr, jobId: job.id, configId: entry.item.configId },
              'BulkGiftService: indeterminate bulk outcome and live probe failed; deferring for idempotent retry'
            );
            await db
              .update(bulkGiftItems)
              .set({
                previousDataLimit: prevLimit,
                newDataLimit: expectedLimit,
                previousExpire: prevExpire,
                newExpire: expectedExpire,
                status: 'pending',
                claimedAt: null,
                lastError: 'BULK_OUTCOME_INDETERMINATE',
                updatedAt: now,
              })
              .where(
                and(
                  eq(bulkGiftItems.jobId, job.id),
                  eq(bulkGiftItems.configId, entry.item.configId),
                  eq(bulkGiftItems.status, 'processing')
                )
              )
              .catch(() => undefined);
            handled.push({
              item: entry.item,
              outcome: { status: 'skipped', reason: 'BULK_OUTCOME_INDETERMINATE' },
            });
          }
        }
      };

      for (let offset = 0; offset < sortedEntries.length; offset += CHUNK_SIZE) {
        const chunk = sortedEntries.slice(offset, offset + CHUNK_SIZE);
        if (chunk.length < 2) {
          remaining.push(...chunk.map((e) => e.item));
          continue;
        }
        try {
          await acquireChunkLocks(chunk, 0, async () => {
            // Guard against concurrent cancellation before firing remote bulk action.
            const [liveJob] = await db
              .select({ status: bulkGiftJobs.status })
              .from(bulkGiftJobs)
              .where(eq(bulkGiftJobs.id, job.id))
              .limit(1);
            if (
              liveJob &&
              (liveJob.status === 'cancel_requested' || liveJob.status === 'cancelled')
            ) {
              for (const entry of chunk) {
                handled.push({
                  item: entry.item,
                  outcome: { status: 'skipped', reason: 'JOB_CANCELLED' },
                });
              }
              return;
            }

            // Re-read config & user rows under config locks so concurrent bans,
            // suspensions, deletions, or renewals cannot cause stale overwrites or gifting
            // of newly banned/suspended users.
            const lockedConfigIds = chunk.map((e) => e.item.configId);
            const freshRows = await db
              .select({
                config: userConfigs,
                isBanned: users.isBanned,
              })
              .from(userConfigs)
              .innerJoin(users, eq(userConfigs.telegramId, users.telegramId))
              .where(inArray(userConfigs.id, lockedConfigIds));
            const freshById = new Map(freshRows.map((r) => [r.config.id, r]));

            const activeChunk: typeof chunk = [];
            for (const entry of chunk) {
              const fresh = freshById.get(entry.item.configId);
              const freshCfg = fresh?.config;
              const stillBatchable =
                Boolean(freshCfg) &&
                !fresh?.isBanned &&
                freshCfg!.disabledReason !== 'admin' &&
                freshCfg!.disabledReason !== 'void_receipt' &&
                hasValidRemoteUserId(freshCfg?.remoteUserId) &&
                freshCfg!.panelStatus === 'active' &&
                (isDaysOnly
                  ? typeof freshCfg!.panelExpire === 'number' && freshCfg!.panelExpire > 0
                  : typeof freshCfg!.panelDataLimit === 'number' && freshCfg!.panelDataLimit > 0);
              if (!stillBatchable || !freshCfg || !hasValidRemoteUserId(freshCfg.remoteUserId)) {
                remaining.push(entry.item);
                continue;
              }
              activeChunk.push({
                item: entry.item,
                local: freshCfg,
                remoteUserId: freshCfg.remoteUserId,
              });
            }

            if (activeChunk.length < 2) {
              remaining.push(...activeChunk.map((e) => e.item));
              return;
            }

            // Persist planned mutation targets BEFORE firing the remote bulk action so
            // crash-recovery (`requeueStaleClaims` -> `attempts >= 2`) always detects
            // `ALREADY_APPLIED_ON_PANEL` even if PostgreSQL disconnects immediately after
            // Rebecca applies the bulk delta.
            const planNow = new Date();
            const planNowSec = Math.floor(planNow.getTime() / 1000);
            for (const entry of activeChunk) {
              const prevLimit = normalizeDataLimit(entry.local.panelDataLimit) ?? null;
              const prevExpire = entry.local.panelExpire ?? null;
              const plannedLimit =
                isGbOnly && prevLimit !== null
                  ? Math.min(Number.MAX_SAFE_INTEGER, prevLimit + job.giftGb * BYTES_PER_GB)
                  : prevLimit;
              const plannedExpire =
                isDaysOnly && prevExpire !== null
                  ? Math.max(prevExpire, planNowSec) + job.giftDays * SECONDS_PER_DAY
                  : prevExpire;
              await db
                .update(bulkGiftItems)
                .set({
                  previousDataLimit: prevLimit,
                  newDataLimit: plannedLimit,
                  previousExpire: prevExpire,
                  newExpire: plannedExpire,
                  updatedAt: planNow,
                })
                .where(
                  and(
                    eq(bulkGiftItems.jobId, job.id),
                    eq(bulkGiftItems.configId, entry.item.configId),
                    eq(bulkGiftItems.status, 'processing')
                  )
                );
            }

            const activeUserIds = activeChunk.map((e) => e.remoteUserId);
            const actionPayload = isDaysOnly
              ? { action: 'add_days', user_ids: activeUserIds, days: job.giftDays }
              : {
                  action: 'add_data_limit',
                  user_ids: activeUserIds,
                  data_limit_delta: job.giftGb * BYTES_PER_GB,
                };

            let res: Awaited<ReturnType<NonNullable<RebeccaService['runBulkUserAction']>>>;
            try {
              res = await service.runBulkUserAction!(actionPayload, job.serviceId ?? undefined);
            } catch (remoteErr) {
              const now = new Date();
              const nowSec = Math.floor(now.getTime() / 1000);
              if (isRemoteOutcomeIndeterminate(remoteErr)) {
                logger.warn(
                  { err: remoteErr, panelId, count: activeChunk.length },
                  'BulkGiftService: /api/users/actions outcome indeterminate; verifying live state per entry'
                );
                await verifyChunkLiveState(activeChunk, now, nowSec);
              } else {
                logger.debug(
                  { err: remoteErr, panelId, count: activeChunk.length },
                  'BulkGiftService: /api/users/actions definitively rejected; falling back to per-item updates'
                );
                remaining.push(...activeChunk.map((e) => e.item));
              }
              return;
            }

            const affected = res.affected ?? res.updated ?? 0;
            const failed = res.failed ?? 0;
            const now = new Date();
            const nowSec = Math.floor(now.getTime() / 1000);

            if (affected === activeUserIds.length && failed === 0) {
              for (const entry of activeChunk) {
                const prevLimit = normalizeDataLimit(entry.local.panelDataLimit) ?? null;
                const prevExpire = entry.local.panelExpire ?? null;
                const newDataLimit =
                  isGbOnly && prevLimit !== null
                    ? Math.min(Number.MAX_SAFE_INTEGER, prevLimit + job.giftGb * BYTES_PER_GB)
                    : prevLimit;
                const newExpire =
                  isDaysOnly && prevExpire !== null
                    ? Math.max(prevExpire, nowSec) + job.giftDays * SECONDS_PER_DAY
                    : prevExpire;
                await recordBulkAppliedSafe(
                  entry,
                  now,
                  prevLimit,
                  newDataLimit,
                  prevExpire,
                  newExpire
                );
              }
              return;
            }

            // Partial application guard: if `affected > 0`, verify each entry's live panel
            // state so already-updated users are never double-gifted by per-item fallback.
            if (affected > 0) {
              await verifyChunkLiveState(activeChunk, now, nowSec);
              return;
            }

            remaining.push(...activeChunk.map((e) => e.item));
          });
        } catch (lockErr) {
          // Lock acquisition or pre-dispatch DB error occurred strictly BEFORE
          // runBulkUserAction was dispatched; safe to fall back to per-item processing.
          logger.debug(
            { err: lockErr, panelId, count: chunk.length },
            'BulkGiftService: chunk lock acquisition deferred; falling back to per-item updates'
          );
          remaining.push(...chunk.map((e) => e.item));
        }
      }
    }

    return { handled, remaining };
  }

  /**
   * Apply a bulk gift to a single claimed item under `withConfigLock`:
   * 1. Reads live state from `RebeccaService.getUser`.
   * 2. Computes idempotent mutation (including `on_hold_expire_duration` for `on_hold`).
   * 3. Persists planned mutation before calling `updateUser` for crash-safe idempotency.
   * 4. Updates local `user_configs` cache and `users.activeSubscriptionCount`.
   * 5. Records an `audit_logs` entry and updates campaign counters.
   */
  async applyGiftToItem(job: BulkGiftJob, item: BulkGiftItem): Promise<ApplyBulkGiftItemOutcome> {
    try {
      return await withConfigLock(item.panelId, item.configUsername, async (lease) => {
        const db = getDb();
        // Guard against concurrent cancellation race before mutating remote panel.
        const [liveJob] = await db
          .select({ status: bulkGiftJobs.status })
          .from(bulkGiftJobs)
          .where(eq(bulkGiftJobs.id, job.id))
          .limit(1);
        if (!liveJob || liveJob.status === 'cancel_requested' || liveJob.status === 'cancelled') {
          return { status: 'skipped', reason: 'JOB_CANCELLED' };
        }

        // Verify local config still exists & check current owner before mutating remote user.
        const [localConfig] = await db
          .select()
          .from(userConfigs)
          .where(eq(userConfigs.id, item.configId))
          .limit(1);
        if (!localConfig) {
          await this.finishItem(job, item, 'skipped', { lastError: 'LOCAL_CONFIG_DELETED' });
          return { status: 'skipped', reason: 'LOCAL_CONFIG_DELETED' };
        }

        const [owner] = await db
          .select({ telegramId: users.telegramId, isBanned: users.isBanned })
          .from(users)
          .where(eq(users.telegramId, localConfig.telegramId))
          .limit(1);
        if (!owner || owner.isBanned) {
          await this.finishItem(job, item, 'skipped', { lastError: 'OWNER_BANNED' });
          return { status: 'skipped', reason: 'OWNER_BANNED' };
        }

        // Keep item owner synchronized if the config was transferred after job creation
        // so downstream notifications, counts, and audit logs target the live owner.
        const liveTelegramId = localConfig.telegramId;
        item.telegramId = liveTelegramId;

        const rebeccaService = this.panels.getService(item.panelId);
        let remote: RebeccaUserDetail;
        try {
          remote = await rebeccaGetUser(rebeccaService, {
            username: localConfig.configUsername,
            remoteUserId: localConfig.remoteUserId,
          });
        } catch (err) {
          if (err instanceof RebeccaApiError && err.status === 404) {
            await this.finishItem(job, item, 'skipped', { lastError: 'REMOTE_CONFIG_NOT_FOUND' });
            return { status: 'skipped', reason: 'REMOTE_CONFIG_NOT_FOUND' };
          }
          throw err;
        }

        // Verify local config binding & incarnation before mutating remote user so
        // a deleted-and-recreated username on Rebecca never gifts the wrong customer.
        try {
          await verifyOrEstablishConfigIncarnation(localConfig, remote);
        } catch (err) {
          if (
            err instanceof ConfigIncarnationMismatchError ||
            err instanceof ConfigIncarnationUnverifiedError
          ) {
            await this.finishItem(job, item, 'skipped', {
              lastError: 'CONFIG_INCARNATION_MISMATCH',
            });
            return { status: 'skipped', reason: 'CONFIG_INCARNATION_MISMATCH' };
          }
          throw err;
        }

        const plan = computeBulkGiftMutation(
          remote,
          { giftGb: job.giftGb, giftDays: job.giftDays },
          item
        );

        if (plan.action === 'already_applied') {
          await this.syncLocalConfigAndCompleteItem(job, item, localConfig, remote, {
            alreadyApplied: true,
            newDataLimit: item.newDataLimit,
            newExpire: item.newExpire,
            newOnHoldDuration: item.newOnHoldDuration,
          });
          return {
            status: 'applied',
            alreadyApplied: true,
            newDataLimit: item.newDataLimit,
            newExpire: item.newExpire,
            newOnHoldDuration: item.newOnHoldDuration,
          };
        }

        if (plan.action === 'skip') {
          await this.finishItem(job, item, 'skipped', { lastError: plan.reason });
          return { status: 'skipped', reason: plan.reason };
        }

        // Persist planned target values BEFORE calling PUT and verify the item
        // is still owned in `processing` state (closes cancel/requeue race).
        const [planned] = await db
          .update(bulkGiftItems)
          .set({
            telegramId: liveTelegramId,
            previousDataLimit: plan.previousDataLimit,
            newDataLimit: plan.newDataLimit,
            previousExpire: plan.previousExpire,
            newExpire: plan.newExpire,
            previousOnHoldDuration: plan.previousOnHoldDuration,
            newOnHoldDuration: plan.newOnHoldDuration,
            updatedAt: new Date(),
          })
          .where(
            and(
              eq(bulkGiftItems.jobId, job.id),
              eq(bulkGiftItems.configId, item.configId),
              eq(bulkGiftItems.status, 'processing')
            )
          )
          .returning({ configId: bulkGiftItems.configId });
        if (!planned) {
          return { status: 'skipped', reason: 'ITEM_NO_LONGER_PROCESSING' };
        }

        lease.assertLeaseHeld();
        const updatedRemote = await rebeccaUpdateUser(
          rebeccaService,
          {
            username: localConfig.configUsername,
            remoteUserId: hasValidRemoteUserId(localConfig.remoteUserId)
              ? localConfig.remoteUserId
              : remote.id,
          },
          plan.payload
        );

        await this.syncLocalConfigAndCompleteItem(job, item, localConfig, updatedRemote, {
          alreadyApplied: false,
          newDataLimit: plan.newDataLimit,
          newExpire: plan.newExpire,
          newOnHoldDuration: plan.newOnHoldDuration,
        });

        return {
          status: 'applied',
          alreadyApplied: false,
          newDataLimit: plan.newDataLimit,
          newExpire: plan.newExpire,
          newOnHoldDuration: plan.newOnHoldDuration,
        };
      });
    } catch (err) {
      if (err instanceof ConfigMutationBusyError && item.attempts < 5) {
        await getDb()
          .update(bulkGiftItems)
          .set({
            status: 'pending',
            claimedAt: null,
            lastError: 'CONFIG_MUTATION_BUSY',
            updatedAt: new Date(),
          })
          .where(
            and(
              eq(bulkGiftItems.jobId, job.id),
              eq(bulkGiftItems.configId, item.configId),
              eq(bulkGiftItems.status, 'processing')
            )
          );
        logger.debug(
          { jobId: job.id, configId: item.configId, attempts: item.attempts },
          'Bulk gift item deferred back to pending because config lock was busy'
        );
        return { status: 'skipped', reason: 'CONFIG_MUTATION_BUSY_REQUEUED' };
      }
      const reason =
        err instanceof ConfigMutationBusyError ? 'CONFIG_MUTATION_BUSY' : errorMessage(err);
      await this.finishItem(job, item, 'failed', { lastError: reason });
      logger.warn(
        { err, jobId: job.id, configId: item.configId, configUsername: item.configUsername },
        'Bulk gift item failed'
      );
      return { status: 'failed', reason };
    }
  }

  async markItemNotified(jobId: string, configId: string): Promise<void> {
    await getDb()
      .update(bulkGiftItems)
      .set({ notifiedAt: new Date(), updatedAt: new Date() })
      .where(and(eq(bulkGiftItems.jobId, jobId), eq(bulkGiftItems.configId, configId)));
  }

  async finalizeCompleted(jobId: string): Promise<boolean> {
    const db = getDb();
    return db.transaction(async (tx) => {
      const [remaining] = await tx
        .select({ value: count() })
        .from(bulkGiftItems)
        .where(
          and(
            eq(bulkGiftItems.jobId, jobId),
            inArray(bulkGiftItems.status, ['pending', 'processing'])
          )
        );
      if (Number(remaining?.value ?? 0) > 0) return false;

      const now = new Date();
      const [job] = await tx
        .update(bulkGiftJobs)
        .set({ status: 'completed', completedAt: now, updatedAt: now })
        .where(and(eq(bulkGiftJobs.id, jobId), eq(bulkGiftJobs.status, 'running')))
        .returning();
      if (!job) return false;

      await tx.insert(auditLogs).values({
        id: `audit_${Date.now()}_${crypto.randomBytes(3).toString('hex')}`,
        actorTelegramId: job.actorTelegramId,
        action: 'bulk_gift_completed',
        entityType: 'bulk_gift',
        entityId: jobId,
        metadata: JSON.stringify({
          totalCount: job.totalCount,
          appliedCount: job.appliedCount,
          failedCount: job.failedCount,
          skippedCount: job.skippedCount,
        }),
      });
      return true;
    });
  }

  async finalizeCancelled(jobId: string): Promise<boolean> {
    const db = getDb();
    return db.transaction(async (tx) => {
      const [job] = await tx
        .select()
        .from(bulkGiftJobs)
        .where(and(eq(bulkGiftJobs.id, jobId), eq(bulkGiftJobs.status, 'cancel_requested')))
        .limit(1);
      if (!job) return false;

      const [remaining] = await tx
        .select({ value: count() })
        .from(bulkGiftItems)
        .where(
          and(
            eq(bulkGiftItems.jobId, jobId),
            inArray(bulkGiftItems.status, ['pending', 'processing'])
          )
        );

      const now = new Date();
      if (Number(remaining?.value ?? 0) === 0) {
        const [completed] = await tx
          .update(bulkGiftJobs)
          .set({ status: 'completed', completedAt: now, updatedAt: now })
          .where(and(eq(bulkGiftJobs.id, jobId), eq(bulkGiftJobs.status, 'cancel_requested')))
          .returning({ id: bulkGiftJobs.id });
        if (!completed) return false;
        await tx.insert(auditLogs).values({
          id: `audit_${Date.now()}_${crypto.randomBytes(3).toString('hex')}`,
          actorTelegramId: job.actorTelegramId,
          action: 'bulk_gift_completed',
          entityType: 'bulk_gift',
          entityId: jobId,
          metadata: JSON.stringify({ cancellationArrivedAfterCompletion: true }),
        });
        return true;
      }

      await tx
        .update(bulkGiftItems)
        .set({ status: 'cancelled', claimedAt: null, updatedAt: now })
        .where(
          and(
            eq(bulkGiftItems.jobId, jobId),
            inArray(bulkGiftItems.status, ['pending', 'processing'])
          )
        );

      const [updated] = await tx
        .update(bulkGiftJobs)
        .set({ status: 'cancelled', completedAt: now, updatedAt: now })
        .where(and(eq(bulkGiftJobs.id, jobId), eq(bulkGiftJobs.status, 'cancel_requested')))
        .returning({ id: bulkGiftJobs.id });
      if (!updated) return false;

      await tx.insert(auditLogs).values({
        id: `audit_${Date.now()}_${crypto.randomBytes(3).toString('hex')}`,
        actorTelegramId: job.actorTelegramId,
        action: 'bulk_gift_cancelled',
        entityType: 'bulk_gift',
        entityId: jobId,
        metadata: JSON.stringify({
          appliedCount: job.appliedCount,
          failedCount: job.failedCount,
          skippedCount: job.skippedCount,
        }),
      });
      return true;
    });
  }

  private async syncLocalConfigAndCompleteItem(
    job: BulkGiftJob,
    item: BulkGiftItem,
    localConfig: typeof userConfigs.$inferSelect,
    updatedRemote: RebeccaUserDetail,
    meta: {
      alreadyApplied: boolean;
      newDataLimit: number | null;
      newExpire: number | null;
      newOnHoldDuration: number | null;
    }
  ): Promise<boolean> {
    const db = getDb();
    const observedAt = new Date();
    const liveTelegramId = localConfig.telegramId;

    return db
      .transaction(async (tx) => {
        const [finished] = await tx
          .update(bulkGiftItems)
          .set({
            telegramId: liveTelegramId,
            status: 'applied',
            appliedAt: observedAt,
            claimedAt: null,
            lastError: null,
            updatedAt: observedAt,
          })
          .where(
            and(
              eq(bulkGiftItems.jobId, job.id),
              eq(bulkGiftItems.configId, item.configId),
              eq(bulkGiftItems.status, 'processing')
            )
          )
          .returning({ configId: bulkGiftItems.configId });
        if (!finished) return false;

        await tx
          .update(userConfigs)
          .set(observedConfigLifecycle(updatedRemote, observedAt, localConfig))
          .where(eq(userConfigs.id, item.configId));

        await tx
          .update(users)
          .set({
            activeSubscriptionCount: activeConfigCountSql(liveTelegramId),
            updatedAt: observedAt,
          })
          .where(eq(users.telegramId, liveTelegramId));

        await tx
          .update(bulkGiftJobs)
          .set({
            appliedCount: sql`${bulkGiftJobs.appliedCount} + 1`,
            updatedAt: observedAt,
          })
          .where(eq(bulkGiftJobs.id, job.id));

        await tx.insert(auditLogs).values({
          id: `audit_${Date.now()}_${crypto.randomBytes(3).toString('hex')}`,
          actorTelegramId: job.actorTelegramId,
          action: 'bulk_gift_applied',
          entityType: 'bulk_gift_item',
          entityId: `${job.id}:${item.configId}`,
          targetTelegramId: liveTelegramId,
          metadata: JSON.stringify({
            jobId: job.id,
            configId: item.configId,
            configUsername: item.configUsername,
            panelId: item.panelId,
            serviceId: item.serviceId,
            giftGb: job.giftGb,
            giftDays: job.giftDays,
            newDataLimit: meta.newDataLimit,
            newExpire: meta.newExpire,
            newOnHoldDuration: meta.newOnHoldDuration,
            alreadyApplied: meta.alreadyApplied,
          }),
        });

        return true;
      })
      .then((completed) => {
        if (completed) {
          this.notifyInvalidation(liveTelegramId);
        }
        return completed;
      });
  }

  private async finishItem(
    job: BulkGiftJob,
    item: BulkGiftItem,
    status: 'failed' | 'skipped',
    opts: { lastError?: string } = {}
  ): Promise<boolean> {
    const db = getDb();
    const now = new Date();
    return db.transaction(async (tx) => {
      const [finished] = await tx
        .update(bulkGiftItems)
        .set({
          status,
          claimedAt: null,
          lastError: opts.lastError?.slice(0, 1_000) ?? null,
          updatedAt: now,
        })
        .where(
          and(
            eq(bulkGiftItems.jobId, job.id),
            eq(bulkGiftItems.configId, item.configId),
            eq(bulkGiftItems.status, 'processing')
          )
        )
        .returning({ configId: bulkGiftItems.configId });
      if (!finished) return false;

      await tx
        .update(bulkGiftJobs)
        .set({
          ...(status === 'failed'
            ? { failedCount: sql`${bulkGiftJobs.failedCount} + 1` }
            : { skippedCount: sql`${bulkGiftJobs.skippedCount} + 1` }),
          updatedAt: now,
        })
        .where(eq(bulkGiftJobs.id, job.id));
      return true;
    });
  }
}

function validateFilter(filter: BulkGiftFilter): {
  targetStatuses: BulkGiftTargetStatus[];
  panelId: string | null;
  serviceId: number | null;
} {
  const targetStatuses = normalizeBulkGiftStatuses(filter.targetStatuses);
  if (targetStatuses.length === 0) {
    throw new BulkGiftError(
      'INVALID_TARGET_STATUSES',
      'Select at least one target service status (active, on_hold, limited)'
    );
  }

  const panelId =
    typeof filter.panelId === 'string' && filter.panelId.trim().length > 0
      ? filter.panelId.trim()
      : null;

  let serviceId: number | null = null;
  if (filter.serviceId !== undefined && filter.serviceId !== null) {
    const parsed = Math.trunc(Number(filter.serviceId));
    if (!Number.isSafeInteger(parsed) || parsed < 1 || parsed > 2_147_483_647) {
      throw new BulkGiftError('INVALID_SERVICE_FILTER', 'Invalid serviceId filter');
    }
    serviceId = parsed;
  }

  return { targetStatuses, panelId, serviceId };
}

function buildTargetWhereSql(filter: {
  targetStatuses: BulkGiftTargetStatus[];
  panelId: string | null;
  serviceId: number | null;
}) {
  return and(
    eq(users.isBanned, false),
    inArray(userConfigs.panelStatus, filter.targetStatuses),
    ...(filter.panelId ? [eq(userConfigs.panelId, filter.panelId)] : []),
    ...(filter.serviceId !== null ? [eq(userConfigs.serviceId, filter.serviceId)] : [])
  );
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? `${error.name}: ${error.message}` : String(error);
}
