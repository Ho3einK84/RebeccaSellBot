import crypto from 'node:crypto';
import { and, eq } from 'drizzle-orm';
import { getDb } from '../../../infra/db.js';
import {
  auditLogs,
  paymentOrders,
  topupReceipts,
  type PaymentOrderRow,
  type PaymentOrderStatus,
} from '../../../infra/schema.js';
import {
  verifyNowPaymentsSignature,
  type NowPaymentsClient,
  type NowPaymentsPaymentDetail,
} from '../../../infra/NowPaymentsClient.js';
import type { ExchangeRateClient } from '../../../infra/ExchangeRateClient.js';
import { logger } from '../../../infra/logger.js';
import { dbIntegerToSafeNumber } from '../DbNumber.js';
import {
  nowpaymentsCashbackPercent,
  nowpaymentsEnabled,
  nowpaymentsManualUsdRateToman,
  nowpaymentsMaxAmountToman,
  nowpaymentsMinAmountToman,
  nowpaymentsOrderExpiryMinutes,
  nowpaymentsRateMode,
  nowpaymentsSandbox,
  type NowPaymentsRateMode,
} from '../FeatureSettings.js';
import type { TranslationService } from '../TranslationService.js';
import type { WalletService } from '../WalletService.js';
import type { UserGroupService } from '../UserGroupService.js';
import {
  formatPaymentOrderShortId,
  isPgUniqueViolation,
  maskSecretTail,
  parseIntegerInput,
  parseOrderMetadataObject,
  resolveForwardNowPaymentsStatus,
  resolvePinnedOrderSandbox,
  verifyNowPaymentsSettlementIntegrity,
} from './helpers.js';
import {
  AutomatedPaymentError,
  MAX_SAFE_INT,
  MIN_NOWPAYMENTS_USD,
  type NowPaymentsAdminConfig,
  type NowPaymentsConnectionTestResult,
  type NowPaymentsIpnProcessResult,
  type ResolvedUsdRate,
} from './types.js';
import { creditWalletInTransaction } from './walletCredit.js';

export interface NowPaymentsProcessorDeps {
  translationService: TranslationService;
  walletService?: Pick<WalletService, 'invalidateUserCache'>;
  userGroupService?: Pick<
    UserGroupService,
    'getEffectiveUserPolicy' | 'getEffectiveUserPolicyInTx'
  >;
  nowPaymentsClient: NowPaymentsClient;
  exchangeRateClient: ExchangeRateClient;
  decryptSetting: (key: string) => string | undefined;
  encryptSecret: (value: string) => string;
  resolveBaseUrl: () => string | null;
  getWebhookUrl: () => string | null;
}

export class NowPaymentsProcessor {
  constructor(private readonly deps: NowPaymentsProcessorDeps) {}

  isEnabled(): boolean {
    return (
      nowpaymentsEnabled(this.deps.translationService) &&
      Boolean(this.deps.decryptSetting('nowpayments_api_key_encrypted')) &&
      Boolean(this.deps.decryptSetting('nowpayments_ipn_secret_encrypted')) &&
      Boolean(this.deps.getWebhookUrl())
    );
  }

  async resolveUsdToTomanRate(options: { forceRefresh?: boolean } = {}): Promise<ResolvedUsdRate> {
    const mode = nowpaymentsRateMode(this.deps.translationService);
    const manualRate = nowpaymentsManualUsdRateToman(this.deps.translationService);

    if (mode === 'auto') {
      const live = await this.deps.exchangeRateClient.fetchUsdTomanRate(options);
      if (live) {
        return {
          rateToman: live.rateToman,
          source: 'auto',
          provider: live.provider,
          fetchedAt: live.fetchedAt,
        };
      }
      return {
        rateToman: manualRate,
        source: 'fallback',
        fetchedAt: new Date(),
      };
    }

    return {
      rateToman: manualRate,
      source: 'manual',
      fetchedAt: new Date(),
    };
  }

  async getAdminConfig(): Promise<NowPaymentsAdminConfig> {
    const apiKey = this.deps.decryptSetting('nowpayments_api_key_encrypted');
    const ipnSecret = this.deps.decryptSetting('nowpayments_ipn_secret_encrypted');
    const rateMode = nowpaymentsRateMode(this.deps.translationService);
    const manualUsdRateToman = nowpaymentsManualUsdRateToman(this.deps.translationService);
    const resolved = await this.resolveUsdToTomanRate().catch((): ResolvedUsdRate => ({
      rateToman: manualUsdRateToman,
      source: rateMode === 'auto' ? 'fallback' : 'manual',
      fetchedAt: new Date(),
    }));

    return {
      enabled: nowpaymentsEnabled(this.deps.translationService),
      sandbox: nowpaymentsSandbox(this.deps.translationService),
      apiKeyConfigured: Boolean(apiKey),
      apiKeyMasked: maskSecretTail(apiKey),
      ipnSecretConfigured: Boolean(ipnSecret),
      ipnSecretMasked: maskSecretTail(ipnSecret),
      rateMode,
      manualUsdRateToman,
      effectiveUsdRateToman: resolved.rateToman,
      effectiveRateSource: resolved.source,
      effectiveRateProvider: resolved.provider ?? null,
      effectiveRateFetchedAt: resolved.fetchedAt.toISOString(),
      minAmountToman: nowpaymentsMinAmountToman(this.deps.translationService),
      maxAmountToman: nowpaymentsMaxAmountToman(this.deps.translationService),
      cashbackPercent: nowpaymentsCashbackPercent(this.deps.translationService),
      orderExpiryMinutes: nowpaymentsOrderExpiryMinutes(this.deps.translationService),
      webhookUrl: this.deps.getWebhookUrl(),
    };
  }

  async updateConfig(updates: {
    enabled?: boolean;
    sandbox?: boolean;
    apiKey?: string | null;
    ipnSecret?: string | null;
    rateMode?: NowPaymentsRateMode;
    manualUsdRateToman?: number;
    minAmountToman?: number;
    maxAmountToman?: number;
    cashbackPercent?: number;
    orderExpiryMinutes?: number;
  }): Promise<NowPaymentsAdminConfig> {
    const entries: Record<string, string> = {};

    if (typeof updates.enabled === 'boolean') {
      entries.nowpayments_enabled = String(updates.enabled);
    }
    if (typeof updates.sandbox === 'boolean') {
      entries.nowpayments_sandbox = String(updates.sandbox);
    }
    if (updates.apiKey !== undefined) {
      if (updates.apiKey === null || updates.apiKey.trim() === '') {
        entries.nowpayments_api_key_encrypted = '';
      } else {
        const trimmed = updates.apiKey.trim();
        if (trimmed.length < 8 || trimmed.length > 512) {
          throw new AutomatedPaymentError('INVALID_NOWPAYMENTS_API_KEY');
        }
        entries.nowpayments_api_key_encrypted = this.deps.encryptSecret(trimmed);
      }
    }
    if (updates.ipnSecret !== undefined) {
      if (updates.ipnSecret === null || updates.ipnSecret.trim() === '') {
        entries.nowpayments_ipn_secret_encrypted = '';
      } else {
        const trimmed = updates.ipnSecret.trim();
        if (trimmed.length < 8 || trimmed.length > 512) {
          throw new AutomatedPaymentError('INVALID_NOWPAYMENTS_IPN_SECRET');
        }
        entries.nowpayments_ipn_secret_encrypted = this.deps.encryptSecret(trimmed);
      }
    }
    if (updates.rateMode !== undefined) {
      if (updates.rateMode !== 'manual' && updates.rateMode !== 'auto') {
        throw new AutomatedPaymentError('INVALID_RATE_MODE');
      }
      entries.nowpayments_rate_mode = updates.rateMode;
    }
    if (updates.manualUsdRateToman !== undefined) {
      const rate = parseIntegerInput(updates.manualUsdRateToman);
      if (rate === null || rate < 10_000 || rate > 5_000_000) {
        throw new AutomatedPaymentError('INVALID_USD_RATE');
      }
      entries.nowpayments_usd_rate_toman = String(rate);
    }

    const currentMin = nowpaymentsMinAmountToman(this.deps.translationService);
    const currentMax = nowpaymentsMaxAmountToman(this.deps.translationService);
    let nextMin = currentMin;
    let nextMax = currentMax;

    if (updates.minAmountToman !== undefined) {
      const minVal = parseIntegerInput(updates.minAmountToman);
      if (minVal === null || minVal < 10_000 || minVal > MAX_SAFE_INT) {
        throw new AutomatedPaymentError('INVALID_MIN_AMOUNT');
      }
      nextMin = minVal;
      entries.nowpayments_min_amount_toman = String(minVal);
    }
    if (updates.maxAmountToman !== undefined) {
      const maxVal = parseIntegerInput(updates.maxAmountToman);
      if (maxVal === null || maxVal < 10_000 || maxVal > MAX_SAFE_INT) {
        throw new AutomatedPaymentError('INVALID_MAX_AMOUNT');
      }
      nextMax = maxVal;
      entries.nowpayments_max_amount_toman = String(maxVal);
    }
    if (nextMax < nextMin) {
      throw new AutomatedPaymentError('INVALID_AMOUNT_RANGE');
    }

    if (updates.cashbackPercent !== undefined) {
      const cb = parseIntegerInput(updates.cashbackPercent);
      if (cb === null || cb < 0 || cb > 50) {
        throw new AutomatedPaymentError('INVALID_CASHBACK_PERCENT');
      }
      entries.nowpayments_cashback_percent = String(cb);
    }
    if (updates.orderExpiryMinutes !== undefined) {
      const exp = parseIntegerInput(updates.orderExpiryMinutes);
      if (exp === null || exp < 10 || exp > 1440) {
        throw new AutomatedPaymentError('INVALID_EXPIRY_MINUTES');
      }
      entries.nowpayments_order_expiry_minutes = String(exp);
    }

    if (Object.keys(entries).length > 0) {
      await this.deps.translationService.updateSettings(entries);
    }
    return this.getAdminConfig();
  }

  async testConnection(): Promise<NowPaymentsConnectionTestResult> {
    const sandbox = nowpaymentsSandbox(this.deps.translationService);
    const apiKey = this.deps.decryptSetting('nowpayments_api_key_encrypted');
    const ipnSecret = this.deps.decryptSetting('nowpayments_ipn_secret_encrypted');
    const webhookUrl = this.deps.getWebhookUrl();
    const apiKeyConfigured = Boolean(apiKey);
    const ipnSecretConfigured = Boolean(ipnSecret);
    const webhookConfigured = Boolean(webhookUrl);

    const [statusRes, authRes, rateRes] = await Promise.all([
      this.deps.nowPaymentsClient.getApiStatus(sandbox).catch((err: unknown) => ({
        ok: false,
        message: err instanceof Error ? err.message : 'Connection failed',
      })),
      apiKey && typeof this.deps.nowPaymentsClient.verifyApiKey === 'function'
        ? this.deps.nowPaymentsClient.verifyApiKey(apiKey, sandbox).catch((err: unknown) => ({
            ok: false,
            status: 0,
            message: err instanceof Error ? err.message : 'API key verification failed',
          }))
        : Promise.resolve(null),
      this.resolveUsdToTomanRate({ forceRefresh: true }),
    ]);

    const apiReachable = Boolean(statusRes.ok);
    const apiKeyValid = apiKeyConfigured ? (authRes ? authRes.ok : null) : false;

    const ok = apiReachable && (!apiKeyConfigured || apiKeyValid !== false);
    const message = !apiReachable
      ? statusRes.message
      : apiKeyConfigured && apiKeyValid === false
        ? authRes?.message || 'Invalid NOWPayments API key'
        : !apiKeyConfigured
          ? 'API reachable (API key not configured)'
          : !ipnSecretConfigured
            ? 'API key verified (IPN secret not configured)'
            : statusRes.message;

    return {
      ok,
      message,
      sandbox,
      rateToman: rateRes.rateToman,
      rateSource: rateRes.source,
      rateProvider: rateRes.provider ?? null,
      apiReachable,
      apiKeyConfigured,
      apiKeyValid,
      ipnSecretConfigured,
      webhookConfigured,
    };
  }

  async createOrder(params: {
    telegramId: number;
    amountToman: number;
    orderDescription?: string;
  }): Promise<PaymentOrderRow> {
    if (!this.isEnabled()) {
      throw new AutomatedPaymentError('NOWPAYMENTS_DISABLED');
    }

    const apiKey = this.deps.decryptSetting('nowpayments_api_key_encrypted');
    const ipnSecret = this.deps.decryptSetting('nowpayments_ipn_secret_encrypted');
    const ipnCallbackUrl = this.deps.getWebhookUrl();
    if (!apiKey || !ipnSecret || !ipnCallbackUrl) {
      throw new AutomatedPaymentError('NOWPAYMENTS_NOT_CONFIGURED');
    }

    const amount = parseIntegerInput(params.amountToman);
    const minAmount = nowpaymentsMinAmountToman(this.deps.translationService);
    const maxAmount = nowpaymentsMaxAmountToman(this.deps.translationService);
    if (amount === null || amount < minAmount || amount > maxAmount) {
      throw new AutomatedPaymentError('INVALID_TOPUP_AMOUNT');
    }

    const resolvedRate = await this.resolveUsdToTomanRate();
    // Round USD strictly upward to the next cent using exact BigInt division
    // so fractional Toman/USD rates never undercharge invoices (avoiding IEEE-754 jitter).
    const rateBig = BigInt(resolvedRate.rateToman);
    const usdCents = (BigInt(amount) * 100n + rateBig - 1n) / rateBig;
    const usdAmount = Number(usdCents) / 100;
    if (!Number.isFinite(usdAmount) || usdAmount < MIN_NOWPAYMENTS_USD) {
      throw new AutomatedPaymentError('AMOUNT_TOO_SMALL_USD');
    }

    const now = new Date();
    const orderId = `po_${Date.now()}_${crypto.randomBytes(4).toString('hex')}`;
    const sandbox = nowpaymentsSandbox(this.deps.translationService);
    const baseUrl = this.deps.resolveBaseUrl();

    const invoice = await this.deps.nowPaymentsClient.createInvoice({
      apiKey,
      sandbox,
      priceAmount: usdAmount,
      priceCurrency: 'usd',
      isFixedRate: true,
      orderId,
      orderDescription:
        params.orderDescription ?? `Wallet top-up #${formatPaymentOrderShortId(orderId)}`,
      ipnCallbackUrl,
      ...(baseUrl ? { successUrl: baseUrl, cancelUrl: baseUrl } : {}),
    });

    let cashbackPercent = nowpaymentsCashbackPercent(this.deps.translationService);
    if (cashbackPercent > 0 && this.deps.userGroupService) {
      const policy = await this.deps.userGroupService.getEffectiveUserPolicy(params.telegramId);
      if (!policy.allowCashback) cashbackPercent = 0;
    }
    const expiryMinutes = nowpaymentsOrderExpiryMinutes(this.deps.translationService);
    const expiresAt = new Date(now.getTime() + expiryMinutes * 60 * 1000);

    const [created] = await getDb()
      .insert(paymentOrders)
      .values({
        id: orderId,
        telegramId: params.telegramId,
        provider: 'nowpayments',
        status: 'pending',
        requestedAmount: amount,
        payableAmount: amount,
        cashbackAmount: 0,
        externalId: invoice.id,
        paymentUrl: invoice.invoiceUrl,
        fiatAmountUsd: usdAmount.toFixed(2),
        exchangeRateTomanPerUsd: resolvedRate.rateToman,
        providerStatus: 'waiting',
        metadata: JSON.stringify({
          cashbackPercent,
          rateSource: resolvedRate.source,
          rateProvider: resolvedRate.provider ?? null,
          sandbox,
        }),
        expiresAt,
        createdAt: now,
        updatedAt: now,
      })
      .returning();

    if (!created) {
      throw new AutomatedPaymentError('ORDER_CREATE_FAILED');
    }
    return created;
  }

  /**
   * Process NOWPayments IPN webhook (POST /api/webhooks/nowpayments):
   *  1. Verify HMAC-SHA512 `x-nowpayments-sig` over recursively key-sorted JSON payload
   *  2. Locate order & honor its pinned `metadata.sandbox` environment (blocking sandbox-to-prod spoofing)
   *  3. Authoritative double-check via `GET /v1/payment/{payment_id}` before crediting
   *  4. Verify `priceCurrency === 'usd'`, `priceAmount`, and `actuallyPaid >= payAmount`
   *  5. Enforce forward-only state machine, unique `external_payment_id`, and atomic FOR UPDATE settlement
   */
  async processIpn(params: {
    payload: unknown;
    signatureHeader: string | string[] | undefined;
  }): Promise<NowPaymentsIpnProcessResult> {
    const ipnSecret = this.deps.decryptSetting('nowpayments_ipn_secret_encrypted');
    if (!verifyNowPaymentsSignature(params.payload, params.signatureHeader, ipnSecret)) {
      return { statusCode: 401, outcome: 'invalid_signature' };
    }

    const body = params.payload as Record<string, unknown>;
    const rawPaymentId = body.payment_id;
    const paymentId =
      typeof rawPaymentId === 'string' || typeof rawPaymentId === 'number'
        ? String(rawPaymentId).trim()
        : '';
    if (!paymentId) {
      return { statusCode: 400, outcome: 'missing_payment_id' };
    }

    const apiKey = this.deps.decryptSetting('nowpayments_api_key_encrypted');
    if (!apiKey) {
      return { statusCode: 503, outcome: 'not_configured' };
    }

    const ipnOrderId = typeof body.order_id === 'string' ? body.order_id.trim() : '';
    const ipnInvoiceId =
      typeof body.invoice_id === 'string' || typeof body.invoice_id === 'number'
        ? String(body.invoice_id).trim()
        : '';

    const globalSandbox = nowpaymentsSandbox(this.deps.translationService);

    // Look up the order first so we query NOWPayments using the order's pinned sandbox mode.
    let order = await this.findOrder({
      orderId: ipnOrderId || null,
      invoiceId: ipnInvoiceId || null,
      paymentId,
    });

    const querySandbox = order
      ? resolvePinnedOrderSandbox(order.metadata, globalSandbox)
      : globalSandbox;

    // Never allow a sandbox-pinned order to credit wallets while the shop runs in production mode.
    if (order && querySandbox && !globalSandbox) {
      logger.warn(
        { orderId: order.id, paymentId },
        'Rejected NOWPayments IPN for sandbox order while gateway is in production mode'
      );
      return { statusCode: 409, outcome: 'sandbox_mismatch', order };
    }

    // Authoritative double-check against NOWPayments REST API before trusting IPN state!
    const verified = await this.deps.nowPaymentsClient.getPaymentStatus(
      paymentId,
      apiKey,
      querySandbox
    );

    if (!order) {
      const candidateOrderId = verified.orderId?.trim() || null;
      const candidateInvoiceId = verified.invoiceId?.trim() || null;
      if (candidateOrderId || candidateInvoiceId) {
        order = await this.findOrder({
          orderId: candidateOrderId,
          invoiceId: candidateInvoiceId,
          paymentId: verified.paymentId,
        });
      }
    }

    if (!order) {
      logger.warn(
        {
          paymentId: verified.paymentId,
          candidateOrderId: verified.orderId ?? ipnOrderId,
          candidateInvoiceId: verified.invoiceId ?? ipnInvoiceId,
        },
        'NOWPayments IPN received for unknown payment order'
      );
      return { statusCode: 404, outcome: 'order_not_found', paymentDetail: verified };
    }

    const pinnedSandbox = resolvePinnedOrderSandbox(order.metadata, globalSandbox);
    if (pinnedSandbox !== querySandbox || (pinnedSandbox && !globalSandbox)) {
      logger.warn(
        { orderId: order.id, paymentId: verified.paymentId, pinnedSandbox, globalSandbox },
        'Rejected NOWPayments settlement due to sandbox/production mode mismatch'
      );
      return { statusCode: 409, outcome: 'sandbox_mismatch', order, paymentDetail: verified };
    }

    // Authoritative binding check: reject if NOWPayments' verified payment belongs to
    // a different order or invoice, or if neither verified identifier matches `order`.
    if (!doesVerifiedPaymentMatchOrder(order, verified)) {
      logger.warn(
        {
          orderId: order.id,
          orderExternalId: order.externalId,
          paymentId: verified.paymentId,
          verifiedOrderId: verified.orderId,
          verifiedInvoiceId: verified.invoiceId,
        },
        'Rejected NOWPayments IPN due to authoritative order/invoice mismatch'
      );
      return { statusCode: 409, outcome: 'payment_id_conflict', order, paymentDetail: verified };
    }

    return this.settleOrder(order.id, verified);
  }

  async inquireAndSettleOrder(
    order: PaymentOrderRow,
    overridePaymentId?: string
  ): Promise<NowPaymentsIpnProcessResult | null> {
    const cleanOverride = overridePaymentId?.trim() || '';
    const existingPaymentId = order.externalPaymentId?.trim() || '';
    const existingProviderStatus = order.providerStatus?.trim().toLowerCase() ?? '';
    const canSwitchFromUnfunded =
      Boolean(cleanOverride) &&
      cleanOverride !== existingPaymentId &&
      (order.status === 'pending' || order.status === 'expired') &&
      (!existingProviderStatus ||
        existingProviderStatus === 'waiting' ||
        existingProviderStatus === 'expired' ||
        existingProviderStatus === 'failed' ||
        existingProviderStatus === 'refunded');
    const targetPaymentId = canSwitchFromUnfunded
      ? cleanOverride
      : existingPaymentId || cleanOverride;
    if (order.provider !== 'nowpayments' || !targetPaymentId) {
      return null;
    }
    if (!/^[a-zA-Z0-9_-]{4,64}$/u.test(targetPaymentId)) {
      return null;
    }
    const apiKey = this.deps.decryptSetting('nowpayments_api_key_encrypted');
    if (!apiKey) return null;

    const globalSandbox = nowpaymentsSandbox(this.deps.translationService);
    const orderSandbox = resolvePinnedOrderSandbox(order.metadata, globalSandbox);
    if (orderSandbox && !globalSandbox) {
      return { statusCode: 409, outcome: 'sandbox_mismatch', order };
    }

    const detail = await this.deps.nowPaymentsClient.getPaymentStatus(
      targetPaymentId,
      apiKey,
      orderSandbox
    );
    if (!doesVerifiedPaymentMatchOrder(order, detail)) {
      logger.warn(
        {
          orderId: order.id,
          orderExternalId: order.externalId,
          paymentId: detail.paymentId,
          verifiedOrderId: detail.orderId,
          verifiedInvoiceId: detail.invoiceId,
        },
        'Rejected NOWPayments inquiry settlement due to authoritative order/invoice mismatch'
      );
      return { statusCode: 409, outcome: 'payment_id_conflict', order, paymentDetail: detail };
    }
    return this.settleOrder(order.id, detail);
  }

  private async findOrder(lookup: {
    orderId: string | null;
    invoiceId: string | null;
    paymentId: string;
  }): Promise<PaymentOrderRow | null> {
    const db = getDb();

    // Deterministic strict precedence: externalPaymentId -> orderId -> invoiceId.
    const [byPaymentId] = await db
      .select()
      .from(paymentOrders)
      .where(
        and(
          eq(paymentOrders.provider, 'nowpayments'),
          eq(paymentOrders.externalPaymentId, lookup.paymentId)
        )
      )
      .limit(1);
    if (byPaymentId) return byPaymentId;

    if (lookup.orderId) {
      const [byOrderId] = await db
        .select()
        .from(paymentOrders)
        .where(and(eq(paymentOrders.provider, 'nowpayments'), eq(paymentOrders.id, lookup.orderId)))
        .limit(1);
      if (byOrderId) return byOrderId;
    }

    if (lookup.invoiceId) {
      const [byInvoiceId] = await db
        .select()
        .from(paymentOrders)
        .where(
          and(
            eq(paymentOrders.provider, 'nowpayments'),
            eq(paymentOrders.externalId, lookup.invoiceId)
          )
        )
        .limit(1);
      if (byInvoiceId) return byInvoiceId;
    }

    return null;
  }

  async settleOrder(
    orderId: string,
    verified: NowPaymentsPaymentDetail
  ): Promise<NowPaymentsIpnProcessResult> {
    const now = new Date();
    const db = getDb();
    const normalizedStatus = verified.paymentStatus.trim().toLowerCase();

    let txResult: NowPaymentsIpnProcessResult;
    try {
      txResult = await db.transaction(async (tx): Promise<NowPaymentsIpnProcessResult> => {
        // Strict canonical lock order: `topup_receipts` -> `payment_orders` -> `users`,
        // matching `WalletService.approveTopup` to prevent AB-BA deadlocks and 2x credits.
        const linkedReceipts = await tx
          .select({
            id: topupReceipts.id,
            status: topupReceipts.status,
          })
          .from(topupReceipts)
          .where(eq(topupReceipts.paymentOrderId, orderId))
          .for('update');

        const [order] = await tx
          .select()
          .from(paymentOrders)
          .where(and(eq(paymentOrders.id, orderId), eq(paymentOrders.provider, 'nowpayments')))
          .for('update')
          .limit(1);

        if (!order) {
          return { statusCode: 404, outcome: 'order_not_found', paymentDetail: verified };
        }

        let reboundOnCoinSwitch = false;
        if (order.externalPaymentId && order.externalPaymentId !== verified.paymentId) {
          const prevProviderStatus = order.providerStatus?.trim().toLowerCase() ?? '';
          const incomingIsTerminalUnfunded =
            normalizedStatus === 'expired' ||
            normalizedStatus === 'failed' ||
            normalizedStatus === 'refunded';

          // Never let a delayed `expired`/`failed`/`refunded` IPN from a previously
          // abandoned coin overwrite an active payment on a different `externalPaymentId`.
          if (incomingIsTerminalUnfunded && order.status === 'pending') {
            logger.info(
              {
                orderId: order.id,
                existingPaymentId: order.externalPaymentId,
                abandonedPaymentId: verified.paymentId,
                abandonedStatus: normalizedStatus,
              },
              'Ignored stale terminal IPN from abandoned NOWPayments coin selection'
            );
            return {
              statusCode: 200,
              outcome: 'in_progress',
              order,
              paymentDetail: verified,
            };
          }

          const isUnfundedCoinSwitch =
            !incomingIsTerminalUnfunded &&
            (order.status === 'pending' ||
              order.status === 'expired' ||
              order.status === 'failed') &&
            (!prevProviderStatus ||
              prevProviderStatus === 'waiting' ||
              prevProviderStatus === 'expired' ||
              prevProviderStatus === 'failed' ||
              prevProviderStatus === 'refunded') &&
            doesVerifiedPaymentMatchOrder(order, verified);

          if (!isUnfundedCoinSwitch) {
            logger.warn(
              {
                orderId: order.id,
                existingPaymentId: order.externalPaymentId,
                existingStatus: order.status,
                existingProviderStatus: order.providerStatus,
                incomingPaymentId: verified.paymentId,
              },
              'Rejected NOWPayments settlement: order is already bound to a different payment_id'
            );
            return {
              statusCode: 409,
              outcome: 'payment_id_conflict',
              order,
              paymentDetail: verified,
            };
          }

          reboundOnCoinSwitch = true;
          logger.info(
            {
              orderId: order.id,
              previousPaymentId: order.externalPaymentId,
              previousProviderStatus: order.providerStatus,
              incomingPaymentId: verified.paymentId,
              incomingStatus: normalizedStatus,
            },
            'Rebinding NOWPayments payment_id on unfunded coin-switch for same invoice'
          );
        }

        if (order.status === 'completed') {
          return {
            statusCode: 200,
            outcome: 'already_completed',
            order,
            paymentDetail: verified,
            creditedAmount: order.creditedAmount ?? order.payableAmount,
            cashbackAmount: order.cashbackAmount,
            newlyCompleted: false,
          };
        }

        if (linkedReceipts.some((receipt) => receipt.status === 'approved')) {
          logger.warn(
            { orderId: order.id, paymentId: verified.paymentId },
            'Rejected NOWPayments settlement because an approved manual receipt already credited this order'
          );
          await tx.insert(auditLogs).values({
            id: `audit_${Date.now()}_${crypto.randomBytes(3).toString('hex')}`,
            actorTelegramId: null,
            action: 'nowpayments_settlement_rejected_receipt_approved',
            entityType: 'payment_order',
            entityId: order.id,
            targetTelegramId: order.telegramId,
            metadata: JSON.stringify({
              reason: 'already_credited_by_receipt',
              paymentId: verified.paymentId,
            }),
          });
          return {
            statusCode: 409,
            outcome: 'already_completed',
            order,
            paymentDetail: verified,
            newlyCompleted: false,
          };
        }

        // Reject attempts to bind a different external_payment_id if one is already pinned to this order
        // (enforced above and by unique index 23505 below).
        const trackingFields = {
          externalPaymentId: verified.paymentId,
          payCurrency: verified.payCurrency ?? order.payCurrency,
          payAmount: verified.payAmount ?? order.payAmount,
          actuallyPaid: verified.actuallyPaid ?? order.actuallyPaid,
          providerStatus: normalizedStatus,
          updatedAt: now,
        };

        if (normalizedStatus === 'finished') {
          const integrity = verifyNowPaymentsSettlementIntegrity(order, verified);
          if (!integrity.valid) {
            logger.warn(
              {
                orderId: order.id,
                paymentId: verified.paymentId,
                reason: integrity.reason,
                expectedUsd: order.fiatAmountUsd,
                priceAmount: verified.priceAmount,
                priceCurrency: verified.priceCurrency,
                payAmount: verified.payAmount,
                actuallyPaid: verified.actuallyPaid,
              },
              'Rejected NOWPayments finished settlement failing financial integrity checks'
            );
            await tx.insert(auditLogs).values({
              id: `audit_${Date.now()}_${crypto.randomBytes(3).toString('hex')}`,
              actorTelegramId: null,
              action: 'nowpayments_settlement_rejected',
              entityType: 'payment_order',
              entityId: order.id,
              targetTelegramId: order.telegramId,
              metadata: JSON.stringify({
                reason: integrity.reason,
                paymentId: verified.paymentId,
                expectedUsd: order.fiatAmountUsd,
                priceAmount: verified.priceAmount,
                priceCurrency: verified.priceCurrency,
                payAmount: verified.payAmount,
                actuallyPaid: verified.actuallyPaid,
              }),
            });
            return {
              statusCode: 200,
              outcome: 'amount_mismatch',
              order,
              paymentDetail: verified,
            };
          }

          const creditAmount = dbIntegerToSafeNumber(
            order.payableAmount,
            'nowpayments_credit_toman'
          );
          const meta = parseOrderMetadataObject(order.metadata);
          const rawCb = parseIntegerInput(meta.cashbackPercent);
          let cashbackPercent = rawCb !== null && rawCb >= 0 && rawCb <= 50 ? rawCb : 0;
          if (cashbackPercent > 0 && this.deps.userGroupService) {
            const policy = await this.deps.userGroupService.getEffectiveUserPolicyInTx(
              tx,
              order.telegramId
            );
            if (!policy.allowCashback) cashbackPercent = 0;
          }
          const cashbackAmount =
            cashbackPercent > 0
              ? Number((BigInt(creditAmount) * BigInt(cashbackPercent)) / 100n)
              : 0;

          const credit = await creditWalletInTransaction(tx, {
            telegramId: order.telegramId,
            amountToman: creditAmount,
            referenceId: `nowpayments_order_${order.id}`,
            description: `NOWPayments crypto top-up (${order.id})`,
            cashbackAmount,
            cashbackReferenceId: cashbackAmount > 0 ? `nowpayments_cb_${order.id}` : undefined,
            cashbackDescription:
              cashbackAmount > 0
                ? `NOWPayments gateway cashback (${cashbackPercent}%) for ${order.id}`
                : undefined,
            auditAction: 'nowpayments_topup_completed',
            auditEntityType: 'payment_order',
            auditEntityId: order.id,
            auditMetadata: {
              orderId: order.id,
              paymentId: verified.paymentId,
              invoiceId: verified.invoiceId,
              creditAmount,
              cashbackPercent,
              cashbackAmount,
              payCurrency: verified.payCurrency,
              actuallyPaid: verified.actuallyPaid,
            },
            now,
          });
          const actualCashback = credit.cashbackApplied ?? cashbackAmount;

          const [completedOrder] = await tx
            .update(paymentOrders)
            .set({
              ...trackingFields,
              status: 'completed',
              creditedAmount: creditAmount,
              cashbackAmount: actualCashback,
              walletTransactionId: credit.walletTransactionId,
              completedAt: now,
            })
            .where(eq(paymentOrders.id, order.id))
            .returning();

          // Supersede any pending receipts linked to this order so an admin cannot
          // approve one later and double-credit the user's wallet.
          for (const pendingReceipt of linkedReceipts.filter((r) => r.status === 'pending')) {
            const [superseded] = await tx
              .update(topupReceipts)
              .set({ status: 'rejected', updatedAt: now })
              .where(
                and(eq(topupReceipts.id, pendingReceipt.id), eq(topupReceipts.status, 'pending'))
              )
              .returning({ id: topupReceipts.id });
            if (superseded) {
              await tx.insert(auditLogs).values({
                id: `audit_${Date.now()}_${crypto.randomBytes(3).toString('hex')}`,
                actorTelegramId: null,
                action: 'topup_receipt_superseded_by_nowpayments',
                entityType: 'topup_receipt',
                entityId: superseded.id,
                targetTelegramId: order.telegramId,
                metadata: JSON.stringify({
                  paymentOrderId: order.id,
                  paymentId: verified.paymentId,
                }),
              });
            }
          }

          return {
            statusCode: 200,
            outcome: 'completed',
            order: completedOrder ?? {
              ...order,
              ...trackingFields,
              status: 'completed',
              creditedAmount: creditAmount,
              cashbackAmount: actualCashback,
            },
            paymentDetail: verified,
            creditedAmount: creditAmount,
            cashbackAmount: actualCashback,
            balanceAfter: credit.balanceAfter,
            newlyCompleted: !credit.alreadyProcessed,
          };
        }

        const proposedStatus: PaymentOrderStatus =
          normalizedStatus === 'partially_paid'
            ? 'partially_paid'
            : normalizedStatus === 'expired'
              ? 'expired'
              : normalizedStatus === 'failed' || normalizedStatus === 'refunded'
                ? 'failed'
                : normalizedStatus === 'waiting'
                  ? 'pending'
                  : 'confirming';

        const allowedNextStatus = reboundOnCoinSwitch
          ? proposedStatus
          : resolveForwardNowPaymentsStatus(order.status, proposedStatus, {
              previousActuallyPaid: order.actuallyPaid,
              nextActuallyPaid: verified.actuallyPaid,
            });
        if (!allowedNextStatus) {
          logger.debug(
            {
              orderId: order.id,
              currentStatus: order.status,
              proposedStatus,
              providerStatus: normalizedStatus,
            },
            'Ignored backward or duplicate NOWPayments status transition'
          );
          const fallbackOutcome: NowPaymentsIpnProcessResult['outcome'] =
            order.status === 'expired'
              ? 'expired'
              : order.status === 'failed'
                ? 'failed'
                : 'in_progress';
          return {
            statusCode: 200,
            outcome: fallbackOutcome,
            order,
            paymentDetail: verified,
          };
        }

        const [updated] = await tx
          .update(paymentOrders)
          .set({
            ...trackingFields,
            status: allowedNextStatus,
          })
          .where(eq(paymentOrders.id, order.id))
          .returning();

        if (allowedNextStatus === 'partially_paid') {
          await tx.insert(auditLogs).values({
            id: `audit_${Date.now()}_${crypto.randomBytes(3).toString('hex')}`,
            actorTelegramId: null,
            action: 'nowpayments_partially_paid',
            entityType: 'payment_order',
            entityId: order.id,
            targetTelegramId: order.telegramId,
            metadata: JSON.stringify({
              paymentId: verified.paymentId,
              payCurrency: verified.payCurrency,
              payAmount: verified.payAmount,
              actuallyPaid: verified.actuallyPaid,
            }),
          });
        }

        const outcome: NowPaymentsIpnProcessResult['outcome'] =
          allowedNextStatus === 'partially_paid'
            ? 'partially_paid'
            : allowedNextStatus === 'expired'
              ? 'expired'
              : allowedNextStatus === 'failed'
                ? 'failed'
                : 'in_progress';

        return {
          statusCode: 200,
          outcome,
          order: updated ?? { ...order, ...trackingFields, status: allowedNextStatus },
          paymentDetail: verified,
        };
      });
    } catch (err: unknown) {
      if (isPgUniqueViolation(err)) {
        logger.warn(
          { orderId, paymentId: verified.paymentId },
          'NOWPayments external_payment_id already bound to a different order; transaction rolled back'
        );
        return {
          statusCode: 409,
          outcome: 'payment_id_conflict',
          paymentDetail: verified,
        };
      }
      throw err;
    }

    if (txResult.outcome === 'completed' && txResult.order) {
      this.deps.walletService?.invalidateUserCache?.(txResult.order.telegramId);
    }
    return txResult;
  }
}

function doesVerifiedPaymentMatchOrder(
  order: Pick<PaymentOrderRow, 'id' | 'externalId'>,
  verified: Pick<NowPaymentsPaymentDetail, 'orderId' | 'invoiceId'>
): boolean {
  const verifiedOrderId = verified.orderId?.trim() || null;
  const verifiedInvoiceId = verified.invoiceId?.trim() || null;
  const orderIdConflicts = Boolean(verifiedOrderId && verifiedOrderId !== order.id);
  const invoiceIdConflicts = Boolean(
    verifiedInvoiceId && order.externalId && verifiedInvoiceId !== order.externalId
  );
  if (orderIdConflicts || invoiceIdConflicts) {
    return false;
  }
  const orderIdMatches = Boolean(verifiedOrderId && verifiedOrderId === order.id);
  const invoiceIdMatches = Boolean(
    verifiedInvoiceId && order.externalId && verifiedInvoiceId === order.externalId
  );
  return orderIdMatches || invoiceIdMatches;
}
