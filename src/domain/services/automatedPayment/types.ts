import type { ForAppDepositRow, PaymentOrderRow } from '../../../infra/schema.js';
import type {
  NowPaymentsClient,
  NowPaymentsPaymentDetail,
} from '../../../infra/NowPaymentsClient.js';
import type { ExchangeRateClient } from '../../../infra/ExchangeRateClient.js';
import type { NowPaymentsRateMode } from '../FeatureSettings.js';
import type { PaymentService } from '../PaymentService.js';
import type { TranslationService } from '../TranslationService.js';
import type { WalletService } from '../WalletService.js';
import type { UserGroupService } from '../UserGroupService.js';

export const FORAPP_WEBHOOK_PATH = '/api/webhooks/forapp';
export const NOWPAYMENTS_WEBHOOK_PATH = '/api/webhooks/nowpayments';
/** Delay after which pending ForApp invoices surface a manual-receipt fallback reminder (5 minutes). */
export const FORAPP_MANUAL_HINT_DELAY_MS = 5 * 60 * 1000;
/** Grace period past `expiresAt` before stuck `confirming` orders are automatically expired (24 hours). */
export const CONFIRMING_ORDER_GRACE_MS = 24 * 60 * 60 * 1000;

export const MIN_NOWPAYMENTS_USD = 0.5;
export const MAX_SAFE_INT = Number.MAX_SAFE_INTEGER;
export const MAX_ORDER_TELEGRAM_MESSAGE_IDS = 10;
/** Maximum transactional retry attempts when a concurrent ForApp unique payable_amount collides (23505). */
export const MAX_FORAPP_ALLOCATION_ATTEMPTS = 8;

/** Lookback window for matching late/cancelled exact ForApp order amounts (48 hours). */
export const FORAPP_EXACT_LATE_ORDER_LOOKBACK_MS = 48 * 60 * 60 * 1000;
/** Lookback window for 10x Rial/Toman unit-confusion correlation against ForApp orders (6 hours). */
export const FORAPP_UNIT_MISTAKE_LOOKBACK_MS = 6 * 60 * 60 * 1000;
/** Lookback window for digit-typo proximity correlation against recent ForApp orders (2 hours). */
export const FORAPP_NEAR_AMOUNT_LOOKBACK_MS = 2 * 60 * 60 * 1000;
/** Maximum Toman proximity band to treat a non-round deposit as a typo on a recent ForApp order. */
export const FORAPP_NEAR_AMOUNT_TOLERANCE_TOMAN = 2_000;

export class AutomatedPaymentError extends Error {
  constructor(
    public readonly code: string,
    message?: string
  ) {
    super(message ?? code);
    this.name = 'AutomatedPaymentError';
  }
}

export interface AutomatedPaymentServiceOptions {
  translationService: TranslationService;
  paymentService: PaymentService;
  walletService?: Pick<WalletService, 'invalidateUserCache'>;
  userGroupService?: Pick<
    UserGroupService,
    'getEffectiveUserPolicy' | 'getEffectiveUserPolicyInTx'
  >;
  credentialSecret: string;
  nowPaymentsClient?: NowPaymentsClient;
  exchangeRateClient?: ExchangeRateClient;
  resolvePublicBaseUrl?: () => string | undefined;
}

export interface ForAppAdminConfig {
  enabled: boolean;
  apiKeyConfigured: boolean;
  apiKeyMasked: string | null;
  orderExpiryMinutes: number;
  webhookUrl: string | null;
  unmatchedCount: number;
}

export interface NowPaymentsAdminConfig {
  enabled: boolean;
  sandbox: boolean;
  apiKeyConfigured: boolean;
  ipnSecretConfigured: boolean;
  rateMode: NowPaymentsRateMode;
  manualUsdRateToman: number;
  effectiveUsdRateToman: number;
  effectiveRateSource: 'auto' | 'manual' | 'fallback';
  minAmountToman: number;
  maxAmountToman: number;
  cashbackPercent: number;
  orderExpiryMinutes: number;
  webhookUrl: string | null;
}

export interface ResolvedUsdRate {
  rateToman: number;
  source: 'auto' | 'manual' | 'fallback';
  provider?: string;
  fetchedAt: Date;
}

export interface ForAppWebhookProcessResult {
  statusCode: number;
  outcome:
    | 'unauthorized'
    | 'invalid_payload'
    | 'disabled'
    | 'missing_idempotency_key'
    | 'test_ok'
    | 'duplicate'
    | 'ignored'
    | 'unmatched'
    | 'matched';
  enabled?: boolean;
  idempotencyKey?: string;
  /** Optional non-PII reason code when a webhook is ignored before DB insertion. */
  reason?: string;
  deposit?: ForAppDepositRow;
  order?: PaymentOrderRow;
  relatedOrder?: PaymentOrderRow;
  creditedAmount?: number;
  balanceAfter?: number;
}

export type ForAppUnmatchedCorrelationReason =
  | 'late_or_cancelled_order'
  | 'exact_requested_amount'
  | 'rial_instead_of_toman'
  | 'extra_zero_rial'
  | 'near_forapp_order'
  | 'rial_not_multiple_of_10';

export interface NowPaymentsIpnProcessResult {
  statusCode: number;
  outcome:
    | 'invalid_signature'
    | 'missing_payment_id'
    | 'not_configured'
    | 'order_not_found'
    | 'already_completed'
    | 'completed'
    | 'partially_paid'
    | 'expired'
    | 'failed'
    | 'in_progress'
    | 'sandbox_mismatch'
    | 'amount_mismatch'
    | 'payment_id_conflict';
  order?: PaymentOrderRow;
  paymentDetail?: NowPaymentsPaymentDetail;
  creditedAmount?: number;
  cashbackAmount?: number;
  balanceAfter?: number;
  newlyCompleted?: boolean;
}

export interface ManualMatchForAppDepositResult {
  deposit: ForAppDepositRow;
  telegramId: number;
  /** Alias of `telegramId` for callers expecting `userId`. */
  userId: number;
  creditedAmount: number;
  balanceAfter: number;
  walletTransactionId: string;
  relatedOrderId: string | null;
  relatedOrder: PaymentOrderRow | null;
  invoiceMessageIds: number[];
  invoiceMessageId: number | null;
  supersededReceiptIds: string[];
}
