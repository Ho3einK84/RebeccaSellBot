/**
 * Reconciler job — settles purchase intents that remain pending after a remote
 * request or local process outcome was indeterminate.
 *
 * Safety rules:
 * - Never release a reservation merely because time elapsed. The panel must
 *   prove that a mutation did not happen (including confirmed 409 collisions
 *   against a pre-existing remote user).
 * - Unresolvable intents and deferred bonuses back off exponentially and
 *   transition to `needs_manual_review` (with an admin alert) after the retry
 *   ceiling so poison pills can never starve healthy intents.
 * - Observational subscription status sync runs on its own decoupled schedule
 *   and advisory lock (`subscription-status-sync`) using bulk `GET /api/users`
 *   pagination and excluding `deleted` rows.
 */

import { and, asc, eq, gt, inArray, isNotNull, isNull, lt, lte, ne, or, sql } from 'drizzle-orm';
import { getDb } from '../infra/db.js';
import {
  auditLogs,
  notificationDeliveries,
  purchaseCheckouts,
  purchaseIntents,
  trialClaims,
  users,
  userConfigs,
  walletTransactions,
} from '../infra/schema.js';
import type { RebeccaService, RebeccaUserDetail } from '../domain/services/RebeccaService.js';
import {
  hasValidRemoteUserId,
  RebeccaApiError,
  RebeccaOriginDownError,
  rebeccaGetUser,
  rebeccaResolveAmbiguousUsername,
} from '../domain/services/RebeccaService.js';
import {
  matchRemoteCandidateForConfig,
  migrateNotificationDeliveriesOnRename,
  remoteMatchesLocalIncarnationWithoutDb,
  selectBulkRemoteCandidate,
} from '../domain/services/ConfigIncarnation.js';
import {
  ConfigMutationBusyError,
  withConfigLock,
  type ConfigLockLease,
} from '../domain/services/ConfigLock.js';
import {
  activeConfigCountSql,
  deletedConfigLifecycle,
  hasConfigLifecycleChanged,
  isConfigSyncHeartbeatDue,
  observedConfigLifecycle,
  normalizeDataLimit,
  SUBSCRIPTION_SYNC_HEARTBEAT_MS,
} from '../domain/services/ConfigLifecycle.js';

export { hasConfigLifecycleChanged, SUBSCRIPTION_SYNC_HEARTBEAT_MS };
import { logger } from '../infra/logger.js';
import { forEachConcurrent, jobRunner, scheduleColdStartRun } from './workerRuntime.js';
import crypto from 'node:crypto';
import type { PromoService } from '../domain/services/PromoService.js';
import type { ReferralService } from '../domain/services/ReferralService.js';
import type { TrialService } from '../domain/services/TrialService.js';
import type { RefundService } from '../domain/services/RefundService.js';
import type { ConfigReconciliationService } from '../domain/services/ConfigReconciliationService.js';
import type { PurchaseCheckoutService } from '../domain/services/PurchaseCheckoutService.js';
import {
  RebeccaPanelNotConfiguredError,
  type RebeccaPanelRegistry,
} from '../domain/services/RebeccaPanelRegistry.js';
import type { InventoryService } from '../domain/services/InventoryService.js';
import type { PurchaseGiftService } from '../domain/services/PurchaseGiftService.js';
import { computeRemainingDaysBeforeExpiry } from '../domain/services/PurchaseGiftService.js';
import type { PricingService } from '../domain/services/PricingService.js';
import { getRebeccaService } from '../domain/services/RebeccaPanelAccess.js';
import { PARTIAL_RENEWAL_REVIEW_MESSAGE } from '../domain/services/WalletContracts.js';
import {
  purchaseOwnershipMarker,
  remoteFingerprint,
  remoteMatchesOwnershipMarker,
} from '../domain/services/RebeccaOwnership.js';

/** Pending intents are not inspected until a full five minutes have elapsed. */
export const PENDING_INTENT_MIN_AGE_MS = 5 * 60 * 1000;
export const MAX_INTENT_RECONCILIATION_RETRIES = 12;
export const MAX_TRANSIENT_OUTAGE_AGE_MS = 72 * 60 * 60 * 1000;
export const RENEWAL_EXPIRE_TOLERANCE_SECONDS = 60;
export const MAX_DEFERRED_BONUS_RETRIES = 10;
export const SUBSCRIPTION_STATUS_SYNC_INTERVAL_MS = 10 * 60 * 1000;

const ORPHAN_SCAN_INTERVAL_MS = 15 * 60 * 1000;
const ORPHAN_SCAN_FAILURE_BASE_BACKOFF_MS = 5 * 60 * 1000;
const ORPHAN_SCAN_FAILURE_MAX_BACKOFF_MS = 60 * 60 * 1000;
const RECONCILIATION_LEASE_MS = 12 * 60 * 1000;
const BASE_RETRY_BACKOFF_MS = 2 * 60 * 1000;
const MAX_RETRY_BACKOFF_MS = 60 * 60 * 1000;
const PREEXISTING_COLLISION_SKEW_MS = 60_000;

type PurchaseIntent = typeof purchaseIntents.$inferSelect;
export type RenewalOutcome = 'applied' | 'not_applied' | 'partial_renewal' | 'ambiguous';
const NON_TERMINAL_INTENT_STATUSES = ['pending', 'reconciliation_required'] as const;

export interface ManualReviewAlertPayload {
  kind: 'purchase_intent' | 'deferred_bonus';
  intentId: string;
  telegramId: number;
  configUsername: string | null;
  type: string;
  amount: number;
  retryCount: number;
  reason: string;
}

export type ManualReviewAlertHook = (alert: ManualReviewAlertPayload) => Promise<void> | void;

const manualReviewAlertHooks = new Set<ManualReviewAlertHook>();

export function registerManualReviewAlertHook(hook: ManualReviewAlertHook): () => void {
  manualReviewAlertHooks.add(hook);
  return () => {
    manualReviewAlertHooks.delete(hook);
  };
}

async function emitManualReviewAlert(
  payload: ManualReviewAlertPayload,
  overrideHook?: ManualReviewAlertHook
): Promise<void> {
  const hooks = overrideHook
    ? [overrideHook, ...manualReviewAlertHooks]
    : [...manualReviewAlertHooks];
  for (const hook of hooks) {
    try {
      await hook(payload);
    } catch (err) {
      logger.warn({ err, intentId: payload.intentId }, 'Manual review alert hook failed');
    }
  }
}

export function computeRetryBackoffMs(retryCount: number): number {
  const step = Math.max(0, Math.min(Math.trunc(retryCount) - 1, 6));
  return Math.min(MAX_RETRY_BACKOFF_MS, BASE_RETRY_BACKOFF_MS * 2 ** step);
}

/**
 * Exponential backoff for transient panel outages (`remote.kind === 'unknown'`)
 * without incrementing `retryCount` toward `needs_manual_review`. Doubles the
 * previously scheduled backoff interval (`nextRetryAt - updatedAt`), capped at
 * `MAX_RETRY_BACKOFF_MS`.
 */
export function computeTransientOutageBackoffMs(
  intent: Pick<PurchaseIntent, 'updatedAt' | 'nextRetryAt'>
): number {
  const prevUpdatedMs = intent.updatedAt?.getTime?.();
  const prevNextRetryMs = intent.nextRetryAt?.getTime?.();
  if (
    typeof prevUpdatedMs === 'number' &&
    Number.isFinite(prevUpdatedMs) &&
    typeof prevNextRetryMs === 'number' &&
    Number.isFinite(prevNextRetryMs) &&
    prevNextRetryMs > prevUpdatedMs
  ) {
    const previousBackoffMs = prevNextRetryMs - prevUpdatedMs;
    return Math.min(MAX_RETRY_BACKOFF_MS, Math.max(BASE_RETRY_BACKOFF_MS, previousBackoffMs * 2));
  }
  return BASE_RETRY_BACKOFF_MS;
}

function notificationDeliveryUsernameMatch(configUsername: string) {
  const escaped = configUsername.replace(/[\\%_]/gu, '\\$&');
  return or(
    eq(notificationDeliveries.configUsername, configUsername),
    sql`${notificationDeliveries.configUsername} LIKE ${`${escaped}#%`} ESCAPE '\\'`
  );
}

/**
 * Determine whether an existing Rebecca user with a non-matching ownership
 * marker is provably a pre-existing username collision (409 Conflict) rather
 * than an ambiguous outcome of this purchase intent.
 */
export function isConfirmedUsernameCollision(
  intent: Pick<PurchaseIntent, 'id' | 'createdAt' | 'operationStartedAt' | 'errorMessage'>,
  remote: Pick<RebeccaUserDetail, 'created_at' | 'note'>
): boolean {
  const intentAnchorMs = (intent.operationStartedAt ?? intent.createdAt)?.getTime?.();
  const remoteCreatedMs =
    typeof remote.created_at === 'string' ? Date.parse(remote.created_at) : Number.NaN;

  // Proof 1: The remote account already existed on Rebecca strictly before this
  // purchase intent was even started (>60s skew guard).
  if (
    Number.isFinite(remoteCreatedMs) &&
    typeof intentAnchorMs === 'number' &&
    Number.isFinite(intentAnchorMs) &&
    remoteCreatedMs < intentAnchorMs - PREEXISTING_COLLISION_SKEW_MS
  ) {
    return true;
  }

  // Proof 2: The saga explicitly hit HTTP 409 Conflict AND the remote account
  // carries a DIFFERENT rsbot ownership marker (belonging to another intent).
  const expectedMarker = purchaseOwnershipMarker(intent.id);
  const note = remote.note ?? '';
  const hasForeignRsbotMarker =
    /\brsbot:[a-zA-Z0-9_-]+/u.test(note) && !note.includes(expectedMarker);
  if (intent.errorMessage?.includes('409') && hasForeignRsbotMarker) {
    return true;
  }

  return false;
}

export interface ReconciliationServices {
  promoService?: PromoService;
  referralService?: ReferralService;
  trialService?: TrialService;
  refundService?: RefundService;
  configReconciliationService?: ConfigReconciliationService;
  purchaseCheckoutService?: PurchaseCheckoutService;
  inventoryService?: Pick<InventoryService, 'commitInTransaction' | 'releaseInTransaction'>;
  purchaseGiftService?: Pick<PurchaseGiftService, 'grantForCompletedPurchase'>;
  pricingService?: Pick<PricingService, 'getPackageById'>;
  invalidateUserCache?: (telegramId: number) => void;
  onManualReviewAlert?: ManualReviewAlertHook;
  signal?: AbortSignal;
}

export async function reconcilePendingIntents(
  panels: Pick<RebeccaPanelRegistry, 'getService'> | RebeccaService,
  services: Pick<
    ReconciliationServices,
    | 'promoService'
    | 'referralService'
    | 'inventoryService'
    | 'purchaseGiftService'
    | 'pricingService'
    | 'invalidateUserCache'
    | 'onManualReviewAlert'
    | 'signal'
  > = {}
): Promise<number> {
  const db = getDb();
  const timeoutCutoff = new Date(Date.now() - PENDING_INTENT_MIN_AGE_MS);
  const now = new Date();
  const signal = services.signal;

  if (signal?.aborted) return 0;

  if (services.referralService) {
    await reconcileDeferredBonuses(db, services.referralService, {
      onManualReviewAlert: services.onManualReviewAlert,
      signal,
    });
  }

  if (signal?.aborted) return 0;

  const stuckIntents = await db
    .select()
    .from(purchaseIntents)
    .where(
      and(
        inArray(purchaseIntents.status, NON_TERMINAL_INTENT_STATUSES),
        or(
          and(isNull(purchaseIntents.nextRetryAt), lt(purchaseIntents.updatedAt, timeoutCutoff)),
          and(
            isNotNull(purchaseIntents.nextRetryAt),
            lte(purchaseIntents.nextRetryAt, now),
            lt(
              sql`COALESCE(${purchaseIntents.operationStartedAt}, ${purchaseIntents.createdAt})`,
              timeoutCutoff
            )
          )
        ),
        or(isNull(purchaseIntents.leaseExpiresAt), lte(purchaseIntents.leaseExpiresAt, now))
      )
    );

  if (stuckIntents.length === 0) return 0;

  logger.info(
    { count: stuckIntents.length, minAgeMs: PENDING_INTENT_MIN_AGE_MS },
    'Reconciliation job checking pending purchase intents'
  );

  let resolvedCount = 0;
  for (const intent of stuckIntents) {
    if (signal?.aborted) break;
    try {
      const [claimed] = await db
        .update(purchaseIntents)
        .set({
          leaseExpiresAt: new Date(Date.now() + RECONCILIATION_LEASE_MS),
          updatedAt: new Date(),
        })
        .where(
          and(
            eq(purchaseIntents.id, intent.id),
            inArray(purchaseIntents.status, NON_TERMINAL_INTENT_STATUSES),
            or(isNull(purchaseIntents.leaseExpiresAt), lte(purchaseIntents.leaseExpiresAt, now))
          )
        )
        .returning({ id: purchaseIntents.id });
      if (!claimed) continue;

      const reconcileSingleIntent = async (lease?: ConfigLockLease): Promise<void> => {
        lease?.assertLeaseHeld();
        const rebeccaService = getRebeccaService(panels, intent.panelId);
        const remote = await lookupRemoteUser(rebeccaService, intent);
        if (remote.kind === 'unknown') {
          await deferIntentRetry(db, intent, {
            errorMessage:
              intent.errorMessage ?? 'Reconciliation deferred: remote panel unavailable',
            requireManualReview: !remote.transient,
            transientOutage: remote.transient,
            onManualReviewAlert: services.onManualReviewAlert,
          });
          return;
        }

        if (intent.type === 'new_config') {
          if (remote.user && remote.user.status !== 'deleted') {
            const expectedMarker = purchaseOwnershipMarker(intent.id);
            if (!remoteMatchesOwnershipMarker(remote.user, expectedMarker)) {
              if (isConfirmedUsernameCollision(intent, remote.user)) {
                lease?.assertLeaseHeld();
                const released = await failAndReleaseIntent(
                  db,
                  intent,
                  'Reconciled: username collision (409) with pre-existing Rebecca user; reservation released',
                  services.promoService,
                  services.inventoryService
                );
                if (released) {
                  services.invalidateUserCache?.(intent.telegramId);
                  resolvedCount++;
                  logger.warn(
                    { intentId: intent.id, configUsername: intent.configUsername },
                    'Reconciliation released reservation after confirmed 409 username collision'
                  );
                }
                return;
              }

              await deferIntentRetry(db, intent, {
                errorMessage:
                  'Manual review required: Rebecca user ownership marker does not match this purchase',
                requireManualReview: true,
                onManualReviewAlert: services.onManualReviewAlert,
              });
              logger.error(
                { intentId: intent.id, configUsername: intent.configUsername },
                'Reconciliation refused to bind a Rebecca user with a mismatched ownership marker'
              );
              return;
            }

            lease?.assertLeaseHeld();
            const completed = await completePendingIntent(
              db,
              intent,
              remote.user,
              services.promoService,
              true,
              services.inventoryService
            );
            if (completed) {
              services.invalidateUserCache?.(intent.telegramId);
              await settleRecoveredBonuses(services.referralService, intent, {
                onManualReviewAlert: services.onManualReviewAlert,
              });
              await settleRecoveredPurchaseGifts(
                services.purchaseGiftService,
                services.pricingService,
                intent,
                remote.user
              );
              resolvedCount++;
              logger.info(
                { intentId: intent.id, configUsername: intent.configUsername },
                'Reconciliation completed confirmed new-config purchase'
              );
            }
          } else {
            lease?.assertLeaseHeld();
            const released = await failAndReleaseIntent(
              db,
              intent,
              'Reconciled: Rebecca confirms the configuration is absent',
              services.promoService,
              services.inventoryService
            );
            if (released) {
              services.invalidateUserCache?.(intent.telegramId);
              resolvedCount++;
              logger.info(
                { intentId: intent.id, configUsername: intent.configUsername },
                'Reconciliation released failed new-config purchase'
              );
            }
          }
          return;
        }

        const renewalOutcome = determineRenewalOutcome(intent, remote.user);
        if (renewalOutcome === 'applied') {
          lease?.assertLeaseHeld();
          const completed = await completePendingIntent(
            db,
            intent,
            remote.user!,
            services.promoService,
            true,
            services.inventoryService
          );
          if (completed) {
            services.invalidateUserCache?.(intent.telegramId);
            await settleRecoveredBonuses(services.referralService, intent, {
              onManualReviewAlert: services.onManualReviewAlert,
            });
            if (intent.type === 'renew_config') {
              await settleRecoveredPurchaseGifts(
                services.purchaseGiftService,
                services.pricingService,
                intent,
                remote.user!
              );
            }
            resolvedCount++;
            logger.info(
              { intentId: intent.id, configUsername: intent.configUsername },
              'Reconciliation completed confirmed renewal'
            );
          }
        } else if (renewalOutcome === 'not_applied') {
          lease?.assertLeaseHeld();
          const released = await failAndReleaseIntent(
            db,
            intent,
            'Reconciled: Rebecca confirms the renewal was not applied',
            services.promoService,
            services.inventoryService
          );
          if (released) {
            services.invalidateUserCache?.(intent.telegramId);
            resolvedCount++;
            logger.info(
              { intentId: intent.id, configUsername: intent.configUsername },
              'Reconciliation released confirmed unapplied renewal'
            );
          }
        } else if (renewalOutcome === 'partial_renewal') {
          const pendingMessage = hasPartialRenewalMarker(intent.errorMessage)
            ? intent.errorMessage!
            : PARTIAL_RENEWAL_REVIEW_MESSAGE;
          await deferIntentRetry(db, intent, {
            errorMessage: pendingMessage,
            requireManualReview: true,
            onManualReviewAlert: services.onManualReviewAlert,
          });
          logger.warn(
            {
              intentId: intent.id,
              configUsername: intent.configUsername,
              previousUsedTraffic: intent.previousUsedTraffic,
              remoteUsedTraffic: remote.user?.used_traffic ?? null,
            },
            'Reconciliation detected partial renewal (traffic reset applied); holding reservation for review'
          );
        } else {
          // Never overwrite a partial traffic-reset marker; losing it would make
          // the next sweep misclassify the unchanged snapshot as `not_applied`.
          const pendingMessage = hasPartialRenewalMarker(intent.errorMessage)
            ? intent.errorMessage!
            : 'Reconciliation deferred: renewal state is ambiguous on Rebecca';
          await deferIntentRetry(db, intent, {
            errorMessage: pendingMessage,
            requireManualReview: false,
            onManualReviewAlert: services.onManualReviewAlert,
          });
          logger.warn(
            { intentId: intent.id, configUsername: intent.configUsername },
            'Reconciliation retained ambiguous renewal reservation'
          );
        }
      };

      if (intent.configUsername) {
        await withConfigLock(intent.panelId, intent.configUsername, async (lease) => {
          await reconcileSingleIntent(lease);
        });
      } else {
        await reconcileSingleIntent();
      }
    } catch (err) {
      if (err instanceof ConfigMutationBusyError) {
        logger.debug(
          { intentId: intent.id, configUsername: intent.configUsername },
          'Reconciliation deferred: config mutation lock busy'
        );
        await deferIntentRetry(db, intent, {
          errorMessage: intent.errorMessage ?? 'Reconciliation deferred: config mutation busy',
          requireManualReview: false,
          transientOutage: true,
          onManualReviewAlert: services.onManualReviewAlert,
        }).catch(() => undefined);
        continue;
      }
      // A DB issue or a competing reconciler leaves the intent pending with
      // exponential backoff so persistent errors cannot spin tightly.
      logger.error({ err, intentId: intent.id }, 'Error reconciling pending purchase intent');
      await deferIntentRetry(db, intent, {
        errorMessage:
          intent.errorMessage ??
          `Reconciliation error: ${err instanceof Error ? err.message : String(err)}`.slice(0, 500),
        requireManualReview: false,
        onManualReviewAlert: services.onManualReviewAlert,
      }).catch(() => undefined);
    }
  }

  return resolvedCount;
}

/**
 * Refresh locally-owned non-deleted configuration lifecycle state from Rebecca.
 *
 * Uses bulk `GET /api/users` pagination per panel (100×–200× fewer HTTP calls
 * than per-config `GET /api/user/:username`), falling back to per-config
 * lookups only when a minimal panel mock does not implement `getUsers`.
 */
export async function syncSubscriptionStatuses(
  panels:
    | (Pick<RebeccaPanelRegistry, 'getService'> & Partial<Pick<RebeccaPanelRegistry, 'getPanel'>>)
    | RebeccaService,
  pageSize = 250,
  options: { signal?: AbortSignal; invalidateUserCache?: (telegramId: number) => void } = {}
): Promise<number> {
  const db = getDb();
  const safePageSize = Math.max(1, Math.min(Math.floor(pageSize), 1_000));
  const signal = options.signal;
  const syncStartedAt = new Date();
  const affectedOwners = new Set<number>();
  const downPanels = new Set<string>();
  type BulkPanelSnapshot = {
    byId: Map<number, RebeccaUserDetail>;
    byUsername: Map<string, RebeccaUserDetail[]>;
  };
  const bulkRemoteCache = new Map<string, BulkPanelSnapshot | null>();
  let synced = 0;
  let cursor: string | undefined;

  const loadPanelBulkSnapshot = async (panelId: string): Promise<BulkPanelSnapshot | null> => {
    if (bulkRemoteCache.has(panelId)) {
      return bulkRemoteCache.get(panelId)!;
    }
    let service: RebeccaService;
    try {
      service = getRebeccaService(panels, panelId);
    } catch (err) {
      if (err instanceof RebeccaPanelNotConfiguredError || err instanceof RebeccaOriginDownError) {
        downPanels.add(panelId);
        logger.warn(
          { panelId },
          'Subscription status sync: Rebecca panel disabled or not configured, skipping panel'
        );
      } else {
        logger.warn({ panelId, err }, 'Subscription status sync: failed to resolve panel service');
      }
      bulkRemoteCache.set(panelId, null);
      return null;
    }
    const configuredServiceIds =
      'getPanel' in panels && typeof panels.getPanel === 'function'
        ? (panels.getPanel(panelId)?.services.map((s) => s.serviceId) ?? [])
        : [];
    const preferServiceScoped =
      configuredServiceIds.length > 0 &&
      configuredServiceIds.length <= 5 &&
      typeof service.listServiceUsers === 'function';
    if (!preferServiceScoped && typeof service.getUsers !== 'function') {
      bulkRemoteCache.set(panelId, null);
      return null;
    }
    const byId = new Map<number, RebeccaUserDetail>();
    const byUsername = new Map<string, RebeccaUserDetail[]>();
    const bulkLimit = 200;
    const indexUsers = (usersList: ReadonlyArray<{ id?: number | null; username: string }>) => {
      for (const u of usersList) {
        const detailLike = u as unknown as RebeccaUserDetail;
        if (hasValidRemoteUserId(u.id)) {
          byId.set(u.id, detailLike);
        }
        const bucket = byUsername.get(u.username) ?? [];
        if (hasValidRemoteUserId(detailLike.id)) {
          const existingIdx = bucket.findIndex((entry) => entry.id === detailLike.id);
          if (existingIdx !== -1) {
            bucket[existingIdx] = detailLike;
          } else {
            bucket.push(detailLike);
          }
        } else {
          const existingIdx = bucket.findIndex(
            (entry) =>
              !hasValidRemoteUserId(entry.id) &&
              entry.created_at === detailLike.created_at &&
              entry.subscription_url === detailLike.subscription_url
          );
          if (existingIdx !== -1) {
            bucket[existingIdx] = detailLike;
          } else {
            bucket.push(detailLike);
          }
        }
        byUsername.set(u.username, bucket);
      }
    };
    try {
      let fellBackToGlobal = !preferServiceScoped;
      if (preferServiceScoped) {
        for (const sid of configuredServiceIds) {
          let offset = 0;
          for (;;) {
            if (signal?.aborted) return null;
            try {
              const page = await service.listServiceUsers(sid, {
                offset,
                limit: bulkLimit,
                links: false,
              });
              if (!page || !Array.isArray(page.users)) {
                fellBackToGlobal = true;
                break;
              }
              indexUsers(page.users);
              offset += page.users.length;
              if (page.users.length === 0 || offset >= page.total) break;
            } catch (err) {
              if (
                err instanceof RebeccaApiError &&
                (err.status === 404 || err.status === 405 || err.status === 501)
              ) {
                byId.clear();
                byUsername.clear();
                fellBackToGlobal = true;
                break;
              }
              throw err;
            }
          }
          if (fellBackToGlobal) break;
        }
      }
      if (fellBackToGlobal) {
        if (typeof service.getUsers !== 'function') {
          bulkRemoteCache.set(panelId, null);
          return null;
        }
        let offset = 0;
        for (;;) {
          if (signal?.aborted) return null;
          const page = await service.getUsers(offset, bulkLimit, undefined, undefined, false);
          if (!page || !Array.isArray(page.users)) {
            bulkRemoteCache.set(panelId, null);
            return null;
          }
          indexUsers(page.users);
          offset += page.users.length;
          if (page.users.length === 0 || offset >= page.total) break;
        }
      }
      const snapshot = { byId, byUsername };
      bulkRemoteCache.set(panelId, snapshot);
      return snapshot;
    } catch (err) {
      if (err instanceof RebeccaOriginDownError) {
        downPanels.add(panelId);
        logger.warn(
          { panelId },
          'Bulk subscription status sync deferred: Rebecca panel origin down'
        );
      } else {
        downPanels.add(panelId);
        logger.warn({ err, panelId }, 'Bulk subscription status sync failed for panel');
      }
      bulkRemoteCache.set(panelId, null);
      return null;
    }
  };

  const applyObservedRemoteUpdate = async (
    config: typeof userConfigs.$inferSelect,
    remote: RebeccaUserDetail,
    observedAt: Date
  ): Promise<{ applied: boolean; statusChanged: boolean }> => {
    // Refuse to stamp lifecycle or remote_user_id from a mismatched incarnation
    // (e.g. a deleted username recreated by another user on Rebecca).
    if (
      hasValidRemoteUserId(config.remoteUserId) &&
      hasValidRemoteUserId(remote.id) &&
      config.remoteUserId !== remote.id
    ) {
      return { applied: false, statusChanged: false };
    }
    const incarnationMatches = remoteMatchesLocalIncarnationWithoutDb(config, remote);
    if (config.remoteCreatedAt?.startsWith('created:') && !incarnationMatches) {
      logger.warn(
        {
          panelId: config.panelId,
          configId: config.id,
          configUsername: config.configUsername,
          remoteUserId: remote.id,
        },
        'Skipped status sync update: remote incarnation does not match local config'
      );
      return { applied: false, statusChanged: false };
    }

    const lifecycle = observedConfigLifecycle(remote, observedAt, config);
    const shouldBackfillId =
      hasValidRemoteUserId(remote.id) &&
      !hasValidRemoteUserId(config.remoteUserId) &&
      incarnationMatches;
    const remoteRenamed =
      hasValidRemoteUserId(config.remoteUserId) &&
      hasValidRemoteUserId(remote.id) &&
      remote.id === config.remoteUserId &&
      remote.username &&
      remote.username !== config.configUsername
        ? remote.username
        : undefined;

    let safeRenamedTo: string | undefined;
    if (remoteRenamed) {
      const [collision] = await db
        .select({ id: userConfigs.id })
        .from(userConfigs)
        .where(
          and(
            eq(userConfigs.panelId, config.panelId),
            eq(userConfigs.configUsername, remoteRenamed)
          )
        )
        .limit(1);
      if (!collision) {
        safeRenamedTo = remoteRenamed;
      }
    }

    const nextSubUrl = remote.subscription_url || config.subUrl;
    const subUrlChanged = Boolean(nextSubUrl && nextSubUrl !== config.subUrl);
    const updatePayload = {
      ...lifecycle,
      ...(subUrlChanged ? { subUrl: nextSubUrl } : {}),
      ...(shouldBackfillId ? { remoteUserId: remote.id } : {}),
      ...(safeRenamedTo ? { configUsername: safeRenamedTo } : {}),
    };

    const lifecycleChanged = hasConfigLifecycleChanged(config, updatePayload);
    const heartbeatDue = isConfigSyncHeartbeatDue(config.lastSyncedAt, observedAt);
    if (!lifecycleChanged && !heartbeatDue) {
      return { applied: false, statusChanged: false };
    }

    const statusChanged =
      (config.panelStatus ?? null) !== (lifecycle.panelStatus ?? null) ||
      Boolean(safeRenamedTo) ||
      shouldBackfillId;

    try {
      await db.update(userConfigs).set(updatePayload).where(eq(userConfigs.id, config.id));
    } catch (err) {
      if (shouldBackfillId) {
        // If another local row already holds (panel_id, remote_user_id), still persist lifecycle.
        await db.update(userConfigs).set(lifecycle).where(eq(userConfigs.id, config.id));
      } else {
        throw err;
      }
    }

    if (safeRenamedTo) {
      await migrateNotificationDeliveriesOnRename(db, {
        telegramId: config.telegramId,
        panelId: config.panelId,
        fromUsername: config.configUsername,
        toUsername: safeRenamedTo,
        observedAt,
      });
      logger.info(
        {
          panelId: config.panelId,
          configId: config.id,
          remoteUserId: remote.id,
          oldUsername: config.configUsername,
          newUsername: safeRenamedTo,
        },
        'Synchronized remote username rename during subscription status sync'
      );
    }
    return { applied: true, statusChanged };
  };

  for (;;) {
    if (signal?.aborted) break;
    const nonDeletedCondition = or(
      isNull(userConfigs.panelStatus),
      ne(userConfigs.panelStatus, 'deleted')
    );
    const whereClause = cursor
      ? and(gt(userConfigs.id, cursor), nonDeletedCondition)
      : nonDeletedCondition;

    const configs = await db
      .select()
      .from(userConfigs)
      .where(whereClause)
      .orderBy(asc(userConfigs.id))
      .limit(safePageSize);
    if (configs.length === 0) break;

    // Pre-fetch bulk panel snapshots for every distinct panel in this page.
    const distinctPanels = [...new Set(configs.map((c) => c.panelId ?? 'legacy'))];
    for (const panelKey of distinctPanels) {
      if (signal?.aborted) break;
      if (downPanels.has(panelKey)) continue;
      await loadPanelBulkSnapshot(panelKey);
    }

    await forEachConcurrent(
      configs,
      8,
      async (config) => {
        const panelKey = config.panelId ?? 'legacy';
        if (downPanels.has(panelKey)) return;

        const bulkSnapshot = bulkRemoteCache.get(panelKey);
        if (bulkSnapshot !== undefined && bulkSnapshot !== null) {
          const remote = selectBulkRemoteCandidate(config, bulkSnapshot);
          const observedAt = new Date();
          if (remote) {
            const outcome = await applyObservedRemoteUpdate(config, remote, observedAt);
            if (outcome.applied) {
              if (outcome.statusChanged) {
                affectedOwners.add(config.telegramId);
              }
              synced += 1;
            }
          } else if (!(
            config.createdAt instanceof Date && config.createdAt.getTime() > syncStartedAt.getTime()
          )) {
            // Confirm absence with a targeted GET before marking deleted so offset-pagination
            // drift on the Rebecca panel never permanently marks an active config as deleted.
            try {
              const directRemote = await rebeccaGetUser(getRebeccaService(panels, config.panelId), {
                username: config.configUsername,
                remoteUserId: config.remoteUserId,
              });
              if (directRemote.status !== 'deleted') {
                const outcome = await applyObservedRemoteUpdate(config, directRemote, observedAt);
                if (outcome.applied) {
                  if (outcome.statusChanged) {
                    affectedOwners.add(config.telegramId);
                  }
                  synced += 1;
                }
                return;
              }
            } catch (confirmErr) {
              if (confirmErr instanceof RebeccaApiError && confirmErr.status === 404) {
                // Confirmed deleted remotely.
              } else if (confirmErr instanceof RebeccaOriginDownError) {
                downPanels.add(panelKey);
                return;
              } else {
                // Transient error (including 409 ambiguous username) — leave local row untouched.
                return;
              }
            }

            await db
              .update(userConfigs)
              .set(deletedConfigLifecycle(observedAt))
              .where(eq(userConfigs.id, config.id));
            await db
              .update(notificationDeliveries)
              .set({ conditionActive: false, updatedAt: observedAt })
              .where(
                and(
                  eq(notificationDeliveries.panelId, config.panelId),
                  notificationDeliveryUsernameMatch(config.configUsername)
                )
              );
            affectedOwners.add(config.telegramId);
            synced += 1;
          }
          return;
        }

        // Fallback for mocks without getUsers()
        try {
          const remote = await rebeccaGetUser(getRebeccaService(panels, config.panelId), {
            username: config.configUsername,
            remoteUserId: config.remoteUserId,
          });
          const observedAt = new Date();
          const outcome = await applyObservedRemoteUpdate(config, remote, observedAt);
          if (outcome.applied) {
            if (outcome.statusChanged) {
              affectedOwners.add(config.telegramId);
            }
            synced += 1;
          }
        } catch (err) {
          if (err instanceof RebeccaApiError && err.status === 404) {
            const observedAt = new Date();
            await db
              .update(userConfigs)
              .set(deletedConfigLifecycle(observedAt))
              .where(eq(userConfigs.id, config.id));
            await db
              .update(notificationDeliveries)
              .set({ conditionActive: false, updatedAt: observedAt })
              .where(
                and(
                  eq(notificationDeliveries.panelId, config.panelId),
                  notificationDeliveryUsernameMatch(config.configUsername)
                )
              );
            affectedOwners.add(config.telegramId);
            synced += 1;
          } else if (err instanceof RebeccaOriginDownError) {
            downPanels.add(panelKey);
            logger.warn(
              { panelId: panelKey, configUsername: config.configUsername },
              'Subscription lifecycle sync deferred: Rebecca panel origin down'
            );
          } else {
            logger.warn(
              { err, configUsername: config.configUsername },
              'Subscription lifecycle sync deferred for panel error'
            );
          }
        }
      },
      { signal, continueOnError: true }
    );

    cursor = configs.at(-1)?.id;
    if (!cursor || configs.length < safePageSize) break;
  }

  for (const telegramId of affectedOwners) {
    if (signal?.aborted) break;
    await db
      .update(users)
      .set({
        activeSubscriptionCount: activeConfigCountSql(telegramId),
        updatedAt: new Date(),
      })
      .where(eq(users.telegramId, telegramId));
    options.invalidateUserCache?.(telegramId);
  }
  return synced;
}

async function lookupRemoteUser(
  rebeccaService: RebeccaService,
  intent: PurchaseIntent
): Promise<
  { kind: 'known'; user: RebeccaUserDetail | null } | { kind: 'unknown'; transient: boolean }
> {
  if (!intent.configUsername) {
    // A malformed legacy intent cannot establish remote absence safely.
    // Keep it reserved for manual review instead of silently freeing funds.
    logger.error({ intentId: intent.id }, 'Pending purchase intent has no config username');
    return { kind: 'unknown', transient: false };
  }

  try {
    return {
      kind: 'known',
      user: await rebeccaGetUser(rebeccaService, {
        username: intent.configUsername,
        remoteUserId: intent.remoteUserId,
      }),
    };
  } catch (err) {
    if (err instanceof RebeccaOriginDownError) {
      logger.warn({ intentId: intent.id }, 'Reconciliation deferred: Rebecca is unavailable');
      return { kind: 'unknown', transient: true };
    }
    if (err instanceof RebeccaApiError && err.status === 404) {
      return { kind: 'known', user: null };
    }
    if (
      err instanceof RebeccaApiError &&
      err.status === 409 &&
      !hasValidRemoteUserId(intent.remoteUserId)
    ) {
      try {
        const candidates = await rebeccaResolveAmbiguousUsername(
          rebeccaService,
          intent.configUsername
        );
        if (intent.type === 'new_config' && candidates.length > 0 && candidates.length <= 10) {
          const expectedMarker = purchaseOwnershipMarker(intent.id);
          const matched: RebeccaUserDetail[] = [];
          for (const candidate of candidates) {
            if (!hasValidRemoteUserId(candidate.id)) continue;
            const detail = await rebeccaGetUser(rebeccaService, {
              username: candidate.username,
              remoteUserId: candidate.id,
            });
            if (remoteMatchesOwnershipMarker(detail, expectedMarker)) {
              matched.push(detail);
            }
          }
          if (matched.length === 1) {
            return { kind: 'known', user: matched[0]! };
          }
          if (matched.length === 0 && candidates.every((c) => hasValidRemoteUserId(c.id))) {
            return { kind: 'known', user: null };
          }
        } else if (
          (intent.type === 'renew_config' ||
            intent.type === 'extra_gb' ||
            intent.type === 'extra_days') &&
          candidates.length > 0
        ) {
          const [localConfig] = await getDb()
            .select()
            .from(userConfigs)
            .where(
              and(
                eq(userConfigs.panelId, intent.panelId),
                eq(userConfigs.configUsername, intent.configUsername)
              )
            )
            .limit(1);
          if (localConfig) {
            const matched = await matchRemoteCandidateForConfig(
              localConfig,
              candidates,
              rebeccaService
            );
            if (matched && hasValidRemoteUserId(matched.id)) {
              const detail = await rebeccaGetUser(rebeccaService, {
                username: matched.username,
                remoteUserId: matched.id,
              });
              return { kind: 'known', user: detail };
            }
          }
        }
      } catch (recoveryErr) {
        logger.warn(
          { err: recoveryErr, intentId: intent.id },
          'Reconciliation 409 recovery deferred'
        );
      }
    }

    // Authentication, validation, and unexpected panel errors cannot prove an
    // operation failed, so preserve the reservation and retry later.
    logger.warn({ err, intentId: intent.id }, 'Reconciliation deferred: remote state unavailable');
    return { kind: 'unknown', transient: true };
  }
}

/**
 * Resolve a renewal using the state snapshot persisted before the remote PUT.
 */
export function determineRenewalOutcome(
  intent: PurchaseIntent,
  remote: RebeccaUserDetail | null
): RenewalOutcome {
  if (!remote || remote.status === 'deleted') return 'not_applied';

  // Native Rebecca `next_plans` queue renewal: verify queue length growth rather than
  // current cycle expiry/traffic reset.
  if (intent.useNextPlan) {
    if (
      typeof intent.expectedNextPlansCount !== 'number' ||
      !Number.isSafeInteger(intent.expectedNextPlansCount)
    ) {
      return 'ambiguous';
    }
    const actualCount = Array.isArray(remote.next_plans) ? remote.next_plans.length : 0;
    if (actualCount >= intent.expectedNextPlansCount) {
      return 'applied';
    }
    const trafficResetDetected =
      typeof intent.previousUsedTraffic === 'number' &&
      intent.previousUsedTraffic > 0 &&
      typeof remote.used_traffic === 'number' &&
      Number.isFinite(remote.used_traffic) &&
      remote.used_traffic < intent.previousUsedTraffic;
    const currentCycleUnchanged =
      !trafficResetDetected &&
      sameNullableNumber(
        normalizeDataLimit(remote.data_limit) ?? null,
        normalizeDataLimit(intent.previousDataLimit) ?? null
      ) &&
      sameNullableExpire(remote.expire, intent.previousExpire) &&
      (intent.previousStatus == null || remote.status === intent.previousStatus);
    if (
      typeof intent.previousNextPlansCount === 'number' &&
      actualCount <= intent.previousNextPlansCount &&
      currentCycleUnchanged
    ) {
      return 'not_applied';
    }
    return 'ambiguous';
  }

  if (intent.expectedStatus === null || intent.previousStatus === null) {
    return 'ambiguous';
  }

  // `extra_days` on an `on_hold` config modifies `on_hold_expire_duration` rather
  // than `expire` (which stays null) or `data_limit`. Compare the on-hold duration
  // explicitly so an unapplied PUT is never misclassified as `applied`.
  if (
    intent.expectedOnHoldExpireDuration !== null &&
    intent.expectedOnHoldExpireDuration !== undefined
  ) {
    const actualOnHold =
      typeof remote.on_hold_expire_duration === 'number' &&
      Number.isSafeInteger(remote.on_hold_expire_duration)
        ? remote.on_hold_expire_duration
        : null;
    const matchesOnHoldTarget =
      remote.status === 'on_hold' &&
      sameNullableNumber(
        normalizeDataLimit(remote.data_limit) ?? null,
        normalizeDataLimit(intent.expectedDataLimit) ?? null
      ) &&
      expireWithinTolerance(actualOnHold, intent.expectedOnHoldExpireDuration);
    if (matchesOnHoldTarget) return 'applied';

    const matchesOnHoldPrevious =
      remote.status === intent.previousStatus &&
      sameNullableNumber(
        normalizeDataLimit(remote.data_limit) ?? null,
        normalizeDataLimit(intent.previousDataLimit) ?? null
      ) &&
      sameNullableNumber(actualOnHold, intent.previousOnHoldExpireDuration ?? null);
    if (matchesOnHoldPrevious) return 'not_applied';
    return 'ambiguous';
  }

  if (
    intent.type === 'extra_days' &&
    intent.previousStatus === 'on_hold' &&
    (intent.expectedOnHoldExpireDuration === null ||
      intent.expectedOnHoldExpireDuration === undefined)
  ) {
    return 'ambiguous';
  }

  if (intent.expectedExpire === null && intent.expectedDataLimit === null) {
    return 'ambiguous';
  }

  const matchesTarget =
    sameNullableNumber(
      normalizeDataLimit(remote.data_limit) ?? null,
      normalizeDataLimit(intent.expectedDataLimit) ?? null
    ) &&
    (intent.expectedExpire === null
      ? remote.expire === null || remote.expire === undefined || remote.expire === 0
      : expireWithinTolerance(remote.expire, intent.expectedExpire));
  const matchesPrevious =
    sameNullableNumber(
      normalizeDataLimit(remote.data_limit) ?? null,
      normalizeDataLimit(intent.previousDataLimit) ?? null
    ) &&
    sameNullableExpire(remote.expire, intent.previousExpire) &&
    remote.status === intent.previousStatus;

  if (matchesTarget) return 'applied';

  const isAddonIntent = intent.type === 'extra_gb' || intent.type === 'extra_days';
  if (!isAddonIntent) {
    const trafficDroppedAfterReset =
      typeof intent.previousUsedTraffic === 'number' &&
      intent.previousUsedTraffic > 0 &&
      typeof remote.used_traffic === 'number' &&
      Number.isFinite(remote.used_traffic) &&
      remote.used_traffic < intent.previousUsedTraffic;

    if (hasPartialRenewalMarker(intent.errorMessage) || trafficDroppedAfterReset) {
      return 'partial_renewal';
    }
  }

  if (matchesPrevious) {
    return 'not_applied';
  }
  return 'ambiguous';
}

const PARTIAL_RENEWAL_PREFIX = 'Traffic reset applied but renewal update outcome is unresolved';

function hasPartialRenewalMarker(errorMessage: string | null | undefined): boolean {
  if (!errorMessage) return false;
  return (
    errorMessage === PARTIAL_RENEWAL_REVIEW_MESSAGE ||
    errorMessage.startsWith(PARTIAL_RENEWAL_PREFIX)
  );
}

async function completePendingIntent(
  db: ReturnType<typeof getDb>,
  intent: PurchaseIntent,
  remote: RebeccaUserDetail,
  promoService?: PromoService,
  verifyBindingConflict = true,
  inventoryService?: Pick<InventoryService, 'commitInTransaction'>
): Promise<boolean> {
  return db.transaction(async (tx) => {
    const observedAt = new Date();
    const subUrl = subscriptionUrl(remote);
    const remoteUserId = hasValidRemoteUserId(remote.id) ? remote.id : null;
    const transitioned = await tx
      .update(purchaseIntents)
      .set({
        status: 'completed',
        ...(remoteUserId !== null ? { remoteUserId } : {}),
        errorMessage: null,
        leaseExpiresAt: null,
        nextRetryAt: null,
        completedAt: new Date(),
        updatedAt: new Date(),
      })
      .where(
        sql`${purchaseIntents.id} = ${intent.id}
          AND ${purchaseIntents.status} IN ('pending', 'reconciliation_required')`
      )
      .returning({ id: purchaseIntents.id });
    if (transitioned.length === 0) return false;

    const effectiveCreditLimit = Math.max(0, intent.creditLimit ?? 0);
    const updatedUsers = await tx
      .update(users)
      .set({
        balance: sql`${users.balance} - ${intent.amount}`,
        reservedBalance: sql`${users.reservedBalance} - ${intent.amount}`,
        totalSpend: sql`${users.totalSpend} + ${intent.amount}`,
        updatedAt: new Date(),
      })
      .where(
        sql`${users.telegramId} = ${intent.telegramId}
          AND ${users.balance} + ${effectiveCreditLimit} >= ${intent.amount}
          AND ${users.reservedBalance} >= ${intent.amount}`
      )
      .returning();
    if (updatedUsers.length === 0) throw new Error('RESERVATION_INVARIANT_VIOLATION');

    await tx.insert(walletTransactions).values({
      id: `tx_${Date.now()}_${crypto.randomBytes(3).toString('hex')}`,
      telegramId: intent.telegramId,
      amount: -intent.amount,
      balanceAfter: updatedUsers[0]!.balance,
      type: 'purchase',
      referenceId: intent.id,
      description: formatReconciledPurchaseDescription('Reconciled purchase', intent),
    });

    if (intent.type === 'new_config' && intent.configUsername) {
      await tx
        .insert(userConfigs)
        .values({
          id: `uc_${crypto.randomUUID().replace(/-/g, '').slice(0, 16)}`,
          telegramId: intent.telegramId,
          panelId: intent.panelId,
          serviceId: intent.serviceId,
          configUsername: intent.configUsername,
          ...(remoteUserId !== null ? { remoteUserId } : {}),
          subUrl,
          isClaimed: true,
          claimedAt: new Date(),
          remoteCreatedAt: remoteFingerprint(remote),
          ...observedConfigLifecycle(remote, observedAt),
        })
        .onConflictDoNothing();
      if (verifyBindingConflict) {
        const [binding] = await tx
          .select({ telegramId: userConfigs.telegramId })
          .from(userConfigs)
          .where(
            and(
              eq(userConfigs.panelId, intent.panelId),
              eq(userConfigs.configUsername, intent.configUsername)
            )
          )
          .limit(1);
        if (!binding || binding.telegramId !== intent.telegramId) {
          throw new Error('CONFIG_BINDING_CONFLICT');
        }
      }
    } else if (
      (intent.type === 'renew_config' ||
        intent.type === 'extra_gb' ||
        intent.type === 'extra_days') &&
      intent.configUsername
    ) {
      await tx
        .update(trialClaims)
        .set({ status: 'converted', updatedAt: new Date() })
        .where(
          and(
            eq(trialClaims.panelId, intent.panelId),
            eq(trialClaims.configUsername, intent.configUsername),
            eq(trialClaims.status, 'completed')
          )
        );
    }

    if (intent.configUsername) {
      await tx
        .update(userConfigs)
        .set({
          ...(subUrl ? { subUrl } : {}),
          ...(remoteUserId !== null ? { remoteUserId } : {}),
          serviceId: remote.service_id ?? intent.serviceId,
          ...observedConfigLifecycle(remote, observedAt),
        })
        .where(
          and(
            eq(userConfigs.panelId, intent.panelId),
            eq(userConfigs.configUsername, intent.configUsername),
            eq(userConfigs.telegramId, intent.telegramId)
          )
        );
    }
    await tx
      .update(users)
      .set({
        activeSubscriptionCount: activeConfigCountSql(intent.telegramId),
        updatedAt: observedAt,
      })
      .where(eq(users.telegramId, intent.telegramId));

    if (promoService) {
      await promoService.finalizeReservedPurchasePromo(tx, intent.id);
    }
    if (inventoryService) {
      await inventoryService.commitInTransaction(tx, intent.id);
    }
    if (intent.checkoutId) {
      await tx
        .update(purchaseCheckouts)
        .set({ status: 'completed', updatedAt: new Date() })
        .where(
          and(
            eq(purchaseCheckouts.id, intent.checkoutId),
            inArray(purchaseCheckouts.status, ['pending', 'processing'])
          )
        );
    }

    return true;
  });
}

async function failAndReleaseIntent(
  db: ReturnType<typeof getDb>,
  intent: PurchaseIntent,
  errorMessage: string,
  promoService?: PromoService,
  inventoryService?: Pick<InventoryService, 'releaseInTransaction'>
): Promise<boolean> {
  return db.transaction(async (tx) => {
    const transitioned = await tx
      .update(purchaseIntents)
      .set({
        status: 'failed',
        errorMessage,
        leaseExpiresAt: null,
        nextRetryAt: null,
        updatedAt: new Date(),
      })
      .where(
        sql`${purchaseIntents.id} = ${intent.id}
          AND ${purchaseIntents.status} IN ('pending', 'reconciliation_required')`
      )
      .returning({ id: purchaseIntents.id });
    if (transitioned.length === 0) return false;

    if (promoService) {
      await promoService.releaseReservedPurchasePromoInTransaction(tx, intent.id);
    }

    const released = await tx
      .update(users)
      .set({
        reservedBalance: sql`${users.reservedBalance} - ${intent.amount}`,
        updatedAt: new Date(),
      })
      .where(
        sql`${users.telegramId} = ${intent.telegramId}
          AND ${users.reservedBalance} >= ${intent.amount}`
      )
      .returning({ telegramId: users.telegramId });
    if (released.length === 0) throw new Error('RESERVATION_INVARIANT_VIOLATION');
    if (inventoryService) {
      await inventoryService.releaseInTransaction(tx, intent.id);
    }
    if (intent.checkoutId) {
      await tx
        .update(purchaseCheckouts)
        .set({ status: 'failed', updatedAt: new Date() })
        .where(
          and(
            eq(purchaseCheckouts.id, intent.checkoutId),
            inArray(purchaseCheckouts.status, ['pending', 'processing'])
          )
        );
    }
    return true;
  });
}

export interface ManualReviewResolutionResult {
  intentId: string;
  resolution: 'complete' | 'refund_release';
  telegramId: number;
  amount: number;
  configUsername: string | null;
}

/**
 * List purchase intents currently stuck in `needs_manual_review` so administrators
 * can inspect and settle them cleanly via Cleanup Center.
 */
export async function listManualReviewIntents(limit = 50): Promise<PurchaseIntent[]> {
  const safeLimit = Number.isFinite(limit) ? Math.max(1, Math.min(Math.trunc(limit), 200)) : 50;
  return getDb()
    .select()
    .from(purchaseIntents)
    .where(eq(purchaseIntents.status, 'needs_manual_review'))
    .orderBy(asc(purchaseIntents.createdAt))
    .limit(safeLimit);
}

/**
 * Settle a `needs_manual_review` purchase intent by either completing the charge
 * (when the remote panel already applied the service) or safely releasing the
 * reserved wallet balance, promo reservation, and inventory lock.
 */
export async function resolveManualReviewIntent(params: {
  intentId: string;
  resolution: 'complete' | 'refund_release';
  actorTelegramId: number;
  note?: string;
  panels?: RebeccaPanelRegistry;
  promoService?: PromoService;
  inventoryService?: Pick<InventoryService, 'commitInTransaction' | 'releaseInTransaction'>;
  referralService?: ReferralService;
  invalidateUserCache?: (telegramId: number) => void;
}): Promise<ManualReviewResolutionResult> {
  const db = getDb();
  const [intent] = await db
    .select()
    .from(purchaseIntents)
    .where(eq(purchaseIntents.id, params.intentId))
    .limit(1);

  if (!intent) {
    throw new Error('INTENT_NOT_FOUND');
  }
  if (intent.status !== 'needs_manual_review') {
    throw new Error('INTENT_NOT_IN_MANUAL_REVIEW');
  }

  const executeResolution = async (): Promise<ManualReviewResolutionResult> => {
    let remoteUser: RebeccaUserDetail | undefined;
    if (params.resolution === 'complete' && params.panels && intent.configUsername) {
      try {
        const rebeccaService = getRebeccaService(params.panels, intent.panelId);
        remoteUser = await rebeccaGetUser(rebeccaService, {
          username: intent.configUsername,
          remoteUserId: intent.remoteUserId,
        });
      } catch (err) {
        logger.warn(
          {
            err,
            intentId: intent.id,
            panelId: intent.panelId,
            configUsername: intent.configUsername,
          },
          'resolveManualReviewIntent: remote panel verification failed before completion'
        );
        throw new Error('REMOTE_PANEL_VERIFICATION_FAILED', { cause: err });
      }
    }

    const now = new Date();
    const noteSuffix = params.note?.trim() ? ` (${params.note.trim().slice(0, 200)})` : '';

    if (params.resolution === 'refund_release') {
      await db.transaction(async (tx) => {
        const transitioned = await tx
          .update(purchaseIntents)
          .set({
            status: 'failed',
            errorMessage:
              `Manually released by admin #${params.actorTelegramId}${noteSuffix}`.slice(0, 500),
            leaseExpiresAt: null,
            nextRetryAt: null,
            updatedAt: now,
          })
          .where(
            and(
              eq(purchaseIntents.id, intent.id),
              eq(purchaseIntents.status, 'needs_manual_review')
            )
          )
          .returning({ id: purchaseIntents.id });
        if (transitioned.length === 0) throw new Error('INTENT_NOT_IN_MANUAL_REVIEW');

        if (params.promoService) {
          await params.promoService.releaseReservedPurchasePromoInTransaction(tx, intent.id);
        }

        const released = await tx
          .update(users)
          .set({
            reservedBalance: sql`${users.reservedBalance} - ${intent.amount}`,
            updatedAt: now,
          })
          .where(
            sql`${users.telegramId} = ${intent.telegramId}
              AND ${users.reservedBalance} >= ${intent.amount}`
          )
          .returning({ telegramId: users.telegramId });
        if (released.length === 0) throw new Error('RESERVATION_INVARIANT_VIOLATION');

        if (params.inventoryService) {
          await params.inventoryService.releaseInTransaction(tx, intent.id);
        }

        if (intent.checkoutId) {
          await tx
            .update(purchaseCheckouts)
            .set({ status: 'failed', updatedAt: now })
            .where(
              and(
                eq(purchaseCheckouts.id, intent.checkoutId),
                inArray(purchaseCheckouts.status, ['pending', 'processing'])
              )
            );
        }

        await tx.insert(auditLogs).values({
          id: `aud_${Date.now()}_${crypto.randomBytes(3).toString('hex')}`,
          actorTelegramId: params.actorTelegramId,
          action: 'admin_resolve_manual_review_intent',
          entityType: 'purchase_intent',
          entityId: intent.id,
          targetTelegramId: intent.telegramId,
          metadata: JSON.stringify({
            resolution: 'refund_release',
            amount: intent.amount,
            configUsername: intent.configUsername,
            reason: params.note?.trim() || undefined,
          }),
        });
      });

      params.invalidateUserCache?.(intent.telegramId);
      return {
        intentId: intent.id,
        resolution: 'refund_release',
        telegramId: intent.telegramId,
        amount: intent.amount,
        configUsername: intent.configUsername ?? null,
      };
    }

    // Resolution === 'complete'
    await db.transaction(async (tx) => {
      const transitioned = await tx
        .update(purchaseIntents)
        .set({
          status: 'completed',
          errorMessage: null,
          leaseExpiresAt: null,
          nextRetryAt: null,
          completedAt: now,
          updatedAt: now,
        })
        .where(
          and(eq(purchaseIntents.id, intent.id), eq(purchaseIntents.status, 'needs_manual_review'))
        )
        .returning({ id: purchaseIntents.id });
      if (transitioned.length === 0) throw new Error('INTENT_NOT_IN_MANUAL_REVIEW');

      const effectiveCreditLimit = Math.max(0, intent.creditLimit ?? 0);
      const updatedUsers = await tx
        .update(users)
        .set({
          balance: sql`${users.balance} - ${intent.amount}`,
          reservedBalance: sql`${users.reservedBalance} - ${intent.amount}`,
          totalSpend: sql`${users.totalSpend} + ${intent.amount}`,
          updatedAt: now,
        })
        .where(
          sql`${users.telegramId} = ${intent.telegramId}
            AND ${users.reservedBalance} >= ${intent.amount}
            AND ${users.balance} + ${effectiveCreditLimit} >= ${intent.amount}`
        )
        .returning();
      if (updatedUsers.length === 0) throw new Error('RESERVATION_INVARIANT_VIOLATION');

      await tx.insert(walletTransactions).values({
        id: `tx_${Date.now()}_${crypto.randomBytes(3).toString('hex')}`,
        telegramId: intent.telegramId,
        amount: -intent.amount,
        balanceAfter: updatedUsers[0]!.balance,
        type: 'purchase',
        referenceId: intent.id,
        description: formatReconciledPurchaseDescription('Admin-resolved purchase', intent),
      });

      const subUrl = remoteUser ? subscriptionUrl(remoteUser) : undefined;
      const resolvedRemoteUserId = hasValidRemoteUserId(remoteUser?.id) ? remoteUser.id : null;
      if (intent.type === 'new_config' && intent.configUsername) {
        const inserted = await tx
          .insert(userConfigs)
          .values({
            id: `uc_${crypto.randomUUID().replace(/-/g, '').slice(0, 16)}`,
            telegramId: intent.telegramId,
            panelId: intent.panelId,
            serviceId: remoteUser?.service_id ?? intent.serviceId,
            configUsername: intent.configUsername,
            ...(resolvedRemoteUserId !== null ? { remoteUserId: resolvedRemoteUserId } : {}),
            subUrl,
            isClaimed: true,
            claimedAt: now,
            ...(remoteUser
              ? {
                  remoteCreatedAt: remoteFingerprint(remoteUser),
                  ...observedConfigLifecycle(remoteUser, now),
                }
              : {}),
          })
          .onConflictDoNothing()
          .returning({ telegramId: userConfigs.telegramId });

        if (inserted.length === 0) {
          const [existingBinding] = await tx
            .select({ telegramId: userConfigs.telegramId })
            .from(userConfigs)
            .where(
              and(
                eq(userConfigs.panelId, intent.panelId),
                eq(userConfigs.configUsername, intent.configUsername)
              )
            )
            .limit(1);
          if (!existingBinding || existingBinding.telegramId !== intent.telegramId) {
            throw new Error('CONFIG_BINDING_CONFLICT');
          }
        }
      } else if (
        (intent.type === 'renew_config' ||
          intent.type === 'extra_gb' ||
          intent.type === 'extra_days') &&
        intent.configUsername
      ) {
        await tx
          .update(trialClaims)
          .set({ status: 'converted', updatedAt: now })
          .where(
            and(
              eq(trialClaims.panelId, intent.panelId),
              eq(trialClaims.configUsername, intent.configUsername),
              eq(trialClaims.status, 'completed')
            )
          );
      }

      if (intent.configUsername && remoteUser) {
        await tx
          .update(userConfigs)
          .set({
            ...(subUrl ? { subUrl } : {}),
            serviceId: remoteUser.service_id ?? intent.serviceId,
            ...observedConfigLifecycle(remoteUser, now),
          })
          .where(
            and(
              eq(userConfigs.panelId, intent.panelId),
              eq(userConfigs.configUsername, intent.configUsername),
              eq(userConfigs.telegramId, intent.telegramId)
            )
          );
      }

      await tx
        .update(users)
        .set({
          activeSubscriptionCount: activeConfigCountSql(intent.telegramId),
          updatedAt: now,
        })
        .where(eq(users.telegramId, intent.telegramId));

      if (params.promoService) {
        await params.promoService.finalizeReservedPurchasePromo(tx, intent.id);
      }
      if (params.inventoryService) {
        await params.inventoryService.commitInTransaction(tx, intent.id);
      }
      if (intent.checkoutId) {
        await tx
          .update(purchaseCheckouts)
          .set({ status: 'completed', updatedAt: now })
          .where(
            and(
              eq(purchaseCheckouts.id, intent.checkoutId),
              inArray(purchaseCheckouts.status, ['pending', 'processing'])
            )
          );
      }

      await tx.insert(auditLogs).values({
        id: `aud_${Date.now()}_${crypto.randomBytes(3).toString('hex')}`,
        actorTelegramId: params.actorTelegramId,
        action: 'admin_resolve_manual_review_intent',
        entityType: 'purchase_intent',
        entityId: intent.id,
        targetTelegramId: intent.telegramId,
        metadata: JSON.stringify({
          resolution: 'complete',
          amount: intent.amount,
          configUsername: intent.configUsername,
          reason: params.note?.trim() || undefined,
        }),
      });
    });

    params.invalidateUserCache?.(intent.telegramId);
    if (params.referralService) {
      await settleRecoveredBonuses(params.referralService, intent);
    }

    return {
      intentId: intent.id,
      resolution: 'complete',
      telegramId: intent.telegramId,
      amount: intent.amount,
      configUsername: intent.configUsername ?? null,
    };
  };

  if (intent.configUsername) {
    return withConfigLock(intent.panelId, intent.configUsername, async () => executeResolution());
  }
  return executeResolution();
}

async function deferIntentRetry(
  db: ReturnType<typeof getDb>,
  intent: PurchaseIntent,
  options: {
    errorMessage: string;
    requireManualReview: boolean;
    transientOutage?: boolean;
    onManualReviewAlert?: ManualReviewAlertHook;
  }
): Promise<void> {
  const now = new Date();
  const currentRetryCount = intent.retryCount ?? 0;

  if (options.transientOutage) {
    const anchorMs = (intent.operationStartedAt ?? intent.createdAt)?.getTime?.();
    const intentAgeMs =
      typeof anchorMs === 'number' && Number.isFinite(anchorMs)
        ? Math.max(0, now.getTime() - anchorMs)
        : 0;
    const ageExceeded = intentAgeMs >= MAX_TRANSIENT_OUTAGE_AGE_MS;

    if (!ageExceeded) {
      const backoffMs = computeTransientOutageBackoffMs(intent);
      await db
        .update(purchaseIntents)
        .set({
          errorMessage: options.errorMessage,
          retryCount: currentRetryCount,
          nextRetryAt: new Date(now.getTime() + backoffMs),
          leaseExpiresAt: now,
          updatedAt: now,
        })
        .where(
          sql`${purchaseIntents.id} = ${intent.id}
            AND ${purchaseIntents.status} IN ('pending', 'reconciliation_required')`
        );
      return;
    }

    const escalatedReason = `${options.errorMessage} (exceeded 72h outage safety ceiling)`.slice(
      0,
      500
    );
    await db
      .update(purchaseIntents)
      .set({
        status: 'needs_manual_review',
        errorMessage: escalatedReason,
        retryCount: currentRetryCount,
        nextRetryAt: null,
        leaseExpiresAt: null,
        updatedAt: now,
      })
      .where(
        sql`${purchaseIntents.id} = ${intent.id}
          AND ${purchaseIntents.status} IN ('pending', 'reconciliation_required')`
      );
    logger.error(
      {
        intentId: intent.id,
        telegramId: intent.telegramId,
        configUsername: intent.configUsername,
        retryCount: currentRetryCount,
        intentAgeMs,
        reason: escalatedReason,
      },
      'Purchase intent exceeded 72h transient outage ceiling; escalated to needs_manual_review'
    );
    await emitManualReviewAlert(
      {
        kind: 'purchase_intent',
        intentId: intent.id,
        telegramId: intent.telegramId,
        configUsername: intent.configUsername,
        type: intent.type,
        amount: intent.amount,
        retryCount: currentRetryCount,
        reason: escalatedReason,
      },
      options.onManualReviewAlert
    );
    return;
  }

  const nextRetryCount = currentRetryCount + 1;
  const exhausted =
    Boolean(options.requireManualReview) || nextRetryCount >= MAX_INTENT_RECONCILIATION_RETRIES;

  if (exhausted) {
    await db
      .update(purchaseIntents)
      .set({
        status: 'needs_manual_review',
        errorMessage: options.errorMessage,
        retryCount: nextRetryCount,
        nextRetryAt: null,
        leaseExpiresAt: null,
        updatedAt: now,
      })
      .where(
        sql`${purchaseIntents.id} = ${intent.id}
          AND ${purchaseIntents.status} IN ('pending', 'reconciliation_required')`
      );
    logger.error(
      {
        intentId: intent.id,
        telegramId: intent.telegramId,
        configUsername: intent.configUsername,
        retryCount: nextRetryCount,
        reason: options.errorMessage,
      },
      'Purchase intent exhausted reconciliation retries; escalated to needs_manual_review'
    );
    await emitManualReviewAlert(
      {
        kind: 'purchase_intent',
        intentId: intent.id,
        telegramId: intent.telegramId,
        configUsername: intent.configUsername,
        type: intent.type,
        amount: intent.amount,
        retryCount: nextRetryCount,
        reason: options.errorMessage,
      },
      options.onManualReviewAlert
    );
    return;
  }

  const backoffMs = computeRetryBackoffMs(nextRetryCount);
  await db
    .update(purchaseIntents)
    .set({
      ...(options.requireManualReview ? { status: 'reconciliation_required' } : {}),
      errorMessage: options.errorMessage,
      retryCount: nextRetryCount,
      nextRetryAt: new Date(now.getTime() + backoffMs),
      leaseExpiresAt: now,
      updatedAt: now,
    })
    .where(
      sql`${purchaseIntents.id} = ${intent.id}
        AND ${purchaseIntents.status} IN ('pending', 'reconciliation_required')`
    );
}

function sameNullableNumber(actual: number | null, expected: number | null): boolean {
  return actual === expected;
}

function sameNullableExpire(
  actual: number | null | undefined,
  expected: number | null | undefined
): boolean {
  const normActual = actual === null || actual === undefined || actual === 0 ? null : actual;
  const normExpected =
    expected === null || expected === undefined || expected === 0 ? null : expected;
  return normActual === normExpected;
}

function formatReconciledPurchaseDescription(prefix: string, intent: PurchaseIntent): string {
  const username = intent.configUsername ?? 'unknown';
  if (intent.type === 'extra_gb') {
    return `${prefix} extra_gb: ${username} (+${intent.gbAmount ?? 0}GB)`;
  }
  if (intent.type === 'extra_days') {
    return `${prefix} extra_days: ${username} (+${intent.durationDays ?? 0}d)`;
  }
  const durationStr = intent.durationHours
    ? `${intent.durationHours}h`
    : `${intent.durationDays ?? 0}d`;
  return `${prefix} ${intent.type}: ${username} (${intent.gbAmount ?? 0}GB / ${durationStr})`;
}

async function settleRecoveredPurchaseGifts(
  purchaseGiftService: Pick<PurchaseGiftService, 'grantForCompletedPurchase'> | undefined,
  pricingService: Pick<PricingService, 'getPackageById'> | undefined,
  intent: PurchaseIntent,
  remote: RebeccaUserDetail
): Promise<void> {
  if (!purchaseGiftService) return;
  if (intent.type !== 'new_config' && intent.type !== 'renew_config') return;
  try {
    let isFirstPurchase = false;
    if (intent.type === 'new_config') {
      const [priorPaid] = await getDb()
        .select({ id: purchaseIntents.id })
        .from(purchaseIntents)
        .where(
          and(
            eq(purchaseIntents.telegramId, intent.telegramId),
            eq(purchaseIntents.status, 'completed'),
            isNull(purchaseIntents.refundedAt),
            inArray(purchaseIntents.type, ['new_config', 'renew_config']),
            ne(purchaseIntents.id, intent.id),
            gt(purchaseIntents.amount, 0)
          )
        )
        .limit(1);
      isFirstPurchase = !priorPaid;
    }

    const pkg = intent.packageId ? pricingService?.getPackageById(intent.packageId) : undefined;
    const remainingDaysBeforeRenewal =
      intent.type === 'renew_config'
        ? computeRemainingDaysBeforeExpiry(
            intent.previousExpire,
            intent.previousStatus,
            intent.operationStartedAt ?? intent.createdAt
          )
        : null;

    await purchaseGiftService.grantForCompletedPurchase({
      purchaseIntentId: intent.id,
      telegramId: intent.telegramId,
      kind: intent.type,
      packageId: intent.packageId ?? null,
      categoryId: pkg?.categoryId ?? null,
      configUsername: intent.configUsername ?? null,
      panelId: intent.panelId,
      remoteUserId: hasValidRemoteUserId(remote.id) ? remote.id : intent.remoteUserId,
      isFirstPurchase,
      remainingDaysBeforeRenewal,
    });
  } catch (err) {
    logger.warn(
      { err, intentId: intent.id },
      'Reconciled purchase gift settlement failed; continuing'
    );
  }
}

function expireWithinTolerance(
  actual: number | null | undefined,
  expected: number | null | undefined,
  toleranceSeconds = RENEWAL_EXPIRE_TOLERANCE_SECONDS
): boolean {
  if (actual === null || actual === undefined || expected === null || expected === undefined) {
    return (actual ?? null) === (expected ?? null);
  }
  return Math.abs(actual - expected) <= toleranceSeconds;
}

function subscriptionUrl(user: RebeccaUserDetail): string | undefined {
  return user.subscription_url || Object.values(user.subscription_urls ?? {})[0];
}

async function settleRecoveredBonuses(
  referralService: ReferralService | undefined,
  intent: PurchaseIntent,
  options: { onManualReviewAlert?: ManualReviewAlertHook } = {}
): Promise<void> {
  if (!referralService) return;
  try {
    await referralService.processCompletedPurchase(intent.telegramId, intent.amount, intent.id);
    await getDb()
      .update(purchaseIntents)
      .set({ bonusesProcessedAt: new Date(), bonusNextRetryAt: null, updatedAt: new Date() })
      .where(
        sql`${purchaseIntents.id} = ${intent.id}
          AND ${purchaseIntents.status} = 'completed'
          AND ${purchaseIntents.bonusesProcessedAt} IS NULL`
      );
  } catch (err) {
    const nextRetryCount = (intent.bonusRetryCount ?? 0) + 1;
    const now = new Date();
    const exhausted = nextRetryCount >= MAX_DEFERRED_BONUS_RETRIES;
    const backoffMs = computeRetryBackoffMs(nextRetryCount);

    await getDb()
      .update(purchaseIntents)
      .set({
        bonusRetryCount: nextRetryCount,
        bonusNextRetryAt: exhausted ? null : new Date(now.getTime() + backoffMs),
        updatedAt: now,
      })
      .where(eq(purchaseIntents.id, intent.id))
      .catch(() => undefined);

    logger.error(
      { err, intentId: intent.id, bonusRetryCount: nextRetryCount, exhausted },
      'Recovered purchase bonus processing deferred'
    );

    if (exhausted) {
      await emitManualReviewAlert(
        {
          kind: 'deferred_bonus',
          intentId: intent.id,
          telegramId: intent.telegramId,
          configUsername: intent.configUsername,
          type: intent.type,
          amount: intent.amount,
          retryCount: nextRetryCount,
          reason: `Deferred bonus settlement failed after ${nextRetryCount} attempts: ${err instanceof Error ? err.message : String(err)}`,
        },
        options.onManualReviewAlert
      );
    }
  }
}

async function reconcileDeferredBonuses(
  db: ReturnType<typeof getDb>,
  referralService: ReferralService,
  options: { onManualReviewAlert?: ManualReviewAlertHook; signal?: AbortSignal } = {}
): Promise<void> {
  try {
    const now = new Date();
    const deferred = await db
      .select()
      .from(purchaseIntents)
      .where(
        and(
          eq(purchaseIntents.status, 'completed'),
          isNull(purchaseIntents.bonusesProcessedAt),
          isNull(purchaseIntents.refundedAt),
          lt(purchaseIntents.bonusRetryCount, MAX_DEFERRED_BONUS_RETRIES),
          or(isNull(purchaseIntents.bonusNextRetryAt), lte(purchaseIntents.bonusNextRetryAt, now))
        )
      )
      .orderBy(purchaseIntents.createdAt)
      .limit(100);
    for (const intent of deferred) {
      if (options.signal?.aborted) break;
      await settleRecoveredBonuses(referralService, intent, options);
    }
  } catch (err) {
    logger.error({ err }, 'Deferred purchase bonus sweep failed');
  }
}

let reconciliationTimer: NodeJS.Timeout | null = null;
let reconciliationBootTimer: NodeJS.Timeout | null = null;
let statusSyncTimer: NodeJS.Timeout | null = null;
let statusSyncBootTimer: NodeJS.Timeout | null = null;
let lastOrphanScanAt = 0;
let orphanScanFailureCount = 0;
let nextOrphanScanAllowedAt = 0;

async function runReconciliationStep(step: string, fn: () => Promise<unknown>): Promise<unknown> {
  try {
    await fn();
    return undefined;
  } catch (err) {
    logger.error({ err, step }, 'Reconciliation sweep step failed');
    return err;
  }
}

/**
 * Fast financial reconciliation cycle (runs every 60s under lock `reconciliation`).
 * Observational subscription status sync is decoupled into its own schedule and
 * advisory lock (`subscription-status-sync`).
 */
export async function runReconciliationCycle(
  panels: Pick<RebeccaPanelRegistry, 'getService'> | RebeccaService,
  services: ReconciliationServices = {}
): Promise<void> {
  const signal = services.signal;
  if (signal?.aborted) return;

  const criticalErrors: unknown[] = [];

  const pendingErr = await runReconciliationStep('reconcile_pending_intents', () =>
    reconcilePendingIntents(panels, services)
  );
  if (pendingErr !== undefined) criticalErrors.push(pendingErr);
  if (signal?.aborted) return;

  if (services.purchaseCheckoutService) {
    await runReconciliationStep('reconcile_stale_checkouts', async () => {
      await services.purchaseCheckoutService!.reconcileStaleProcessing();
      if (typeof services.purchaseCheckoutService!.expireStalePending === 'function') {
        await services.purchaseCheckoutService!.expireStalePending();
      }
    });
  }
  if (signal?.aborted) return;

  if (services.refundService) {
    const refundErr = await runReconciliationStep('reconcile_pending_refunds', () =>
      services.refundService!.reconcilePendingRefunds()
    );
    if (refundErr !== undefined) criticalErrors.push(refundErr);
  }
  if (signal?.aborted) return;

  if (
    services.configReconciliationService &&
    Date.now() - lastOrphanScanAt >= ORPHAN_SCAN_INTERVAL_MS &&
    Date.now() >= nextOrphanScanAllowedAt
  ) {
    const orphanErr = await runReconciliationStep('orphan_scan', async () => {
      await services.configReconciliationService!.scan({ signal });
      lastOrphanScanAt = Date.now();
      orphanScanFailureCount = 0;
      nextOrphanScanAllowedAt = 0;
    });
    if (orphanErr !== undefined) {
      orphanScanFailureCount += 1;
      const backoffMs = Math.min(
        ORPHAN_SCAN_FAILURE_MAX_BACKOFF_MS,
        ORPHAN_SCAN_FAILURE_BASE_BACKOFF_MS * 2 ** Math.min(orphanScanFailureCount - 1, 4)
      );
      nextOrphanScanAllowedAt = Date.now() + backoffMs;
    }
  }
  if (signal?.aborted) return;

  if (services.trialService) {
    await runReconciliationStep('reconcile_trial_claims', () =>
      services.trialService!.reconcilePendingClaims()
    );
  }

  if (criticalErrors.length > 0) {
    throw criticalErrors[0];
  }
}

export function startReconciliationCron(
  panels: RebeccaPanelRegistry,
  servicesOrInterval: ReconciliationServices | number = {},
  configuredIntervalMs = 60_000,
  statusSyncIntervalMs = SUBSCRIPTION_STATUS_SYNC_INTERVAL_MS
): void {
  stopReconciliationCron();
  lastOrphanScanAt = 0;
  orphanScanFailureCount = 0;
  nextOrphanScanAllowedAt = 0;
  const services =
    typeof servicesOrInterval === 'number' ? ({} as ReconciliationServices) : servicesOrInterval;
  const intervalMs =
    typeof servicesOrInterval === 'number' ? servicesOrInterval : configuredIntervalMs;

  const runFinancial = async (): Promise<void> => {
    try {
      await jobRunner.run('reconciliation', async (signal) => {
        await runReconciliationCycle(panels, { ...services, signal });
      });
    } catch (err) {
      logger.error({ err }, 'Error in reconciliation cron worker');
    }
  };

  const runStatusSync = async (): Promise<void> => {
    try {
      await jobRunner.run('subscription-status-sync', async (signal) => {
        await syncSubscriptionStatuses(panels, 250, {
          signal,
          invalidateUserCache: services.invalidateUserCache,
        });
      });
    } catch (err) {
      logger.error({ err }, 'Error in subscription status sync worker');
    }
  };

  // Staggered cold-start jitter prevents startup thundering herd against DB/panels.
  reconciliationBootTimer = scheduleColdStartRun(
    () => {
      reconciliationBootTimer = null;
      void runFinancial();
    },
    3_000,
    10_000
  );
  reconciliationTimer = setInterval(() => {
    void runFinancial();
  }, intervalMs);

  statusSyncBootTimer = scheduleColdStartRun(
    () => {
      statusSyncBootTimer = null;
      void runStatusSync();
    },
    20_000,
    45_000
  );
  statusSyncTimer = setInterval(() => {
    void runStatusSync();
  }, statusSyncIntervalMs);

  logger.info(
    {
      intervalMs,
      statusSyncIntervalMs,
      minIntentAgeMs: PENDING_INTENT_MIN_AGE_MS,
    },
    'Reconciliation and decoupled subscription-status-sync workers started'
  );
}

export function stopReconciliationCron(): void {
  if (reconciliationBootTimer) {
    clearTimeout(reconciliationBootTimer);
    reconciliationBootTimer = null;
  }
  if (reconciliationTimer) {
    clearInterval(reconciliationTimer);
    reconciliationTimer = null;
  }
  if (statusSyncBootTimer) {
    clearTimeout(statusSyncBootTimer);
    statusSyncBootTimer = null;
  }
  if (statusSyncTimer) {
    clearInterval(statusSyncTimer);
    statusSyncTimer = null;
  }
}
