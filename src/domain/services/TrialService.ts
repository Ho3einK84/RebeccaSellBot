import { and, desc, eq, or, sql } from 'drizzle-orm';
import crypto from 'crypto';
import { getDb, type DbTransaction } from '../../infra/db.js';
import {
  inventoryReservations,
  trialClaims,
  userConfigs,
  users,
  walletTransactions,
} from '../../infra/schema.js';
import {
  ConfigLeaseLostError,
  ConfigMutationBusyError,
  withConfigLock,
  type ConfigLockLease,
} from './ConfigLock.js';
import {
  hasValidRemoteUserId,
  RebeccaApiError,
  RebeccaOriginDownError,
  rebeccaDeleteUser,
  rebeccaGetUser,
  rebeccaResolveAmbiguousUsername,
  type RebeccaService,
  type RebeccaUserDetail,
} from './RebeccaService.js';
import type { RebeccaPanelRegistry } from './RebeccaPanelRegistry.js';
import type { TranslationService } from './TranslationService.js';
import { logger } from '../../infra/logger.js';
import { trackFunnelEvent } from './FunnelTelemetry.js';
import { activeConfigCountSql, observedConfigLifecycle } from './ConfigLifecycle.js';
import {
  remoteFingerprint,
  remoteMatchesOwnershipMarker,
  trialOwnershipMarker,
} from './RebeccaOwnership.js';
import {
  normalizeRebeccaPanelAccess,
  type NormalizedRebeccaPanelAccess,
} from './RebeccaPanelAccess.js';
import {
  InventoryUnavailableError,
  TRIAL_INVENTORY_ID,
  trialInventoryReferenceId,
  type InventoryService,
  type InventoryUnavailableReason,
} from './InventoryService.js';

export const MIN_TRIAL_GB = 0.001;
export const MAX_TRIAL_GB = 10_000;
const BYTES_PER_GB = 1024 * 1024 * 1024;
const MAX_TRIAL_DAYS = 3_650;
const PENDING_TRIAL_RECOVERY_DELAY_MS = 5 * 60 * 1000;

export interface TrialClaimResult {
  success: boolean;
  messageKey: string;
  subUrl?: string;
  unavailableReason?: InventoryUnavailableReason;
}

type TrialReservation =
  | { state: 'reserved'; balance: number; claim: PendingTrialClaim }
  | { state: 'already_used' }
  | { state: 'user_not_found' }
  | { state: 'user_banned' }
  | { state: 'username_collision' }
  | { state: 'unavailable'; reason: InventoryUnavailableReason }
  | { state: 'pending'; claim: PendingTrialClaim };

interface PendingTrialClaim {
  telegramId: number;
  panelId: string;
  serviceId: number;
  configUsername: string;
  remoteUserId?: number | null;
  gbAmount: number;
  durationDays: number;
  status: string;
  subUrl: string | null;
  inventoryReferenceId?: string;
  createdAt?: Date;
  updatedAt?: Date;
}

type RemoteTrialState =
  { state: 'exists'; remote: RebeccaUserDetail } | { state: 'absent' } | { state: 'unknown' };

/**
 * Free trials use a small, recoverable saga rather than a read-then-create
 * sequence. A trial_claims row is reserved before calling Rebecca, so a second
 * tap cannot create an orphaned second account. The external result is then
 * bound to user_configs, has_used_trial and a zero-value audit entry in one
 * database transaction.
 */
export class TrialService {
  private readonly invalidationHooks: Array<(telegramId: number) => void> = [];

  constructor(
    panels: RebeccaPanelRegistry | RebeccaService,
    private readonly translationService: TranslationService,
    private readonly inventoryService?: Pick<
      InventoryService,
      'reserveInTransaction' | 'commitInTransaction' | 'releaseInTransaction'
    >
  ) {
    this.panels = normalizeRebeccaPanelAccess(panels);
  }

  private readonly panels: NormalizedRebeccaPanelAccess;

  /** Register a callback invoked post-commit whenever a trial claim mutates user state. */
  registerInvalidationHook(hook: (telegramId: number) => void): void {
    this.invalidationHooks.push(hook);
  }

  private notifyInvalidation(telegramId: number): void {
    for (const hook of this.invalidationHooks) {
      try {
        hook(telegramId);
      } catch {
        // Non-fatal cache invalidation hook error
      }
    }
  }

  async claimTrial(
    telegramId: number,
    configName: string,
    panelId?: string,
    serviceId?: number
  ): Promise<TrialClaimResult> {
    const baseConfiguration = this.getTrialConfiguration();
    if (!baseConfiguration.enabled) {
      return {
        success: false,
        messageKey:
          baseConfiguration.reason === 'disabled' ? 'trial_disabled' : 'trial_creation_failed',
      };
    }
    let target;
    try {
      target = await this.panels.resolveTarget(panelId, serviceId);
    } catch {
      return { success: false, messageKey: 'trial_creation_failed' };
    }
    const configured = {
      ...baseConfiguration,
      panelId: target.panelId,
      serviceId: target.serviceId,
    };
    const trimmedConfigName = configName.trim();
    if (!isConfigName(trimmedConfigName)) {
      return { success: false, messageKey: 'trial_creation_failed' };
    }

    // At most one retry is necessary when an old pending row is confirmed
    // absent from Rebecca and is reopened for this fresh config name.
    for (let attempt = 0; attempt < 2; attempt += 1) {
      const reservation = await this.reserveClaim(telegramId, trimmedConfigName, configured);
      switch (reservation.state) {
        case 'user_not_found':
          return { success: false, messageKey: 'user_not_found' };
        case 'user_banned':
          return { success: false, messageKey: 'user_banned' };
        case 'already_used':
          return { success: false, messageKey: 'trial_already_used' };
        case 'username_collision':
          return { success: false, messageKey: 'trial_creation_failed' };
        case 'unavailable':
          return {
            success: false,
            messageKey: trialUnavailableMessageKey(reservation.reason),
            unavailableReason: reservation.reason,
          };
        case 'reserved': {
          const res = await this.createAndFinalizeTrial(reservation);
          if (res.success) trackFunnelEvent('trial_claim');
          return res;
        }
        case 'pending': {
          const recovery = await this.recoverClaim(reservation.claim, false);
          if (recovery.result.success || !recovery.confirmedAbsent || attempt === 1) {
            if (recovery.result.success) trackFunnelEvent('trial_claim');
            return recovery.result;
          }
          // A confirmed-absent older pending claim was changed to failed; loop
          // once to reserve this request's newly generated config name.
          break;
        }
      }
    }

    return { success: false, messageKey: 'trial_creation_failed' };
  }

  /**
   * Recover all retained pending claims. A job may call this method safely;
   * unknown remote outcomes stay pending rather than being released and
   * risking a duplicate free account.
   */
  async reconcilePendingClaims(limit = 100): Promise<void> {
    const safeLimit = Number.isSafeInteger(limit) ? Math.min(Math.max(limit, 1), 500) : 100;
    const claims = await getDb()
      .select({
        telegramId: trialClaims.telegramId,
        panelId: trialClaims.panelId,
        serviceId: trialClaims.serviceId,
        configUsername: trialClaims.configUsername,
        remoteUserId: trialClaims.remoteUserId,
        gbAmount: trialClaims.gbAmount,
        durationDays: trialClaims.durationDays,
        status: trialClaims.status,
        subUrl: trialClaims.subUrl,
        createdAt: trialClaims.createdAt,
        updatedAt: trialClaims.updatedAt,
      })
      .from(trialClaims)
      .where(
        // `compensating` is included so a process crash between claiming
        // compensation ownership and the remote DELETE remains recoverable.
        or(eq(trialClaims.status, 'pending'), eq(trialClaims.status, 'compensating'))
      )
      .limit(safeLimit);

    for (const claim of claims) {
      const result = await this.recoverClaim(claim, true);
      if (!result.result.success && !result.confirmedAbsent) {
        logger.warn(
          { telegramId: claim.telegramId, configUsername: claim.configUsername },
          'Trial claim remains pending because the remote outcome is unknown'
        );
      }
    }
  }

  private getTrialConfiguration():
    | { enabled: false; reason: 'disabled' | 'invalid' }
    | { enabled: true; gbAmount: number; durationDays: number } {
    if (!this.translationService.getSettingBool('trial_enabled', true)) {
      return { enabled: false, reason: 'disabled' };
    }

    const gbAmount = positiveDecimal(
      this.translationService.getSettingNum('trial_gb', 1),
      MIN_TRIAL_GB,
      MAX_TRIAL_GB
    );
    const durationDays = positiveInteger(
      this.translationService.getSettingNum('trial_days', 3),
      MAX_TRIAL_DAYS
    );
    if (!gbAmount || !durationDays) {
      logger.error({ gbAmount, durationDays }, 'Invalid trial configuration');
      return { enabled: false, reason: 'invalid' };
    }
    return { enabled: true, gbAmount, durationDays };
  }

  private async reserveClaim(
    telegramId: number,
    configUsername: string,
    config: Extract<ReturnType<TrialService['getTrialConfiguration']>, { enabled: true }> & {
      panelId: string;
      serviceId: number;
    }
  ): Promise<TrialReservation> {
    const db = getDb();
    const attemptId = crypto.randomBytes(4).toString('hex');
    const inventoryReferenceId = trialInventoryReferenceId(telegramId, configUsername, attemptId);

    try {
      return await db.transaction(async (tx) => {
        const [user] = await tx
          .select({
            balance: users.balance,
            hasUsedTrial: users.hasUsedTrial,
            isBanned: users.isBanned,
          })
          .from(users)
          .where(eq(users.telegramId, telegramId))
          .limit(1);
        if (!user) return { state: 'user_not_found' as const };
        if (user.isBanned) return { state: 'user_banned' as const };
        if (user.hasUsedTrial) return { state: 'already_used' as const };

        const [inserted] = await tx
          .insert(trialClaims)
          .values({
            telegramId,
            panelId: config.panelId,
            serviceId: config.serviceId,
            configUsername,
            gbAmount: config.gbAmount,
            durationDays: config.durationDays,
            status: 'pending',
          })
          .onConflictDoNothing()
          .returning();
        if (inserted) {
          if (this.inventoryService) {
            await this.inventoryService.reserveInTransaction(tx, {
              kind: 'trial',
              referenceId: inventoryReferenceId,
              telegramId,
              operationType: 'trial',
              panelId: config.panelId,
              serviceId: config.serviceId,
              packageId: TRIAL_INVENTORY_ID,
            });
          }
          return {
            state: 'reserved' as const,
            balance: user.balance,
            claim: toPendingClaim(inserted, inventoryReferenceId),
          };
        }

        // A known failed create can be retried. The status predicate makes this
        // re-open operation race-safe: exactly one contender can turn it pending.
        const [reopened] = await tx
          .update(trialClaims)
          .set({
            configUsername,
            panelId: config.panelId,
            serviceId: config.serviceId,
            remoteUserId: null,
            gbAmount: config.gbAmount,
            durationDays: config.durationDays,
            status: 'pending',
            subUrl: null,
            updatedAt: new Date(),
          })
          .where(and(eq(trialClaims.telegramId, telegramId), eq(trialClaims.status, 'failed')))
          .returning();
        if (reopened) {
          if (this.inventoryService) {
            await this.inventoryService.reserveInTransaction(tx, {
              kind: 'trial',
              referenceId: inventoryReferenceId,
              telegramId,
              operationType: 'trial',
              panelId: config.panelId,
              serviceId: config.serviceId,
              packageId: TRIAL_INVENTORY_ID,
            });
          }
          return {
            state: 'reserved' as const,
            balance: user.balance,
            claim: toPendingClaim(reopened, inventoryReferenceId),
          };
        }

        const [existing] = await tx
          .select()
          .from(trialClaims)
          .where(eq(trialClaims.telegramId, telegramId))
          .limit(1);
        if (!existing) {
          // INSERT conflicted on `(panelId, configUsername)` belonging to another user,
          // not on this user's `telegramId` primary key.
          return { state: 'username_collision' as const };
        }
        if (existing.status === 'completed' || existing.status === 'converted') {
          return { state: 'already_used' as const };
        }
        return { state: 'pending' as const, claim: toPendingClaim(existing) };
      });
    } catch (err) {
      if (err instanceof InventoryUnavailableError) {
        return { state: 'unavailable', reason: err.reason };
      }
      if (isUniqueViolation(err)) {
        return { state: 'username_collision' };
      }
      throw err;
    }
  }

  private async createAndFinalizeTrial(
    reservation: Extract<TrialReservation, { state: 'reserved' }>
  ): Promise<TrialClaimResult> {
    const { claim } = reservation;
    const dataLimitBytes = Math.round(claim.gbAmount * BYTES_PER_GB);
    const expireTimestamp = Math.floor(Date.now() / 1000) + claim.durationDays * 86_400;
    let createDispatched = false;

    try {
      return await withConfigLock(claim.panelId, claim.configUsername, async (lease) => {
        try {
          lease.assertLeaseHeld();
          createDispatched = true;
          const remote = await this.panels.getService(claim.panelId).createUser({
            username: claim.configUsername,
            service_id: claim.serviceId,
            data_limit: dataLimitBytes,
            expire: expireTimestamp,
            status: 'active',
            note: trialOwnershipMarker(claim.telegramId, claim.configUsername),
          });
          if (!this.remoteBelongsToClaim(claim, remote)) {
            await this.markClaimForReview(claim);
            return { success: false, messageKey: 'trial_creation_failed' };
          }
          lease.assertLeaseHeld();
          return await this.finalizeCreatedTrial(claim, remote, true, lease);
        } catch (err) {
          if (err instanceof ConfigLeaseLostError) {
            throw err;
          }
          logger.error(
            { err, telegramId: claim.telegramId, configUsername: claim.configUsername },
            'Rebecca trial create did not return a confirmed result'
          );

          // Pre-dispatch failures (circuit open, auth failure, ECONNREFUSED) never reached
          // the panel, so mark the claim failed immediately without a 5-minute user lockout.
          if (err instanceof RebeccaOriginDownError && !err.requestDispatched) {
            await this.markClaimFailed(claim);
            return { success: false, messageKey: 'trial_creation_failed' };
          }

          // A timeout / interrupted response may still have created the account.
          // Probe before releasing the reservation; only a confirmed 404 is safe
          // to retry.
          if (isConfirmedCreateFailure(err)) {
            lease.assertLeaseHeld();
            const remoteState = await this.inspectRemoteTrial(claim);
            if (remoteState.state === 'exists') {
              if (!this.remoteBelongsToClaim(claim, remoteState.remote)) {
                await this.markClaimForReview(claim);
                return { success: false, messageKey: 'trial_creation_failed' };
              }
              lease.assertLeaseHeld();
              return this.finalizeCreatedTrial(claim, remoteState.remote, true, lease);
            }
            if (remoteState.state === 'absent') {
              await this.markClaimFailed(claim);
            }
          }
          return { success: false, messageKey: 'trial_creation_failed' };
        }
      });
    } catch (err) {
      if (err instanceof ConfigMutationBusyError) {
        await this.markClaimFailed(claim).catch(() => undefined);
        logger.debug(
          { telegramId: claim.telegramId, configUsername: claim.configUsername },
          'Trial creation aborted: config mutation lock busy'
        );
        return { success: false, messageKey: 'trial_creation_failed' };
      }
      if (err instanceof ConfigLeaseLostError) {
        if (!createDispatched) {
          await this.markClaimFailed(claim).catch(() => undefined);
        }
        logger.warn(
          { telegramId: claim.telegramId, configUsername: claim.configUsername, createDispatched },
          'Trial creation aborted: config mutation lease lost'
        );
        return { success: false, messageKey: 'trial_creation_failed' };
      }
      throw err;
    }
  }

  private async recoverClaim(
    claim: PendingTrialClaim,
    allowConfirmedAbsenceRelease: boolean
  ): Promise<{ result: TrialClaimResult; confirmedAbsent: boolean }> {
    if (claim.status === 'review_required') {
      return {
        result: { success: false, messageKey: 'trial_creation_failed' },
        confirmedAbsent: false,
      };
    }

    if (
      claim.status === 'compensating' &&
      (!allowConfirmedAbsenceRelease || !isOldEnoughToReconcile(claim))
    ) {
      return {
        result: { success: false, messageKey: 'trial_creation_failed' },
        confirmedAbsent: false,
      };
    }

    try {
      return await withConfigLock(claim.panelId, claim.configUsername, async (lease) => {
        lease.assertLeaseHeld();
        if (claim.status === 'compensating') {
          return this.recoverCompensatingClaim(claim, lease);
        }

        const remoteState = await this.inspectRemoteTrial(claim);
        if (remoteState.state === 'exists') {
          if (!this.remoteBelongsToClaim(claim, remoteState.remote)) {
            await this.markClaimForReview(claim);
            return {
              result: { success: false, messageKey: 'trial_creation_failed' },
              confirmedAbsent: false,
            };
          }
          lease.assertLeaseHeld();
          return {
            result: await this.finalizeCreatedTrial(claim, remoteState.remote, false, lease),
            confirmedAbsent: false,
          };
        }
        if (
          remoteState.state === 'absent' &&
          allowConfirmedAbsenceRelease &&
          isOldEnoughToReconcile(claim)
        ) {
          lease.assertLeaseHeld();
          await this.markClaimFailed(claim);
          return {
            result: { success: false, messageKey: 'trial_creation_failed' },
            confirmedAbsent: true,
          };
        }
        return {
          result: { success: false, messageKey: 'trial_creation_failed' },
          confirmedAbsent: false,
        };
      });
    } catch (err) {
      if (err instanceof ConfigMutationBusyError || err instanceof ConfigLeaseLostError) {
        logger.debug(
          { err, telegramId: claim.telegramId, configUsername: claim.configUsername },
          'Trial recovery deferred: config mutation lock busy or lease lost'
        );
        return {
          result: { success: false, messageKey: 'trial_creation_failed' },
          confirmedAbsent: false,
        };
      }
      throw err;
    }
  }

  private async recoverCompensatingClaim(
    claim: PendingTrialClaim,
    lease?: ConfigLockLease
  ): Promise<{ result: TrialClaimResult; confirmedAbsent: boolean }> {
    lease?.assertLeaseHeld();
    const remoteState = await this.inspectRemoteTrial(claim);
    if (remoteState.state === 'absent') {
      lease?.assertLeaseHeld();
      await this.completeCompensationAsFailed(claim);
      return {
        result: { success: false, messageKey: 'trial_creation_failed' },
        confirmedAbsent: true,
      };
    }
    if (remoteState.state === 'unknown') {
      return {
        result: { success: false, messageKey: 'trial_creation_failed' },
        confirmedAbsent: false,
      };
    }

    if (!this.remoteBelongsToClaim(claim, remoteState.remote)) {
      await this.markClaimForReview(claim);
      return {
        result: { success: false, messageKey: 'trial_creation_failed' },
        confirmedAbsent: false,
      };
    }

    try {
      lease?.assertLeaseHeld();
      await rebeccaDeleteUser(this.panels.getService(claim.panelId), {
        username: claim.configUsername,
        remoteUserId: remoteState.remote.id,
      });
      await this.completeCompensationAsFailed(claim);
      return {
        result: { success: false, messageKey: 'trial_creation_failed' },
        confirmedAbsent: true,
      };
    } catch (err) {
      if (err instanceof ConfigLeaseLostError) {
        throw err;
      }
      if (err instanceof RebeccaApiError && err.status === 404) {
        await this.completeCompensationAsFailed(claim);
        return {
          result: { success: false, messageKey: 'trial_creation_failed' },
          confirmedAbsent: true,
        };
      }
      logger.warn(
        { err, telegramId: claim.telegramId, configUsername: claim.configUsername },
        'Stale trial compensation remains unresolved'
      );
      return {
        result: { success: false, messageKey: 'trial_creation_failed' },
        confirmedAbsent: false,
      };
    }
  }

  private async inspectRemoteTrial(claim: PendingTrialClaim): Promise<RemoteTrialState> {
    const service = this.panels.getService(claim.panelId);
    try {
      const remote = await rebeccaGetUser(service, {
        username: claim.configUsername,
        remoteUserId: claim.remoteUserId,
      });
      if (hasValidRemoteUserId(remote.id) && !hasValidRemoteUserId(claim.remoteUserId)) {
        claim.remoteUserId = remote.id;
        await this.persistClaimRemoteUserId(claim, remote.id);
      }
      return { state: 'exists', remote };
    } catch (err) {
      if (err instanceof RebeccaApiError && err.status === 404) return { state: 'absent' };
      if (err instanceof RebeccaApiError && err.status === 409) {
        return this.resolveAmbiguousRemoteTrial(service, claim);
      }
      logger.warn(
        { err, panelId: claim.panelId, configUsername: claim.configUsername },
        'Unable to determine pending trial remote state'
      );
      return { state: 'unknown' };
    }
  }

  private async resolveAmbiguousRemoteTrial(
    service: RebeccaService,
    claim: PendingTrialClaim
  ): Promise<RemoteTrialState> {
    try {
      const matches = await rebeccaResolveAmbiguousUsername(service, claim.configUsername);
      if (matches.length === 0) {
        return { state: 'absent' };
      }
      const owned: RebeccaUserDetail[] = [];
      for (const item of matches) {
        let candidate: RebeccaUserDetail;
        if (hasValidRemoteUserId(item.id) && typeof service.getUserById === 'function') {
          candidate = await service.getUserById(item.id);
        } else {
          candidate = item as unknown as RebeccaUserDetail;
        }
        if (this.remoteBelongsToClaim(claim, candidate)) {
          owned.push(candidate);
        }
      }
      if (owned.length === 1) {
        const resolved = owned[0]!;
        if (hasValidRemoteUserId(resolved.id)) {
          claim.remoteUserId = resolved.id;
          await this.persistClaimRemoteUserId(claim, resolved.id);
        }
        return { state: 'exists', remote: resolved };
      }
      if (owned.length === 0) {
        // Other admins own homonymous usernames, none carry our trial ownership marker.
        return { state: 'absent' };
      }
      logger.warn(
        {
          panelId: claim.panelId,
          configUsername: claim.configUsername,
          ownedMatches: owned.length,
        },
        'Ambiguous 409 trial username matched multiple owned accounts; deferring safely'
      );
      return { state: 'unknown' };
    } catch (resolveErr) {
      logger.warn(
        { err: resolveErr, panelId: claim.panelId, configUsername: claim.configUsername },
        'Failed to resolve HTTP 409 ambiguous trial username'
      );
      return { state: 'unknown' };
    }
  }

  private async persistClaimRemoteUserId(
    claim: PendingTrialClaim,
    remoteUserId: number
  ): Promise<void> {
    try {
      await getDb()
        .update(trialClaims)
        .set({ remoteUserId, updatedAt: new Date() })
        .where(
          and(
            eq(trialClaims.telegramId, claim.telegramId),
            eq(trialClaims.panelId, claim.panelId),
            eq(trialClaims.configUsername, claim.configUsername)
          )
        );
    } catch {
      // Best-effort backfill — never abort recovery on telemetry/cache update failure.
    }
  }

  private async finalizeCreatedTrial(
    claim: PendingTrialClaim,
    remote: RebeccaUserDetail,
    compensateOnFailure = true,
    lease?: ConfigLockLease
  ): Promise<TrialClaimResult> {
    const subUrl = subscriptionUrl(remote);
    const remoteUserId = hasValidRemoteUserId(remote.id) ? remote.id : null;
    const observedAt = new Date();
    try {
      const finalization = await getDb().transaction(async (tx) => {
        const [currentClaim] = await tx
          .select({
            configUsername: trialClaims.configUsername,
            status: trialClaims.status,
            subUrl: trialClaims.subUrl,
          })
          .from(trialClaims)
          .where(eq(trialClaims.telegramId, claim.telegramId))
          .limit(1);
        // A concurrent recovery may already have bound this exact remote
        // account. That is a successful idempotent finalization, never a
        // reason to compensate by deleting the account.
        if (
          currentClaim?.status === 'completed' &&
          currentClaim.configUsername === claim.configUsername
        ) {
          return { alreadyCompleted: true, subUrl: currentClaim.subUrl ?? subUrl };
        }
        if (
          !currentClaim ||
          currentClaim.configUsername !== claim.configUsername ||
          currentClaim.status !== 'pending'
        ) {
          throw new Error('TRIAL_CLAIM_NOT_PENDING');
        }

        const [updatedUser] = await tx
          .update(users)
          .set({ hasUsedTrial: true, updatedAt: new Date() })
          .where(and(eq(users.telegramId, claim.telegramId), eq(users.hasUsedTrial, false)))
          .returning({ balance: users.balance });
        if (!updatedUser) throw new Error('TRIAL_USER_ALREADY_USED');

        const [boundConfig] = await tx
          .insert(userConfigs)
          .values({
            id: `uc_${Date.now()}_${crypto.randomBytes(3).toString('hex')}`,
            telegramId: claim.telegramId,
            panelId: claim.panelId,
            serviceId: claim.serviceId,
            configUsername: claim.configUsername,
            ...(remoteUserId !== null ? { remoteUserId } : {}),
            subUrl,
            isClaimed: true,
            claimedAt: new Date(),
            remoteCreatedAt: remoteFingerprint(remote),
            ...observedConfigLifecycle(remote, observedAt),
          })
          .onConflictDoNothing()
          .returning({ telegramId: userConfigs.telegramId });
        if (!boundConfig) {
          const [existingConfig] = await tx
            .select({ telegramId: userConfigs.telegramId })
            .from(userConfigs)
            .where(
              and(
                eq(userConfigs.panelId, claim.panelId),
                eq(userConfigs.configUsername, claim.configUsername)
              )
            )
            .limit(1);
          if (!existingConfig || existingConfig.telegramId !== claim.telegramId) {
            throw new Error('TRIAL_CONFIG_ALREADY_BOUND');
          }
        }

        await tx
          .update(userConfigs)
          .set({
            subUrl,
            serviceId: claim.serviceId,
            ...(remoteUserId !== null ? { remoteUserId } : {}),
            ...observedConfigLifecycle(remote, observedAt),
          })
          .where(
            and(
              eq(userConfigs.panelId, claim.panelId),
              eq(userConfigs.configUsername, claim.configUsername),
              eq(userConfigs.telegramId, claim.telegramId)
            )
          );
        await tx
          .update(users)
          .set({
            activeSubscriptionCount: activeConfigCountSql(claim.telegramId),
            updatedAt: observedAt,
          })
          .where(eq(users.telegramId, claim.telegramId));

        const [audit] = await tx
          .insert(walletTransactions)
          .values({
            id: `tx_${Date.now()}_${crypto.randomBytes(3).toString('hex')}`,
            telegramId: claim.telegramId,
            amount: 0,
            balanceAfter: updatedUser.balance,
            type: 'trial',
            referenceId: `trial_${claim.telegramId}`,
            description: `Claimed free trial config: ${claim.configUsername} (${claim.gbAmount}GB / ${claim.durationDays}d)`,
          })
          .onConflictDoNothing()
          .returning({ id: walletTransactions.id });
        if (!audit) throw new Error('TRIAL_AUDIT_ALREADY_EXISTS');

        const [completed] = await tx
          .update(trialClaims)
          .set({
            status: 'completed',
            subUrl,
            ...(remoteUserId !== null ? { remoteUserId } : {}),
            updatedAt: new Date(),
          })
          .where(
            and(eq(trialClaims.telegramId, claim.telegramId), eq(trialClaims.status, 'pending'))
          )
          .returning({ telegramId: trialClaims.telegramId });
        if (!completed) throw new Error('TRIAL_CLAIM_FINALIZE_CONFLICT');

        if (this.inventoryService) {
          const refId = await resolveTrialInventoryReferenceId(tx, claim);
          await this.inventoryService.commitInTransaction(tx, refId);
        }
        return { alreadyCompleted: false, subUrl };
      });

      if (!finalization.alreadyCompleted) {
        this.notifyInvalidation(claim.telegramId);
      }
      logger.info(
        { telegramId: claim.telegramId, configUsername: claim.configUsername },
        'Free trial claimed and bound successfully'
      );
      return { success: true, messageKey: 'trial_success', subUrl: finalization.subUrl };
    } catch (err) {
      logger.error(
        { err, telegramId: claim.telegramId, configUsername: claim.configUsername },
        'Failed to commit trial binding and audit'
      );
      if (compensateOnFailure) {
        const idempotentResult = await this.compensateFailedTrial(
          claim,
          subUrl,
          lease,
          remoteUserId
        );
        if (idempotentResult) return idempotentResult;
      }
      return { success: false, messageKey: 'trial_creation_failed' };
    }
  }

  /**
   * Claim exclusive compensation ownership before deleting a remote account.
   * If another finalizer has already completed the claim, this method returns
   * that success and deliberately performs no destructive panel operation.
   */
  private async compensateFailedTrial(
    claim: PendingTrialClaim,
    fallbackSubUrl: string | undefined,
    lease?: ConfigLockLease,
    remoteUserId?: number | null
  ): Promise<TrialClaimResult | undefined> {
    const db = getDb();
    const resolvedRemoteUserId = hasValidRemoteUserId(remoteUserId)
      ? remoteUserId
      : hasValidRemoteUserId(claim.remoteUserId)
        ? claim.remoteUserId
        : null;
    const [compensating] = await db
      .update(trialClaims)
      .set({
        status: 'compensating',
        ...(resolvedRemoteUserId !== null ? { remoteUserId: resolvedRemoteUserId } : {}),
        updatedAt: new Date(),
      })
      .where(
        and(
          eq(trialClaims.telegramId, claim.telegramId),
          eq(trialClaims.configUsername, claim.configUsername),
          eq(trialClaims.status, 'pending')
        )
      )
      .returning({ telegramId: trialClaims.telegramId });

    if (!compensating) {
      const [currentClaim] = await db
        .select({
          configUsername: trialClaims.configUsername,
          status: trialClaims.status,
          subUrl: trialClaims.subUrl,
        })
        .from(trialClaims)
        .where(eq(trialClaims.telegramId, claim.telegramId))
        .limit(1);
      if (
        currentClaim?.status === 'completed' &&
        currentClaim.configUsername === claim.configUsername
      ) {
        return {
          success: true,
          messageKey: 'trial_success',
          subUrl: currentClaim.subUrl ?? fallbackSubUrl,
        };
      }
      return undefined;
    }

    try {
      lease?.assertLeaseHeld();
      await rebeccaDeleteUser(this.panels.getService(claim.panelId), {
        username: claim.configUsername,
        remoteUserId: resolvedRemoteUserId,
      });
      await this.completeCompensationAsFailed(claim);
    } catch (err) {
      if (err instanceof ConfigLeaseLostError) {
        await db
          .update(trialClaims)
          .set({ status: 'pending', updatedAt: new Date() })
          .where(
            and(
              eq(trialClaims.telegramId, claim.telegramId),
              eq(trialClaims.configUsername, claim.configUsername),
              eq(trialClaims.status, 'compensating')
            )
          )
          .catch(() => undefined);
        throw err;
      }
      if (err instanceof RebeccaApiError && err.status === 404) {
        // Remote account is already absent; compensation succeeded cleanly.
        await this.completeCompensationAsFailed(claim);
        return undefined;
      }
      // A failed delete restores pending state. Recovery will bind it if the
      // account exists, instead of clearing the gate and allowing an orphan.
      await db
        .update(trialClaims)
        .set({ status: 'pending', updatedAt: new Date() })
        .where(
          and(
            eq(trialClaims.telegramId, claim.telegramId),
            eq(trialClaims.configUsername, claim.configUsername),
            eq(trialClaims.status, 'compensating')
          )
        );
      logger.error(
        { err, telegramId: claim.telegramId, configUsername: claim.configUsername },
        'Trial compensation outcome is unknown; retaining pending claim'
      );
    }
    return undefined;
  }

  private async completeCompensationAsFailed(claim: PendingTrialClaim): Promise<void> {
    if (!this.inventoryService) {
      await getDb()
        .update(trialClaims)
        .set({ status: 'failed', updatedAt: new Date() })
        .where(
          and(
            eq(trialClaims.telegramId, claim.telegramId),
            eq(trialClaims.configUsername, claim.configUsername),
            eq(trialClaims.status, 'compensating')
          )
        );
      return;
    }
    await getDb().transaction(async (tx) => {
      const [updated] = await tx
        .update(trialClaims)
        .set({ status: 'failed', updatedAt: new Date() })
        .where(
          and(
            eq(trialClaims.telegramId, claim.telegramId),
            eq(trialClaims.configUsername, claim.configUsername),
            eq(trialClaims.status, 'compensating')
          )
        )
        .returning({ telegramId: trialClaims.telegramId });
      if (updated) {
        const refId = await resolveTrialInventoryReferenceId(tx, claim);
        await this.inventoryService!.releaseInTransaction(tx, refId);
      }
    });
  }

  private remoteBelongsToClaim(claim: PendingTrialClaim, remote: RebeccaUserDetail): boolean {
    return remoteMatchesOwnershipMarker(
      remote,
      trialOwnershipMarker(claim.telegramId, claim.configUsername)
    );
  }

  private async markClaimForReview(claim: PendingTrialClaim): Promise<void> {
    if (!this.inventoryService) {
      await getDb()
        .update(trialClaims)
        .set({ status: 'review_required', updatedAt: new Date() })
        .where(
          and(
            eq(trialClaims.telegramId, claim.telegramId),
            eq(trialClaims.configUsername, claim.configUsername),
            or(eq(trialClaims.status, 'pending'), eq(trialClaims.status, 'compensating'))
          )
        );
    } else {
      await getDb().transaction(async (tx) => {
        const [updated] = await tx
          .update(trialClaims)
          .set({ status: 'review_required', updatedAt: new Date() })
          .where(
            and(
              eq(trialClaims.telegramId, claim.telegramId),
              eq(trialClaims.configUsername, claim.configUsername),
              or(eq(trialClaims.status, 'pending'), eq(trialClaims.status, 'compensating'))
            )
          )
          .returning({ telegramId: trialClaims.telegramId });
        if (updated) {
          const refId = await resolveTrialInventoryReferenceId(tx, claim);
          await this.inventoryService!.releaseInTransaction(tx, refId);
        }
      });
    }
    logger.error(
      { telegramId: claim.telegramId, configUsername: claim.configUsername },
      'Trial claim requires manual review because Rebecca ownership marker mismatched'
    );
  }

  private async markClaimFailed(claim: PendingTrialClaim): Promise<void> {
    if (!this.inventoryService) {
      await getDb()
        .update(trialClaims)
        .set({ status: 'failed', updatedAt: new Date() })
        .where(
          and(
            eq(trialClaims.telegramId, claim.telegramId),
            eq(trialClaims.panelId, claim.panelId),
            eq(trialClaims.configUsername, claim.configUsername),
            eq(trialClaims.status, 'pending')
          )
        );
      return;
    }
    await getDb().transaction(async (tx) => {
      const [updated] = await tx
        .update(trialClaims)
        .set({ status: 'failed', updatedAt: new Date() })
        .where(
          and(
            eq(trialClaims.telegramId, claim.telegramId),
            eq(trialClaims.panelId, claim.panelId),
            eq(trialClaims.configUsername, claim.configUsername),
            eq(trialClaims.status, 'pending')
          )
        )
        .returning({ telegramId: trialClaims.telegramId });
      if (updated) {
        const refId = await resolveTrialInventoryReferenceId(tx, claim);
        await this.inventoryService!.releaseInTransaction(tx, refId);
      }
    });
  }
}

async function resolveTrialInventoryReferenceId(
  tx: Pick<DbTransaction, 'select'>,
  claim: PendingTrialClaim
): Promise<string> {
  if (claim.inventoryReferenceId) {
    return claim.inventoryReferenceId;
  }
  const legacyRef = trialInventoryReferenceId(claim.telegramId, claim.configUsername);
  const escapedPrefix = `${legacyRef}:`.replace(/[\\%_]/gu, '\\$&');
  const [activeRes] = await tx
    .select({ referenceId: inventoryReservations.referenceId })
    .from(inventoryReservations)
    .where(
      and(
        eq(inventoryReservations.kind, 'trial'),
        eq(inventoryReservations.telegramId, claim.telegramId),
        eq(inventoryReservations.status, 'reserved'),
        or(
          eq(inventoryReservations.referenceId, legacyRef),
          sql`${inventoryReservations.referenceId} LIKE ${`${escapedPrefix}%`} ESCAPE '\\'`
        )
      )
    )
    .orderBy(desc(inventoryReservations.createdAt))
    .limit(1);
  return activeRes?.referenceId ?? legacyRef;
}

function isUniqueViolation(err: unknown): boolean {
  if (typeof err !== 'object' || err === null) return false;
  const target = (err as { cause?: object }).cause ?? err;
  return (
    typeof target === 'object' &&
    target !== null &&
    'code' in target &&
    (target as { code?: unknown }).code === '23505'
  );
}

function trialUnavailableMessageKey(reason: InventoryUnavailableReason): string {
  switch (reason) {
    case 'trial_out_of_stock':
    case 'panel_out_of_stock':
    case 'service_out_of_stock':
      return 'trial_out_of_stock';
    case 'trial_daily_limit_reached':
    case 'panel_daily_limit_reached':
    case 'service_daily_limit_reached':
      return 'trial_daily_limit_reached';
    default:
      return 'trial_capacity_full';
  }
}

function positiveInteger(value: number, maximum: number): number {
  if (!Number.isSafeInteger(value) || value <= 0 || value > maximum) return 0;
  return value;
}

function positiveDecimal(value: number, minimum: number, maximum: number): number {
  if (!Number.isFinite(value) || value < minimum || value > maximum) return 0;
  return value;
}

function isConfigName(value: string): boolean {
  const trimmed = value.trim();
  return trimmed.length >= 3 && trimmed.length <= 32 && /^[a-zA-Z0-9._@-]+$/.test(trimmed);
}

function subscriptionUrl(user: RebeccaUserDetail): string | undefined {
  if (user.subscription_url) return user.subscription_url;
  return Object.values(user.subscription_urls ?? {})[0];
}

function toPendingClaim(
  claim: {
    telegramId: number;
    panelId: string;
    serviceId: number;
    configUsername: string;
    remoteUserId?: number | null;
    gbAmount: number;
    durationDays: number;
    status: string;
    subUrl: string | null;
    createdAt?: Date;
    updatedAt?: Date;
  },
  inventoryReferenceId?: string
): PendingTrialClaim {
  return {
    telegramId: claim.telegramId,
    panelId: claim.panelId,
    serviceId: claim.serviceId,
    configUsername: claim.configUsername,
    ...(claim.remoteUserId !== undefined ? { remoteUserId: claim.remoteUserId } : {}),
    gbAmount: claim.gbAmount,
    durationDays: claim.durationDays,
    status: claim.status,
    subUrl: claim.subUrl,
    ...(inventoryReferenceId ? { inventoryReferenceId } : {}),
    createdAt: claim.createdAt,
    updatedAt: claim.updatedAt,
  };
}

function isConfirmedCreateFailure(err: unknown): boolean {
  return (
    err instanceof RebeccaApiError && err.status >= 400 && err.status < 500 && err.status !== 409
  );
}

function isOldEnoughToReconcile(claim: PendingTrialClaim): boolean {
  const referenceTime = claim.updatedAt ?? claim.createdAt;
  if (!referenceTime) return false;
  return Date.now() - referenceTime.getTime() >= PENDING_TRIAL_RECOVERY_DELAY_MS;
}
