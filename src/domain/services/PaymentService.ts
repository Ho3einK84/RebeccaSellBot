import crypto from 'node:crypto';
import { and, eq, gte, inArray, isNotNull, or } from 'drizzle-orm';
import { getDb, type DbTransaction } from '../../infra/db.js';
import { forappDeposits, paymentOrders, topupReceipts, users } from '../../infra/schema.js';
import type { TranslationService } from './TranslationService.js';
import type { WalletService } from './WalletService.js';
import { logger } from '../../infra/logger.js';
import {
  cardPaymentMinAccountDays,
  nowpaymentsEnabled,
  walletTransferEnabled,
  walletTransferMinAmount,
} from './FeatureSettings.js';

export type PaymentMethodType = 'manual' | 'automated';

export const MAX_BANK_CARDS = 20;
export const LEGACY_BANK_CARD_ID = 'legacy_default';

/** Short human-readable suffix of a receipt ID shared across Telegram and WebApp. */
export function formatReceiptShortId(receiptId: string): string {
  const match = receiptId.match(/_([a-zA-Z0-9]{4,8})$/u);
  if (match) return match[1]!;
  return receiptId.length > 8 ? receiptId.slice(-6) : receiptId;
}

export interface BankCardConfig {
  id: string;
  cardNumber: string;
  cardHolder: string;
  enabled: boolean;
  dailyCapToman?: number | null;
  bankName?: string;
  /** Optional VIP/group IDs restricted to this card; empty/omitted means public pool. */
  allowedGroupIds?: string[];
}

export type CardPaymentPolicy = 'allow' | 'block' | null;

export interface CardPaymentEligibilityResult {
  allowed: boolean;
  policy: CardPaymentPolicy;
  reason?: 'card_payment_blocked' | 'account_too_new';
  minAccountDays?: number;
  remainingDays?: number;
}

export interface BankCardStatus extends BankCardConfig {
  dailyUsageToman: number;
  remainingCapToman: number | null;
  isCapReached: boolean;
  detectedBankName?: string;
  luhnValid: boolean;
}

export interface SelectCardOptions {
  /** Requested top-up amount in Toman used to evaluate remaining daily cap. */
  amountToman?: number;
  /** Optional precomputed daily usage per card ID (or card number) in Toman. */
  dailyUsageByCardId?: ReadonlyMap<string, number> | Record<string, number>;
  /** Optional explicit rotation index for deterministic round-robin selection. */
  rotationIndex?: number;
  /** Optional timestamp for day-key calculation (defaults to now). */
  now?: Date;
  /** Optional user group ID for VIP-dedicated bank card scoping (falls back to public cards). */
  userGroupId?: string | null;
  /** Optional Telegram ID used by async selection to resolve the user's active group automatically. */
  telegramId?: number;
}

export interface UniquePayableAmountOptions {
  /** Direction of offset: 'deduct' (default) subtracts offset, 'add' adds offset. */
  mode?: 'deduct' | 'add';
  /** Minimum offset in Toman (default: 1). */
  minOffset?: number;
  /** Maximum offset in Toman (default: 999). */
  maxOffset?: number;
  /** Step granularity in Toman (default: 1). */
  step?: number;
  /** Existing pending receipt amounts to avoid colliding with (skips DB lookup when supplied). */
  existingPendingAmounts?: Iterable<number>;
  /** Additional amounts to exclude on top of DB/existing pending amounts (e.g. collided retries). */
  extraExcludedAmounts?: Iterable<number>;
  /** Lookback window in hours for DB pending receipt lookup (default: 24). */
  lookbackHours?: number;
  /** Cool-down window in minutes for expired/cancelled ForApp amounts (default: 45). */
  cooldownMinutes?: number;
  /** Optional transaction handle for consistent in-tx pending/cool-down lookup. */
  tx?: Pick<DbTransaction, 'select'>;
  /** Optional reference clock for cool-down/lookback calculations (defaults to now). */
  now?: Date;
  /** Optional deterministic RNG returning [0, 1). */
  random?: () => number;
  /** Skip DB lookup when existingPendingAmounts is omitted. */
  skipDbLookup?: boolean;
  /**
   * Optional positive integer (>= 2): disallow candidate payable amounts or offsets divisible
   * by this multiple (e.g. `10` ensures automated ForApp invoices always end in 1..9 Toman and
   * `offset % 10 !== 0`).
   */
  avoidRoundMultiplesOf?: number;
  /** Alias of `avoidRoundMultiplesOf`. */
  avoidMultiplesOf?: number;
}

export interface UniquePayableAmountAllocation {
  requestedAmount: number;
  payableAmount: number;
  offset: number;
  isUnique: boolean;
}

export interface PaymentInstructions {
  methodId: string;
  type: PaymentMethodType;
  cardId?: string;
  cardNumber?: string;
  cardHolder?: string;
  bankName?: string;
  instructions?: string;
  amount: number;
  orderId?: string;
  expiresAt?: string;
  paymentUrl?: string;
  fiatAmountUsd?: string;
  exchangeRateTomanPerUsd?: number;
  payableAmountRial?: number;
}

export interface PaymentProvider {
  readonly id: string;
  readonly type: PaymentMethodType;
  isEnabled(): boolean;
  getTitleKey(): string;
  getDescriptionKey(): string;
  getInstructions(params: { amount: number; telegramId: number }): Promise<PaymentInstructions>;
}

const LEGACY_CARD_ID = LEGACY_BANK_CARD_ID;
const DEFAULT_UNIQUE_MIN_OFFSET = 1;
const DEFAULT_UNIQUE_MAX_OFFSET = 999;
const DEFAULT_UNIQUE_STEP = 1;
const DEFAULT_PENDING_LOOKBACK_HOURS = 24;
/** Cool-down period before an expired/cancelled ForApp unique amount may be recycled. */
export const FORAPP_AMOUNT_COOLDOWN_MINUTES = 45;
const IRAN_TZ_OFFSET_MS = 3.5 * 60 * 60 * 1000;

interface IranianBankBinEntry {
  prefix: string;
  fa: string;
  en: string;
}

/**
 * Iranian Shetab BIN prefix directory.
 * Ordered with 8-digit sub-brands (e.g. Blu Bank) before 6-digit parent BINs.
 */
const IRANIAN_BANK_BINS: readonly IranianBankBinEntry[] = [
  { prefix: '62198619', fa: 'بلوبانک (سامان)', en: 'Blu Bank (Saman)' },
  { prefix: '603799', fa: 'بانک ملی', en: 'Bank Melli' },
  { prefix: '603769', fa: 'بانک صادرات', en: 'Bank Saderat' },
  { prefix: '610433', fa: 'بانک ملت', en: 'Bank Mellat' },
  { prefix: '991975', fa: 'بانک ملت', en: 'Bank Mellat' },
  { prefix: '621986', fa: 'بانک سامان', en: 'Saman Bank' },
  { prefix: '502229', fa: 'بانک پاسارگاد', en: 'Pasargad Bank' },
  { prefix: '639347', fa: 'بانک پاسارگاد', en: 'Pasargad Bank' },
  { prefix: '589210', fa: 'بانک سپه', en: 'Bank Sepah' },
  { prefix: '603770', fa: 'بانک کشاورزی', en: 'Keshavarzi Bank' },
  { prefix: '639217', fa: 'بانک کشاورزی', en: 'Keshavarzi Bank' },
  { prefix: '628023', fa: 'بانک مسکن', en: 'Bank Maskan' },
  { prefix: '589463', fa: 'بانک رفاه', en: 'Refah Bank' },
  { prefix: '627353', fa: 'بانک تجارت', en: 'Tejarat Bank' },
  { prefix: '585983', fa: 'بانک تجارت', en: 'Tejarat Bank' },
  { prefix: '627412', fa: 'بانک اقتصاد نوین', en: 'EN Bank' },
  { prefix: '622106', fa: 'بانک پارسیان', en: 'Parsian Bank' },
  { prefix: '639194', fa: 'بانک پارسیان', en: 'Parsian Bank' },
  { prefix: '627884', fa: 'بانک پارسیان', en: 'Parsian Bank' },
  { prefix: '627488', fa: 'بانک کارآفرین', en: 'Karafarin Bank' },
  { prefix: '502910', fa: 'بانک کارآفرین', en: 'Karafarin Bank' },
  { prefix: '639346', fa: 'بانک سینا', en: 'Sina Bank' },
  { prefix: '639607', fa: 'بانک سرمایه', en: 'Sarmayeh Bank' },
  { prefix: '636214', fa: 'بانک آینده', en: 'Ayandeh Bank' },
  { prefix: '502806', fa: 'بانک شهر', en: 'Shahr Bank' },
  { prefix: '504706', fa: 'بانک شهر', en: 'Shahr Bank' },
  { prefix: '502938', fa: 'بانک دی', en: 'Day Bank' },
  { prefix: '502908', fa: 'بانک توسعه تعاون', en: 'Tosee Taavon Bank' },
  { prefix: '627648', fa: 'بانک توسعه صادرات', en: 'Export Development Bank' },
  { prefix: '207177', fa: 'بانک توسعه صادرات', en: 'Export Development Bank' },
  { prefix: '627961', fa: 'بانک صنعت و معدن', en: 'Bank of Industry & Mine' },
  { prefix: '627760', fa: 'پست بانک', en: 'Post Bank' },
  { prefix: '606373', fa: 'بانک مهر ایران', en: 'Mehr Iran Bank' },
  { prefix: '504172', fa: 'بانک رسالت', en: 'Resalat Bank' },
  { prefix: '505416', fa: 'بانک گردشگری', en: 'Tourism Bank' },
  { prefix: '505785', fa: 'بانک ایران زمین', en: 'Iran Zamin Bank' },
  { prefix: '585947', fa: 'بانک خاورمیانه', en: 'Middle East Bank' },
  { prefix: '606256', fa: 'مؤسسه اعتباری ملل', en: 'Melal Credit' },
  { prefix: '628157', fa: 'مؤسسه اعتباری توسعه', en: 'Tosee Credit' },
  { prefix: '639599', fa: 'بانک قوامین', en: 'Ghavamin Bank' },
  { prefix: '627381', fa: 'بانک انصار', en: 'Ansar Bank' },
  { prefix: '636949', fa: 'بانک حکمت ایرانیان', en: 'Hekmat Bank' },
  { prefix: '505801', fa: 'مؤسسه کوثر', en: 'Kosar Credit' },
  { prefix: '636795', fa: 'بانک مرکزی', en: 'Central Bank' },
];

function normalizeDigits(value: string): string {
  return value
    .replace(/[۰-۹]/gu, (d) => String(d.charCodeAt(0) - 0x06f0))
    .replace(/[٠-٩]/gu, (d) => String(d.charCodeAt(0) - 0x0660));
}

/**
 * Normalize a raw bank card number by converting Persian/Arabic numerals,
 * stripping BiDi/zero-width marks (e.g. LRM copied from Telegram), spaces,
 * and common separators (`-`, `–`, `—`, `−`, `_`, `.`).
 */
export function normalizeCardNumber(raw: string): string {
  return normalizeDigits(raw)
    .replace(/[\u200b-\u200f\u202a-\u202e\u2066-\u2069\ufeff]/gu, '')
    .replace(/[\s\-–—−_.]/gu, '')
    .trim();
}

export function isValidBankCardNumber(raw: string): boolean {
  const normalized = normalizeCardNumber(raw);
  return /^\d{12,24}$/u.test(normalized);
}

/** Standard Mod-10 (Luhn) checksum verification for bank card numbers. */
export function isValidLuhnCardNumber(raw: string): boolean {
  const digits = normalizeCardNumber(raw);
  if (!/^\d{12,24}$/u.test(digits)) return false;

  let sum = 0;
  let shouldDouble = false;
  for (let i = digits.length - 1; i >= 0; i -= 1) {
    let n = digits.charCodeAt(i) - 48;
    if (shouldDouble) {
      n *= 2;
      if (n > 9) n -= 9;
    }
    sum += n;
    shouldDouble = !shouldDouble;
  }
  return sum % 10 === 0;
}

/** Auto-detect Iranian Shetab bank name from card BIN prefix. */
export function detectIranianBankName(
  rawCardNumber: string,
  locale: 'fa' | 'en' = 'fa'
): string | undefined {
  const digits = normalizeCardNumber(rawCardNumber);
  if (digits.length < 6) return undefined;
  for (const entry of IRANIAN_BANK_BINS) {
    if (digits.startsWith(entry.prefix)) {
      return locale === 'en' ? entry.en : entry.fa;
    }
  }
  return undefined;
}

const IRANIAN_BANK_CANONICAL_ALIASES: ReadonlyArray<{ id: string; tokens: readonly string[] }> = [
  // Blu Bank is a sub-brand of Saman Bank (BIN 62198619 -> 621986); treat both as `saman`.
  { id: 'saman', tokens: ['بلوبانک', 'بلو بانک', 'بلو', 'blubank', 'blu bank', 'سامان', 'saman'] },
  { id: 'melli', tokens: ['ملی', 'melli', 'bmi'] },
  // Export Development Bank (توسعه صادرات) must precede Saderat (صادرات) to avoid substring mismatch.
  { id: 'edbi', tokens: ['توسعه صادرات', 'export development', 'edbi'] },
  { id: 'saderat', tokens: ['صادرات', 'saderat', 'bsi'] },
  { id: 'mellat', tokens: ['ملت', 'mellat'] },
  { id: 'pasargad', tokens: ['پاسارگاد', 'pasargad', 'bpi'] },
  { id: 'sepah', tokens: ['سپه', 'sepah'] },
  { id: 'keshavarzi', tokens: ['کشاورزی', 'keshavarzi', 'bki'] },
  { id: 'maskan', tokens: ['مسکن', 'maskan'] },
  { id: 'refah', tokens: ['رفاه', 'refah'] },
  { id: 'tejarat', tokens: ['تجارت', 'tejarat'] },
  { id: 'en', tokens: ['اقتصاد نوین', 'اقتصادنوین', 'eghtesad', 'en bank'] },
  { id: 'parsian', tokens: ['پارسیان', 'parsian'] },
  { id: 'karafarin', tokens: ['کارآفرین', 'کارافرین', 'karafarin'] },
  { id: 'sina', tokens: ['سینا', 'sina'] },
  { id: 'sarmayeh', tokens: ['سرمایه', 'sarmayeh'] },
  { id: 'ayandeh', tokens: ['آینده', 'اینده', 'ayandeh'] },
  { id: 'shahr', tokens: ['شهر', 'shahr'] },
  { id: 'day', tokens: ['بانک دی', 'day bank'] },
  { id: 'taavon', tokens: ['توسعه تعاون', 'taavon'] },
  { id: 'bim', tokens: ['صنعت و معدن', 'industry', 'bim'] },
  { id: 'post', tokens: ['پست بانک', 'پست', 'post bank'] },
  { id: 'mehr_iran', tokens: ['مهر ایران', 'مهرایران', 'mehr iran', 'qmb'] },
  { id: 'resalat', tokens: ['رسالت', 'resalat'] },
  { id: 'tourism', tokens: ['گردشگری', 'tourism', 'gardeshgari'] },
  { id: 'iranzamin', tokens: ['ایران زمین', 'ایرانزمین', 'iran zamin', 'iranzamin'] },
  { id: 'middle_east', tokens: ['خاورمیانه', 'middle east', 'khavarmianeh'] },
  { id: 'melal', tokens: ['ملل', 'melal'] },
  { id: 'tosee_credit', tokens: ['اعتباری توسعه', 'tosee credit'] },
  { id: 'ghavamin', tokens: ['قوامین', 'ghavamin'] },
  { id: 'ansar', tokens: ['انصار', 'ansar'] },
  { id: 'hekmat', tokens: ['حکمت', 'hekmat'] },
  { id: 'kosar', tokens: ['کوثر', 'kosar'] },
  { id: 'central', tokens: ['مرکزی', 'central bank'] },
];

function normalizeBankText(raw: string): string {
  return raw
    .replace(/ي/gu, 'ی')
    .replace(/ك/gu, 'ک')
    .replace(/[\u200b-\u200f\u202a-\u202e\ufeff]/gu, ' ')
    .replace(/[()[\].,_\-/]+/gu, ' ')
    .replace(/\s+/gu, ' ')
    .trim()
    .toLowerCase();
}

/** Resolve an Iranian bank name (Persian or English SMS label) to a canonical bank ID. */
export function canonicalizeIranianBankId(rawBankName: string | null | undefined): string | null {
  if (!rawBankName || typeof rawBankName !== 'string') return null;
  const normalized = normalizeBankText(rawBankName);
  if (!normalized) return null;
  if (normalized === 'دی' || normalized === 'day') return 'day';

  for (const entry of IRANIAN_BANK_CANONICAL_ALIASES) {
    for (const token of entry.tokens) {
      const normalizedToken = normalizeBankText(token);
      if (normalizedToken && normalized.includes(normalizedToken)) {
        return entry.id;
      }
    }
  }
  return null;
}

/**
 * Verify that an incoming ForApp SMS bank label is compatible with the pending
 * order's configured bank or card BIN. Returns `true` when either side lacks
 * recognizable bank info (to avoid false negatives on custom SMS templates),
 * and `false` whenever both resolve to distinct known Iranian banks.
 */
export function areIranianBanksCompatible(
  smsBank: string | null | undefined,
  orderBankName: string | null | undefined,
  orderCardNumber?: string | null
): boolean {
  const smsId = canonicalizeIranianBankId(smsBank);
  if (!smsId) return true;
  const orderId =
    canonicalizeIranianBankId(orderBankName) ??
    (orderCardNumber
      ? canonicalizeIranianBankId(detectIranianBankName(orderCardNumber, 'fa'))
      : null);
  if (!orderId) return true;
  return smsId === orderId;
}

/** Return a compact masked label such as `•••• 6846` for buttons and audit rows. */
export function maskCardNumberShort(rawCardNumber: string): string {
  const digits = normalizeCardNumber(rawCardNumber);
  if (digits.length >= 4) {
    return `•••• ${digits.slice(-4)}`;
  }
  return digits || '—';
}

export function generateBankCardId(existingCards: readonly Pick<BankCardConfig, 'id'>[]): string {
  const existingIds = new Set(existingCards.map((c) => c.id));
  for (let i = 1; i <= 999; i += 1) {
    const candidate = `card_${i}`;
    if (!existingIds.has(candidate)) return candidate;
  }
  return `c_${crypto.randomBytes(4).toString('hex')}`;
}

export function hasDuplicateCardNumber(
  cards: readonly BankCardConfig[],
  cardNumber: string,
  excludeCardId?: string
): boolean {
  const target = normalizeCardNumber(cardNumber);
  if (!target) return false;
  return cards.some(
    (card) => card.id !== excludeCardId && normalizeCardNumber(card.cardNumber) === target
  );
}

export function parseBankCardsJson(raw: string | null | undefined): BankCardConfig[] {
  if (!raw || typeof raw !== 'string') return [];
  const trimmed = raw.trim();
  if (!trimmed) return [];

  let parsed: unknown;
  try {
    parsed = JSON.parse(trimmed);
  } catch {
    return [];
  }

  if (!Array.isArray(parsed)) return [];

  const cards: BankCardConfig[] = [];
  const seenIds = new Set<string>();

  for (let i = 0; i < parsed.length; i += 1) {
    const item = parsed[i];
    if (!item || typeof item !== 'object') continue;
    const record = item as Record<string, unknown>;

    const rawId = typeof record.id === 'string' ? record.id.trim() : '';
    const rawCardNumber =
      typeof record.cardNumber === 'string' ? normalizeCardNumber(record.cardNumber) : '';
    const rawCardHolder = typeof record.cardHolder === 'string' ? record.cardHolder.trim() : '';

    if (!rawId || !rawCardNumber) continue;
    if (seenIds.has(rawId)) continue;
    seenIds.add(rawId);

    const enabled = record.enabled === undefined ? true : Boolean(record.enabled);

    let dailyCapToman: number | null = null;
    if (record.dailyCapToman !== undefined && record.dailyCapToman !== null) {
      const capNum =
        typeof record.dailyCapToman === 'number'
          ? record.dailyCapToman
          : typeof record.dailyCapToman === 'string'
            ? Number(
                normalizeDigits(record.dailyCapToman)
                  .replace(/[,_،٬\s]/gu, '')
                  .trim()
              )
            : Number.NaN;
      if (Number.isSafeInteger(capNum) && capNum > 0) {
        dailyCapToman = capNum;
      }
    }

    const bankName =
      typeof record.bankName === 'string' && record.bankName.trim().length > 0
        ? record.bankName.trim()
        : undefined;

    let allowedGroupIds: string[] | undefined;
    if (Array.isArray(record.allowedGroupIds)) {
      const cleaned = Array.from(
        new Set(
          record.allowedGroupIds
            .filter((g): g is string => typeof g === 'string' && g.trim().length > 0)
            .map((g) => g.trim())
        )
      );
      if (cleaned.length > 0) {
        allowedGroupIds = cleaned;
      }
    }

    cards.push({
      id: rawId,
      cardNumber: rawCardNumber,
      cardHolder: rawCardHolder,
      enabled,
      dailyCapToman,
      ...(bankName ? { bankName } : {}),
      ...(allowedGroupIds ? { allowedGroupIds } : {}),
    });
  }

  return cards;
}

export function serializeBankCardsJson(cards: readonly BankCardConfig[]): string {
  const sanitized = cards
    .filter((card) => Boolean(card.id?.trim()) && Boolean(normalizeCardNumber(card.cardNumber)))
    .map((card) => ({
      id: card.id.trim(),
      cardNumber: normalizeCardNumber(card.cardNumber),
      cardHolder: card.cardHolder.trim(),
      enabled: Boolean(card.enabled),
      dailyCapToman:
        card.dailyCapToman !== undefined &&
        card.dailyCapToman !== null &&
        Number.isSafeInteger(card.dailyCapToman) &&
        card.dailyCapToman > 0
          ? card.dailyCapToman
          : null,
      ...(card.bankName?.trim() ? { bankName: card.bankName.trim() } : {}),
      ...(Array.isArray(card.allowedGroupIds) && card.allowedGroupIds.length > 0
        ? {
            allowedGroupIds: Array.from(
              new Set(card.allowedGroupIds.map((g) => g.trim()).filter(Boolean))
            ),
          }
        : {}),
    }));
  return JSON.stringify(sanitized);
}

/**
 * Pure, collision-avoiding payable-amount allocator.
 *
 * Applies a small randomized upward offset (default +1..+999 Toman) so each
 * pending card-to-card transfer has an easily distinguishable amount without
 * ever leaving the customer short of their target package price or deficit.
 * Guarantees `payableAmount > 0` and avoids collisions with `existingPendingAmounts`.
 */
export function computeUniquePayableAmount(
  requestedAmount: number,
  existingPendingAmounts: Iterable<number>,
  options: Omit<
    UniquePayableAmountOptions,
    'existingPendingAmounts' | 'lookbackHours' | 'skipDbLookup'
  > = {}
): UniquePayableAmountAllocation {
  if (!Number.isSafeInteger(requestedAmount) || requestedAmount <= 0) {
    throw new Error('INVALID_TOPUP_AMOUNT');
  }

  const minOffset =
    options.minOffset !== undefined &&
    Number.isSafeInteger(options.minOffset) &&
    options.minOffset >= 1
      ? options.minOffset
      : DEFAULT_UNIQUE_MIN_OFFSET;
  const maxOffset =
    options.maxOffset !== undefined &&
    Number.isSafeInteger(options.maxOffset) &&
    options.maxOffset >= minOffset
      ? options.maxOffset
      : Math.max(minOffset, DEFAULT_UNIQUE_MAX_OFFSET);
  const step =
    options.step !== undefined && Number.isSafeInteger(options.step) && options.step >= 1
      ? options.step
      : DEFAULT_UNIQUE_STEP;
  const rawAvoidMultiple = options.avoidMultiplesOf ?? options.avoidRoundMultiplesOf;
  const avoidMultiple =
    rawAvoidMultiple !== undefined &&
    Number.isSafeInteger(rawAvoidMultiple) &&
    rawAvoidMultiple >= 2
      ? rawAvoidMultiple
      : null;
  const isDisallowedRound = (value: number, offsetValue?: number): boolean =>
    avoidMultiple !== null &&
    (value % avoidMultiple === 0 ||
      (offsetValue !== undefined && Math.abs(offsetValue) % avoidMultiple === 0));

  const preferredMode = options.mode ?? 'add';
  const effectiveMode: 'deduct' | 'add' =
    preferredMode === 'deduct' && requestedAmount <= minOffset ? 'add' : preferredMode;

  const pendingSet = new Set<number>();
  for (const value of existingPendingAmounts) {
    if (Number.isSafeInteger(value) && value > 0) {
      pendingSet.add(value);
    }
  }

  const effectiveMaxOffset =
    effectiveMode === 'deduct' ? Math.min(maxOffset, requestedAmount - 1) : maxOffset;

  const availableCandidates: Array<{ payableAmount: number; offset: number }> = [];
  for (let offset = minOffset; offset <= effectiveMaxOffset; offset += step) {
    const candidate =
      effectiveMode === 'deduct' ? requestedAmount - offset : requestedAmount + offset;
    if (
      candidate > 0 &&
      Number.isSafeInteger(candidate) &&
      !pendingSet.has(candidate) &&
      !isDisallowedRound(candidate, offset)
    ) {
      availableCandidates.push({
        payableAmount: candidate,
        offset: effectiveMode === 'deduct' ? -offset : offset,
      });
    }
  }

  if (availableCandidates.length > 0) {
    const pickedIndex =
      typeof options.random === 'function'
        ? Math.min(
            availableCandidates.length - 1,
            Math.max(0, Math.floor(options.random() * availableCandidates.length))
          )
        : crypto.randomInt(0, availableCandidates.length);
    const chosen = availableCandidates[pickedIndex]!;
    return {
      requestedAmount,
      payableAmount: chosen.payableAmount,
      offset: chosen.offset,
      isUnique: true,
    };
  }

  // All offsets in the primary band collided: expand cleanly above requestedAmount
  // so every concurrent transfer still gets a distinct payable amount.
  for (let extra = 1; extra <= 2_000; extra += 1) {
    const offset = maxOffset + extra * step;
    const candidate = requestedAmount + offset;
    if (
      Number.isSafeInteger(candidate) &&
      !pendingSet.has(candidate) &&
      !isDisallowedRound(candidate, offset)
    ) {
      return {
        requestedAmount,
        payableAmount: candidate,
        offset,
        isUnique: true,
      };
    }
  }

  return {
    requestedAmount,
    payableAmount: requestedAmount,
    offset: 0,
    isUnique: !pendingSet.has(requestedAmount) && !isDisallowedRound(requestedAmount, 0),
  };
}

function resolveTehranDayKey(now: Date): string {
  const tehran = new Date(now.getTime() + IRAN_TZ_OFFSET_MS);
  const year = tehran.getUTCFullYear();
  const month = String(tehran.getUTCMonth() + 1).padStart(2, '0');
  const day = String(tehran.getUTCDate()).padStart(2, '0');
  return `${year}-${month}-${day}`;
}

export function resolveTehranDayStartUtc(now: Date = new Date()): Date {
  const tehran = new Date(now.getTime() + IRAN_TZ_OFFSET_MS);
  const midnightTehranAsUtcMs = Date.UTC(
    tehran.getUTCFullYear(),
    tehran.getUTCMonth(),
    tehran.getUTCDate(),
    0,
    0,
    0,
    0
  );
  return new Date(midnightTehranAsUtcMs - IRAN_TZ_OFFSET_MS);
}

function readCardUsage(
  usageSource: ReadonlyMap<string, number> | Record<string, number> | undefined,
  card: Pick<BankCardConfig, 'id' | 'cardNumber'>
): number {
  if (!usageSource) return 0;
  if (usageSource instanceof Map) {
    const byId = usageSource.get(card.id) ?? 0;
    const byNum = usageSource.get(card.cardNumber) ?? 0;
    return Math.max(byId, byNum);
  }
  const record = usageSource as Record<string, number>;
  const byId = record[card.id] ?? 0;
  const byNum = record[card.cardNumber] ?? 0;
  return Math.max(byId, byNum);
}

export class CardToCardPaymentProvider implements PaymentProvider {
  readonly id = 'card_to_card';
  readonly type: PaymentMethodType = 'manual';

  constructor(
    private readonly translationService: TranslationService,
    private readonly cardSelector?: (
      options?: SelectCardOptions
    ) => BankCardConfig | null | Promise<BankCardConfig | null>
  ) {}

  isEnabled(): boolean {
    const configured = parseBankCardsJson(
      this.translationService.getSetting('bank_cards_json', '[]')
    );
    if (configured.some((card) => card.enabled)) {
      return true;
    }
    const cardNumber = normalizeCardNumber(this.translationService.getSetting('card_number', ''));
    return cardNumber.length > 0;
  }

  getTitleKey(): string {
    return 'payment_method_card_to_card';
  }

  getDescriptionKey(): string {
    return 'payment_method_card_to_card_desc';
  }

  async getInstructions(params: {
    amount: number;
    telegramId: number;
  }): Promise<PaymentInstructions> {
    const configured = parseBankCardsJson(
      this.translationService.getSetting('bank_cards_json', '[]')
    );
    const hasEnabledConfigured = configured.some((card) => card.enabled);

    const selected =
      (await this.cardSelector?.({ amountToman: params.amount, telegramId: params.telegramId })) ??
      null;
    if (selected && selected.id !== LEGACY_CARD_ID) {
      return {
        methodId: this.id,
        type: this.type,
        cardId: selected.id,
        cardNumber: selected.cardNumber || undefined,
        cardHolder: selected.cardHolder || undefined,
        ...(selected.bankName ? { bankName: selected.bankName } : {}),
        amount: params.amount,
      };
    }

    // Never bypass configured multi-card daily caps by silently falling back to the legacy card.
    if (hasEnabledConfigured) {
      return {
        methodId: this.id,
        type: this.type,
        amount: params.amount,
      };
    }

    const cardNumber = normalizeCardNumber(this.translationService.getSetting('card_number', ''));
    const cardHolder = this.translationService.getSetting('card_holder', '').trim();

    return {
      methodId: this.id,
      type: this.type,
      cardNumber: cardNumber || undefined,
      cardHolder: cardHolder || undefined,
      amount: params.amount,
    };
  }
}

export class NowPaymentsPaymentProvider implements PaymentProvider {
  readonly id = 'nowpayments';
  readonly type: PaymentMethodType = 'automated';

  constructor(
    private readonly translationService: TranslationService,
    private readonly invoiceInstructionFactory?: (params: {
      amount: number;
      telegramId: number;
    }) => Promise<PaymentInstructions>,
    private readonly isEnabledOverride?: () => boolean
  ) {}

  isEnabled(): boolean {
    if (this.isEnabledOverride) {
      return this.isEnabledOverride();
    }
    if (!nowpaymentsEnabled(this.translationService)) return false;
    const encryptedKey = this.translationService
      .getSetting('nowpayments_api_key_encrypted', '')
      .trim();
    const encryptedIpnSecret = this.translationService
      .getSetting('nowpayments_ipn_secret_encrypted', '')
      .trim();
    return encryptedKey.length > 0 && encryptedIpnSecret.length > 0;
  }

  getTitleKey(): string {
    return 'payment_method_nowpayments';
  }

  getDescriptionKey(): string {
    return 'payment_method_nowpayments_desc';
  }

  async getInstructions(params: {
    amount: number;
    telegramId: number;
  }): Promise<PaymentInstructions> {
    if (this.invoiceInstructionFactory) {
      return this.invoiceInstructionFactory(params);
    }
    return {
      methodId: this.id,
      type: this.type,
      amount: params.amount,
    };
  }
}

export interface PaymentConfiguration {
  cardNumber: string;
  cardHolder: string;
  walletTransferEnabled: boolean;
  walletTransferMinAmount: number;
}

export class PaymentService {
  private readonly providers = new Map<string, PaymentProvider>();
  private rotationCounter = 0;
  private dailyUsageDayKey = '';
  private readonly dailyUsageByCard = new Map<string, number>();

  constructor(
    private readonly translationService: TranslationService,
    public readonly walletService?: WalletService
  ) {
    this.registerProvider(
      new CardToCardPaymentProvider(translationService, (opts) =>
        this.selectCardForTopupWithDailyCaps(opts)
      )
    );
    this.registerProvider(new NowPaymentsPaymentProvider(translationService));
  }

  registerProvider(provider: PaymentProvider): void {
    this.providers.set(provider.id, provider);
    logger.debug({ providerId: provider.id }, 'Payment provider registered');
  }

  getProvider(id: string): PaymentProvider | undefined {
    return this.providers.get(id);
  }

  getAvailableProviders(): PaymentProvider[] {
    return Array.from(this.providers.values()).filter((p) => p.isEnabled());
  }

  getAllProviders(): PaymentProvider[] {
    return Array.from(this.providers.values());
  }

  getPaymentConfiguration(): PaymentConfiguration {
    return {
      cardNumber: this.translationService.getSetting('card_number', ''),
      cardHolder: this.translationService.getSetting('card_holder', ''),
      walletTransferEnabled: walletTransferEnabled(this.translationService),
      walletTransferMinAmount: walletTransferMinAmount(this.translationService),
    };
  }

  async updatePaymentConfiguration(updates: Partial<PaymentConfiguration>): Promise<void> {
    const entries: Record<string, string> = {};

    if (updates.cardNumber !== undefined) {
      entries.card_number = normalizeCardNumber(updates.cardNumber);
    }
    if (updates.cardHolder !== undefined) {
      entries.card_holder = updates.cardHolder.trim();
    }
    if (updates.walletTransferEnabled !== undefined) {
      entries.wallet_transfer_enabled = updates.walletTransferEnabled ? 'true' : 'false';
    }
    if (updates.walletTransferMinAmount !== undefined) {
      if (
        !Number.isSafeInteger(updates.walletTransferMinAmount) ||
        updates.walletTransferMinAmount < 1
      ) {
        throw new Error('INVALID_WALLET_TRANSFER_MIN_AMOUNT');
      }
      entries.wallet_transfer_min_amount = String(updates.walletTransferMinAmount);
    }

    if (Object.keys(entries).length > 0) {
      await this.translationService.updateSettings(entries);
    }
  }

  /** Return all bank cards parsed from `bank_cards_json`. */
  getConfiguredBankCards(): BankCardConfig[] {
    return parseBankCardsJson(this.translationService.getSetting('bank_cards_json', '[]'));
  }

  /** Return legacy fallback card from `card_number` / `card_holder` if configured. */
  getLegacyDefaultCard(locale: 'fa' | 'en' = 'fa'): BankCardConfig | null {
    const legacyCardNumber = normalizeCardNumber(
      this.translationService.getSetting('card_number', '')
    );
    if (!legacyCardNumber) {
      return null;
    }
    const detectedBank = detectIranianBankName(legacyCardNumber, locale);
    return {
      id: LEGACY_CARD_ID,
      cardNumber: legacyCardNumber,
      cardHolder: this.translationService.getSetting('card_holder', '').trim(),
      enabled: true,
      dailyCapToman: null,
      ...(detectedBank ? { bankName: detectedBank } : {}),
    };
  }

  /**
   * Return active bank cards, falling back to legacy `card_number` / `card_holder`
   * when `bank_cards_json` is empty or contains no enabled cards.
   */
  getActiveBankCards(): BankCardConfig[] {
    const enabledConfigured = this.getConfiguredBankCards().filter((card) => card.enabled);
    if (enabledConfigured.length > 0) {
      return enabledConfigured;
    }

    const legacyCardNumber = normalizeCardNumber(
      this.translationService.getSetting('card_number', '')
    );
    if (!legacyCardNumber) {
      return [];
    }

    return [
      {
        id: LEGACY_CARD_ID,
        cardNumber: legacyCardNumber,
        cardHolder: this.translationService.getSetting('card_holder', '').trim(),
        enabled: true,
        dailyCapToman: null,
      },
    ];
  }

  /** Persist validated multi-card list into `bank_cards_json`. */
  async updateBankCards(cards: readonly BankCardConfig[]): Promise<void> {
    await this.translationService.updateSettings({
      bank_cards_json: serializeBankCardsJson(cards),
    });
  }

  /** Record today's top-up volume against a card for daily-cap rotation tracking. */
  recordCardDailyUsage(cardId: string, amountToman: number, now: Date = new Date()): void {
    if (!cardId.trim() || !Number.isSafeInteger(amountToman) || amountToman <= 0) return;
    this.ensureDailyUsageWindow(now);
    const current = this.dailyUsageByCard.get(cardId) ?? 0;
    this.dailyUsageByCard.set(cardId, current + amountToman);
  }

  /** Read in-memory daily usage tracked for a card ID on the given day. */
  getCardDailyUsage(cardId: string, now: Date = new Date()): number {
    this.ensureDailyUsageWindow(now);
    return this.dailyUsageByCard.get(cardId) ?? 0;
  }

  /**
   * Load today's (Tehran day) card volume from PostgreSQL (`pending` + `approved` receipts
   * plus active/completed ForApp orders) as the authoritative source of truth so voided or
   * rejected receipts drop out immediately. Falls back to in-memory tracked volume only when
   * DB is uninitialized in isolated unit tests.
   */
  async getTodayCardUsageMap(now: Date = new Date()): Promise<Map<string, number>> {
    this.ensureDailyUsageWindow(now);
    const dayStartUtc = resolveTehranDayStartUtc(now);

    try {
      const db = getDb();
      const rows = await db
        .select({
          cardId: topupReceipts.cardId,
          cardNumber: topupReceipts.cardNumber,
          amount: topupReceipts.amount,
        })
        .from(topupReceipts)
        .where(
          and(
            inArray(topupReceipts.status, ['pending', 'approved']),
            gte(topupReceipts.createdAt, dayStartUtc),
            or(isNotNull(topupReceipts.cardId), isNotNull(topupReceipts.cardNumber))
          )
        );

      const dbById = new Map<string, number>();
      const dbByNumber = new Map<string, number>();

      for (const row of rows) {
        const amount = Number(row.amount);
        if (!Number.isFinite(amount) || amount <= 0) continue;
        const cid = row.cardId?.trim();
        const cnum = row.cardNumber ? normalizeCardNumber(row.cardNumber) : '';
        if (cid) {
          dbById.set(cid, (dbById.get(cid) ?? 0) + amount);
        }
        if (cnum) {
          dbByNumber.set(cnum, (dbByNumber.get(cnum) ?? 0) + amount);
        }
      }

      // Include today's active/completed automated ForApp card orders in daily cap tracking.
      try {
        const orderRows = await db
          .select({
            cardId: paymentOrders.cardId,
            cardNumber: paymentOrders.cardNumber,
            amount: paymentOrders.payableAmount,
          })
          .from(paymentOrders)
          .where(
            and(
              eq(paymentOrders.provider, 'forapp_card'),
              inArray(paymentOrders.status, ['pending', 'completed']),
              gte(paymentOrders.createdAt, dayStartUtc),
              or(isNotNull(paymentOrders.cardId), isNotNull(paymentOrders.cardNumber))
            )
          );

        for (const row of orderRows) {
          const amount = Number(row.amount);
          if (!Number.isFinite(amount) || amount <= 0) continue;
          const cid = row.cardId?.trim();
          const cnum = row.cardNumber ? normalizeCardNumber(row.cardNumber) : '';
          if (cid) {
            dbById.set(cid, (dbById.get(cid) ?? 0) + amount);
          }
          if (cnum) {
            dbByNumber.set(cnum, (dbByNumber.get(cnum) ?? 0) + amount);
          }
        }
      } catch (orderErr) {
        logger.debug(
          { err: orderErr },
          'Could not query DB for today ForApp card orders; continuing with receipt totals'
        );
      }

      // Include today's manually matched ForApp deposits that are not already counted
      // via a today-created pending/completed `payment_orders` row.
      try {
        const manualMatchedRows = await db
          .select({
            amountToman: forappDeposits.amountToman,
            amountRial: forappDeposits.amountRial,
            bank: forappDeposits.bank,
            matchedOrderId: forappDeposits.matchedOrderId,
            orderCardId: paymentOrders.cardId,
            orderCardNumber: paymentOrders.cardNumber,
            orderStatus: paymentOrders.status,
            orderCreatedAt: paymentOrders.createdAt,
          })
          .from(forappDeposits)
          .leftJoin(paymentOrders, eq(forappDeposits.matchedOrderId, paymentOrders.id))
          .where(
            and(
              eq(forappDeposits.status, 'manual_matched'),
              gte(forappDeposits.updatedAt, dayStartUtc)
            )
          );

        const activeCards = this.getActiveBankCards();
        for (const row of manualMatchedRows) {
          // Avoid double-counting deposits whose linked order was already counted in the query above.
          if (
            row.matchedOrderId &&
            (row.orderStatus === 'completed' || row.orderStatus === 'pending') &&
            row.orderCreatedAt &&
            new Date(row.orderCreatedAt).getTime() >= dayStartUtc.getTime()
          ) {
            continue;
          }

          const amount =
            row.amountToman !== null && row.amountToman !== undefined
              ? Number(row.amountToman)
              : row.amountRial !== null && row.amountRial !== undefined
                ? Math.floor(Number(row.amountRial) / 10)
                : 0;
          if (!Number.isFinite(amount) || amount <= 0) continue;

          let cid = row.orderCardId?.trim() ?? '';
          let cnum = row.orderCardNumber ? normalizeCardNumber(row.orderCardNumber) : '';
          if (!cid && !cnum && activeCards.length > 0) {
            const matchedCards = row.bank
              ? activeCards.filter((card) =>
                  areIranianBanksCompatible(row.bank, card.bankName, card.cardNumber)
                )
              : activeCards;
            if (matchedCards.length === 1) {
              cid = matchedCards[0]!.id;
              cnum = normalizeCardNumber(matchedCards[0]!.cardNumber);
            }
          }
          if (cid) {
            dbById.set(cid, (dbById.get(cid) ?? 0) + amount);
          }
          if (cnum) {
            dbByNumber.set(cnum, (dbByNumber.get(cnum) ?? 0) + amount);
          }
        }
      } catch (depositErr) {
        logger.debug(
          { err: depositErr },
          'Could not query DB for today manual_matched ForApp deposits; continuing'
        );
      }

      this.dailyUsageByCard.clear();
      const dbUsage = new Map<string, number>();
      for (const [key, total] of dbById) {
        this.dailyUsageByCard.set(key, total);
        dbUsage.set(key, total);
      }
      for (const [key, total] of dbByNumber) {
        dbUsage.set(key, Math.max(dbUsage.get(key) ?? 0, total));
      }
      return dbUsage;
    } catch (err) {
      logger.debug({ err }, 'Could not query DB for today card usage; using in-memory usage map');
      return new Map<string, number>(this.dailyUsageByCard);
    }
  }

  /** Return all configured bank cards enriched with today's usage, remaining cap, and BIN metadata. */
  async getBankCardsWithDailyUsage(
    now: Date = new Date(),
    locale: 'fa' | 'en' = 'fa'
  ): Promise<BankCardStatus[]> {
    const cards = this.getConfiguredBankCards();
    const usageMap = await this.getTodayCardUsageMap(now);

    return cards.map((card) => {
      const dailyUsageToman = readCardUsage(usageMap, card);
      const remainingCapToman =
        card.dailyCapToman != null ? Math.max(0, card.dailyCapToman - dailyUsageToman) : null;
      const isCapReached = card.dailyCapToman != null && dailyUsageToman >= card.dailyCapToman;
      const detectedBankName = detectIranianBankName(card.cardNumber, locale);
      return {
        ...card,
        dailyUsageToman,
        remainingCapToman,
        isCapReached,
        ...(detectedBankName ? { detectedBankName } : {}),
        luhnValid: isValidLuhnCardNumber(card.cardNumber),
      };
    });
  }

  /** Check whether a specific card still has remaining daily capacity for `amountToman`. */
  canCardAcceptAmount(
    card: BankCardConfig,
    amountToman: number,
    dailyUsageByCardId?: ReadonlyMap<string, number> | Record<string, number>,
    now: Date = new Date()
  ): boolean {
    if (!card.enabled) return false;
    if (card.dailyCapToman == null) return true;
    this.ensureDailyUsageWindow(now);
    const usageSource = dailyUsageByCardId ?? this.dailyUsageByCard;
    const usedToday = readCardUsage(usageSource, card);
    if (usedToday >= card.dailyCapToman) return false;
    const requested = Number.isSafeInteger(amountToman) && amountToman > 0 ? amountToman : 0;
    return usedToday + requested <= card.dailyCapToman;
  }

  /**
   * Select an enabled bank card for a top-up with optional daily-cap enforcement
   * and round-robin rotation. Falls back to legacy `card_number`/`card_holder`
   * when `bank_cards_json` is empty or has no enabled cards.
   */
  selectCardForTopup(options: SelectCardOptions = {}): BankCardConfig | null {
    const activeCards = this.getActiveBankCards();
    if (activeCards.length === 0) return null;

    const now = options.now ?? new Date();
    this.ensureDailyUsageWindow(now);
    const usageSource = options.dailyUsageByCardId ?? this.dailyUsageByCard;
    const requestedAmount =
      options.amountToman !== undefined &&
      Number.isSafeInteger(options.amountToman) &&
      options.amountToman > 0
        ? options.amountToman
        : 0;

    const capEligible = (card: BankCardConfig): boolean => {
      if (card.dailyCapToman == null) return true;
      const usedToday = readCardUsage(usageSource, card);
      if (usedToday >= card.dailyCapToman) return false;
      return usedToday + requestedAmount <= card.dailyCapToman;
    };

    const userGroupId = options.userGroupId?.trim() || null;
    const groupScopedEligible = userGroupId
      ? activeCards.filter(
          (card) =>
            Array.isArray(card.allowedGroupIds) &&
            card.allowedGroupIds.length > 0 &&
            card.allowedGroupIds.includes(userGroupId) &&
            capEligible(card)
        )
      : [];
    const publicEligible = activeCards.filter(
      (card) =>
        (!Array.isArray(card.allowedGroupIds) || card.allowedGroupIds.length === 0) &&
        capEligible(card)
    );

    const eligibleCards = groupScopedEligible.length > 0 ? groupScopedEligible : publicEligible;

    if (eligibleCards.length === 0) return null;

    const rawIndex =
      options.rotationIndex !== undefined && Number.isSafeInteger(options.rotationIndex)
        ? Math.abs(options.rotationIndex)
        : this.rotationCounter++;

    return eligibleCards[rawIndex % eligibleCards.length]!;
  }

  /**
   * Resolve a user's active (non-expired) group ID from PostgreSQL for
   * VIP-dedicated bank card scoping. Non-fatal if DB is unavailable.
   */
  async resolveActiveUserGroupId(
    telegramId: number,
    now: Date = new Date()
  ): Promise<string | null> {
    try {
      const [row] = await getDb()
        .select({ groupId: users.groupId, groupExpiresAt: users.groupExpiresAt })
        .from(users)
        .where(eq(users.telegramId, telegramId))
        .limit(1);
      if (!row?.groupId) return null;
      if (row.groupExpiresAt && new Date(row.groupExpiresAt).getTime() <= now.getTime()) {
        return null;
      }
      return row.groupId;
    } catch {
      return null;
    }
  }

  /**
   * Evaluate whether a user is allowed to use Card-to-Card / ForApp payments.
   * - `card_payment_policy = 'block'` -> blocked (user can still use crypto / bot).
   * - `card_payment_policy = 'allow'` -> explicitly whitelisted (bypasses minAccountDays).
   * - `card_payment_policy = null` -> enforces `card_payment_min_account_days` when > 0.
   */
  async evaluateCardPaymentEligibility(
    telegramId: number,
    now: Date = new Date()
  ): Promise<CardPaymentEligibilityResult> {
    const minDays =
      typeof this.translationService?.getSetting === 'function'
        ? cardPaymentMinAccountDays(this.translationService)
        : 0;
    try {
      const [row] = await getDb()
        .select({
          cardPaymentPolicy: users.cardPaymentPolicy,
          createdAt: users.createdAt,
        })
        .from(users)
        .where(eq(users.telegramId, telegramId))
        .limit(1);

      const policy: CardPaymentPolicy =
        row?.cardPaymentPolicy === 'allow' || row?.cardPaymentPolicy === 'block'
          ? row.cardPaymentPolicy
          : null;

      if (policy === 'block') {
        return { allowed: false, policy: 'block', reason: 'card_payment_blocked' };
      }
      if (policy === 'allow') {
        return { allowed: true, policy: 'allow' };
      }
      if (minDays > 0 && row?.createdAt) {
        const ageMs = now.getTime() - new Date(row.createdAt).getTime();
        const ageDays = ageMs / 86_400_000;
        if (ageDays < minDays) {
          return {
            allowed: false,
            policy: null,
            reason: 'account_too_new',
            minAccountDays: minDays,
            remainingDays: Math.max(1, Math.ceil(minDays - ageDays)),
          };
        }
      }
      return { allowed: true, policy: null };
    } catch (err) {
      if (err instanceof Error && err.message.includes('Database not initialized')) {
        // Isolated unit tests without an initialized DB pool
        return { allowed: true, policy: null };
      }
      logger.warn({ err, telegramId }, 'Card payment eligibility DB check failed; failing closed');
      return { allowed: false, policy: null, reason: 'card_payment_blocked' };
    }
  }

  /**
   * Returns true if the given card is in the public pool OR scoped to the user's active VIP group.
   */
  async isCardAllowedForUser(
    card: BankCardConfig,
    telegramId: number,
    now = new Date()
  ): Promise<boolean> {
    if (!Array.isArray(card.allowedGroupIds) || card.allowedGroupIds.length === 0) {
      return true;
    }
    const groupId = await this.resolveActiveUserGroupId(telegramId, now);
    return Boolean(groupId && card.allowedGroupIds.includes(groupId));
  }

  /**
   * Async variant of `selectCardForTopup` that hydrates today's usage from PostgreSQL
   * before evaluating `dailyCapToman`, and automatically scopes VIP group cards when
   * `telegramId` is provided without an explicit `userGroupId`.
   */
  async selectCardForTopupWithDailyCaps(
    options: SelectCardOptions = {}
  ): Promise<BankCardConfig | null> {
    const now = options.now ?? new Date();
    const hasScopedCards = this.getActiveBankCards().some(
      (c) => Array.isArray(c.allowedGroupIds) && c.allowedGroupIds.length > 0
    );
    const resolvedGroupId =
      options.userGroupId !== undefined
        ? options.userGroupId
        : options.telegramId !== undefined && hasScopedCards
          ? await this.resolveActiveUserGroupId(options.telegramId, now)
          : undefined;
    if (options.dailyUsageByCardId !== undefined) {
      return this.selectCardForTopup({ ...options, userGroupId: resolvedGroupId, now });
    }
    const usageMap = await this.getTodayCardUsageMap(now);
    return this.selectCardForTopup({
      ...options,
      userGroupId: resolvedGroupId,
      dailyUsageByCardId: usageMap,
      now,
    });
  }

  /** Resolve a concise human-readable card label for receipt reviews and admin alerts. */
  resolveCardDisplayLabel(
    params: { cardId?: string | null; cardNumber?: string | null },
    locale: 'fa' | 'en' = 'fa'
  ): string | null {
    const configured = this.getConfiguredBankCards();
    const matched =
      (params.cardId ? configured.find((c) => c.id === params.cardId) : undefined) ??
      (params.cardNumber
        ? configured.find(
            (c) => normalizeCardNumber(c.cardNumber) === normalizeCardNumber(params.cardNumber!)
          )
        : undefined);

    const cardNumber =
      matched?.cardNumber ?? (params.cardNumber ? normalizeCardNumber(params.cardNumber) : '');
    if (!cardNumber) return null;

    const bankName = matched?.bankName || detectIranianBankName(cardNumber, locale);
    const holder =
      matched?.cardHolder ||
      (params.cardId === LEGACY_CARD_ID
        ? this.translationService.getSetting('card_holder', '').trim()
        : '');
    const masked = maskCardNumberShort(cardNumber);

    const parts: string[] = [];
    if (bankName) parts.push(bankName);
    parts.push(masked);
    if (holder) parts.push(holder);
    return parts.join(' · ');
  }

  /**
   * Allocate a unique payable amount for a manual or automated transfer by
   * avoiding collisions with pending receipts, active pending ForApp orders,
   * and recently expired/cancelled ForApp orders inside the cool-down window.
   */
  async allocateUniquePayableAmount(
    requestedAmount: number,
    options: UniquePayableAmountOptions = {}
  ): Promise<UniquePayableAmountAllocation> {
    let basePendingAmounts: Iterable<number>;

    if (options.existingPendingAmounts !== undefined) {
      basePendingAmounts = options.existingPendingAmounts;
    } else if (options.skipDbLookup) {
      basePendingAmounts = [];
    } else {
      basePendingAmounts = await this.loadRecentPendingReceiptAmounts(
        options.lookbackHours ?? DEFAULT_PENDING_LOOKBACK_HOURS,
        {
          tx: options.tx,
          now: options.now,
          cooldownMinutes: options.cooldownMinutes,
        }
      );
    }

    const combinedAmounts: Iterable<number> = options.extraExcludedAmounts
      ? [...basePendingAmounts, ...options.extraExcludedAmounts]
      : basePendingAmounts;

    return computeUniquePayableAmount(requestedAmount, combinedAmounts, options);
  }

  private async loadRecentPendingReceiptAmounts(
    lookbackHours: number,
    options: {
      tx?: Pick<DbTransaction, 'select'>;
      now?: Date;
      cooldownMinutes?: number;
    } = {}
  ): Promise<number[]> {
    const safeHours =
      Number.isFinite(lookbackHours) && lookbackHours > 0
        ? lookbackHours
        : DEFAULT_PENDING_LOOKBACK_HOURS;
    const safeCooldownMinutes =
      options.cooldownMinutes !== undefined &&
      Number.isFinite(options.cooldownMinutes) &&
      options.cooldownMinutes >= 0
        ? options.cooldownMinutes
        : FORAPP_AMOUNT_COOLDOWN_MINUTES;
    const now = options.now ?? new Date();
    const cutoff = new Date(now.getTime() - safeHours * 60 * 60 * 1000);
    const cooldownCutoff = new Date(now.getTime() - safeCooldownMinutes * 60 * 1000);
    const amounts: number[] = [];
    try {
      const db = options.tx ?? getDb();
      const rows = await db
        .select({ amount: topupReceipts.amount })
        .from(topupReceipts)
        .where(and(eq(topupReceipts.status, 'pending'), gte(topupReceipts.createdAt, cutoff)));
      for (const row of rows) {
        if (Number.isSafeInteger(row.amount) && row.amount > 0) {
          amounts.push(row.amount);
        }
      }
      try {
        const orderCondition =
          safeCooldownMinutes > 0
            ? or(
                eq(paymentOrders.status, 'pending'),
                and(
                  inArray(paymentOrders.status, ['expired', 'cancelled']),
                  gte(paymentOrders.updatedAt, cooldownCutoff)
                )
              )
            : eq(paymentOrders.status, 'pending');
        const orderRows = await db
          .select({ amount: paymentOrders.payableAmount })
          .from(paymentOrders)
          .where(and(eq(paymentOrders.provider, 'forapp_card'), orderCondition));
        for (const row of orderRows) {
          if (Number.isSafeInteger(row.amount) && row.amount > 0) {
            amounts.push(row.amount);
          }
        }
      } catch (orderErr) {
        if (options.tx) throw orderErr;
        logger.debug(
          { err: orderErr },
          'Could not load active ForApp pending order amounts; continuing with receipts set'
        );
      }
      return amounts;
    } catch (err) {
      if (options.tx) throw err;
      logger.warn(
        { err },
        'Could not load recent pending receipt amounts; continuing without DB set'
      );
      return [];
    }
  }

  private ensureDailyUsageWindow(now: Date): void {
    const dayKey = resolveTehranDayKey(now);
    if (this.dailyUsageDayKey !== dayKey) {
      this.dailyUsageDayKey = dayKey;
      this.dailyUsageByCard.clear();
    }
  }
}
