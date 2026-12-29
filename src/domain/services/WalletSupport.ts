/** Pure validation/error-classification helpers used by WalletService. */

import type { RebeccaUserDetail } from './RebeccaService.js';
import { RebeccaApiError, RebeccaContractError, RebeccaOriginDownError } from './RebeccaService.js';
import { normalizeDataLimit } from './TrafficLimit.js';
import {
  ADMIN_BALANCE_OPERATIONS,
  type AdminBalanceAdjustment,
  type PurchaseSagaParams,
} from './WalletContracts.js';

export class PurchaseIntentAlreadySettledError extends Error {
  constructor(readonly status: string | undefined) {
    super(`Purchase intent is no longer pending (status: ${status ?? 'unknown'}).`);
    this.name = 'PurchaseIntentAlreadySettledError';
  }
}

/** A successful HTTP response that did not prove the requested panel state. */
export class PanelPurchaseVerificationError extends Error {
  constructor() {
    super('VPN Panel response did not confirm the requested active quota and expiration.');
    this.name = 'PanelPurchaseVerificationError';
  }
}

export function isUniqueViolation(err: unknown): boolean {
  if (typeof err !== 'object' || err === null) return false;
  const target = (err as { cause?: object }).cause ?? err;
  return (
    typeof target === 'object' &&
    target !== null &&
    'code' in target &&
    (target as { code?: unknown }).code === '23505'
  );
}

export function validatePurchaseSagaParams(params: PurchaseSagaParams): void {
  if (!Number.isSafeInteger(params.telegramId) || params.telegramId <= 0) {
    throw new Error('INVALID_TELEGRAM_ID');
  }
  if (!Number.isSafeInteger(params.amount) || params.amount < 0) {
    throw new Error('INVALID_PURCHASE_AMOUNT');
  }

  if (params.type === 'extra_gb') {
    if (!Number.isSafeInteger(params.gbAmount) || params.gbAmount < 1 || params.gbAmount > 10_000) {
      throw new Error('INVALID_GB_AMOUNT');
    }
    if (!Number.isSafeInteger(params.durationDays) || params.durationDays !== 0) {
      throw new Error('INVALID_DURATION_DAYS');
    }
    if (params.durationHours !== undefined) {
      throw new Error('INVALID_DURATION_HOURS');
    }
  } else if (params.type === 'extra_days') {
    if (!Number.isSafeInteger(params.gbAmount) || params.gbAmount !== 0) {
      throw new Error('INVALID_GB_AMOUNT');
    }
    if (
      !Number.isSafeInteger(params.durationDays) ||
      params.durationDays < 1 ||
      params.durationDays > 3_650
    ) {
      throw new Error('INVALID_DURATION_DAYS');
    }
    if (params.durationHours !== undefined) {
      throw new Error('INVALID_DURATION_HOURS');
    }
  } else {
    if (!Number.isSafeInteger(params.gbAmount) || params.gbAmount < 1 || params.gbAmount > 10_000) {
      throw new Error('INVALID_GB_AMOUNT');
    }
    if (params.durationHours !== undefined) {
      if (
        !Number.isSafeInteger(params.durationHours) ||
        params.durationHours < 1 ||
        params.durationHours > 87_600
      ) {
        throw new Error('INVALID_DURATION_HOURS');
      }
      if (
        !Number.isSafeInteger(params.durationDays) ||
        params.durationDays < 0 ||
        params.durationDays > 3_650
      ) {
        throw new Error('INVALID_DURATION_DAYS');
      }
    } else if (
      !Number.isSafeInteger(params.durationDays) ||
      params.durationDays < 1 ||
      params.durationDays > 3_650
    ) {
      throw new Error('INVALID_DURATION_DAYS');
    }
  }
  if (!params.configUsername.trim()) throw new Error('INVALID_CONFIG_USERNAME');
  if (params.promoCode !== undefined && !params.promoCode.trim()) {
    throw new Error('INVALID_PROMO_CODE');
  }
  if (
    params.packageId !== undefined &&
    (!params.packageId.trim() || params.packageId.trim().length > 80)
  ) {
    throw new Error('INVALID_PACKAGE_ID');
  }
  if (params.panelId !== undefined && !/^[a-z0-9][a-z0-9_-]{1,39}$/iu.test(params.panelId)) {
    throw new Error('INVALID_PANEL_ID');
  }
  if (
    params.serviceId !== undefined &&
    (!Number.isSafeInteger(params.serviceId) ||
      params.serviceId <= 0 ||
      params.serviceId > 2_147_483_647)
  ) {
    throw new Error('INVALID_SERVICE_ID');
  }
  if (params.checkoutId !== undefined && !/^co_[A-Za-z0-9_-]{8,32}$/u.test(params.checkoutId)) {
    throw new Error('INVALID_CHECKOUT_ID');
  }
  if (
    params.maxAmount !== undefined &&
    (!Number.isSafeInteger(params.maxAmount) || params.maxAmount < 0)
  ) {
    throw new Error('INVALID_MAX_PURCHASE_AMOUNT');
  }
  if (
    params.ipLimit !== undefined &&
    (!Number.isSafeInteger(params.ipLimit) || params.ipLimit < 0 || params.ipLimit > 100)
  ) {
    throw new Error('INVALID_IP_LIMIT');
  }
  if (
    params.speedLimitKbps !== undefined &&
    (!Number.isSafeInteger(params.speedLimitKbps) ||
      params.speedLimitKbps < 0 ||
      params.speedLimitKbps > 10_000_000)
  ) {
    throw new Error('INVALID_SPEED_LIMIT_KBPS');
  }
  if (
    params.dataLimitResetStrategy !== undefined &&
    !['no_reset', 'day', 'week', 'month', 'year'].includes(params.dataLimitResetStrategy)
  ) {
    throw new Error('INVALID_DATA_LIMIT_RESET_STRATEGY');
  }
  if (params.useNextPlan && params.type !== 'renew_config') {
    throw new Error('NEXT_PLAN_ONLY_FOR_RENEWAL');
  }
}

export function assertPositiveSafeInteger(value: number, code: string): void {
  if (!Number.isSafeInteger(value) || value <= 0) throw new Error(code);
}

export function assertAdminBalanceAdjustment(params: AdminBalanceAdjustment): void {
  if (!Number.isSafeInteger(params.telegramId) || params.telegramId <= 0) {
    throw new Error('INVALID_TELEGRAM_ID');
  }
  if (!Number.isSafeInteger(params.adminId) || params.adminId <= 0) {
    throw new Error('INVALID_ADMIN_ID');
  }
  if (!ADMIN_BALANCE_OPERATIONS.includes(params.operation)) {
    throw new Error('INVALID_ADMIN_BALANCE_OPERATION');
  }
  const requiresPositiveAmount = params.operation === 'add' || params.operation === 'deduct';
  if (!Number.isSafeInteger(params.amount) || (requiresPositiveAmount && params.amount <= 0)) {
    throw new Error('INVALID_ADMIN_BALANCE_AMOUNT');
  }
  if (!params.description.trim() || params.description.length > 500) {
    throw new Error('INVALID_ADMIN_BALANCE_DESCRIPTION');
  }
  if (params.referenceId !== undefined && !/^[a-zA-Z0-9:_-]{1,128}$/u.test(params.referenceId)) {
    throw new Error('INVALID_ADMIN_BALANCE_REFERENCE');
  }
}

export function errorMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

export function sanitizeRegistrationSource(value: string): string {
  const source = value.trim().toLowerCase();
  return /^[a-z0-9_-]{1,64}$/u.test(source) ? source : 'telegram';
}

/**
 * Compute the exact top-up shortfall required so `availableBalance + creditLimit >= price`.
 * Preserves negative effective balances (e.g. after VIP credit reduction or receipt voiding)
 * instead of clamping `availableBalance + creditLimit` to zero.
 */
export function computePurchaseShortfall(
  price: number,
  availableBalance: number,
  creditLimit = 0
): number {
  const safePrice = Number.isFinite(price) ? Math.max(0, price) : 0;
  const safeAvailable = Number.isFinite(availableBalance) ? availableBalance : 0;
  const safeCredit = Number.isFinite(creditLimit) ? Math.max(0, creditLimit) : 0;
  return Math.max(0, safePrice - (safeAvailable + safeCredit));
}

export interface PanelPurchaseVerificationOptions {
  expectedStatus?: 'active' | 'on_hold' | 'limited';
  expectedOnHoldDuration?: number;
  allowNullExpire?: boolean;
}

/**
 * A purchase is not financially final merely because Rebecca returned 2xx.
 * The API response must prove the expected lifecycle status (`active`,
 * `on_hold`, or `limited`), exact requested quota, and expiry / on-hold duration
 * (within a minute of the value computed immediately before the request). This
 * prevents a partial panel write from charging the wallet.
 */
export function assertPanelPurchaseApplied(
  result: RebeccaUserDetail,
  expectedDataLimit: number | null,
  expectedExpire: number | null,
  options?: PanelPurchaseVerificationOptions
): void {
  const actualLimit = normalizeDataLimit(result.data_limit) ?? null;
  const expectedLimit = normalizeDataLimit(expectedDataLimit) ?? null;
  const expectedStatus = options?.expectedStatus ?? 'active';

  if (expectedStatus === 'on_hold') {
    const actualDuration = result.on_hold_expire_duration;
    const expectedDuration = options?.expectedOnHoldDuration;
    const durationMismatch =
      expectedDuration !== undefined &&
      (actualDuration === null ||
        actualDuration === undefined ||
        Math.abs(actualDuration - expectedDuration) > 60);
    if (
      result.status !== 'on_hold' ||
      actualLimit !== expectedLimit ||
      (result.expire !== null && result.expire !== undefined && result.expire !== 0) ||
      durationMismatch
    ) {
      throw new PanelPurchaseVerificationError();
    }
    return;
  }

  const expireMatches =
    expectedExpire === null
      ? Boolean(options?.allowNullExpire) &&
        (result.expire === null || result.expire === undefined || result.expire === 0)
      : result.expire !== null &&
        result.expire !== undefined &&
        Math.abs(result.expire - expectedExpire) <= 60;

  if (result.status !== expectedStatus || actualLimit !== expectedLimit || !expireMatches) {
    throw new PanelPurchaseVerificationError();
  }
}

/** A dispatched mutation without a definitive outcome must be reconciled. */
export function isRemoteOutcomeIndeterminate(err: unknown): boolean {
  if (err instanceof PanelPurchaseVerificationError) return true;
  if (err instanceof RebeccaOriginDownError) {
    return err.requestDispatched && err.endpoint !== '/api/admin/token';
  }
  if (err instanceof RebeccaContractError) return true;
  if (err instanceof RebeccaApiError) {
    if (err.endpoint === '/api/admin/token') return false;
    if (err.status >= 500) return true;
    if (err.status === 409) {
      return typeof err.isAmbiguousUsernameConflict === 'function'
        ? !err.isAmbiguousUsernameConflict()
        : true;
    }
    return false;
  }
  return false;
}
