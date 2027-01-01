/**
 * AutomatedPaymentService — Domain facade for automated wallet top-ups:
 *  1. ForApp automated Iranian bank SMS card-to-card verification
 *  2. NOWPayments cryptocurrency invoice & IPN settlement
 *
 * Delegates gateway-specific workflows to cohesive submodules under
 * `src/domain/services/automatedPayment/` while preserving a single stable
 * public interface and re-export surface.
 */
import { and, count, desc, eq, gt, lt, or } from 'drizzle-orm';
import { getDb, type DbClient, type DbTransaction } from '../../infra/db.js';
import {
  paymentOrders,
  type ForAppDepositRow,
  type ForAppDepositStatus,
  type PaymentOrderProvider,
  type PaymentOrderRow,
} from '../../infra/schema.js';
import { CredentialCipher } from '../../infra/CredentialCipher.js';
import { NowPaymentsClient } from '../../infra/NowPaymentsClient.js';
import { ExchangeRateClient } from '../../infra/ExchangeRateClient.js';
import { tryNormalizeBasePath } from '../../infra/appBasePath.js';
import { logger } from '../../infra/logger.js';
import { dbIntegerToSafeNumber } from './DbNumber.js';
import type { NowPaymentsRateMode } from './FeatureSettings.js';
import { NowPaymentsPaymentProvider, type PaymentService } from './PaymentService.js';
import type { TranslationService } from './TranslationService.js';
import { ForAppProcessor } from './automatedPayment/forAppProcessor.js';
import { NowPaymentsProcessor } from './automatedPayment/nowPaymentsProcessor.js';
import { mergeOrderMetadata } from './automatedPayment/helpers.js';
import {
  AutomatedPaymentError,
  CONFIRMING_ORDER_GRACE_MS,
  FORAPP_WEBHOOK_PATH,
  NOWPAYMENTS_WEBHOOK_PATH,
  type AutomatedPaymentServiceOptions,
  type EnrichedForAppDeposit,
  type ForAppAdminConfig,
  type ForAppDepositCounts,
  type ForAppWebhookProcessResult,
  type ManualMatchForAppDepositResult,
  type NowPaymentsAdminConfig,
  type NowPaymentsConnectionTestResult,
  type NowPaymentsIpnProcessResult,
  type ResolvedUsdRate,
} from './automatedPayment/types.js';

export {
  AutomatedPaymentError,
  CONFIRMING_ORDER_GRACE_MS,
  FORAPP_MANUAL_HINT_DELAY_MS,
  FORAPP_ROUND_EXPIRED_GRACE_MS,
  FORAPP_WEBHOOK_PATH,
  NOWPAYMENTS_WEBHOOK_PATH,
} from './automatedPayment/types.js';
export type {
  AutomatedPaymentServiceOptions,
  EnrichedForAppDeposit,
  ForAppAdminConfig,
  ForAppAdminStats,
  ForAppDepositCandidate,
  ForAppDepositCounts,
  ForAppUnmatchedCorrelationReason,
  ForAppUserSummary,
  ForAppWebhookProcessResult,
  ManualMatchForAppDepositResult,
  NowPaymentsAdminConfig,
  NowPaymentsConnectionTestResult,
  NowPaymentsIpnProcessResult,
  ResolvedUsdRate,
} from './automatedPayment/types.js';
export {
  correlateForAppDepositCandidates,
  correlateUnmatchedForAppDeposit,
  extractOrderTelegramMessageIds,
  formatPaymentOrderShortId,
  isForAppCardCompatible,
  isRoundForAppDepositToman,
  maskSecretTail,
  mergeOrderMetadata,
  parseForAppDepositNote,
  parseOrderMetadataObject,
  resolveForwardNowPaymentsStatus,
  resolvePinnedOrderSandbox,
  timingSafeSecretEqual,
  verifyNowPaymentsSettlementIntegrity,
} from './automatedPayment/helpers.js';

export class AutomatedPaymentService {
  private readonly translationService: TranslationService;
  private readonly paymentService: PaymentService;
  private readonly cipher: CredentialCipher;
  private readonly resolvePublicBaseUrl?: () => string | undefined;
  private readonly forApp: ForAppProcessor;
  private readonly nowPayments: NowPaymentsProcessor;

  constructor(options: AutomatedPaymentServiceOptions) {
    this.translationService = options.translationService;
    this.paymentService = options.paymentService;
    this.cipher = new CredentialCipher(options.credentialSecret);
    this.resolvePublicBaseUrl = options.resolvePublicBaseUrl;

    const decryptSetting = (key: string) => this.decryptSetting(key);
    const encryptSecret = (value: string) => this.encryptSecret(value);

    this.forApp = new ForAppProcessor({
      translationService: options.translationService,
      paymentService: options.paymentService,
      walletService: options.walletService,
      decryptSetting,
      encryptSecret,
      getWebhookUrl: () => this.getForAppWebhookUrl(),
      expireStaleOrders: (now, dbClient) => this.expireStaleOrders(now, dbClient),
      cancelPendingForAppOrdersForUser: (telegramId, dbClient, now) =>
        this.cancelPendingForAppOrdersForUser(telegramId, dbClient, now),
    });

    this.nowPayments = new NowPaymentsProcessor({
      translationService: options.translationService,
      walletService: options.walletService,
      userGroupService: options.userGroupService,
      nowPaymentsClient: options.nowPaymentsClient ?? new NowPaymentsClient(),
      exchangeRateClient: options.exchangeRateClient ?? new ExchangeRateClient(),
      decryptSetting,
      encryptSecret,
      resolveBaseUrl: () => this.resolveBaseUrl(),
      getWebhookUrl: () => this.getNowPaymentsWebhookUrl(),
    });

    // Bind live NowPaymentsPaymentProvider instructions & readiness to this domain service
    this.paymentService.registerProvider(
      new NowPaymentsPaymentProvider(
        this.translationService,
        async ({ amount, telegramId }) => {
          const created = await this.createNowPaymentsOrder({ telegramId, amountToman: amount });
          return {
            methodId: 'nowpayments',
            type: 'automated',
            amount: created.payableAmount,
            orderId: created.id,
            expiresAt: created.expiresAt.toISOString(),
            paymentUrl: created.paymentUrl ?? undefined,
            fiatAmountUsd: created.fiatAmountUsd ?? undefined,
            exchangeRateTomanPerUsd: created.exchangeRateTomanPerUsd ?? undefined,
          };
        },
        () => this.isNowPaymentsEnabled()
      )
    );
  }

  // ── Public Webhook URL Helpers ─────────────────────────────────────────────

  resolveBaseUrl(): string | null {
    const dynamicUrl = this.resolvePublicBaseUrl?.()?.trim();
    const storedUrl = this.translationService.getSetting('webapp_url', '').trim();
    const candidate = dynamicUrl || storedUrl;
    if (!candidate) return null;
    try {
      const parsed = new URL(candidate);
      if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') return null;
      const basePath = tryNormalizeBasePath(parsed.pathname) ?? '';
      return `${parsed.origin}${basePath}`;
    } catch {
      return null;
    }
  }

  getForAppWebhookUrl(): string | null {
    const base = this.resolveBaseUrl();
    return base ? `${base}${FORAPP_WEBHOOK_PATH}` : null;
  }

  getNowPaymentsWebhookUrl(): string | null {
    const base = this.resolveBaseUrl();
    return base ? `${base}${NOWPAYMENTS_WEBHOOK_PATH}` : null;
  }

  // ── Encrypted Credential Helpers ───────────────────────────────────────────

  private decryptSetting(key: string): string | undefined {
    const raw = this.translationService.getSetting(key, '').trim();
    if (!raw) return undefined;
    try {
      return this.cipher.decrypt(raw);
    } catch (err) {
      logger.warn(
        { key, err: err instanceof Error ? err.message : String(err) },
        'Failed to decrypt gateway credential'
      );
      return undefined;
    }
  }

  private encryptSecret(value: string): string {
    const encrypted = this.cipher.encrypt(value.trim());
    if (!encrypted) throw new AutomatedPaymentError('EMPTY_SECRET');
    return encrypted;
  }

  // ── ForApp Delegation ──────────────────────────────────────────────────────

  isForAppEnabled(): boolean {
    return this.forApp.isEnabled();
  }

  verifyForAppApiKey(headerValue: string | string[] | undefined): boolean {
    return this.forApp.verifyApiKey(headerValue);
  }

  getForAppUnmatchedCount(): Promise<number> {
    return this.forApp.getUnmatchedCount();
  }

  getForAppAdminConfig(): Promise<ForAppAdminConfig> {
    return this.forApp.getAdminConfig();
  }

  updateForAppConfig(updates: {
    enabled?: boolean;
    orderExpiryMinutes?: number;
    autoMatchRoundAmount?: boolean;
  }): Promise<ForAppAdminConfig> {
    return this.forApp.updateConfig(updates);
  }

  rotateForAppApiKey(): Promise<{
    apiKey: string;
    apiKeyMasked: string;
    webhookUrl: string | null;
  }> {
    return this.forApp.rotateApiKey();
  }

  createForAppOrder(params: {
    telegramId: number;
    requestedAmount: number;
    locale?: 'fa' | 'en';
  }): Promise<PaymentOrderRow> {
    return this.forApp.createOrder(params);
  }

  processForAppWebhook(params: {
    apiKeyHeader: string | string[] | undefined;
    idempotencyKeyHeader: string | string[] | undefined;
    body: unknown;
    now?: Date;
  }): Promise<ForAppWebhookProcessResult> {
    return this.forApp.processWebhook(params);
  }

  listForAppDeposits(options?: {
    page?: number;
    pageSize?: number;
    status?: ForAppDepositStatus | 'all';
    search?: string;
  }): Promise<{
    items: EnrichedForAppDeposit[];
    total: number;
    unmatchedCount: number;
    counts: ForAppDepositCounts;
    page: number;
    totalPages: number;
  }> {
    return this.forApp.listDeposits(options);
  }

  getForAppDepositById(depositId: string): Promise<ForAppDepositRow | null> {
    return this.forApp.getDepositById(depositId);
  }

  getForAppDepositDetail(depositId: string): Promise<EnrichedForAppDeposit | null> {
    return this.forApp.getDepositDetail(depositId);
  }

  manualMatchForAppDeposit(params: {
    depositId: string;
    targetTelegramId: number;
    adminId: number;
    overrideAmountToman?: number;
    note?: string;
    relatedOrderId?: string | null;
  }): Promise<ManualMatchForAppDepositResult> {
    return this.forApp.manualMatchDeposit(params);
  }

  dismissForAppDeposit(params: {
    depositId: string;
    adminId: number;
    note?: string;
  }): Promise<ForAppDepositRow | null> {
    return this.forApp.dismissDeposit(params);
  }

  // ── NOWPayments Delegation ─────────────────────────────────────────────────

  isNowPaymentsEnabled(): boolean {
    return this.nowPayments.isEnabled();
  }

  resolveUsdToTomanRate(options?: { forceRefresh?: boolean }): Promise<ResolvedUsdRate> {
    return this.nowPayments.resolveUsdToTomanRate(options);
  }

  getNowPaymentsAdminConfig(): Promise<NowPaymentsAdminConfig> {
    return this.nowPayments.getAdminConfig();
  }

  updateNowPaymentsConfig(updates: {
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
    return this.nowPayments.updateConfig(updates);
  }

  testNowPaymentsConnection(): Promise<NowPaymentsConnectionTestResult> {
    return this.nowPayments.testConnection();
  }

  createNowPaymentsOrder(params: {
    telegramId: number;
    amountToman: number;
    orderDescription?: string;
  }): Promise<PaymentOrderRow> {
    return this.nowPayments.createOrder(params);
  }

  processNowPaymentsIpn(params: {
    payload: unknown;
    signatureHeader: string | string[] | undefined;
  }): Promise<NowPaymentsIpnProcessResult> {
    return this.nowPayments.processIpn(params);
  }

  // ── User Order Lookup, Status Check & Lifecycle ────────────────────────────

  async getActivePendingOrderForUser(
    telegramId: number,
    provider?: PaymentOrderProvider
  ): Promise<PaymentOrderRow | null> {
    const now = new Date();
    await this.expireStaleOrders(now);
    const confirmingGraceCutoff = new Date(now.getTime() - CONFIRMING_ORDER_GRACE_MS);
    const conditions = [
      eq(paymentOrders.telegramId, telegramId),
      or(
        and(eq(paymentOrders.status, 'pending'), gt(paymentOrders.expiresAt, now)),
        and(
          eq(paymentOrders.status, 'confirming'),
          gt(paymentOrders.expiresAt, confirmingGraceCutoff)
        ),
        and(
          eq(paymentOrders.status, 'partially_paid'),
          gt(paymentOrders.updatedAt, confirmingGraceCutoff)
        )
      ),
    ];
    if (provider) {
      conditions.push(eq(paymentOrders.provider, provider));
    }
    const [row] = await getDb()
      .select()
      .from(paymentOrders)
      .where(and(...conditions))
      .orderBy(desc(paymentOrders.createdAt))
      .limit(1);
    return row ?? null;
  }

  async getOrderByIdForUser(orderId: string, telegramId: number): Promise<PaymentOrderRow | null> {
    const [row] = await getDb()
      .select()
      .from(paymentOrders)
      .where(and(eq(paymentOrders.id, orderId), eq(paymentOrders.telegramId, telegramId)))
      .limit(1);
    return row ?? null;
  }

  async checkOrderStatusForUser(params: {
    orderId: string;
    telegramId: number;
    npPaymentId?: string;
  }): Promise<{
    order: PaymentOrderRow;
    newlyCompleted: boolean;
    balanceAfter?: number;
  } | null> {
    const existing = await this.getOrderByIdForUser(params.orderId, params.telegramId);
    if (!existing) return null;

    const explicitNpId = params.npPaymentId?.trim() || '';
    const existingProviderStatus = existing.providerStatus?.trim().toLowerCase() ?? '';
    const canSwitchCoinOnInquiry =
      Boolean(explicitNpId) &&
      explicitNpId !== existing.externalPaymentId?.trim() &&
      (existing.status === 'pending' ||
        existing.status === 'expired' ||
        existing.status === 'failed') &&
      (!existingProviderStatus ||
        existingProviderStatus === 'waiting' ||
        existingProviderStatus === 'expired' ||
        existingProviderStatus === 'failed' ||
        existingProviderStatus === 'refunded');

    if (
      existing.status === 'completed' ||
      existing.status === 'cancelled' ||
      (existing.status === 'failed' && !canSwitchCoinOnInquiry)
    ) {
      return { order: existing, newlyCompleted: false };
    }

    // Allow live NOWPayments verification even when locally marked `expired` (or
    // coin-switched from `failed`) so late confirmations or missed IPNs (`?NP_id=`)
    // can settle cleanly.
    const inquiryPaymentId = canSwitchCoinOnInquiry
      ? explicitNpId
      : existing.externalPaymentId?.trim() || explicitNpId;
    if (existing.provider === 'nowpayments' && inquiryPaymentId) {
      try {
        const settled = await this.nowPayments.inquireAndSettleOrder(
          existing,
          canSwitchCoinOnInquiry || !existing.externalPaymentId ? inquiryPaymentId : undefined
        );
        if (settled?.order) {
          return {
            order: settled.order,
            newlyCompleted: Boolean(settled.newlyCompleted),
            balanceAfter: settled.balanceAfter,
          };
        }
      } catch (err) {
        logger.debug(
          { err, orderId: existing.id },
          'NOWPayments live status check failed; returning persisted order state'
        );
      }
    }

    if (existing.status === 'expired') {
      return { order: existing, newlyCompleted: false };
    }

    // Mark expired if window has passed while still pending.
    const now = new Date();
    if (existing.status === 'pending' && new Date(existing.expiresAt).getTime() <= now.getTime()) {
      const [expired] = await getDb()
        .update(paymentOrders)
        .set({ status: 'expired', updatedAt: now })
        .where(and(eq(paymentOrders.id, existing.id), eq(paymentOrders.status, 'pending')))
        .returning();
      if (expired) {
        return { order: expired, newlyCompleted: false };
      }
      // Another worker/webhook transitioned this order concurrently (e.g. completed or cancelled);
      // re-read the persisted row instead of fabricating an expired state.
      const latest = await this.getOrderByIdForUser(existing.id, params.telegramId);
      return { order: latest ?? { ...existing, status: 'expired' }, newlyCompleted: false };
    }

    return { order: existing, newlyCompleted: false };
  }

  async cancelOrderForUser(orderId: string, telegramId: number): Promise<PaymentOrderRow | null> {
    const now = new Date();
    const [cancelled] = await getDb()
      .update(paymentOrders)
      .set({ status: 'cancelled', updatedAt: now })
      .where(
        and(
          eq(paymentOrders.id, orderId),
          eq(paymentOrders.telegramId, telegramId),
          eq(paymentOrders.status, 'pending')
        )
      )
      .returning();
    return cancelled ?? null;
  }

  async cancelPendingForAppOrdersForUser(
    telegramId: number,
    dbClient?: Pick<DbClient | DbTransaction, 'update'>,
    now: Date = new Date()
  ): Promise<number> {
    try {
      const db = dbClient ?? getDb();
      const cancelled = await db
        .update(paymentOrders)
        .set({ status: 'cancelled', updatedAt: now })
        .where(
          and(
            eq(paymentOrders.telegramId, telegramId),
            eq(paymentOrders.provider, 'forapp_card'),
            eq(paymentOrders.status, 'pending')
          )
        )
        .returning({ id: paymentOrders.id });
      return cancelled.length;
    } catch (err) {
      if (dbClient) throw err;
      return 0;
    }
  }

  /**
   * Expire overdue `pending` orders immediately after `expiresAt`, and expire
   * stuck `confirming` orders once they exceed `CONFIRMING_ORDER_GRACE_MS` (24h)
   * past `expiresAt` so they never permanently stall user order state.
   */
  async expireStaleOrders(
    now: Date = new Date(),
    dbClient?: Pick<DbClient | DbTransaction, 'update'>
  ): Promise<number> {
    try {
      const db = dbClient ?? getDb();
      const confirmingCutoff = new Date(now.getTime() - CONFIRMING_ORDER_GRACE_MS);
      const expired = await db
        .update(paymentOrders)
        .set({ status: 'expired', updatedAt: now })
        .where(
          or(
            and(eq(paymentOrders.status, 'pending'), lt(paymentOrders.expiresAt, now)),
            and(
              eq(paymentOrders.status, 'confirming'),
              lt(paymentOrders.expiresAt, confirmingCutoff)
            )
          )
        )
        .returning({ id: paymentOrders.id });
      return expired.length;
    } catch (err) {
      if (dbClient) throw err;
      return 0;
    }
  }

  async listOrdersForUser(
    telegramId: number,
    page = 1,
    pageSize = 10
  ): Promise<{
    orders: PaymentOrderRow[];
    total: number;
    page: number;
    totalPages: number;
  }> {
    const safePage = Math.max(1, Math.trunc(page) || 1);
    const safePageSize = Math.max(1, Math.min(Math.trunc(pageSize) || 10, 50));
    const db = getDb();
    const whereClause = eq(paymentOrders.telegramId, telegramId);
    const [[totalRow], orders] = await Promise.all([
      db.select({ value: count() }).from(paymentOrders).where(whereClause),
      db
        .select()
        .from(paymentOrders)
        .where(whereClause)
        .orderBy(desc(paymentOrders.createdAt))
        .limit(safePageSize)
        .offset((safePage - 1) * safePageSize),
    ]);
    const total = dbIntegerToSafeNumber(totalRow?.value ?? 0, 'user_payment_orders_total');
    const totalPages = Math.max(1, Math.ceil(total / safePageSize));
    return { orders, total, page: Math.min(safePage, totalPages), totalPages };
  }

  async attachTelegramMessageId(orderId: string, messageId: number): Promise<void> {
    if (!orderId || !Number.isSafeInteger(messageId) || messageId <= 0) return;
    const now = new Date();
    const db = getDb();
    await db.transaction(async (tx) => {
      const [row] = await tx
        .select({ id: paymentOrders.id, metadata: paymentOrders.metadata })
        .from(paymentOrders)
        .where(eq(paymentOrders.id, orderId))
        .for('update')
        .limit(1);
      if (!row) return;
      const nextMetadata = mergeOrderMetadata(row.metadata, { addTelegramMessageId: messageId });
      await tx
        .update(paymentOrders)
        .set({ metadata: nextMetadata, updatedAt: now })
        .where(eq(paymentOrders.id, orderId));
    });
  }
}
