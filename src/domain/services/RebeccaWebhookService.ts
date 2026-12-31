import crypto from 'node:crypto';
import { and, desc, eq, gte, inArray, isNull, lte, or, sql } from 'drizzle-orm';
import { getDb, getPool, isDatabaseInitialized } from '../../infra/db.js';
import { purchaseIntents, userConfigs, users } from '../../infra/schema.js';
import { logger } from '../../infra/logger.js';
import type { TranslationService, SupportedLocale } from './TranslationService.js';
import type { RebeccaPanelRegistry } from './RebeccaPanelRegistry.js';
import type { WalletService } from './WalletService.js';
import type { PricingService } from './PricingService.js';
import { resolvePackagePolicyPricing } from './PricingService.js';
import type { ConfigReconciliationService } from './ConfigReconciliationService.js';
import type { UserGroupService } from './UserGroupService.js';
import { NEUTRAL_USER_GROUP_POLICY } from './UserGroupService.js';
import type { CatalogDiscountService } from './CatalogDiscountService.js';
import { hasValidRemoteUserId, rebeccaGetUser } from './RebeccaService.js';
import { remoteFingerprint } from './RebeccaOwnership.js';
import { formatTelegramConfigRef, formatWebhookAlertScreen } from './TelegramFormatting.js';
import { normalizeDataLimit } from './TrafficLimit.js';

export interface WebhookInlineButton {
  text: string;
  callback_data: string;
}

export interface WebhookTelegramSender {
  sendMessage(
    chatId: number | string,
    text: string,
    options?: {
      parse_mode?: string;
      reply_markup?: { inline_keyboard: WebhookInlineButton[][] };
    }
  ): Promise<unknown>;
}

export type RebeccaWebhookAction =
  | 'user_created'
  | 'user_updated'
  | 'user_deleted'
  | 'user_limited'
  | 'user_expired'
  | 'user_disabled'
  | 'user_enabled'
  | (string & {});

export interface RebeccaWebhookPayload {
  username: string;
  action: RebeccaWebhookAction;
  panelId?: string;
  panel_id?: string;
  enqueued_at?: number;
  tries?: number;
  send_at?: number;
  by?: string;
  user?: Record<string, unknown>;
  admin?: Record<string, unknown>;
  [key: string]: unknown;
}

export interface RebeccaWebhookServiceOptions {
  panels: RebeccaPanelRegistry;
  translationService: TranslationService;
  telegramApi: WebhookTelegramSender;
  walletService?: WalletService;
  pricingService?: PricingService;
  userGroupService?: Pick<UserGroupService, 'getEffectiveUserPolicy'>;
  catalogDiscountService?: Pick<CatalogDiscountService, 'listActiveDiscounts'>;
  configReconciliationService?: ConfigReconciliationService;
  secret?: string;
  dedupeWindowMs?: number;
}

export interface RebeccaWebhookResult {
  handled: boolean;
  statusCode: number;
  message?: string;
  matchedConfigs?: number;
  actionsPerformed?: string[];
}

const DEFAULT_DEDUPE_WINDOW_MS = 10 * 60 * 1000; // 10 minutes
const WEBHOOK_AUTO_RENEWAL_MAX_COOLDOWN_MS = 12 * 60 * 60 * 1000; // 12 hours
const WEBHOOK_AUTO_RENEWAL_MIN_COOLDOWN_MS = 5 * 60 * 1000; // 5 minutes

const MAX_DEDUPE_CACHE_SIZE = 2000;

function extractWebhookEventTime(
  payload: RebeccaWebhookPayload,
  fallbackNowMs: number
): { eventTimeMs: number; hasExplicitTimestamp: boolean } {
  const raw =
    typeof payload.enqueued_at === 'number' &&
    Number.isFinite(payload.enqueued_at) &&
    payload.enqueued_at > 0
      ? payload.enqueued_at
      : typeof payload.send_at === 'number' &&
          Number.isFinite(payload.send_at) &&
          payload.send_at > 0
        ? payload.send_at
        : null;
  if (raw === null) {
    return { eventTimeMs: fallbackNowMs, hasExplicitTimestamp: false };
  }
  const ms = raw >= 1e12 ? raw : raw * 1000;
  return {
    eventTimeMs: Math.min(ms, fallbackNowMs + 60_000),
    hasExplicitTimestamp: true,
  };
}

/** Hard cap on webhook events accepted in a single HTTP request to prevent amplification DoS. */
export const MAX_REBECCA_WEBHOOK_EVENTS_PER_REQUEST = 50;

export class RebeccaWebhookService {
  private readonly panels: RebeccaPanelRegistry;
  private readonly translationService: TranslationService;
  private readonly telegramApi: WebhookTelegramSender;
  private readonly walletService?: WalletService;
  private readonly pricingService?: PricingService;
  private readonly userGroupService?: Pick<UserGroupService, 'getEffectiveUserPolicy'>;
  private readonly catalogDiscountService?: Pick<CatalogDiscountService, 'listActiveDiscounts'>;
  private readonly configReconciliationService?: ConfigReconciliationService;
  private readonly secret?: string;
  private readonly dedupeWindowMs: number;
  private readonly recentAlertTimestamps = new Map<string, number>();
  private scanInFlight: Promise<unknown> | null = null;

  constructor(options: RebeccaWebhookServiceOptions) {
    this.panels = options.panels;
    this.translationService = options.translationService;
    this.telegramApi = options.telegramApi;
    this.walletService = options.walletService;
    this.pricingService = options.pricingService;
    this.userGroupService = options.userGroupService;
    this.catalogDiscountService = options.catalogDiscountService;
    this.configReconciliationService = options.configReconciliationService;
    this.secret = options.secret?.trim() || undefined;
    this.dedupeWindowMs = options.dedupeWindowMs ?? DEFAULT_DEDUPE_WINDOW_MS;
  }

  verifySecret(secretHeader?: string | string[]): boolean {
    // Fail-closed: never accept webhook deliveries when REBECCA_WEBHOOK_SECRET is unset.
    if (!this.secret) {
      return false;
    }
    const headerValue = Array.isArray(secretHeader) ? secretHeader[0] : secretHeader;
    if (!headerValue) return false;

    const expected = crypto.createHash('sha256').update(this.secret, 'utf8').digest();
    const actual = crypto.createHash('sha256').update(headerValue.trim(), 'utf8').digest();
    return crypto.timingSafeEqual(expected, actual);
  }

  private isDuplicateLocal(key: string, now: number): boolean {
    const lastSent = this.recentAlertTimestamps.get(key);
    return lastSent !== undefined && now - lastSent < this.dedupeWindowMs;
  }

  private async isDuplicate(key: string, now: number): Promise<boolean> {
    if (this.isDuplicateLocal(key, now)) {
      return true;
    }
    try {
      if (typeof isDatabaseInitialized === 'function' && isDatabaseInitialized()) {
        const pool = getPool();
        const res = await pool.query<{ expires_at: Date | string }>(
          `SELECT "expires_at" FROM "rebecca_webhook_dedupe"
           WHERE "dedupe_key" = $1 AND "expires_at" > $2
           LIMIT 1`,
          [key, new Date(now)]
        );
        if (res.rows.length > 0) {
          this.markAlertSentLocal(key, now);
          return true;
        }
      }
    } catch {
      // Fallback to L1 cache when pool/table is unavailable transiently.
    }
    return false;
  }

  private markAlertSentLocal(key: string, now: number): void {
    // Refresh insertion order so eviction always removes the oldest timestamp.
    this.recentAlertTimestamps.delete(key);
    this.recentAlertTimestamps.set(key, now);
    if (this.recentAlertTimestamps.size > MAX_DEDUPE_CACHE_SIZE) {
      const cutoff = now - this.dedupeWindowMs;
      for (const [k, timestamp] of this.recentAlertTimestamps) {
        if (timestamp < cutoff) {
          this.recentAlertTimestamps.delete(k);
        }
      }
      while (this.recentAlertTimestamps.size > MAX_DEDUPE_CACHE_SIZE) {
        const oldestKey = this.recentAlertTimestamps.keys().next().value;
        if (oldestKey === undefined) break;
        this.recentAlertTimestamps.delete(oldestKey);
      }
    }
  }

  private async markAlertSent(key: string, now: number): Promise<void> {
    this.markAlertSentLocal(key, now);
    try {
      if (typeof isDatabaseInitialized === 'function' && isDatabaseInitialized()) {
        const pool = getPool();
        const expiresAt = new Date(now + this.dedupeWindowMs);
        await pool.query(
          `INSERT INTO "rebecca_webhook_dedupe" ("dedupe_key", "expires_at", "created_at")
           VALUES ($1, $2, $3)
           ON CONFLICT ("dedupe_key") DO UPDATE SET "expires_at" = EXCLUDED."expires_at"`,
          [key, expiresAt, new Date(now)]
        );
      }
    } catch {
      // L1 cache still enforces dedupe if L2 upsert fails transiently.
    }
  }

  private async tryClaimDedupeKey(key: string, now: number): Promise<boolean> {
    if (this.isDuplicateLocal(key, now)) {
      return false;
    }
    this.markAlertSentLocal(key, now);
    try {
      if (typeof isDatabaseInitialized === 'function' && isDatabaseInitialized()) {
        const pool = getPool();
        const nowDate = new Date(now);
        const expiresAt = new Date(now + this.dedupeWindowMs);
        const res = await pool.query<{ dedupe_key: string }>(
          `INSERT INTO "rebecca_webhook_dedupe" ("dedupe_key", "expires_at", "created_at")
           VALUES ($1, $2, $3)
           ON CONFLICT ("dedupe_key") DO UPDATE
             SET "expires_at" = EXCLUDED."expires_at",
                 "created_at" = EXCLUDED."created_at"
             WHERE "rebecca_webhook_dedupe"."expires_at" <= $3
           RETURNING "dedupe_key"`,
          [key, expiresAt, nowDate]
        );
        return res.rows.length > 0;
      }
    } catch {
      // L1 cache still enforces single-instance dedupe if L2 upsert fails transiently.
    }
    return true;
  }

  private async syncLocalPanelStatus(
    cfg: {
      configId: string;
      panelId: string;
      configUsername: string;
      panelStatus: string | null;
      lastSyncedAt?: Date | null;
      panelExpire?: number | null;
      panelDataLimit?: number | null;
    },
    action: RebeccaWebhookAction,
    payloadUser: Record<string, unknown> | undefined,
    now: number,
    eventTime: { eventTimeMs: number; hasExplicitTimestamp: boolean } = {
      eventTimeMs: now,
      hasExplicitTimestamp: false,
    }
  ): Promise<'synced' | 'stale' | 'error'> {
    const mappedStatus =
      action === 'user_limited'
        ? 'limited'
        : action === 'user_expired'
          ? 'expired'
          : action === 'user_disabled'
            ? 'disabled'
            : action === 'user_enabled'
              ? 'active'
              : null;
    if (!mappedStatus) return 'error';

    // Guard 1: reject explicitly older webhook events so delayed deliveries never
    // clobber a fresher local sync (e.g., from a manual renewal or status sweep).
    if (
      eventTime.hasExplicitTimestamp &&
      cfg.lastSyncedAt instanceof Date &&
      eventTime.eventTimeMs < cfg.lastSyncedAt.getTime()
    ) {
      logger.debug(
        {
          configId: cfg.configId,
          action,
          eventTimeMs: eventTime.eventTimeMs,
          lastSyncedAtMs: cfg.lastSyncedAt.getTime(),
        },
        'Ignoring stale Rebecca webhook status older than lastSyncedAt'
      );
      return 'stale';
    }

    // Guard 2: reject stale pre-renewal user_limited/user_expired payloads whose
    // expire or data_limit regressed below an already-renewed local active state.
    if (
      (action === 'user_limited' || action === 'user_expired') &&
      cfg.panelStatus === 'active' &&
      payloadUser &&
      typeof payloadUser === 'object'
    ) {
      const payloadExpire =
        typeof payloadUser.expire === 'number' &&
        Number.isFinite(payloadUser.expire) &&
        payloadUser.expire > 0
          ? Math.trunc(payloadUser.expire)
          : null;
      const payloadLimit =
        typeof payloadUser.data_limit === 'number'
          ? (normalizeDataLimit(payloadUser.data_limit) ?? null)
          : null;
      if (
        (payloadExpire !== null &&
          typeof cfg.panelExpire === 'number' &&
          cfg.panelExpire > 0 &&
          payloadExpire < cfg.panelExpire) ||
        (payloadLimit !== null &&
          typeof cfg.panelDataLimit === 'number' &&
          cfg.panelDataLimit > 0 &&
          payloadLimit < cfg.panelDataLimit)
      ) {
        logger.debug(
          { configId: cfg.configId, action, payloadExpire, localExpire: cfg.panelExpire },
          'Ignoring stale Rebecca webhook payload predating local renewal'
        );
        return 'stale';
      }
    }

    const observedAt = new Date(eventTime.hasExplicitTimestamp ? eventTime.eventTimeMs : now);
    const updateFields: Record<string, unknown> = {
      panelStatus: mappedStatus,
      lastSyncedAt: observedAt,
      updatedAt: new Date(now),
    };
    if (mappedStatus === 'limited' && cfg.panelStatus !== 'limited') {
      updateFields.limitedSince = observedAt;
    } else if (mappedStatus === 'active') {
      updateFields.limitedSince = null;
      updateFields.disabledReason = null;
    }

    if (payloadUser && typeof payloadUser === 'object') {
      if (
        typeof payloadUser.used_traffic === 'number' &&
        Number.isFinite(payloadUser.used_traffic) &&
        payloadUser.used_traffic >= 0
      ) {
        updateFields.panelUsedTraffic = Math.min(
          Math.trunc(payloadUser.used_traffic),
          Number.MAX_SAFE_INTEGER
        );
      }
      if (payloadUser.data_limit === null || typeof payloadUser.data_limit === 'number') {
        updateFields.panelDataLimit = normalizeDataLimit(payloadUser.data_limit) ?? null;
      }
      if (
        payloadUser.expire === null ||
        (typeof payloadUser.expire === 'number' && Number.isFinite(payloadUser.expire))
      ) {
        updateFields.panelExpire =
          payloadUser.expire === null || payloadUser.expire <= 0
            ? null
            : Math.trunc(payloadUser.expire);
      }
    }

    try {
      const whereClause = eventTime.hasExplicitTimestamp
        ? and(
            eq(userConfigs.id, cfg.configId),
            or(isNull(userConfigs.lastSyncedAt), lte(userConfigs.lastSyncedAt, observedAt))
          )
        : eq(userConfigs.id, cfg.configId);
      if (eventTime.hasExplicitTimestamp) {
        const updatedRows = await getDb()
          .update(userConfigs)
          .set(updateFields)
          .where(whereClause)
          .returning({ id: userConfigs.id });
        if (Array.isArray(updatedRows) && updatedRows.length === 0) {
          logger.debug(
            { configId: cfg.configId, action, observedAt },
            'Ignoring stale Rebecca webhook after concurrent fresher sync'
          );
          return 'stale';
        }
      } else {
        await getDb().update(userConfigs).set(updateFields).where(whereClause);
      }
      return 'synced';
    } catch (err) {
      logger.warn(
        { err, configId: cfg.configId, mappedStatus },
        'Failed to sync local panelStatus on Rebecca webhook'
      );
      return 'error';
    }
  }

  private async evaluateAutoRenewOnWebhook(
    cfg: {
      configId: string;
      panelId: string;
      serviceId: number;
      configUsername: string;
      remoteUserId?: number | null;
      userLabel: string | null;
      telegramId: number;
      autoRenewPackageId: string | null;
      autoRenewPrice: number | null;
    },
    locale: SupportedLocale,
    nowMs = Date.now()
  ): Promise<'renewed' | 'deferred'> {
    if (!this.walletService || !this.pricingService) {
      return 'deferred';
    }
    if (
      typeof this.panels?.getPanel === 'function' &&
      this.panels.getPanel(cfg.panelId)?.enabled === false
    ) {
      return 'deferred';
    }
    if (!cfg.autoRenewPackageId) {
      return 'deferred';
    }

    const availablePackages =
      typeof this.pricingService.getPackages === 'function'
        ? this.pricingService.getPackages(cfg.panelId, cfg.serviceId, false)
        : [];
    const selectedPackage =
      availablePackages.find((pkg) => pkg.id === cfg.autoRenewPackageId) ??
      (typeof this.pricingService.getPackageById === 'function'
        ? this.pricingService.getPackageById(cfg.autoRenewPackageId)
        : undefined);
    if (
      !selectedPackage ||
      selectedPackage.enabled === false ||
      selectedPackage.forRenewal === false
    ) {
      return 'deferred';
    }
    if (
      (selectedPackage.panelId !== undefined && selectedPackage.panelId !== cfg.panelId) ||
      (selectedPackage.serviceId !== undefined && selectedPackage.serviceId !== cfg.serviceId)
    ) {
      return 'deferred';
    }

    const now = new Date(nowMs);
    const pkgDurationSec =
      typeof (selectedPackage as { durationHours?: number }).durationHours === 'number' &&
      (selectedPackage as { durationHours?: number }).durationHours! > 0
        ? (selectedPackage as { durationHours?: number }).durationHours! * 3_600
        : Math.max(1, selectedPackage.durationDays) * 86_400;
    const effectiveCooldownMs = Math.min(
      WEBHOOK_AUTO_RENEWAL_MAX_COOLDOWN_MS,
      Math.max(WEBHOOK_AUTO_RENEWAL_MIN_COOLDOWN_MS, Math.floor(pkgDurationSec * 400))
    );
    const cooldownSince = new Date(nowMs - effectiveCooldownMs);

    // Guard 1: Check recent or in-flight renewals before charging so delayed or
    // duplicate webhooks (e.g. user_limited + user_expired) never double-charge.
    try {
      const [recentOrActiveRenewal] = await getDb()
        .select({ id: purchaseIntents.id, status: purchaseIntents.status })
        .from(purchaseIntents)
        .where(
          and(
            eq(purchaseIntents.panelId, cfg.panelId),
            eq(purchaseIntents.configUsername, cfg.configUsername),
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
        .orderBy(desc(purchaseIntents.createdAt))
        .limit(1);
      if (recentOrActiveRenewal) {
        logger.info(
          {
            configId: cfg.configId,
            configUsername: cfg.configUsername,
            recentIntentId: recentOrActiveRenewal.id,
          },
          'Webhook auto-renewal skipped due to recent or in-flight renewal'
        );
        return 'deferred';
      }
    } catch (err) {
      logger.warn(
        { err, configId: cfg.configId },
        'Webhook auto-renewal cooldown check failed; deferring to scheduled sweep'
      );
      return 'deferred';
    }

    // Guard 2: Verify live panel state immediately before charging so a delayed
    // webhook after manual/cron renewal never charges a second time.
    if (typeof this.panels?.getService !== 'function') {
      return 'deferred';
    }
    try {
      const panelService = this.panels.getService(cfg.panelId);
      const liveUser = await rebeccaGetUser(panelService, {
        username: cfg.configUsername,
        ...(hasValidRemoteUserId(cfg.remoteUserId) ? { remoteUserId: cfg.remoteUserId } : {}),
      });
      if (
        liveUser.status === 'deleted' ||
        liveUser.status === 'disabled' ||
        liveUser.status === 'on_hold'
      ) {
        return 'deferred';
      }
      const nowSec = Math.floor(nowMs / 1000);
      const liveLimit = normalizeDataLimit(liveUser.data_limit) ?? null;
      const liveUsed =
        typeof liveUser.used_traffic === 'number' && Number.isFinite(liveUser.used_traffic)
          ? liveUser.used_traffic
          : 0;
      const isLiveExpired =
        liveUser.status === 'expired' ||
        (typeof liveUser.expire === 'number' && liveUser.expire > 0 && liveUser.expire <= nowSec);
      const isLiveLimited =
        liveUser.status === 'limited' ||
        (liveLimit !== null && liveLimit > 0 && liveUsed >= liveLimit);
      if (!isLiveExpired && !isLiveLimited) {
        // Panel confirms the config is already active/renewed — refresh local cache and abort.
        await getDb()
          .update(userConfigs)
          .set({
            panelStatus: liveUser.status,
            panelUsedTraffic: Math.max(0, Math.trunc(liveUsed)),
            panelDataLimit: liveLimit,
            panelExpire:
              typeof liveUser.expire === 'number' && liveUser.expire > 0
                ? Math.trunc(liveUser.expire)
                : null,
            lastSyncedAt: now,
            updatedAt: now,
          })
          .where(eq(userConfigs.id, cfg.configId))
          .catch(() => undefined);
        logger.info(
          {
            configId: cfg.configId,
            configUsername: cfg.configUsername,
            liveStatus: liveUser.status,
          },
          'Webhook auto-renewal skipped because live panel config is already active'
        );
        return 'deferred';
      }
    } catch (err) {
      logger.warn(
        { err, configId: cfg.configId, configUsername: cfg.configUsername },
        'Webhook auto-renewal live panel check failed; deferring to scheduled sweep'
      );
      return 'deferred';
    }

    let userPolicy = NEUTRAL_USER_GROUP_POLICY;
    if (this.userGroupService) {
      try {
        userPolicy = await this.userGroupService.getEffectiveUserPolicy(cfg.telegramId, now);
      } catch (err) {
        logger.warn(
          { err, configId: cfg.configId, telegramId: cfg.telegramId },
          'Webhook auto-renewal deferred: failed to load user group policy'
        );
        return 'deferred';
      }
    }
    let activeDiscounts: Awaited<ReturnType<CatalogDiscountService['listActiveDiscounts']>> = [];
    if (userPolicy.allowCatalogDiscounts && this.catalogDiscountService) {
      try {
        activeDiscounts = await this.catalogDiscountService.listActiveDiscounts(now);
      } catch (err) {
        logger.warn(
          { err, configId: cfg.configId, telegramId: cfg.telegramId },
          'Webhook auto-renewal deferred: failed to load active catalog discounts'
        );
        return 'deferred';
      }
    }
    const liveUsdRate =
      selectedPackage.priceCurrency === 'USDT' &&
      typeof this.pricingService.getLiveUsdRate === 'function'
        ? await this.pricingService.getLiveUsdRate().catch(() => null)
        : null;

    let effectivePrice: number;
    const isCustomPkg = /^custom_(\d+)gb_(\d+)d$/i.test(selectedPackage.id);
    if (isCustomPkg && typeof this.pricingService.resolveCustomPriceWithDiscount === 'function') {
      effectivePrice = this.pricingService.resolveCustomPriceWithDiscount(
        selectedPackage.gbAmount,
        selectedPackage.durationDays,
        activeDiscounts,
        now,
        userPolicy
      ).effectivePrice;
    } else if (typeof this.pricingService.resolvePackagePrice === 'function') {
      const priced = this.pricingService.resolvePackagePrice(
        selectedPackage,
        activeDiscounts,
        now,
        userPolicy,
        { isRenewal: true, liveUsdRate }
      );
      if (priced.currencyUnavailable) {
        return 'deferred';
      }
      effectivePrice = priced.effectivePrice;
    } else {
      const priced = resolvePackagePolicyPricing(
        selectedPackage,
        activeDiscounts,
        userPolicy,
        now,
        { isRenewal: true, liveUsdRate }
      );
      if (priced.currencyUnavailable) {
        return 'deferred';
      }
      effectivePrice = priced.effectivePrice;
    }

    if (
      typeof cfg.autoRenewPrice !== 'number' ||
      !Number.isFinite(cfg.autoRenewPrice) ||
      effectivePrice > cfg.autoRenewPrice
    ) {
      return 'deferred';
    }

    try {
      const availableBalance =
        typeof this.walletService.getAvailableBalance === 'function'
          ? await this.walletService.getAvailableBalance(cfg.telegramId)
          : await this.walletService.getBalance(cfg.telegramId);
      const purchasingPower = Math.max(0, availableBalance + userPolicy.creditLimit);
      if (purchasingPower < effectivePrice) {
        return 'deferred';
      }

      await this.walletService.executePurchaseSaga({
        telegramId: cfg.telegramId,
        amount: effectivePrice,
        type: 'renew_config',
        configUsername: cfg.configUsername,
        gbAmount: selectedPackage.gbAmount,
        durationDays: selectedPackage.durationDays,
        ...(selectedPackage.durationHours !== undefined
          ? { durationHours: selectedPackage.durationHours }
          : {}),
        panelId: cfg.panelId,
        serviceId: cfg.serviceId,
        packageId: selectedPackage.id,
        packageName: selectedPackage.name,
        ...(selectedPackage.rolloverQuota !== undefined
          ? { rolloverQuota: selectedPackage.rolloverQuota }
          : {}),
        ...(selectedPackage.ipLimit !== undefined ? { ipLimit: selectedPackage.ipLimit } : {}),
        ...(selectedPackage.speedLimitKbps !== undefined
          ? { speedLimitKbps: selectedPackage.speedLimitKbps }
          : {}),
        ...(selectedPackage.dataLimitResetStrategy !== undefined
          ? { dataLimitResetStrategy: selectedPackage.dataLimitResetStrategy }
          : {}),
        autoRenewGuard: {
          minCooldownMs: effectiveCooldownMs,
          requireExpiredOrExhausted: true,
        },
      });

      const screen = formatWebhookAlertScreen({
        emoji: '✅',
        title: this.translationService.get('auto_renew_success_title', locale),
        subtitle: this.translationService.get('auto_renew_success_subtitle', locale),
        primary: {
          emoji: '📱',
          label: this.translationService.get('webhook_service_label', locale),
          value: formatTelegramConfigRef(cfg.configUsername, cfg.userLabel),
        },
      });
      await this.telegramApi
        .sendMessage(cfg.telegramId, screen, {
          parse_mode: 'Markdown',
          reply_markup: {
            inline_keyboard: [
              [
                {
                  text: this.translationService.get('subscription_view_detail', locale),
                  callback_data: `config:view:${cfg.configId}`,
                },
              ],
            ],
          },
        })
        .catch((err) => {
          logger.warn(
            { err, configId: cfg.configId, telegramId: cfg.telegramId },
            'Webhook auto-renewal confirmation delivery failed'
          );
        });
      return 'renewed';
    } catch (err) {
      logger.info(
        { err, configId: cfg.configId, configUsername: cfg.configUsername },
        'Webhook-triggered auto-renewal deferred to scheduled sweep'
      );
      return 'deferred';
    }
  }

  private triggerReconciliationScan(): void {
    if (!this.configReconciliationService || this.scanInFlight) return;
    const scanPromise = this.configReconciliationService
      .scan()
      .catch((err) => {
        logger.warn({ err }, 'Deferred reconciliation scan failed after webhook deletion');
      })
      .finally(() => {
        if (this.scanInFlight === scanPromise) {
          this.scanInFlight = null;
        }
      });
    this.scanInFlight = scanPromise;
  }

  async handleWebhook(
    payload: RebeccaWebhookPayload | RebeccaWebhookPayload[],
    secretHeader?: string | string[],
    now = Date.now()
  ): Promise<RebeccaWebhookResult> {
    if (!this.secret) {
      logger.warn('Rebecca webhook rejected: REBECCA_WEBHOOK_SECRET is not configured');
      return { handled: false, statusCode: 503, message: 'Webhook secret not configured' };
    }

    if (!this.verifySecret(secretHeader)) {
      logger.warn('Unauthorized Rebecca webhook request rejected');
      return { handled: false, statusCode: 401, message: 'Unauthorized' };
    }

    if (!payload || typeof payload !== 'object') {
      return { handled: false, statusCode: 400, message: 'Invalid payload structure' };
    }

    const events: RebeccaWebhookPayload[] = Array.isArray(payload) ? payload : [payload];

    if (events.length === 0) {
      return { handled: true, statusCode: 200, matchedConfigs: 0, actionsPerformed: [] };
    }

    if (events.length > MAX_REBECCA_WEBHOOK_EVENTS_PER_REQUEST) {
      logger.warn(
        { count: events.length, max: MAX_REBECCA_WEBHOOK_EVENTS_PER_REQUEST },
        'Rebecca webhook batch exceeded maximum event count'
      );
      return {
        handled: false,
        statusCode: 413,
        message: `Too many webhook events (max ${MAX_REBECCA_WEBHOOK_EVENTS_PER_REQUEST})`,
      };
    }

    for (const event of events) {
      if (
        !event ||
        typeof event !== 'object' ||
        typeof event.username !== 'string' ||
        typeof event.action !== 'string'
      ) {
        return { handled: false, statusCode: 400, message: 'Invalid payload structure' };
      }
    }

    let totalMatchedConfigs = 0;
    const allActionsPerformed: string[] = [];

    for (const event of events) {
      const { matched, actions } = await this.processEvent(event, now);
      totalMatchedConfigs += matched;
      allActionsPerformed.push(...actions);
    }

    return {
      handled: true,
      statusCode: 200,
      matchedConfigs: totalMatchedConfigs,
      actionsPerformed: allActionsPerformed,
    };
  }

  private async processEvent(
    payload: RebeccaWebhookPayload,
    now: number
  ): Promise<{ matched: number; actions: string[] }> {
    const { username, action } = payload;
    const rawPanelId =
      typeof payload.panelId === 'string'
        ? payload.panelId
        : typeof payload.panel_id === 'string'
          ? payload.panel_id
          : '';
    const panelId = rawPanelId.trim() || undefined;
    logger.info(
      { username, action, ...(panelId ? { panelId } : {}) },
      'Processing Rebecca panel webhook event'
    );

    const rawPayloadUserId =
      payload.user && typeof payload.user === 'object' ? payload.user.id : undefined;
    const payloadUserId =
      typeof rawPayloadUserId === 'number' && hasValidRemoteUserId(rawPayloadUserId)
        ? rawPayloadUserId
        : typeof rawPayloadUserId === 'string' && /^[1-9]\d*$/u.test(rawPayloadUserId.trim())
          ? Number(rawPayloadUserId.trim())
          : null;
    const validPayloadUserId = hasValidRemoteUserId(payloadUserId) ? payloadUserId : null;

    const rawMatches = await getDb()
      .select({
        configId: userConfigs.id,
        panelId: userConfigs.panelId,
        serviceId: userConfigs.serviceId,
        configUsername: userConfigs.configUsername,
        remoteUserId: userConfigs.remoteUserId,
        userLabel: userConfigs.userLabel,
        panelStatus: userConfigs.panelStatus,
        panelExpire: userConfigs.panelExpire,
        panelDataLimit: userConfigs.panelDataLimit,
        lastSyncedAt: userConfigs.lastSyncedAt,
        remoteCreatedAt: userConfigs.remoteCreatedAt,
        telegramId: userConfigs.telegramId,
        autoRenewEnabled: userConfigs.autoRenewEnabled,
        autoRenewPackageId: userConfigs.autoRenewPackageId,
        autoRenewPrice: userConfigs.autoRenewPrice,
        isBanned: users.isBanned,
        locale: users.locale,
      })
      .from(userConfigs)
      .innerJoin(users, eq(userConfigs.telegramId, users.telegramId))
      .where(
        and(
          validPayloadUserId !== null
            ? or(
                eq(userConfigs.configUsername, username),
                eq(userConfigs.remoteUserId, validPayloadUserId)
              )
            : eq(userConfigs.configUsername, username),
          sql`${userConfigs.panelStatus} IS DISTINCT FROM 'deleted'`,
          eq(users.isBanned, false),
          ...(panelId ? [eq(userConfigs.panelId, panelId)] : [])
        )
      );

    // Filter defensively in JS as well (guards against stale/deleted rows or banned users)
    const activeMatches = rawMatches.filter(
      (cfg) => cfg.panelStatus !== 'deleted' && cfg.isBanned !== true
    );

    if (activeMatches.length === 0) {
      logger.info({ username, action }, 'Rebecca webhook received for unknown or untracked config');
      return { matched: 0, actions: [] };
    }

    const payloadCreatedAt =
      payload.user &&
      typeof payload.user === 'object' &&
      typeof payload.user.created_at === 'string'
        ? payload.user.created_at.trim()
        : '';
    let payloadFingerprint: string | null = null;
    if (payloadCreatedAt) {
      try {
        payloadFingerprint = remoteFingerprint({ created_at: payloadCreatedAt });
      } catch {
        payloadFingerprint = null;
      }
    }

    const verifiedMatches = activeMatches.filter((cfg) => {
      if (
        validPayloadUserId !== null &&
        hasValidRemoteUserId(cfg.remoteUserId) &&
        cfg.remoteUserId !== validPayloadUserId
      ) {
        logger.warn(
          {
            username,
            action,
            panelId: cfg.panelId,
            configId: cfg.configId,
            expectedRemoteUserId: cfg.remoteUserId,
            receivedRemoteUserId: validPayloadUserId,
          },
          'Rebecca webhook ignored due to remote_user_id mismatch'
        );
        return false;
      }
      if (payloadFingerprint && cfg.remoteCreatedAt && cfg.remoteCreatedAt !== payloadFingerprint) {
        logger.warn(
          {
            username,
            action,
            panelId: cfg.panelId,
            configId: cfg.configId,
          },
          'Rebecca webhook ignored due to config incarnation mismatch'
        );
        return false;
      }
      return true;
    });

    if (verifiedMatches.length === 0) {
      return { matched: 0, actions: [] };
    }

    // Refuse ambiguous cross-panel fanout when webhook omitted panelId and
    // multiple distinct panels carry matching configs after identity filtering.
    if (!panelId && new Set(verifiedMatches.map((cfg) => cfg.panelId)).size > 1) {
      logger.warn(
        { username, action, panelIds: [...new Set(verifiedMatches.map((cfg) => cfg.panelId))] },
        'Rebecca webhook omitted panelId and matched configs across multiple panels; skipping ambiguous delivery'
      );
      return { matched: 0, actions: [] };
    }

    const matchingConfigs = verifiedMatches;

    const actionsPerformed: string[] = [];
    let shouldScanDeleted = false;
    const eventTime = extractWebhookEventTime(payload, now);

    for (const cfg of matchingConfigs) {
      const locale: SupportedLocale =
        cfg.locale === 'en' || cfg.locale === 'fa'
          ? cfg.locale
          : this.translationService.resolveLocale();

      if (
        action === 'user_limited' ||
        action === 'user_expired' ||
        action === 'user_disabled' ||
        action === 'user_enabled'
      ) {
        const syncOutcome = await this.syncLocalPanelStatus(
          cfg,
          action,
          payload.user,
          now,
          eventTime
        );
        if (syncOutcome === 'stale') {
          continue;
        }
      }

      if (action === 'user_limited' || action === 'user_expired') {
        // Suppress duplicate manual renewal prompts when auto-renew is enabled,
        // and unify dedupe across `user_limited` and `user_expired` so simultaneous
        // events never trigger two auto-renewal charges.
        if (cfg.autoRenewEnabled === true) {
          const autoRenewDedupeKey = `${cfg.panelId}:${cfg.telegramId}:${cfg.configUsername}:auto_renew`;
          if (!(await this.tryClaimDedupeKey(autoRenewDedupeKey, now))) {
            logger.debug(
              { dedupeKey: autoRenewDedupeKey, action },
              'Duplicate Rebecca webhook auto-renewal suppressed'
            );
            continue;
          }
          const outcome = await this.evaluateAutoRenewOnWebhook(cfg, locale, now);
          actionsPerformed.push(
            outcome === 'renewed'
              ? `auto_renewed_${action}:${cfg.configId}`
              : `suppressed_manual_alert_auto_renew:${cfg.configId}`
          );
          continue;
        }

        const dedupeKey = `${cfg.panelId}:${cfg.telegramId}:${cfg.configUsername}:${action}`;
        if (await this.isDuplicate(dedupeKey, now)) {
          logger.debug({ dedupeKey }, 'Duplicate Rebecca webhook event suppressed');
          continue;
        }

        const isLimited = action === 'user_limited';
        const titleKey = isLimited ? 'webhook_alert_limited_title' : 'webhook_alert_expired_title';
        const bodyKey = isLimited ? 'webhook_alert_limited_body' : 'webhook_alert_expired_body';

        const screen = formatWebhookAlertScreen({
          emoji: isLimited ? '⚠️' : '⏳',
          title: this.translationService.get(titleKey, locale),
          subtitle: this.translationService.get(bodyKey, locale),
          primary: {
            emoji: '📱',
            label: this.translationService.get('webhook_service_label', locale),
            value: formatTelegramConfigRef(cfg.configUsername, cfg.userLabel),
          },
        });

        const replyMarkup = {
          inline_keyboard: [
            [
              {
                text: this.translationService.get('webhook_renew_button', locale),
                callback_data: `renew:open:${cfg.configId}`,
              },
            ],
          ],
        };

        try {
          await this.telegramApi.sendMessage(cfg.telegramId, screen, {
            parse_mode: 'Markdown',
            reply_markup: replyMarkup,
          });
          await this.markAlertSent(dedupeKey, now);
          actionsPerformed.push(`notified_user_${action}:${cfg.configId}`);
        } catch (sendErr) {
          logger.warn(
            { telegramId: cfg.telegramId, configId: cfg.configId, err: sendErr },
            'Failed to deliver Rebecca webhook notification to user'
          );
        }
      } else if (action === 'user_disabled' || action === 'user_enabled') {
        actionsPerformed.push(`synced_status_${action}:${cfg.configId}`);
      } else if (action === 'user_deleted') {
        actionsPerformed.push(`recorded_remote_deletion:${cfg.configId}`);
        logger.info(
          { configUsername: cfg.configUsername, panelId: cfg.panelId },
          'Rebecca webhook reported config deletion'
        );
        shouldScanDeleted = true;
      } else {
        actionsPerformed.push(`logged_action_${action}:${cfg.configId}`);
      }
    }

    if (shouldScanDeleted) {
      this.triggerReconciliationScan();
    }

    return {
      matched: matchingConfigs.length,
      actions: actionsPerformed,
    };
  }
}
