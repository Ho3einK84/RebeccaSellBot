import crypto from 'node:crypto';
import type { PaymentOrderRow, PaymentOrderStatus } from '../../../infra/schema.js';
import type { NowPaymentsPaymentDetail } from '../../../infra/NowPaymentsClient.js';
import { dbIntegerToSafeNumber } from '../DbNumber.js';
import { normalizeCardNumber } from '../PaymentService.js';
import {
  FORAPP_EXACT_LATE_ORDER_LOOKBACK_MS,
  FORAPP_NEAR_AMOUNT_LOOKBACK_MS,
  FORAPP_NEAR_AMOUNT_TOLERANCE_TOMAN,
  FORAPP_UNIT_MISTAKE_LOOKBACK_MS,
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
  patch: { addTelegramMessageId?: number; manualHintSentAt?: string }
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
  return JSON.stringify(obj);
}

/**
 * Returns true when `amountToman` is a round thousand-Toman transfer (`% 1000 === 0`, e.g. 2,000,000 Toman).
 * Every automated ForApp order allocates a non-round unique offset (`payableAmount % 100 !== 0`),
 * so round deposits on the cardholder's personal SIM are unrelated non-bot transfers.
 */
export function isRoundForAppDepositToman(amountToman: number): boolean {
  return Number.isSafeInteger(amountToman) && amountToman > 0 && amountToman % 1_000 === 0;
}

export function correlateUnmatchedForAppDeposit(params: {
  amountRial: number;
  amountToman: number | null;
  now: Date;
  recentOrders: readonly PaymentOrderRow[];
}): { reason: ForAppUnmatchedCorrelationReason; order: PaymentOrderRow } | null {
  const { amountRial, amountToman, now, recentOrders } = params;
  const nowMs = now.getTime();

  // 1. Exact payableAmount match on a recently expired/cancelled ForApp order (up to 48h).
  if (amountToman !== null && amountToman > 0) {
    for (const order of recentOrders) {
      const createdMs = new Date(order.createdAt).getTime();
      if (
        nowMs - createdMs <= FORAPP_EXACT_LATE_ORDER_LOOKBACK_MS &&
        order.payableAmount === amountToman
      ) {
        return { reason: 'late_or_cancelled_order', order };
      }
    }
  }

  // 2. Classic 10x unit mistake: customer typed invoice Toman figure into Rial field (or added extra 0).
  for (const order of recentOrders) {
    const createdMs = new Date(order.createdAt).getTime();
    if (nowMs - createdMs > FORAPP_UNIT_MISTAKE_LOOKBACK_MS) continue;
    if (order.payableAmount === amountRial) {
      return { reason: 'rial_instead_of_toman', order };
    }
    if (amountToman !== null && order.payableAmount * 10 === amountToman) {
      return { reason: 'extra_zero_rial', order };
    }
  }

  // 3. Digit typo near an active or recently-active ForApp order (within 2h & ±2,000 Toman).
  const approxToman = amountToman ?? Math.floor(amountRial / 10);
  if (approxToman > 0) {
    for (const order of recentOrders) {
      const createdMs = new Date(order.createdAt).getTime();
      const expiresMs = new Date(order.expiresAt).getTime();
      const isRecent =
        nowMs - createdMs <= FORAPP_NEAR_AMOUNT_LOOKBACK_MS ||
        nowMs - expiresMs <= FORAPP_NEAR_AMOUNT_LOOKBACK_MS;
      if (!isRecent) continue;

      const nearPayable =
        Math.abs(approxToman - order.payableAmount) <= FORAPP_NEAR_AMOUNT_TOLERANCE_TOMAN;
      const nearRequested =
        Math.abs(approxToman - order.requestedAmount) <= FORAPP_NEAR_AMOUNT_TOLERANCE_TOMAN;
      if (nearPayable || nearRequested) {
        return {
          reason: amountToman === null ? 'rial_not_multiple_of_10' : 'near_forapp_order',
          order,
        };
      }
    }
  }

  return null;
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
    }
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
  proposedStatus: PaymentOrderStatus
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
  if (currentStatus === 'partially_paid' || currentStatus === 'expired') {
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
  if (rawCurrency && rawCurrency !== 'usd') {
    return { valid: false, reason: `unexpected_price_currency:${rawCurrency}` };
  }

  if (order.fiatAmountUsd !== null && order.fiatAmountUsd !== undefined) {
    const expectedUsd = Number(order.fiatAmountUsd);
    if (Number.isFinite(expectedUsd) && expectedUsd > 0) {
      if (rawCurrency !== 'usd') {
        return { valid: false, reason: 'missing_usd_price_currency' };
      }
      const actualPrice = Number(verified.priceAmount);
      if (!Number.isFinite(actualPrice) || actualPrice + 0.01 < expectedUsd) {
        return {
          valid: false,
          reason: `price_amount_below_expected:${String(verified.priceAmount)}<${order.fiatAmountUsd}`,
        };
      }
    }
  }

  if (
    verified.payAmount !== null &&
    verified.payAmount !== undefined &&
    verified.actuallyPaid !== null &&
    verified.actuallyPaid !== undefined
  ) {
    const expectedPay = Number(verified.payAmount);
    const actualPaid = Number(verified.actuallyPaid);
    if (Number.isFinite(expectedPay) && expectedPay > 0) {
      // Allow up to 0.5% tolerance for minor network fee/rounding dust, matching NOWPayments fixed-rate settlement.
      if (!Number.isFinite(actualPaid) || actualPaid < expectedPay * 0.995) {
        return {
          valid: false,
          reason: `actually_paid_below_pay_amount:${verified.actuallyPaid}<${verified.payAmount}`,
        };
      }
    }
  }

  return { valid: true };
}
