import crypto from 'node:crypto';
import type { PaymentOrderRow, PaymentOrderStatus } from '../../../infra/schema.js';
import type { NowPaymentsPaymentDetail } from '../../../infra/NowPaymentsClient.js';
import { dbIntegerToSafeNumber } from '../DbNumber.js';
import { areIranianBanksCompatible, normalizeCardNumber } from '../PaymentService.js';
import {
  FORAPP_EXACT_LATE_ORDER_LOOKBACK_MS,
  FORAPP_NEAR_AMOUNT_TOLERANCE_TOMAN,
  FORAPP_ROUND_EXPIRED_GRACE_MS,
  FORAPP_UNIT_MISTAKE_LOOKBACK_MS,
  MAX_FORAPP_CANDIDATES,
  MAX_ORDER_TELEGRAM_MESSAGE_IDS,
  type ForAppUnmatchedCorrelationReason,
} from './types.js';

export function parseOrderMetadataObject(
  metadata: string | null | undefined
): Record<string, unknown> {
  if (!metadata) return {};
  try {
    const parsed: unknown = JSON.parse(metadata);
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
      return { ...(parsed as Record<string, unknown>) };
    }
  } catch {
    // Ignore malformed legacy metadata
  }
  return {};
}

/** Extract deduplicated positive Telegram message IDs associated with a pending payment order. */
export function extractOrderTelegramMessageIds(metadata: string | null | undefined): number[] {
  const obj = parseOrderMetadataObject(metadata);
  const raw = obj.telegramMessageIds;
  if (!Array.isArray(raw)) return [];
  const seen = new Set<number>();
  const result: number[] = [];
  for (const item of raw) {
    if (typeof item === 'number' && Number.isSafeInteger(item) && item > 0 && !seen.has(item)) {
      seen.add(item);
      result.push(item);
    }
  }
  return result;
}

/** Merge metadata fields onto a payment order without clobbering existing keys. */
export function mergeOrderMetadata(
  existing: string | null | undefined,
  patch: {
    addTelegramMessageId?: number;
    manualHintSentAt?: string;
    supersededByReceiptId?: string;
  }
): string {
  const obj = parseOrderMetadataObject(existing);
  if (
    typeof patch.addTelegramMessageId === 'number' &&
    Number.isSafeInteger(patch.addTelegramMessageId) &&
    patch.addTelegramMessageId > 0
  ) {
    const ids = extractOrderTelegramMessageIds(existing);
    if (!ids.includes(patch.addTelegramMessageId)) {
      ids.push(patch.addTelegramMessageId);
    }
    obj.telegramMessageIds = ids.slice(-MAX_ORDER_TELEGRAM_MESSAGE_IDS);
  }
  if (patch.manualHintSentAt) {
    obj.manualHintSentAt = patch.manualHintSentAt;
  }
  if (patch.supersededByReceiptId) {
    obj.supersededByReceiptId = patch.supersededByReceiptId;
  }
  return JSON.stringify(obj);
}

/** Extract a correlated payment order ID (`po_...`) recorded inside a ForApp deposit note. */
export function extractRelatedOrderIdFromDepositNote(
  note: string | null | undefined
): string | null {
  if (!note || typeof note !== 'string') return null;
  const match = /(?:^|:)(po_[a-zA-Z0-9_-]+)/u.exec(note.trim());
  return match ? match[1]! : null;
}

const KNOWN_FORAPP_NOTE_REASONS = new Set<string>([
  'late_or_cancelled_order',
  'exact_requested_amount',
  'rial_instead_of_toman',
  'extra_zero_rial',
  'near_forapp_order',
  'rial_not_multiple_of_10',
  'bank_mismatch',
  'card_mismatch',
  'auto_round_matched',
]);

/** Parse a ForApp deposit note such as `exact_requested_amount:po_123_abcd` into reason + orderId. */
export function parseForAppDepositNote(note: string | null | undefined): {
  reason: ForAppUnmatchedCorrelationReason | 'auto_round_matched' | null;
  orderId: string | null;
} {
  if (!note || typeof note !== 'string') {
    return { reason: null, orderId: null };
  }
  const trimmed = note.trim();
  const orderId = extractRelatedOrderIdFromDepositNote(trimmed);
  const prefix = trimmed.split(':')[0]?.trim() ?? '';
  const reason = KNOWN_FORAPP_NOTE_REASONS.has(prefix)
    ? (prefix as ForAppUnmatchedCorrelationReason | 'auto_round_matched')
    : null;
  return { reason, orderId };
}

/**
 * Returns true when `amountToman` ends in `0` (`% 10 === 0`, e.g. 50,050 or 2,000,000 Toman).
 * Every automated ForApp order allocates a non-round unique offset (`offset % 10 !== 0`,
 * units digit 1..9 Toman), so deposits ending in `0` on the cardholder's personal SIM are
 * unrelated personal transfers unless they strictly correlate to an eligible bot order.
 */
export function isRoundForAppDepositToman(amountToman: number): boolean {
  return Number.isSafeInteger(amountToman) && amountToman > 0 && amountToman % 10 === 0;
}

export interface CorrelatedForAppOrderMatch {
  reason: ForAppUnmatchedCorrelationReason;
  order: PaymentOrderRow;
  confidence: 'high' | 'medium';
}

function isOrderSupersededByReceipt(order: Pick<PaymentOrderRow, 'metadata'>): boolean {
  const meta = parseOrderMetadataObject(order.metadata);
  return typeof meta.supersededByReceiptId === 'string' && meta.supersededByReceiptId.trim() !== '';
}

/**
 * Return up to `maxCandidates` ranked order candidates for an unmatched ForApp deposit,
 * strictly enforcing bank/card compatibility and protecting unrelated personal card
 * transfers from false correlation.
 */
export function correlateForAppDepositCandidates(params: {
  amountRial: number;
  amountToman: number | null;
  now: Date;
  recentOrders: readonly PaymentOrderRow[];
  bank?: string | null;
  payload?: Record<string, unknown>;
  maxCandidates?: number;
}): CorrelatedForAppOrderMatch[] {
  const { amountRial, amountToman, now, recentOrders, bank, payload } = params;
  const maxCandidates = Math.max(1, params.maxCandidates ?? MAX_FORAPP_CANDIDATES);
  const nowMs = now.getTime();

  // Require strict bank & card compatibility.
  // Sort newest-first deterministically so callers do not implicitly depend on query ordering.
  const compatibleOrders = recentOrders
    .filter(
      (order) =>
        areIranianBanksCompatible(bank, order.bankName, order.cardNumber) &&
        isForAppCardCompatible(payload ?? {}, order.cardNumber)
    )
    .sort((a, b) => new Date(b.createdAt).getTime() - new Date(a.createdAt).getTime());
  if (compatibleOrders.length === 0) {
    return [];
  }

  const results: CorrelatedForAppOrderMatch[] = [];
  const seenOrderIds = new Set<string>();
  const pushCandidate = (
    order: PaymentOrderRow,
    reason: ForAppUnmatchedCorrelationReason,
    confidence: 'high' | 'medium'
  ): boolean => {
    if (seenOrderIds.has(order.id)) return false;
    seenOrderIds.add(order.id);
    results.push({ reason, order, confidence });
    return results.length >= maxCandidates;
  };

  // 1. Exact unique payableAmount match on a recently expired/cancelled ForApp order (up to 48h).
  if (amountToman !== null && amountToman > 0) {
    for (const order of compatibleOrders) {
      const createdMs = new Date(order.createdAt).getTime();
      if (
        nowMs - createdMs <= FORAPP_EXACT_LATE_ORDER_LOOKBACK_MS &&
        order.payableAmount === amountToman
      ) {
        if (pushCandidate(order, 'late_or_cancelled_order', 'high')) return results;
      }
    }
  }

  // 2. Exact requestedAmount match (customer forgot the unique offset and transferred the round amount):
  //    Strictly match ONLY active unexpired `pending` orders first, then `expired` orders within a
  //    tight 30-minute grace window past `expiresAt` — NEVER `cancelled` orders or stale >30m expired
  //    orders, so unrelated personal round-amount transfers on the SIM remain cleanly `ignored`.
  if (amountToman !== null && amountToman > 0) {
    const activePendingMatches: PaymentOrderRow[] = [];
    const recentExpiredMatches: PaymentOrderRow[] = [];
    for (const order of compatibleOrders) {
      if (isOrderSupersededByReceipt(order)) continue;
      if (order.requestedAmount !== amountToman) continue;
      const expiresMs = new Date(order.expiresAt).getTime();
      if (order.status === 'pending' && expiresMs > nowMs) {
        activePendingMatches.push(order);
      } else if (
        (order.status === 'expired' || (order.status === 'pending' && expiresMs <= nowMs)) &&
        nowMs - expiresMs >= 0 &&
        nowMs - expiresMs <= FORAPP_ROUND_EXPIRED_GRACE_MS
      ) {
        recentExpiredMatches.push(order);
      }
    }
    const singleActive = activePendingMatches.length === 1 && recentExpiredMatches.length === 0;
    for (const order of activePendingMatches) {
      if (pushCandidate(order, 'exact_requested_amount', singleActive ? 'high' : 'medium')) {
        return results;
      }
    }
    for (const order of recentExpiredMatches) {
      if (pushCandidate(order, 'exact_requested_amount', 'medium')) return results;
    }
  }

  // 3. Classic 10x unit mistake: customer typed invoice Toman figure into Rial field (or added extra 0).
  for (const order of compatibleOrders) {
    if (isOrderSupersededByReceipt(order)) continue;
    const createdMs = new Date(order.createdAt).getTime();
    if (nowMs - createdMs > FORAPP_UNIT_MISTAKE_LOOKBACK_MS) continue;
    if (order.payableAmount === amountRial) {
      if (pushCandidate(order, 'rial_instead_of_toman', 'high')) return results;
    } else if (amountToman !== null && order.payableAmount * 10 === amountToman) {
      if (pushCandidate(order, 'extra_zero_rial', 'high')) return results;
    }
  }

  // 4. Digit typo near an ACTIVE unexpired pending ForApp order ONLY (never fuzzy-match
  //    cancelled/expired orders, and never fuzzy-match odd-Rial or `% 10 === 0` personal transfers).
  if (amountToman !== null && amountToman > 0 && amountToman % 10 !== 0) {
    for (const order of compatibleOrders) {
      if (isOrderSupersededByReceipt(order)) continue;
      if (order.status !== 'pending') continue;
      const expiresMs = new Date(order.expiresAt).getTime();
      if (expiresMs <= nowMs) continue;

      const nearPayable =
        Math.abs(amountToman - order.payableAmount) <= FORAPP_NEAR_AMOUNT_TOLERANCE_TOMAN;
      if (nearPayable) {
        if (pushCandidate(order, 'near_forapp_order', 'medium')) return results;
      }
    }
  }

  return results;
}

export function correlateUnmatchedForAppDeposit(params: {
  amountRial: number;
  amountToman: number | null;
  now: Date;
  recentOrders: readonly PaymentOrderRow[];
  bank?: string | null;
  payload?: Record<string, unknown>;
}): { reason: ForAppUnmatchedCorrelationReason; order: PaymentOrderRow } | null {
  const top = correlateForAppDepositCandidates({ ...params, maxCandidates: 1 })[0];
  return top ? { reason: top.reason, order: top.order } : null;
}

export function normalizeDigits(value: string): string {
  return value
    .replace(/[۰-۹]/gu, (d) => String(d.charCodeAt(0) - 0x06f0))
    .replace(/[٠-٩]/gu, (d) => String(d.charCodeAt(0) - 0x0660));
}

export function parseIntegerInput(value: unknown): number | null {
  if (typeof value === 'number') {
    return Number.isSafeInteger(value) ? value : null;
  }
  if (typeof value === 'string') {
    const cleaned = normalizeDigits(value)
      .replace(/[,_،٬\s]/gu, '')
      .trim();
    if (!/^-?\d+$/u.test(cleaned)) return null;
    try {
      return dbIntegerToSafeNumber(cleaned, 'integer_input');
    } catch {
      return null;
    }
  }
  return null;
}

/** Constant-time secret equality using fixed-length SHA-256 digests (no length oracle). */
export function timingSafeSecretEqual(
  received: string | undefined,
  expected: string | undefined
): boolean {
  if (!received || !expected) return false;
  const a = received.trim();
  const b = expected.trim();
  if (!a || !b) return false;
  const digestA = crypto.createHash('sha256').update(a, 'utf8').digest();
  const digestB = crypto.createHash('sha256').update(b, 'utf8').digest();
  return crypto.timingSafeEqual(digestA, digestB);
}

export function maskSecretTail(secret: string | undefined): string | null {
  if (!secret || !secret.trim()) return null;
  const trimmed = secret.trim();
  return trimmed.length <= 4 ? '••••' : `••••${trimmed.slice(-4)}`;
}

export function formatPaymentOrderShortId(orderId: string): string {
  const match = orderId.match(/_([a-zA-Z0-9]{4,8})$/u);
  if (match) return match[1]!;
  return orderId.length > 8 ? orderId.slice(-6) : orderId;
}

export function isPgUniqueViolation(err: unknown): boolean {
  if (!err || typeof err !== 'object') return false;
  const rec = err as { code?: unknown; cause?: unknown };
  if (rec.code === '23505') return true;
  if (rec.cause && typeof rec.cause === 'object') {
    return (rec.cause as { code?: unknown }).code === '23505';
  }
  return false;
}

/**
 * Validate explicit card/last-4 fields in a ForApp webhook payload (when present)
 * against the pending order's destination card number.
 */
export function isForAppCardCompatible(
  payload: Record<string, unknown>,
  orderCardNumber: string | null | undefined
): boolean {
  if (!orderCardNumber) return true;
  const expectedDigits = normalizeCardNumber(orderCardNumber);
  if (expectedDigits.length < 4) return true;

  const candidateFields = [
    payload.card,
    payload.card_number,
    payload.cardNumber,
    payload.destination_card,
    payload.dest_card,
    payload.card_last4,
    payload.last4,
  ];

  for (const raw of candidateFields) {
    if (typeof raw !== 'string' && typeof raw !== 'number') continue;
    const text = normalizeDigits(String(raw)).trim();
    if (!text) continue;

    const pureDigits = normalizeCardNumber(text);
    if (/^\d{12,24}$/u.test(pureDigits)) {
      if (pureDigits !== expectedDigits) return false;
      continue;
    }

    // Masked card format such as `603799******1234` or `****1234` or bare 4 digits `1234`
    const maskedMatch = /^(\d{4,6})?[\s*xX•-]*(\d{4})$/u.exec(text);
    if (maskedMatch) {
      const prefix = maskedMatch[1];
      const last4 = maskedMatch[2]!;
      if (!expectedDigits.endsWith(last4)) return false;
      if (prefix && !expectedDigits.startsWith(prefix)) return false;
      continue;
    }

    // Fail closed when an explicit non-empty card string has an unrecognized format.
    return false;
  }
  return true;
}

/**
 * Resolve the pinned sandbox flag stored on an order's metadata, falling back
 * to the current gateway default only for legacy orders without a pinned flag.
 */
export function resolvePinnedOrderSandbox(
  metadata: string | null | undefined,
  fallbackSandbox: boolean
): boolean {
  const meta = parseOrderMetadataObject(metadata);
  return typeof meta.sandbox === 'boolean' ? meta.sandbox : fallbackSandbox;
}

/**
 * Forward-only state machine guard for NOWPayments payment_orders transitions.
 * Prevents delayed/out-of-order IPNs from regressing `confirming` back to `pending`,
 * reopening `cancelled`/`failed` back to active states, or mutating `completed`.
 */
export function resolveForwardNowPaymentsStatus(
  currentStatus: string,
  proposedStatus: PaymentOrderStatus,
  options?: {
    previousActuallyPaid?: string | number | null;
    nextActuallyPaid?: string | number | null;
  }
): PaymentOrderStatus | null {
  if (currentStatus === 'completed') return null;
  if (proposedStatus === 'completed') return 'completed';

  if (currentStatus === 'pending') {
    return proposedStatus;
  }
  if (currentStatus === 'confirming') {
    if (proposedStatus === 'pending') return null;
    return proposedStatus;
  }
  if (currentStatus === 'partially_paid') {
    if (proposedStatus === 'pending') return null;
    if (proposedStatus === 'partially_paid') {
      const prevPaid =
        options?.previousActuallyPaid !== undefined && options?.previousActuallyPaid !== null
          ? Number(options.previousActuallyPaid)
          : Number.NaN;
      const nextPaid =
        options?.nextActuallyPaid !== undefined && options?.nextActuallyPaid !== null
          ? Number(options.nextActuallyPaid)
          : Number.NaN;
      if (Number.isFinite(prevPaid) && Number.isFinite(nextPaid) && nextPaid > prevPaid) {
        return 'partially_paid';
      }
      return null;
    }
    return proposedStatus;
  }
  if (currentStatus === 'expired') {
    if (proposedStatus === 'pending') return null;
    return proposedStatus;
  }
  if (currentStatus === 'cancelled' || currentStatus === 'failed') {
    // Only allow a verified `completed` (handled above) to settle a late payment;
    // ignore stale waiting/confirming/expired webhooks on cancelled/failed orders.
    return null;
  }
  return proposedStatus;
}

export interface SettlementVerificationResult {
  valid: boolean;
  reason?: string;
}

/**
 * Verify NOWPayments settlement financials before crediting a user wallet:
 *  - `priceCurrency` must be `'usd'`
 *  - `priceAmount` must meet or exceed the order's `fiatAmountUsd` (within $0.01 rounding)
 *  - `actuallyPaid` must meet or exceed `payAmount` (within 0.5% network-dust tolerance)
 */
export function verifyNowPaymentsSettlementIntegrity(
  order: Pick<PaymentOrderRow, 'fiatAmountUsd'>,
  verified: Pick<
    NowPaymentsPaymentDetail,
    'priceCurrency' | 'priceAmount' | 'payAmount' | 'actuallyPaid'
  >
): SettlementVerificationResult {
  const rawCurrency =
    typeof verified.priceCurrency === 'string' ? verified.priceCurrency.trim().toLowerCase() : '';
  if (rawCurrency !== 'usd') {
    return {
      valid: false,
      reason: rawCurrency
        ? `unexpected_price_currency:${rawCurrency}`
        : 'missing_usd_price_currency',
    };
  }

  const rawExpectedUsd =
    order.fiatAmountUsd !== null && order.fiatAmountUsd !== undefined
      ? String(order.fiatAmountUsd).trim()
      : '';
  const expectedUsd = rawExpectedUsd ? Number(rawExpectedUsd) : Number.NaN;
  if (!Number.isFinite(expectedUsd) || expectedUsd <= 0) {
    return { valid: false, reason: 'missing_or_invalid_expected_usd' };
  }

  const actualPrice = Number(verified.priceAmount);
  if (!Number.isFinite(actualPrice) || actualPrice <= 0 || actualPrice + 0.01 < expectedUsd) {
    return {
      valid: false,
      reason: `price_amount_below_expected:${String(verified.priceAmount)}<${String(order.fiatAmountUsd)}`,
    };
  }

  const rawPayAmount =
    verified.payAmount !== null && verified.payAmount !== undefined
      ? String(verified.payAmount).trim()
      : '';
  const rawActuallyPaid =
    verified.actuallyPaid !== null && verified.actuallyPaid !== undefined
      ? String(verified.actuallyPaid).trim()
      : '';
  if (!rawPayAmount || !rawActuallyPaid) {
    return { valid: false, reason: 'missing_crypto_pay_amounts' };
  }

  const expectedPay = Number(rawPayAmount);
  const actualPaid = Number(rawActuallyPaid);
  if (!Number.isFinite(expectedPay) || expectedPay <= 0) {
    return { valid: false, reason: `invalid_pay_amount:${rawPayAmount}` };
  }
  // Allow up to 0.5% tolerance for minor network fee/rounding dust, matching NOWPayments fixed-rate settlement.
  if (!Number.isFinite(actualPaid) || actualPaid <= 0 || actualPaid < expectedPay * 0.995) {
    return {
      valid: false,
      reason: `actually_paid_below_pay_amount:${rawActuallyPaid}<${rawPayAmount}`,
    };
  }

  return { valid: true };
}
