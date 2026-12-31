/** Purchase execution saga extracted from WalletService. */

import crypto from 'crypto';
import { and, eq, gte, inArray, isNull, ne, or, sql } from 'drizzle-orm';
import { getDb } from '../../infra/db.js';
import {
  purchaseIntents,
  trialClaims,
  userConfigs,
  users,
  walletTransactions,
} from '../../infra/schema.js';
import { logger } from '../../infra/logger.js';
import {
  hasValidRemoteUserId,
  RebeccaApiError,
  RebeccaContractError,
  RebeccaOriginDownError,
  rebeccaDeleteUser,
  rebeccaGetUser,
  rebeccaResetUserTraffic,
  rebeccaResolveAmbiguousUsername,
  rebeccaUpdateUser,
  type RebeccaNextPlanInput,
  type RebeccaUserDetail,
} from './RebeccaService.js';
import {
  activeConfigCountSql,
  normalizeDataLimit,
  observedConfigLifecycle,
} from './ConfigLifecycle.js';
import {
  onHoldDefaultEnabled,
  renewalRolloverEnabled,
  type SettingReader,
} from './FeatureSettings.js';
import type { ReferralService } from './ReferralService.js';
import { PromoValidationError, type PromoService } from './PromoService.js';
import type { UserGroupService } from './UserGroupService.js';
import type { InventoryService } from './InventoryService.js';
import type { RebeccaPanelRegistry } from './RebeccaPanelRegistry.js';
import { purchaseOwnershipMarker, remoteFingerprint } from './RebeccaOwnership.js';
import {
  backfillRemoteUserIdBestEffort,
  ConfigIncarnationUnverifiedError,
  matchRemoteCandidateForConfig,
  verifyOrEstablishConfigIncarnation,
} from './ConfigIncarnation.js';
import {
  ConfigLeaseLostError,
  ConfigMutationBusyError,
  withConfigLock,
  type ConfigLockLease,
} from './ConfigLock.js';
import {
  AutoRenewalAlreadySatisfiedError,
  PARTIAL_RENEWAL_REVIEW_MESSAGE,
  PurchaseInProgressError,
  PurchaseOutcomePendingError,
  type PurchaseSagaParams,
  type PurchaseSagaResult,
} from './WalletContracts.js';
import {
  PanelPurchaseVerificationError,
  PurchaseIntentAlreadySettledError,
  assertPanelPurchaseApplied,
  errorMessage,
  isRemoteOutcomeIndeterminate,
  isUniqueViolation,
  validatePurchaseSagaParams,
} from './WalletSupport.js';

const NON_TERMINAL_INTENT_STATUSES = ['pending', 'reconciliation_required'] as const;
const FOREGROUND_LEASE_MS = 12 * 60 * 1000;

export class WalletPurchaseSaga {
  constructor(
    private readonly panels: Pick<RebeccaPanelRegistry, 'resolveTarget'>,
    private readonly referralService: ReferralService,
    private readonly promoService: PromoService,
    private readonly verifyBindingConflict = true,
    private readonly settings?: Partial<SettingReader>,
    private readonly userGroupService?: Pick<UserGroupService, 'getEffectiveUserPolicyInTx'>,
    private readonly inventoryService?: Pick<
      InventoryService,
      'reserveInTransaction' | 'commitInTransaction' | 'releaseInTransaction'
    >
  ) {}

  private resolveStartOnFirstUse(params: PurchaseSagaParams): boolean {
    if (params.startOnFirstUse !== undefined) return params.startOnFirstUse;
    if (typeof this.settings?.getSetting === 'function') {
      return onHoldDefaultEnabled(this.settings as SettingReader);
    }
    return false;
  }

  private resolveRolloverQuota(params: PurchaseSagaParams): boolean {
    if (params.rolloverQuota !== undefined) return params.rolloverQuota;
    if (typeof this.settings?.getSetting === 'function') {
      return renewalRolloverEnabled(this.settings as SettingReader);
    }
    return true;
  }

  async execute(params: PurchaseSagaParams): Promise<PurchaseSagaResult> {
    validatePurchaseSagaParams(params);

    const db = getDb();
    const target = await this.panels.resolveTarget(params.panelId, params.serviceId);
    const { panelId, serviceId, service: rebeccaService } = target;

    // This check makes a repeat tap fail quickly. The partial unique index is
    // still authoritative because this read deliberately does not try to race
    // a concurrent request.
    const [existingPending] = await db
      .select({ id: purchaseIntents.id })
      .from(purchaseIntents)
      .where(
        and(
          eq(purchaseIntents.telegramId, params.telegramId),
          inArray(purchaseIntents.status, NON_TERMINAL_INTENT_STATUSES)
        )
      )
      .limit(1);
    if (existingPending) throw new PurchaseInProgressError(existingPending.id);

    const intentId = `pi_${Date.now()}_${crypto.randomBytes(3).toString('hex')}`;

    // Promo pricing is derived only inside the same transaction that reserves
    // the intent. UI quotes are display-only and can never set these values.
    const final = { amount: params.amount, gbAmount: params.gbAmount };
    // Snapshotted effective credit limit from the locked user row at reservation time
    // so mid-purchase VIP removal or expiration cannot break commit or reconciliation.
    let effectiveCreditLimit = 0;

    try {
      await db.transaction(async (tx) => {
        let allowCashback: boolean | undefined;
        let allowPromoCodes: boolean | undefined;
        let lockedUser:
          | {
              telegramId: number;
              balance: number;
              reservedBalance: number;
              isBanned: boolean;
              groupId: string | null;
              groupExpiresAt: Date | null;
            }
          | undefined;

        const [foundUser] = await tx
          .select({
            telegramId: users.telegramId,
            balance: users.balance,
            reservedBalance: users.reservedBalance,
            isBanned: users.isBanned,
            groupId: users.groupId,
            groupExpiresAt: users.groupExpiresAt,
          })
          .from(users)
          .where(eq(users.telegramId, params.telegramId))
          .for('update')
          .limit(1);
        if (foundUser?.isBanned) {
          throw new Error('USER_BANNED');
        }
        if (this.userGroupService) {
          if (!foundUser) throw new Error('INSUFFICIENT_BALANCE');
          lockedUser = foundUser;

          const effectivePolicy = await this.userGroupService.getEffectiveUserPolicyInTx(
            tx,
            params.telegramId,
            foundUser
          );
          if (params.promoCode && !effectivePolicy.allowPromoCodes) {
            throw new PromoValidationError('promo_not_allowed_for_group');
          }
          effectiveCreditLimit = effectivePolicy.creditLimit;
          allowCashback = effectivePolicy.allowCashback;
          allowPromoCodes = effectivePolicy.allowPromoCodes;
        } else if (foundUser) {
          lockedUser = foundUser;
        }

        if (params.firstPurchaseApplied) {
          if (params.type !== 'new_config') {
            throw new Error('FIRST_PURCHASE_ALREADY_USED');
          }
          const [priorPaid] = await tx
            .select({ id: purchaseIntents.id })
            .from(purchaseIntents)
            .where(
              and(
                eq(purchaseIntents.telegramId, params.telegramId),
                inArray(purchaseIntents.status, [
                  'pending',
                  'reconciliation_required',
                  'needs_manual_review',
                  'completed',
                ]),
                isNull(purchaseIntents.refundedAt),
                inArray(purchaseIntents.type, ['new_config', 'renew_config']),
                sql`${purchaseIntents.amount} > 0`
              )
            )
            .limit(1);
          if (priorPaid) {
            throw new Error('FIRST_PURCHASE_ALREADY_USED');
          }
        }

        if (params.type === 'renew_config' && params.autoRenewGuard) {
          const cooldownSince = new Date(
            Date.now() - Math.max(0, params.autoRenewGuard.minCooldownMs)
          );
          const [existingRenewal] = await tx
            .select({ id: purchaseIntents.id })
            .from(purchaseIntents)
            .where(
              and(
                eq(purchaseIntents.panelId, panelId),
                eq(purchaseIntents.configUsername, params.configUsername),
                eq(purchaseIntents.type, 'renew_config'),
                or(
                  inArray(purchaseIntents.status, [
                    'pending',
                    'reconciliation_required',
                    'needs_manual_review',
                  ]),
                  and(
                    eq(purchaseIntents.status, 'completed'),
                    gte(purchaseIntents.createdAt, cooldownSince)
                  )
                )
              )
            )
            .limit(1);
          if (existingRenewal) {
            throw new AutoRenewalAlreadySatisfiedError();
          }
        }

        // Insert a provisional intent first. Promo reservation can safely add
        // its own rows here, derive final.amount/final.gbAmount, then update this
        // intent before the guarded wallet reservation below.
        await tx.insert(purchaseIntents).values({
          id: intentId,
          telegramId: params.telegramId,
          panelId,
          serviceId,
          checkoutId: params.checkoutId ?? null,
          amount: params.amount,
          type: params.type,
          status: 'pending',
          configUsername: params.configUsername,
          ...(params.packageId ? { packageId: params.packageId } : {}),
          ...(params.packageName ? { packageName: params.packageName } : {}),
          gbAmount: params.gbAmount,
          durationDays: params.durationDays,
          ...(params.durationHours !== undefined ? { durationHours: params.durationHours } : {}),
          useNextPlan: Boolean(params.useNextPlan && params.type === 'renew_config'),
          creditLimit: effectiveCreditLimit,
          operationStartedAt: new Date(),
          leaseExpiresAt: new Date(Date.now() + FOREGROUND_LEASE_MS),
        });

        if (params.promoCode) {
          const promo = await this.promoService.reserveForPurchase(tx, {
            telegramId: params.telegramId,
            intentId,
            rawCode: params.promoCode,
            baseAmount: params.amount,
            baseGbAmount: params.gbAmount,
            ...(allowPromoCodes !== undefined ? { allowPromoCodes } : {}),
          });
          final.amount = promo.finalAmount;
          final.gbAmount = promo.finalGbAmount;
        }

        if (params.maxAmount !== undefined && final.amount > params.maxAmount) {
          throw new Error('PURCHASE_QUOTE_CHANGED');
        }

        if (lockedUser) {
          const purchasingPower =
            lockedUser.balance - lockedUser.reservedBalance + effectiveCreditLimit;
          const projectedReserved = lockedUser.reservedBalance + final.amount;
          const projectedAvailableAfterReserve = lockedUser.balance - projectedReserved;
          const projectedBalanceAfterCommit = lockedUser.balance - final.amount;
          if (
            purchasingPower < final.amount ||
            !Number.isSafeInteger(projectedReserved) ||
            projectedReserved > Number.MAX_SAFE_INTEGER ||
            !Number.isSafeInteger(projectedAvailableAfterReserve) ||
            projectedAvailableAfterReserve < -9007199254740991 ||
            !Number.isSafeInteger(projectedBalanceAfterCommit) ||
            projectedBalanceAfterCommit < -9007199254740991
          ) {
            throw new Error('INSUFFICIENT_BALANCE');
          }
        }

        const bonusSnapshot = (await this.referralService?.calculateBonusSnapshot?.(
          tx,
          params.telegramId,
          final.amount,
          allowCashback !== undefined ? { allowCashback } : undefined
        )) ?? {
          cashbackPercent: null,
          cashbackAmount: null,
          referrerTelegramId: null,
          referralBonusAmount: null,
        };

        await tx
          .update(purchaseIntents)
          .set({
            amount: final.amount,
            gbAmount: final.gbAmount,
            cashbackPercent: bonusSnapshot.cashbackPercent,
            cashbackAmount: bonusSnapshot.cashbackAmount,
            referrerTelegramId: bonusSnapshot.referrerTelegramId,
            referralBonusAmount: bonusSnapshot.referralBonusAmount,
            creditLimit: effectiveCreditLimit,
            updatedAt: new Date(),
          })
          .where(eq(purchaseIntents.id, intentId));

        const reserved = await tx
          .update(users)
          .set({
            reservedBalance: sql`${users.reservedBalance} + ${final.amount}`,
            updatedAt: new Date(),
          })
          .where(
            sql`${users.telegramId} = ${params.telegramId}
              AND ${users.isBanned} = false
              AND ${users.balance} - ${users.reservedBalance} + ${effectiveCreditLimit} >= ${final.amount}`
          )
          .returning({ telegramId: users.telegramId });
        if (reserved.length === 0) throw new Error('INSUFFICIENT_BALANCE');

        const isAddonOp = params.type === 'extra_gb' || params.type === 'extra_days';
        if (this.inventoryService && !isAddonOp) {
          await this.inventoryService.reserveInTransaction(tx, {
            kind: 'purchase',
            referenceId: intentId,
            telegramId: params.telegramId,
            operationType: params.type,
            panelId,
            serviceId,
            packageId: params.packageId,
          });
        }
      });
    } catch (err) {
      // The partial unique index is the final race-safe double-submit guard.
      if (isUniqueViolation(err)) throw new PurchaseInProgressError();
      throw err;
    }

    const getIntentStatus = async (): Promise<string | undefined> => {
      const [intent] = await db
        .select({ status: purchaseIntents.status })
        .from(purchaseIntents)
        .where(eq(purchaseIntents.id, intentId))
        .limit(1);
      return intent?.status;
    };

    const releaseReservation = async (errorMessage: string): Promise<boolean> => {
      return db.transaction(async (tx) => {
        const changed = await tx
          .update(purchaseIntents)
          .set({
            status: 'failed',
            errorMessage,
            leaseExpiresAt: null,
            updatedAt: new Date(),
          })
          .where(sql`${purchaseIntents.id} = ${intentId} AND ${purchaseIntents.status} = 'pending'`)
          .returning({ id: purchaseIntents.id });
        if (changed.length === 0) return false;

        await this.promoService.releaseReservedPurchasePromoInTransaction(tx, intentId);

        const released = await tx
          .update(users)
          .set({
            reservedBalance: sql`${users.reservedBalance} - ${final.amount}`,
            updatedAt: new Date(),
          })
          .where(
            sql`${users.telegramId} = ${params.telegramId}
              AND ${users.reservedBalance} >= ${final.amount}`
          )
          .returning({ telegramId: users.telegramId });
        if (released.length === 0) throw new Error('RESERVATION_INVARIANT_VIOLATION');

        if (this.inventoryService) {
          await this.inventoryService.releaseInTransaction(tx, intentId);
        }
        return true;
      });
    };

    const keepPendingForReconciliation = async (errorMessage: string): Promise<void> => {
      await db
        .update(purchaseIntents)
        .set({
          status: 'pending',
          errorMessage,
          // Foreground execution has ended. Recovery may now claim this row.
          leaseExpiresAt: new Date(),
          updatedAt: new Date(),
        })
        .where(sql`${purchaseIntents.id} = ${intentId} AND ${purchaseIntents.status} = 'pending'`);
    };

    const completeBonuses = async (): Promise<void> => {
      try {
        // Bonus failures must never make a completed paid purchase look failed
        // to the caller; ReferralService itself makes retries idempotent.
        await this.referralService.processCompletedPurchase(
          params.telegramId,
          final.amount,
          intentId
        );
        await db
          .update(purchaseIntents)
          .set({ bonusesProcessedAt: new Date(), updatedAt: new Date() })
          .where(
            sql`${purchaseIntents.id} = ${intentId} AND ${purchaseIntents.status} = 'completed'`
          );
      } catch (err) {
        // `bonusesProcessedAt` remains NULL, which lets the reconciliation
        // worker retry the deterministic ledger credits after a transient DB
        // failure without ever duplicating a reward.
        logger.error({ err, intentId }, 'Completed purchase bonus processing deferred');
      }
    };

    const dataLimitBytes = final.gbAmount * 1024 * 1024 * 1024;
    const effectiveDurationSeconds = params.durationHours
      ? params.durationHours * 3600
      : params.durationDays * 86400;
    const expireTimestamp = Math.floor(Date.now() / 1000) + effectiveDurationSeconds;

    let enteredMutationCallback = false;
    const executeMutationAndCommit = async (
      lease: ConfigLockLease
    ): Promise<PurchaseSagaResult> => {
      enteredMutationCallback = true;
      let subUrl: string | undefined;
      let confirmedRemote: RebeccaUserDetail | undefined;
      let localConfig: typeof userConfigs.$inferSelect | undefined;
      let renewalBefore:
        | {
            dataLimit: number | null;
            expire: number | null;
            status: 'active' | 'disabled' | 'on_hold' | 'limited' | 'expired';
          }
        | undefined;
      let remoteMutationAttempted = false;
      let renewalTrafficReset = false;
      const invokeRemoteMutation = async <T>(mutation: () => Promise<T>): Promise<T> => {
        lease.assertLeaseHeld();
        await db
          .update(purchaseIntents)
          .set({
            leaseExpiresAt: new Date(Date.now() + FOREGROUND_LEASE_MS),
            updatedAt: new Date(),
          })
          .where(
            sql`${purchaseIntents.id} = ${intentId} AND ${purchaseIntents.status} = 'pending'`
          );
        lease.assertLeaseHeld();
        try {
          const result = await mutation();
          remoteMutationAttempted = true;
          return result;
        } catch (err) {
          if (
            (err instanceof RebeccaApiError && err.endpoint !== '/api/admin/token') ||
            err instanceof RebeccaContractError ||
            (err instanceof RebeccaOriginDownError &&
              err.requestDispatched &&
              err.endpoint !== '/api/admin/token')
          ) {
            remoteMutationAttempted = true;
          }
          throw err;
        }
      };

      // Step 2: prepare a renewal target, then call Rebecca through the domain
      // service. Persisting the target before PUT makes a confirmed ambiguous
      // mutation response reconcilable.
      try {
        const packageRebeccaOverrides = {
          ...(params.ipLimit !== undefined ? { ip_limit: params.ipLimit } : {}),
          ...(params.speedLimitKbps !== undefined
            ? { speed_limit_kbps: params.speedLimitKbps }
            : {}),
          ...(params.dataLimitResetStrategy !== undefined
            ? { data_limit_reset_strategy: params.dataLimitResetStrategy }
            : {}),
        };
        if (params.type === 'new_config') {
          const startOnFirstUse = this.resolveStartOnFirstUse(params);
          if (startOnFirstUse) {
            const onHoldDurationSeconds = effectiveDurationSeconds;
            const res = await invokeRemoteMutation(() =>
              rebeccaService.createUser({
                username: params.configUsername,
                service_id: serviceId,
                data_limit: dataLimitBytes,
                expire: null,
                status: 'on_hold',
                on_hold_expire_duration: onHoldDurationSeconds,
                note: purchaseOwnershipMarker(intentId),
                ...packageRebeccaOverrides,
              })
            );
            if (res.note !== purchaseOwnershipMarker(intentId)) {
              throw new PanelPurchaseVerificationError();
            }
            assertPanelPurchaseApplied(res, dataLimitBytes, null, {
              expectedStatus: 'on_hold',
              expectedOnHoldDuration: onHoldDurationSeconds,
            });
            confirmedRemote = res;
            subUrl = res.subscription_url || Object.values(res.subscription_urls ?? {})[0];
          } else {
            const res = await invokeRemoteMutation(() =>
              rebeccaService.createUser({
                username: params.configUsername,
                service_id: serviceId,
                data_limit: dataLimitBytes,
                expire: expireTimestamp,
                status: 'active',
                note: purchaseOwnershipMarker(intentId),
                ...packageRebeccaOverrides,
              })
            );
            if (res.note !== purchaseOwnershipMarker(intentId)) {
              throw new PanelPurchaseVerificationError();
            }
            assertPanelPurchaseApplied(res, dataLimitBytes, expireTimestamp);
            confirmedRemote = res;
            subUrl = res.subscription_url || Object.values(res.subscription_urls ?? {})[0];
          }
        } else {
          const [foundConfig] = await db
            .select()
            .from(userConfigs)
            .where(
              and(
                eq(userConfigs.panelId, panelId),
                eq(userConfigs.configUsername, params.configUsername)
              )
            )
            .limit(1);
          localConfig = foundConfig;
          if (!localConfig) throw new Error('CONFIG_NOT_FOUND');
          if (localConfig.telegramId !== params.telegramId && !params.allowAdminOverride) {
            throw new Error('CONFIG_NOT_OWNED');
          }
          let existing: RebeccaUserDetail;
          try {
            existing = await rebeccaGetUser(rebeccaService, {
              username: params.configUsername,
              remoteUserId: localConfig.remoteUserId,
            });
          } catch (lookupErr) {
            const isAmbiguous409 =
              lookupErr instanceof RebeccaApiError &&
              lookupErr.status === 409 &&
              !hasValidRemoteUserId(localConfig.remoteUserId) &&
              (typeof lookupErr.isAmbiguousUsernameConflict === 'function'
                ? lookupErr.isAmbiguousUsernameConflict()
                : true);
            if (!isAmbiguous409) throw lookupErr;
            const candidates = await rebeccaResolveAmbiguousUsername(
              rebeccaService,
              params.configUsername
            );
            const matched = await matchRemoteCandidateForConfig(
              localConfig,
              candidates,
              rebeccaService
            );
            if (!matched || !hasValidRemoteUserId(matched.id)) {
              throw new ConfigIncarnationUnverifiedError();
            }
            await backfillRemoteUserIdBestEffort(localConfig, matched.id);
            existing = await rebeccaGetUser(rebeccaService, {
              username: matched.username,
              remoteUserId: matched.id,
            });
          }
          await verifyOrEstablishConfigIncarnation(localConfig, existing);
          const renewRef = {
            username: params.configUsername,
            remoteUserId: localConfig.remoteUserId ?? existing.id,
          };

          if (params.type === 'extra_gb') {
            if (existing.status === 'disabled') {
              throw new Error('CONFIG_DISABLED_CANNOT_ADDON');
            }
            if (existing.status === 'expired') {
              throw new Error('CONFIG_EXPIRED_CANNOT_ADD_GB');
            }
            if (
              existing.status !== 'active' &&
              existing.status !== 'on_hold' &&
              existing.status !== 'limited'
            ) {
              throw new Error(`Cannot add traffic in ${existing.status} state`);
            }
            const existingLimit = normalizeDataLimit(existing.data_limit) ?? null;
            if (existingLimit === null || existingLimit <= 0) {
              throw new Error('CONFIG_UNLIMITED_CANNOT_ADD_GB');
            }
            const nowSec = Math.floor(Date.now() / 1000);
            const existingExpire =
              typeof existing.expire === 'number' &&
              Number.isFinite(existing.expire) &&
              existing.expire > 0
                ? existing.expire
                : null;
            if (existingExpire !== null && existingExpire <= nowSec) {
              throw new Error('CONFIG_EXPIRED_CANNOT_ADD_GB');
            }
            const existingUsed =
              typeof existing.used_traffic === 'number' && Number.isFinite(existing.used_traffic)
                ? Math.max(0, existing.used_traffic)
                : 0;
            const rawExpectedDataLimit = existingLimit + dataLimitBytes;
            const expectedDataLimit = Number.isSafeInteger(rawExpectedDataLimit)
              ? rawExpectedDataLimit
              : Number.MAX_SAFE_INTEGER;
            const isUnexpired = existingExpire === null || existingExpire > nowSec;
            const expectedStatus: 'active' | 'on_hold' | 'limited' =
              existing.status === 'limited' && isUnexpired && expectedDataLimit > existingUsed
                ? 'active'
                : existing.status;

            const preparedAt = new Date();
            const prepared = await db
              .update(purchaseIntents)
              .set({
                ...(hasValidRemoteUserId(renewRef.remoteUserId)
                  ? { remoteUserId: renewRef.remoteUserId }
                  : {}),
                previousDataLimit: existing.data_limit,
                previousExpire: existingExpire,
                previousStatus: existing.status,
                previousUsedTraffic: Math.min(Math.trunc(existingUsed), Number.MAX_SAFE_INTEGER),
                expectedDataLimit,
                expectedExpire: existingExpire,
                expectedStatus,
                updatedAt: preparedAt,
              })
              .where(
                sql`${purchaseIntents.id} = ${intentId} AND ${purchaseIntents.status} = 'pending'`
              )
              .returning({ id: purchaseIntents.id });
            if (prepared.length === 0) {
              throw new PurchaseIntentAlreadySettledError(await getIntentStatus());
            }

            // NEVER call resetUserTraffic for extra_gb add-ons — existing usage is strictly preserved.
            const res = await invokeRemoteMutation(() =>
              rebeccaUpdateUser(rebeccaService, renewRef, {
                data_limit: expectedDataLimit,
                ...(expectedStatus !== existing.status && expectedStatus !== 'limited'
                  ? { status: expectedStatus }
                  : {}),
              })
            );
            assertPanelPurchaseApplied(res, expectedDataLimit, existingExpire, {
              expectedStatus,
              allowNullExpire: existingExpire === null,
            });
            confirmedRemote = res;
            subUrl = res.subscription_url || Object.values(res.subscription_urls ?? {})[0];
          } else if (params.type === 'extra_days') {
            if (existing.status === 'disabled') {
              throw new Error('CONFIG_DISABLED_CANNOT_ADDON');
            }
            if (
              existing.status !== 'active' &&
              existing.status !== 'on_hold' &&
              existing.status !== 'limited' &&
              existing.status !== 'expired'
            ) {
              throw new Error(`Cannot add days in ${existing.status} state`);
            }
            const deltaSeconds = params.durationDays * 86_400;
            const nowSec = Math.floor(Date.now() / 1000);
            const existingLimit = normalizeDataLimit(existing.data_limit) ?? null;
            const existingUsed =
              typeof existing.used_traffic === 'number' && Number.isFinite(existing.used_traffic)
                ? Math.max(0, existing.used_traffic)
                : 0;

            let expectedExpire: number | null = null;
            let previousOnHoldDuration: number | null = null;
            let expectedOnHoldDuration: number | undefined;
            let expectedStatus: 'active' | 'on_hold' | 'limited';

            if (existing.status === 'on_hold') {
              const prevOnHold =
                typeof existing.on_hold_expire_duration === 'number' &&
                Number.isSafeInteger(existing.on_hold_expire_duration) &&
                existing.on_hold_expire_duration > 0
                  ? existing.on_hold_expire_duration
                  : null;
              if (prevOnHold === null) {
                throw new Error('CONFIG_NEVER_EXPIRES_CANNOT_ADD_DAYS');
              }
              const nextOnHold = prevOnHold + deltaSeconds;
              if (!Number.isSafeInteger(nextOnHold) || nextOnHold > Number.MAX_SAFE_INTEGER) {
                throw new Error('INVALID_DURATION_DAYS');
              }
              previousOnHoldDuration = prevOnHold;
              expectedOnHoldDuration = nextOnHold;
              expectedExpire = null;
              expectedStatus = 'on_hold';
            } else {
              if (
                existing.expire === null ||
                existing.expire === undefined ||
                existing.expire <= 0
              ) {
                throw new Error('CONFIG_NEVER_EXPIRES_CANNOT_ADD_DAYS');
              }
              const baseExpire = existing.expire > nowSec ? existing.expire : nowSec;
              expectedExpire = baseExpire + deltaSeconds;
              const trafficExhausted =
                existingLimit !== null && existingLimit > 0 && existingUsed >= existingLimit;
              expectedStatus =
                existing.status === 'expired'
                  ? trafficExhausted
                    ? 'limited'
                    : 'active'
                  : existing.status;
            }

            const preparedAt = new Date();
            const prepared = await db
              .update(purchaseIntents)
              .set({
                ...(hasValidRemoteUserId(renewRef.remoteUserId)
                  ? { remoteUserId: renewRef.remoteUserId }
                  : {}),
                previousDataLimit: existing.data_limit,
                previousExpire: existing.expire,
                previousOnHoldExpireDuration: previousOnHoldDuration,
                previousStatus: existing.status,
                previousUsedTraffic: Math.min(Math.trunc(existingUsed), Number.MAX_SAFE_INTEGER),
                expectedDataLimit: existing.data_limit ?? null,
                expectedExpire,
                expectedOnHoldExpireDuration: expectedOnHoldDuration ?? null,
                expectedStatus,
                updatedAt: preparedAt,
              })
              .where(
                sql`${purchaseIntents.id} = ${intentId} AND ${purchaseIntents.status} = 'pending'`
              )
              .returning({ id: purchaseIntents.id });
            if (prepared.length === 0) {
              throw new PurchaseIntentAlreadySettledError(await getIntentStatus());
            }

            // NEVER call resetUserTraffic for extra_days add-ons — existing usage is strictly preserved.
            const res = await invokeRemoteMutation(() =>
              rebeccaUpdateUser(
                rebeccaService,
                renewRef,
                existing.status === 'on_hold'
                  ? { on_hold_expire_duration: expectedOnHoldDuration }
                  : {
                      expire: expectedExpire,
                      ...(expectedStatus !== existing.status && expectedStatus !== 'limited'
                        ? { status: expectedStatus }
                        : {}),
                    }
              )
            );
            assertPanelPurchaseApplied(res, existing.data_limit ?? null, expectedExpire, {
              expectedStatus,
              ...(expectedOnHoldDuration !== undefined ? { expectedOnHoldDuration } : {}),
            });
            confirmedRemote = res;
            subUrl = res.subscription_url || Object.values(res.subscription_urls ?? {})[0];
          } else {
            if (existing.status === 'disabled') {
              throw new Error('CONFIG_DISABLED_CANNOT_RENEW');
            }
            if (
              existing.status !== 'active' &&
              existing.status !== 'on_hold' &&
              existing.status !== 'limited' &&
              existing.status !== 'expired'
            ) {
              throw new Error(`Cannot renew configuration in ${existing.status} state`);
            }

            if (params.autoRenewGuard) {
              const guardNowMs = Date.now();
              const cooldownSince = new Date(
                guardNowMs - Math.max(0, params.autoRenewGuard.minCooldownMs)
              );
              const [concurrentRenewal] = await db
                .select({ id: purchaseIntents.id })
                .from(purchaseIntents)
                .where(
                  and(
                    eq(purchaseIntents.panelId, panelId),
                    eq(purchaseIntents.configUsername, params.configUsername),
                    eq(purchaseIntents.type, 'renew_config'),
                    ne(purchaseIntents.id, intentId),
                    or(
                      inArray(purchaseIntents.status, [
                        'pending',
                        'reconciliation_required',
                        'needs_manual_review',
                      ]),
                      and(
                        eq(purchaseIntents.status, 'completed'),
                        gte(purchaseIntents.createdAt, cooldownSince)
                      )
                    )
                  )
                )
                .limit(1);
              if (concurrentRenewal) {
                throw new AutoRenewalAlreadySatisfiedError();
              }

              if (params.autoRenewGuard.requireExpiredOrExhausted) {
                const guardNowSec = Math.floor(guardNowMs / 1000);
                const liveLimit = normalizeDataLimit(existing.data_limit) ?? null;
                const liveUsed =
                  typeof existing.used_traffic === 'number' &&
                  Number.isFinite(existing.used_traffic)
                    ? existing.used_traffic
                    : 0;
                const isLiveExpired =
                  existing.status === 'expired' ||
                  (typeof existing.expire === 'number' &&
                    existing.expire > 0 &&
                    existing.expire <= guardNowSec);
                const isLiveLimited =
                  existing.status === 'limited' ||
                  (liveLimit !== null && liveLimit > 0 && liveUsed >= liveLimit);
                if (!isLiveExpired && !isLiveLimited) {
                  throw new AutoRenewalAlreadySatisfiedError();
                }
              }
            }

            renewalBefore = {
              dataLimit: existing.data_limit,
              expire: existing.expire,
              status: existing.status,
            };
            const nowSec = Math.floor(Date.now() / 1000);
            const durationSeconds = effectiveDurationSeconds;
            const rolloverEnabled = this.resolveRolloverQuota(params);

            // Native Rebecca `next_plans` queue renewal: appends next cycle without
            // resetting active traffic or disturbing the currently running subscription.
            if (params.useNextPlan) {
              if (existing.status !== 'active' && existing.status !== 'on_hold') {
                throw new Error('NEXT_PLAN_REQUIRES_ACTIVE_CONFIG');
              }
              const existingNextPlans = Array.isArray(existing.next_plans)
                ? existing.next_plans
                : [];
              const previousNextPlansCount = existingNextPlans.length;
              const expectedNextPlansCount = previousNextPlansCount + 1;
              const mappedExisting: RebeccaNextPlanInput[] = existingNextPlans.map((np) => ({
                ...(np.data_limit !== undefined ? { data_limit: np.data_limit } : {}),
                ...(np.expire !== undefined ? { expire: np.expire } : {}),
                ...(np.on_hold_expire_duration !== undefined
                  ? { on_hold_expire_duration: np.on_hold_expire_duration }
                  : {}),
                ...(np.duration !== undefined ? { duration: np.duration } : {}),
                ...(np.add_remaining_traffic !== undefined
                  ? { add_remaining_traffic: np.add_remaining_traffic }
                  : {}),
                ...(np.add_remaining_time !== undefined
                  ? { add_remaining_time: np.add_remaining_time }
                  : {}),
              }));
              const newNextPlan: RebeccaNextPlanInput = {
                data_limit: dataLimitBytes,
                duration: durationSeconds,
                add_remaining_traffic: rolloverEnabled,
                add_remaining_time: rolloverEnabled,
              };

              const previousUsedTraffic =
                typeof existing.used_traffic === 'number' &&
                Number.isFinite(existing.used_traffic) &&
                existing.used_traffic >= 0
                  ? Math.min(Math.trunc(existing.used_traffic), Number.MAX_SAFE_INTEGER)
                  : null;
              const preparedAt = new Date();
              const prepared = await db
                .update(purchaseIntents)
                .set({
                  ...(hasValidRemoteUserId(renewRef.remoteUserId)
                    ? { remoteUserId: renewRef.remoteUserId }
                    : {}),
                  previousDataLimit: renewalBefore.dataLimit,
                  previousExpire: renewalBefore.expire,
                  previousStatus: renewalBefore.status,
                  previousUsedTraffic,
                  expectedDataLimit: renewalBefore.dataLimit,
                  expectedExpire: renewalBefore.expire,
                  expectedStatus: existing.status,
                  useNextPlan: true,
                  previousNextPlansCount,
                  expectedNextPlansCount,
                  updatedAt: preparedAt,
                })
                .where(
                  sql`${purchaseIntents.id} = ${intentId} AND ${purchaseIntents.status} = 'pending'`
                )
                .returning({ id: purchaseIntents.id });
              if (prepared.length === 0) {
                throw new PurchaseIntentAlreadySettledError(await getIntentStatus());
              }

              const res = await invokeRemoteMutation(() =>
                rebeccaUpdateUser(rebeccaService, renewRef, {
                  next_plans: [...mappedExisting, newNextPlan],
                })
              );
              const actualNextPlansCount = Array.isArray(res.next_plans)
                ? res.next_plans.length
                : 0;
              if (actualNextPlansCount < expectedNextPlansCount) {
                throw new PanelPurchaseVerificationError();
              }
              confirmedRemote = res;
              subUrl = res.subscription_url || Object.values(res.subscription_urls ?? {})[0];
            } else {
              let remainingTrafficBytes = 0;
              let remainingSeconds = 0;

              if (rolloverEnabled) {
                const existingLimit = normalizeDataLimit(existing.data_limit) ?? null;
                const existingUsed =
                  typeof existing.used_traffic === 'number' &&
                  Number.isFinite(existing.used_traffic)
                    ? Math.max(0, existing.used_traffic)
                    : 0;
                if (existingLimit !== null && existingLimit > 0) {
                  remainingTrafficBytes = Math.max(0, existingLimit - existingUsed);
                }

                if (existing.status === 'on_hold') {
                  const prevOnHold = existing.on_hold_expire_duration;
                  if (
                    typeof prevOnHold === 'number' &&
                    Number.isSafeInteger(prevOnHold) &&
                    prevOnHold > 0
                  ) {
                    remainingSeconds = prevOnHold;
                  }
                } else if (existing.expire !== null && existing.expire !== undefined) {
                  remainingSeconds = Math.max(0, existing.expire - nowSec);
                }
              }

              const rawExpectedDataLimit = dataLimitBytes + remainingTrafficBytes;
              const expectedDataLimit = Number.isSafeInteger(rawExpectedDataLimit)
                ? rawExpectedDataLimit
                : Number.MAX_SAFE_INTEGER;
              const expectedExpire = nowSec + durationSeconds + remainingSeconds;
              const previousUsedTraffic =
                typeof existing.used_traffic === 'number' &&
                Number.isFinite(existing.used_traffic) &&
                existing.used_traffic >= 0
                  ? Math.min(Math.trunc(existing.used_traffic), Number.MAX_SAFE_INTEGER)
                  : null;
              const resetDispatchedAt = new Date();

              const prepared = await db
                .update(purchaseIntents)
                .set({
                  ...(hasValidRemoteUserId(renewRef.remoteUserId)
                    ? { remoteUserId: renewRef.remoteUserId }
                    : {}),
                  previousDataLimit: renewalBefore.dataLimit,
                  previousExpire: renewalBefore.expire,
                  previousStatus: renewalBefore.status,
                  previousUsedTraffic,
                  resetDispatchedAt,
                  expectedDataLimit,
                  expectedExpire,
                  expectedStatus: 'active',
                  updatedAt: resetDispatchedAt,
                })
                .where(
                  sql`${purchaseIntents.id} = ${intentId} AND ${purchaseIntents.status} = 'pending'`
                )
                .returning({ id: purchaseIntents.id });
              if (prepared.length === 0) {
                throw new PurchaseIntentAlreadySettledError(await getIntentStatus());
              }

              await invokeRemoteMutation(() => rebeccaResetUserTraffic(rebeccaService, renewRef));
              renewalTrafficReset = true;
              const res = await invokeRemoteMutation(() =>
                rebeccaUpdateUser(rebeccaService, renewRef, {
                  expire: expectedExpire,
                  status: 'active',
                  data_limit: expectedDataLimit,
                  ...packageRebeccaOverrides,
                })
              );
              assertPanelPurchaseApplied(res, expectedDataLimit, expectedExpire);
              confirmedRemote = res;
              subUrl = res.subscription_url || Object.values(res.subscription_urls ?? {})[0];
            }
          }
        }
      } catch (err: unknown) {
        if (err instanceof PurchaseIntentAlreadySettledError) {
          if (err.status === 'completed') {
            await completeBonuses();
            return {
              success: true,
              intentId,
              configUsername: params.configUsername,
              subUrl,
              ...(confirmedRemote
                ? {
                    newExpire: confirmedRemote.expire ?? null,
                    newDataLimit: normalizeDataLimit(confirmedRemote.data_limit) ?? null,
                  }
                : {}),
            };
          }
          throw new Error('Transaction is no longer active.', { cause: err });
        }

        if (err instanceof AutoRenewalAlreadySatisfiedError) {
          await releaseReservation('Auto-renewal already satisfied by another renewal');
          throw err;
        }

        logger.error(
          {
            err,
            intentId,
            telegramId: params.telegramId,
            purchaseType: params.type,
            panelId,
            serviceId,
            checkoutId: params.checkoutId,
            configUsername: params.configUsername,
          },
          'Rebecca API call failed in purchase saga'
        );
        const errMsg = errorMessage(err);
        if (renewalTrafficReset) {
          await keepPendingForReconciliation(PARTIAL_RENEWAL_REVIEW_MESSAGE);
          throw new PurchaseOutcomePendingError(intentId, { cause: err });
        }
        if (remoteMutationAttempted && isRemoteOutcomeIndeterminate(err)) {
          const reason =
            err instanceof RebeccaApiError && err.status === 409
              ? 'Remote 409 conflict; awaiting ownership verification'
              : 'Remote outcome unknown; awaiting reconciliation';
          await keepPendingForReconciliation(reason);
          throw new PurchaseOutcomePendingError(intentId, { cause: err });
        }

        await releaseReservation(errMsg);
        if (err instanceof RebeccaOriginDownError || err instanceof ConfigLeaseLostError) throw err;
        throw new Error(`VPN Panel operation failed: ${errMsg}`, { cause: err });
      }

      if (!confirmedRemote) throw new Error('PANEL_PURCHASE_RESULT_MISSING');
      const confirmedRemoteUserId = hasValidRemoteUserId(confirmedRemote.id)
        ? confirmedRemote.id
        : null;
      const observedAt = new Date();

      // Step 3: atomically claim the pending intent, debit the reservation, write
      // one audit row, and bind a new config. Claiming the intent first prevents a
      // late saga response from compensating a result the reconciler already won.
      try {
        const committed = await db.transaction(async (tx) => {
          const transitioned = await tx
            .update(purchaseIntents)
            .set({
              status: 'completed',
              ...(confirmedRemoteUserId !== null ? { remoteUserId: confirmedRemoteUserId } : {}),
              errorMessage: null,
              leaseExpiresAt: null,
              completedAt: new Date(),
              updatedAt: new Date(),
            })
            .where(
              sql`${purchaseIntents.id} = ${intentId} AND ${purchaseIntents.status} = 'pending'`
            )
            .returning({ id: purchaseIntents.id });
          if (transitioned.length === 0) return false;

          const updatedUsers = await tx
            .update(users)
            .set({
              balance: sql`${users.balance} - ${final.amount}`,
              reservedBalance: sql`${users.reservedBalance} - ${final.amount}`,
              totalSpend: sql`${users.totalSpend} + ${final.amount}`,
              updatedAt: new Date(),
            })
            .where(
              sql`${users.telegramId} = ${params.telegramId}
              AND ${users.reservedBalance} >= ${final.amount}
              AND ${users.balance} + ${effectiveCreditLimit} >= ${final.amount}`
            )
            .returning();
          if (updatedUsers.length === 0) throw new Error('RESERVATION_INVARIANT_VIOLATION');

          const newBalance = updatedUsers[0]!.balance;
          const txId = `tx_${Date.now()}_${crypto.randomBytes(3).toString('hex')}`;
          const txDescription =
            params.type === 'extra_gb'
              ? `Add-on extra_gb: ${params.configUsername} (+${final.gbAmount}GB)${params.promoCode ? `; promo ${params.promoCode}` : ''}`
              : params.type === 'extra_days'
                ? `Add-on extra_days: ${params.configUsername} (+${params.durationDays}d)${params.promoCode ? `; promo ${params.promoCode}` : ''}`
                : `Purchase ${params.type}: ${params.configUsername} (${final.gbAmount}GB / ${params.durationHours ? `${params.durationHours}h` : `${params.durationDays}d`})${params.promoCode ? `; promo ${params.promoCode}` : ''}`;
          await tx.insert(walletTransactions).values({
            id: txId,
            telegramId: params.telegramId,
            amount: -final.amount,
            balanceAfter: newBalance,
            type: 'purchase',
            referenceId: intentId,
            description: txDescription,
          });

          if (params.type === 'new_config') {
            const ucId = `uc_${Date.now()}_${crypto.randomBytes(2).toString('hex')}`;
            const bindingInsert = tx
              .insert(userConfigs)
              .values({
                id: ucId,
                telegramId: params.telegramId,
                panelId,
                serviceId,
                configUsername: params.configUsername,
                ...(confirmedRemoteUserId !== null ? { remoteUserId: confirmedRemoteUserId } : {}),
                subUrl,
                isClaimed: true,
                claimedAt: new Date(),
                remoteCreatedAt: remoteFingerprint(confirmedRemote),
                ...observedConfigLifecycle(confirmedRemote, observedAt),
              })
              .onConflictDoNothing();
            if (!this.verifyBindingConflict) {
              await bindingInsert;
            } else {
              const [bound] = await bindingInsert.returning({ id: userConfigs.id });
              if (bound) {
                // The binding was created by this transaction.
              } else {
                const [existingBinding] = await tx
                  .select({ telegramId: userConfigs.telegramId })
                  .from(userConfigs)
                  .where(
                    and(
                      eq(userConfigs.panelId, panelId),
                      eq(userConfigs.configUsername, params.configUsername)
                    )
                  )
                  .limit(1);
                if (!existingBinding || existingBinding.telegramId !== params.telegramId) {
                  throw new Error('CONFIG_BINDING_CONFLICT');
                }
                await tx
                  .update(userConfigs)
                  .set({
                    ...(subUrl ? { subUrl } : {}),
                    ...(confirmedRemoteUserId !== null
                      ? { remoteUserId: confirmedRemoteUserId }
                      : {}),
                    serviceId,
                    ...observedConfigLifecycle(confirmedRemote, observedAt),
                  })
                  .where(
                    and(
                      eq(userConfigs.panelId, panelId),
                      eq(userConfigs.configUsername, params.configUsername),
                      eq(userConfigs.telegramId, params.telegramId)
                    )
                  );
              }
            }
          } else {
            // A paid renewal converts a trial config permanently. The cleanup
            // worker must never delete that username after its later paid expiry.
            await tx
              .update(trialClaims)
              .set({ status: 'converted', updatedAt: new Date() })
              .where(
                and(
                  eq(trialClaims.panelId, panelId),
                  eq(trialClaims.configUsername, params.configUsername),
                  eq(trialClaims.status, 'completed')
                )
              );
            const [updated] = await tx
              .update(userConfigs)
              .set({
                ...(subUrl ? { subUrl } : {}),
                ...(confirmedRemoteUserId !== null && !localConfig?.remoteUserId
                  ? { remoteUserId: confirmedRemoteUserId }
                  : {}),
                serviceId,
                ...observedConfigLifecycle(confirmedRemote, observedAt),
              })
              .where(
                and(
                  eq(userConfigs.panelId, panelId),
                  eq(userConfigs.configUsername, params.configUsername),
                  eq(
                    userConfigs.telegramId,
                    localConfig ? localConfig.telegramId : params.telegramId
                  )
                )
              )
              .returning({ id: userConfigs.id });
            if (!updated) {
              throw new Error('CONFIG_OWNERSHIP_LOST');
            }
          }

          const affectedUserIds = new Set(
            [params.telegramId, localConfig?.telegramId].filter(Boolean) as number[]
          );
          for (const uid of affectedUserIds) {
            await tx
              .update(users)
              .set({
                activeSubscriptionCount: activeConfigCountSql(uid),
                updatedAt: observedAt,
              })
              .where(eq(users.telegramId, uid));
          }

          await this.promoService.finalizeReservedPurchasePromo(tx, intentId);
          if (this.inventoryService && params.type !== 'extra_gb' && params.type !== 'extra_days') {
            await this.inventoryService.commitInTransaction(tx, intentId);
          }
          return true;
        });

        if (!committed) {
          throw new PurchaseIntentAlreadySettledError(await getIntentStatus());
        }
      } catch (err: unknown) {
        if (err instanceof PurchaseIntentAlreadySettledError) {
          if (err.status === 'completed') {
            await completeBonuses();
            return {
              success: true,
              intentId,
              configUsername: params.configUsername,
              subUrl,
              ...(confirmedRemote
                ? {
                    newExpire: confirmedRemote.expire ?? null,
                    newDataLimit: normalizeDataLimit(confirmedRemote.data_limit) ?? null,
                  }
                : {}),
            };
          }
          throw new Error('Transaction is no longer active.', { cause: err });
        }

        logger.error(
          { err, intentId },
          'DB transaction failed after Rebecca API success; attempting confirmed compensation'
        );

        let compensationConfirmed = false;
        try {
          if (params.type === 'new_config') {
            lease.assertLeaseHeld();
            await rebeccaDeleteUser(rebeccaService, {
              username: params.configUsername,
              remoteUserId: confirmedRemoteUserId,
            });
            compensationConfirmed = true;
          } else {
            // Consumed traffic cannot be restored after resetUserTraffic; do not claim full compensation
            compensationConfirmed = false;
          }
        } catch (compensationError) {
          logger.error(
            { err: compensationError, intentId },
            'Compensation outcome is unknown; reconciliation must settle the intent'
          );
        }

        if (compensationConfirmed) {
          try {
            await releaseReservation(
              `Local commit failed after confirmed compensation: ${errorMessage(err)}`
            );
          } catch (releaseError) {
            logger.error(
              { err: releaseError, intentId },
              'Compensation succeeded but reservation release failed; deferring to reconciliation'
            );
            await keepPendingForReconciliation(
              'Compensation confirmed; reservation release is pending'
            );
            throw new PurchaseOutcomePendingError(intentId, { cause: releaseError });
          }
          throw new Error('Transaction failed; wallet was not charged.', { cause: err });
        }

        await keepPendingForReconciliation(
          params.type === 'renew_config'
            ? 'Remote renewal applied (traffic reset) but local commit failed; reconciliation required'
            : params.type === 'extra_gb' || params.type === 'extra_days'
              ? 'Remote add-on applied but local commit failed; reconciliation required'
              : 'Local commit failed after remote success; awaiting reconciliation'
        );
        throw new PurchaseOutcomePendingError(intentId, { cause: err });
      }

      await completeBonuses();
      return {
        success: true,
        intentId,
        configUsername: params.configUsername,
        subUrl,
        newExpire: confirmedRemote.expire ?? null,
        newDataLimit: normalizeDataLimit(confirmedRemote.data_limit) ?? null,
        ...(params.useNextPlan
          ? {
              queuedAsNextPlan: true,
              nextPlansCount: Array.isArray(confirmedRemote.next_plans)
                ? confirmedRemote.next_plans.length
                : 0,
            }
          : {}),
      };
    };

    try {
      return await withConfigLock(panelId, params.configUsername, executeMutationAndCommit);
    } catch (err: unknown) {
      if (!enteredMutationCallback || err instanceof ConfigMutationBusyError) {
        await releaseReservation(errorMessage(err)).catch((releaseErr) => {
          logger.warn(
            { err: releaseErr, intentId },
            'Failed to release purchase reservation after config lock failure'
          );
        });
      }
      throw err;
    }
  }
}
