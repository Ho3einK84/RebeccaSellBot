/**
 * Trial cleanup job — automatically removes expired trial/test configs.
 *
 * A free trial is only ever meant to expire; if, after a grace period, its
 * expiry date has passed it has clearly neither been renewed nor had its expiry
 * extended on the panel, so it is permanently deleted from BOTH the Rebecca
 * panel and the bot's local config table. Because these are trial configs there
 * is no confirmation prompt.
 *
 * Renewal semantics: renewing a config extends the SAME username's expiry on the
 * panel, so a future `expire` value proves the trial is still in use and the
 * sweep leaves it alone. Upgrading to a paid plan normally provisions a new
 * username; the stale trial remains expired and is fair game for cleanup.
 */
import cron from 'node-cron';
import { and, asc, eq, gt, isNull, lte, or, sql } from 'drizzle-orm';
import { getDb } from '../infra/db.js';
import { trialClaims, userConfigs } from '../infra/schema.js';
import {
  hasValidRemoteUserId,
  RebeccaApiError,
  RebeccaOriginDownError,
  rebeccaGetUser,
  rebeccaResolveAmbiguousUsername,
  type RebeccaService,
  type RebeccaUserDetail,
} from '../domain/services/RebeccaService.js';
import {
  remoteFingerprint,
  remoteMatchesOwnershipMarker,
  trialOwnershipMarker,
} from '../domain/services/RebeccaOwnership.js';
import {
  RebeccaPanelNotConfiguredError,
  type RebeccaPanelRegistry,
} from '../domain/services/RebeccaPanelRegistry.js';
import { getRebeccaService } from '../domain/services/RebeccaPanelAccess.js';
import type { ConfigService } from '../domain/services/ConfigService.js';
import { logger } from '../infra/logger.js';
import { forEachConcurrent, jobRunner, scheduleColdStartRun } from './workerRuntime.js';

/** Trials receive a 3-day grace after expiry before automatic removal. */
export const TRIAL_EXPIRY_GRACE_DAYS = 3;
const SECONDS_PER_DAY = 86_400;

export async function sweepExpiredTrialConfigs(
  panels: RebeccaPanelRegistry | RebeccaService,
  configService: ConfigService,
  now = Date.now(),
  signal?: AbortSignal
): Promise<number> {
  const db = getDb();
  const graceCutoffSeconds = Math.floor(now / 1000) - TRIAL_EXPIRY_GRACE_DAYS * SECONDS_PER_DAY;

  // Only completed trial claims that were successfully bound into user_configs,
  // pre-filtered by cached expiry/status and paginated so large historical tables
  // do not trigger full-table scans on every sweep.
  const PAGE_SIZE = 200;
  let cursor = '';
  let checked = 0;
  let removed = 0;
  const downPanels = new Set<string>();

  for (;;) {
    if (signal?.aborted) break;
    const candidateFilter = and(
      eq(trialClaims.status, 'completed'),
      or(
        eq(userConfigs.panelStatus, 'expired'),
        eq(userConfigs.panelStatus, 'deleted'),
        isNull(userConfigs.panelStatus),
        isNull(userConfigs.panelExpire),
        and(gt(userConfigs.panelExpire, 0), lte(userConfigs.panelExpire, graceCutoffSeconds))
      ),
      ...(cursor ? [gt(userConfigs.id, cursor)] : [])
    );
    const trials = await db
      .select({
        configId: userConfigs.id,
        telegramId: userConfigs.telegramId,
        panelId: trialClaims.panelId,
        configUsername: trialClaims.configUsername,
        remoteUserId: userConfigs.remoteUserId,
        trialRemoteUserId: trialClaims.remoteUserId,
        remoteCreatedAt: userConfigs.remoteCreatedAt,
      })
      .from(trialClaims)
      .innerJoin(
        userConfigs,
        sql`${trialClaims.panelId} = ${userConfigs.panelId}
          AND ${trialClaims.configUsername} = ${userConfigs.configUsername}`
      )
      .where(candidateFilter)
      .orderBy(asc(userConfigs.id))
      .limit(PAGE_SIZE);

    if (trials.length === 0) break;
    checked += trials.length;

    await forEachConcurrent(
      trials,
      4,
      async (trial) => {
        const panelKey = trial.panelId ?? 'legacy';
        if (downPanels.has(panelKey)) return;

        const preferredRemoteUserId = hasValidRemoteUserId(trial.remoteUserId)
          ? trial.remoteUserId
          : hasValidRemoteUserId(trial.trialRemoteUserId)
            ? trial.trialRemoteUserId
            : null;

        const reason = await trialExpiryReason(
          panels,
          {
            configId: trial.configId,
            telegramId: trial.telegramId,
            panelId: trial.panelId,
            configUsername: trial.configUsername,
            remoteUserId: preferredRemoteUserId,
            remoteCreatedAt: trial.remoteCreatedAt,
          },
          graceCutoffSeconds,
          downPanels
        );
        if (reason === null) return;

        const deleteOptions = {
          checkActiveIntents: true,
          abortIfRemote: (remote: { status: string; expire: number | null }) => {
            if (remote.status === 'deleted') return false;
            if (remote.expire === null || remote.expire <= 0) return true;
            return remote.expire > graceCutoffSeconds;
          },
        };

        try {
          const deleted = trial.panelId
            ? await configService.deleteConfigCompletely(
                trial.configUsername,
                trial.panelId,
                deleteOptions
              )
            : await configService.deleteConfigCompletely(
                trial.configUsername,
                undefined,
                deleteOptions
              );
          if (!deleted) {
            logger.debug(
              { configUsername: trial.configUsername, reason },
              'Expired trial cleanup skipped: configuration was not deleted'
            );
            return;
          }
          removed += 1;
          logger.info(
            { configUsername: trial.configUsername, reason },
            'Expired trial config permanently deleted'
          );
        } catch (err) {
          logger.error(
            { err, configUsername: trial.configUsername },
            'Failed to permanently delete expired trial config'
          );
        }
      },
      { signal, continueOnError: true }
    );

    if (trials.length < PAGE_SIZE) break;
    cursor = trials[trials.length - 1]!.configId;
  }

  logger.info({ checked, removed }, 'Trial cleanup sweep complete');
  return removed;
}

interface TrialExpiryCheckTarget {
  configId: string;
  telegramId?: number | null;
  panelId: string;
  configUsername: string;
  remoteUserId?: number | null;
  remoteCreatedAt?: string | null;
}

function evaluateRemoteTrialExpiry(
  remote: Pick<RebeccaUserDetail, 'status' | 'expire'>,
  graceCutoffSeconds: number
): 'expired' | 'deleted' | null {
  if (remote.status === 'deleted') return 'deleted';
  if (
    typeof remote.expire === 'number' &&
    remote.expire > 0 &&
    remote.expire <= graceCutoffSeconds
  ) {
    return 'expired';
  }
  return null;
}

async function backfillTrialRemoteUserId(
  target: TrialExpiryCheckTarget,
  remoteUserId: number
): Promise<void> {
  const db = getDb();
  const now = new Date();
  try {
    await db
      .update(userConfigs)
      .set({ remoteUserId, updatedAt: now })
      .where(eq(userConfigs.id, target.configId));
  } catch {
    // Best-effort backfill
  }
  if (typeof target.telegramId === 'number') {
    try {
      await db
        .update(trialClaims)
        .set({ remoteUserId, updatedAt: now })
        .where(
          and(
            eq(trialClaims.telegramId, target.telegramId),
            eq(trialClaims.panelId, target.panelId),
            eq(trialClaims.configUsername, target.configUsername)
          )
        );
    } catch {
      // Best-effort backfill
    }
  }
}

/**
 * Decide whether a trial has been expired for more than the grace period.
 * Uses `remote_user_id`-first lookup and recovers from HTTP 409
 * `ambiguous_username` by matching incarnation fingerprint / ownership marker.
 * Returns a short reason string, or null when the trial should be kept.
 */
async function trialExpiryReason(
  panels: RebeccaPanelRegistry | RebeccaService,
  target: TrialExpiryCheckTarget,
  graceCutoffSeconds: number,
  downPanels: Set<string>
): Promise<'expired' | 'deleted' | null> {
  const { panelId, configUsername, remoteUserId } = target;
  const panelKey = panelId ?? 'legacy';
  try {
    const service = getRebeccaService(panels, panelId);
    const remote = await rebeccaGetUser(service, {
      username: configUsername,
      remoteUserId,
    });
    if (hasValidRemoteUserId(remote.id) && !hasValidRemoteUserId(remoteUserId)) {
      await backfillTrialRemoteUserId(target, remote.id);
    }
    return evaluateRemoteTrialExpiry(remote, graceCutoffSeconds);
  } catch (err) {
    if (err instanceof RebeccaApiError && err.status === 404) {
      // Already absent on the panel — the local row is stale; purge it.
      return 'deleted';
    }
    if (err instanceof RebeccaApiError && err.status === 409) {
      try {
        const service = getRebeccaService(panels, panelId);
        return await resolveAmbiguousTrialExpiry(service, target, graceCutoffSeconds);
      } catch (innerErr) {
        if (
          innerErr instanceof RebeccaPanelNotConfiguredError ||
          innerErr instanceof RebeccaOriginDownError
        ) {
          downPanels.add(panelKey);
          return null;
        }
        throw innerErr;
      }
    }
    if (err instanceof RebeccaPanelNotConfiguredError || err instanceof RebeccaOriginDownError) {
      // Panel disabled or unreachable — skip further remote checks against it in this sweep.
      downPanels.add(panelKey);
      logger.warn(
        { panelId: panelKey, configUsername },
        err instanceof RebeccaPanelNotConfiguredError
          ? 'Trial cleanup deferred: Rebecca panel disabled or not configured'
          : 'Trial cleanup deferred: Rebecca panel origin down'
      );
      return null;
    }
    logger.warn({ err, configUsername }, 'Trial cleanup deferred: remote state unavailable');
    return null;
  }
}

async function resolveAmbiguousTrialExpiry(
  service: RebeccaService,
  target: TrialExpiryCheckTarget,
  graceCutoffSeconds: number
): Promise<'expired' | 'deleted' | null> {
  try {
    const candidates = await rebeccaResolveAmbiguousUsername(service, target.configUsername);
    if (candidates.length === 0) {
      return 'deleted';
    }
    const marker =
      typeof target.telegramId === 'number'
        ? trialOwnershipMarker(target.telegramId, target.configUsername)
        : null;
    const expectedFingerprint = target.remoteCreatedAt?.trim() || null;

    const matched: RebeccaUserDetail[] = [];
    for (const item of candidates) {
      const detail =
        hasValidRemoteUserId(item.id) && typeof service.getUserById === 'function'
          ? await service.getUserById(item.id)
          : (item as unknown as RebeccaUserDetail);
      const fingerprintMatch =
        expectedFingerprint !== null && remoteFingerprint(detail) === expectedFingerprint;
      const markerMatch = marker !== null && remoteMatchesOwnershipMarker(detail, marker);
      if (fingerprintMatch || markerMatch) {
        matched.push(detail);
      }
    }

    if (matched.length === 1) {
      const resolved = matched[0]!;
      if (hasValidRemoteUserId(resolved.id)) {
        await backfillTrialRemoteUserId(target, resolved.id);
      }
      return evaluateRemoteTrialExpiry(resolved, graceCutoffSeconds);
    }

    logger.warn(
      {
        panelId: target.panelId,
        configUsername: target.configUsername,
        candidates: candidates.length,
        matched: matched.length,
      },
      'Trial cleanup deferred: HTTP 409 ambiguous username could not be uniquely matched'
    );
    return null;
  } catch (resolveErr) {
    logger.warn(
      { err: resolveErr, panelId: target.panelId, configUsername: target.configUsername },
      'Trial cleanup deferred: failed to resolve HTTP 409 ambiguous username'
    );
    return null;
  }
}

let task: ReturnType<typeof cron.schedule> | null = null;
let bootTimer: NodeJS.Timeout | null = null;

export function startTrialCleanupCron(
  panels: RebeccaPanelRegistry,
  configService: ConfigService,
  schedule = '45 3 * * *'
): void {
  stopTrialCleanupCron();
  const run = async (): Promise<void> => {
    try {
      await jobRunner.run('trial-cleanup', async (signal) => {
        await sweepExpiredTrialConfigs(panels, configService, Date.now(), signal);
      });
    } catch (err) {
      logger.error({ err }, 'Error in trial cleanup cron worker');
    }
  };

  bootTimer = scheduleColdStartRun(
    () => {
      bootTimer = null;
      void run();
    },
    15_000,
    35_000
  );
  task = cron.schedule(
    schedule,
    () => {
      void run();
    },
    { timezone: 'UTC' }
  );
  logger.info('Trial cleanup cron worker started (daily at 03:30 UTC, staggered boot)');
}

export function stopTrialCleanupCron(): void {
  if (bootTimer) {
    clearTimeout(bootTimer);
    bootTimer = null;
  }
  if (task) {
    task.stop();
    task = null;
  }
}
