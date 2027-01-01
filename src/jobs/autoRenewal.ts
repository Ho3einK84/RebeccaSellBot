/**
 * Wallet auto-renewal job. Enabled subscriptions are renewed when the same
 * low-traffic/near-expiry conditions used by the notifier become active.
 */
import cron from 'node-cron';
import { InlineKeyboard, type Api } from 'grammy';
import { and, asc, desc, eq, gt, gte, inArray, isNull, ne, or } from 'drizzle-orm';
import { getDb } from '../infra/db.js';
import { purchaseIntents, userConfigs, users } from '../infra/schema.js';
import { logger } from '../infra/logger.js';
import { jobRunner, scheduleColdStartRun } from './workerRuntime.js';
import { PanelBulkSnapshotLoader } from './panelBulkSnapshot.js';
import { isPermanentTelegramDeliveryError } from './telegramErrors.js';
import { RebeccaApiError, RebeccaOriginDownError } from '../domain/services/RebeccaService.js';
import {
  RebeccaPanelNotConfiguredError,
  type RebeccaPanelRegistry,
} from '../domain/services/RebeccaPanelRegistry.js';
import type { RebeccaService } from '../domain/services/RebeccaService.js';
import {
  AutoRenewalAlreadySatisfiedError,
  PurchaseInProgressError,
  PurchaseOutcomePendingError,
} from '../domain/services/WalletContracts.js';
import type { WalletService } from '../domain/services/WalletService.js';
import { InventoryUnavailableError } from '../domain/services/InventoryService.js';
import type { PricingService } from '../domain/services/PricingService.js';
import type { CatalogDiscountService } from '../domain/services/CatalogDiscountService.js';
import {
  safeGetEffectiveUserPolicy,
  type UserGroupService,
} from '../domain/services/UserGroupService.js';
import type { SupportedLocale, TranslationService } from '../domain/services/TranslationService.js';
import type { ReportGroupService } from '../domain/services/ReportGroupService.js';
import { buildUserScreen } from '../telegram/designSystem.js';
import { APPLICATION_TIMEZONE, tForLocale } from '../telegram/locale.js';
import { escapeTelegramMarkdown } from '../telegram/rendering.js';
import { registerDurablePushMessage, withUiMessageRole } from '../telegram/ui.js';
import { formatTelegramConfigRef } from '../domain/services/TelegramFormatting.js';
import {
  PostgresNotificationDeliveryStore,
  assessNotificationConditions,
  positiveFinite,
  type ConfigNotificationRecipient,
  type NotificationDeliveryStore,
} from './notifier.js';

export type AutoRenewalCandidate = ConfigNotificationRecipient & {
  autoRenewPackageId: string | null;
  autoRenewPrice: number | null;
};

export interface AutoRenewalCandidateStore {
  listEnabledConfigs(): Promise<AutoRenewalCandidate[]>;
  listEnabledConfigsPage?(cursorId: string | null, limit: number): Promise<AutoRenewalCandidate[]>;
  disableAutoRenew?(
    candidate: Pick<AutoRenewalCandidate, 'configId' | 'panelId' | 'configUsername'>
  ): Promise<void>;
  /**
   * Re-verifies fresh DB state immediately before charging (prevents TOCTOU
   * double-charge if auto-renew was disabled, user banned, config transferred,
   * or a recent renewal completed mid-sweep).
   */
  verifyStillEligible?(
    candidate: AutoRenewalCandidate,
    options: { now: Date; requireRecentRenewalCooldown: boolean; packageDurationSeconds?: number }
  ): Promise<boolean>;
}

const AUTO_RENEWAL_RECENT_COOLDOWN_MS = 12 * 60 * 60 * 1000;
const AUTO_RENEW_BYTES_PER_GB = 1024 * 1024 * 1024;
const AUTO_RENEWAL_PAGE_SIZE = 200;

export class PostgresAutoRenewalCandidateStore implements AutoRenewalCandidateStore {
  async listEnabledConfigs(): Promise<AutoRenewalCandidate[]> {
    const all: AutoRenewalCandidate[] = [];
    let cursor: string | null = null;
    for (;;) {
      const page = await this.listEnabledConfigsPage(cursor, AUTO_RENEWAL_PAGE_SIZE);
      if (page.length === 0) break;
      all.push(...page);
      if (page.length < AUTO_RENEWAL_PAGE_SIZE) break;
      cursor = page[page.length - 1]!.configId ?? null;
      if (!cursor) break;
    }
    return all;
  }

  async listEnabledConfigsPage(
    cursorId: string | null,
    limit = AUTO_RENEWAL_PAGE_SIZE
  ): Promise<AutoRenewalCandidate[]> {
    const safeLimit = Math.max(1, Math.min(Math.floor(limit), 500));
    const rows = await getDb()
      .select({
        configId: userConfigs.id,
        panelId: userConfigs.panelId,
        serviceId: userConfigs.serviceId,
        configUsername: userConfigs.configUsername,
        remoteUserId: userConfigs.remoteUserId,
        userLabel: userConfigs.userLabel,
        telegramId: userConfigs.telegramId,
        locale: users.locale,
        autoRenewPackageId: userConfigs.autoRenewPackageId,
        autoRenewPrice: userConfigs.autoRenewPrice,
      })
      .from(userConfigs)
      .innerJoin(users, eq(userConfigs.telegramId, users.telegramId))
      .where(
        and(
          eq(userConfigs.autoRenewEnabled, true),
          eq(users.isBanned, false),
          or(isNull(userConfigs.panelStatus), ne(userConfigs.panelStatus, 'deleted')),
          ...(cursorId ? [gt(userConfigs.id, cursorId)] : [])
        )
      )
      .orderBy(asc(userConfigs.id))
      .limit(safeLimit);

    return rows.map(({ locale, ...candidate }) => ({
      ...candidate,
      locale: normalizeLocale(locale),
    }));
  }

  async disableAutoRenew(
    candidate: Pick<AutoRenewalCandidate, 'configId' | 'panelId' | 'configUsername'>
  ): Promise<void> {
    const db = getDb();
    if (candidate.configId) {
      await db
        .update(userConfigs)
        .set({ autoRenewEnabled: false, updatedAt: new Date() })
        .where(eq(userConfigs.id, candidate.configId));
    } else {
      await db
        .update(userConfigs)
        .set({ autoRenewEnabled: false, updatedAt: new Date() })
        .where(
          and(
            eq(userConfigs.panelId, candidate.panelId),
            eq(userConfigs.configUsername, candidate.configUsername)
          )
        );
    }
  }

  async verifyStillEligible(
    candidate: AutoRenewalCandidate,
    options: { now: Date; requireRecentRenewalCooldown: boolean; packageDurationSeconds?: number }
  ): Promise<boolean> {
    const db = getDb();
    const [fresh] = await db
      .select({
        autoRenewEnabled: userConfigs.autoRenewEnabled,
        telegramId: userConfigs.telegramId,
        panelStatus: userConfigs.panelStatus,
        isBanned: users.isBanned,
      })
      .from(userConfigs)
      .innerJoin(users, eq(userConfigs.telegramId, users.telegramId))
      .where(
        candidate.configId
          ? eq(userConfigs.id, candidate.configId)
          : and(
              eq(userConfigs.panelId, candidate.panelId),
              eq(userConfigs.configUsername, candidate.configUsername)
            )
      )
      .limit(1);

    if (
      !fresh ||
      !fresh.autoRenewEnabled ||
      fresh.isBanned ||
      fresh.telegramId !== candidate.telegramId ||
      fresh.panelStatus === 'deleted'
    ) {
      return false;
    }

    const effectiveCooldownMs =
      typeof options.packageDurationSeconds === 'number' && options.packageDurationSeconds > 0
        ? Math.min(
            AUTO_RENEWAL_RECENT_COOLDOWN_MS,
            Math.max(5 * 60 * 1000, Math.floor(options.packageDurationSeconds * 400))
          )
        : AUTO_RENEWAL_RECENT_COOLDOWN_MS;
    const cooldownSince = new Date(options.now.getTime() - effectiveCooldownMs);
    const activeRenewalStatuses = [
      'pending',
      'reconciliation_required',
      'needs_manual_review',
    ] as const;
    const [recentOrActiveRenewal] = await db
      .select({ id: purchaseIntents.id })
      .from(purchaseIntents)
      .where(
        and(
          eq(purchaseIntents.panelId, candidate.panelId),
          eq(purchaseIntents.configUsername, candidate.configUsername),
          eq(purchaseIntents.type, 'renew_config'),
          options.requireRecentRenewalCooldown
            ? or(
                inArray(purchaseIntents.status, activeRenewalStatuses),
                and(
                  eq(purchaseIntents.status, 'completed'),
                  gte(purchaseIntents.createdAt, cooldownSince)
                )
              )
            : inArray(purchaseIntents.status, activeRenewalStatuses)
        )
      )
      .orderBy(desc(purchaseIntents.createdAt))
      .limit(1);
    if (recentOrActiveRenewal) {
      return false;
    }

    return true;
  }
}

export type AutoRenewalSweepSummary = {
  checked: number;
  renewed: number;
  skipped: number;
};

export interface AutoRenewalPolicyDeps {
  userGroupService?: Pick<UserGroupService, 'getEffectiveUserPolicy'>;
  catalogDiscountService?: Pick<CatalogDiscountService, 'listActiveDiscounts'>;
  reportGroupService?: Pick<ReportGroupService, 'notifyRenewalOrAddon'>;
}

let task: ReturnType<typeof cron.schedule> | null = null;
let bootTimer: NodeJS.Timeout | null = null;

export function startAutoRenewalCron(
  panels: RebeccaPanelRegistry,
  walletService: WalletService,
  pricingService: PricingService,
  translationService: TranslationService,
  telegramApi: Api,
  policyDeps?: AutoRenewalPolicyDeps
): void {
  stopAutoRenewalCron();
  const candidateStore = new PostgresAutoRenewalCandidateStore();
  const deliveryStore = new PostgresNotificationDeliveryStore();
  const run = async (): Promise<void> => {
    try {
      await jobRunner.run('auto-renewal', async (signal) => {
        await runAutoRenewalSweep(
          panels,
          walletService,
          pricingService,
          translationService,
          telegramApi,
          candidateStore,
          deliveryStore,
          new Date(),
          policyDeps,
          signal
        );
      });
    } catch (err) {
      logger.error({ err }, 'Auto-renewal sweep failed');
    }
  };

  task = cron.schedule(
    '20 * * * *',
    () => {
      void run();
    },
    { timezone: 'UTC' }
  );
  bootTimer = scheduleColdStartRun(
    () => {
      bootTimer = null;
      void run();
    },
    8_000,
    22_000
  );
  logger.info('Wallet auto-renewal cron started (UTC, staggered boot)');
}

export function stopAutoRenewalCron(): void {
  if (bootTimer) {
    clearTimeout(bootTimer);
    bootTimer = null;
  }
  task?.stop();
  task = null;
}

export async function runAutoRenewalSweep(
  panels:
    | (Pick<RebeccaPanelRegistry, 'getService'> & Partial<Pick<RebeccaPanelRegistry, 'getPanel'>>)
    | RebeccaService,
  walletService: WalletService,
  pricingService: PricingService,
  translationService: TranslationService,
  telegramApi: Api,
  candidateStore: AutoRenewalCandidateStore = new PostgresAutoRenewalCandidateStore(),
  deliveryStore: NotificationDeliveryStore = new PostgresNotificationDeliveryStore(),
  now = new Date(),
  policyDeps?: AutoRenewalPolicyDeps,
  signal?: AbortSignal
): Promise<AutoRenewalSweepSummary> {
  const summary: AutoRenewalSweepSummary = { checked: 0, renewed: 0, skipped: 0 };
  let activeCatalogDiscounts: Awaited<ReturnType<CatalogDiscountService['listActiveDiscounts']>> =
    [];
  if (policyDeps?.catalogDiscountService) {
    try {
      activeCatalogDiscounts = await policyDeps.catalogDiscountService.listActiveDiscounts(now);
    } catch (err) {
      // Fail closed on transient DB error instead of falling back to [] and
      // permanently disabling auto-renewal for subscribers under active catalog discounts.
      logger.warn({ err }, 'Auto-renewal sweep deferred: failed to load active catalog discounts');
      return summary;
    }
  }
  const liveUsdRate =
    typeof pricingService.hasCurrencyPricedPackages === 'function' &&
    pricingService.hasCurrencyPricedPackages() &&
    typeof pricingService.getLiveUsdRate === 'function'
      ? await pricingService.getLiveUsdRate()
      : null;
  const thresholdGb = positiveFinite(
    translationService.getSettingNum('low_traffic_threshold_gb', 2)
  );
  const expiryWarningDays = positiveFinite(
    translationService.getSettingNum('expiry_warning_days', 3)
  );
  const downPanels = new Set<string>();

  const snapshotLoader = new PanelBulkSnapshotLoader(panels, downPanels);

  const usePagination = typeof candidateStore.listEnabledConfigsPage === 'function';
  let cursor: string | null = null;
  let fetchedAllLegacy = false;

  for (;;) {
    if (signal?.aborted) break;
    let configs: AutoRenewalCandidate[];
    if (usePagination) {
      configs = await candidateStore.listEnabledConfigsPage!(cursor, AUTO_RENEWAL_PAGE_SIZE);
    } else {
      if (fetchedAllLegacy) break;
      configs = await candidateStore.listEnabledConfigs();
      fetchedAllLegacy = true;
    }
    if (configs.length === 0) break;

    const configsByPanel = new Map<string, AutoRenewalCandidate[]>();
    for (const cfg of configs) {
      if (
        'getPanel' in panels &&
        typeof panels.getPanel === 'function' &&
        panels.getPanel(cfg.panelId)?.enabled === false
      ) {
        downPanels.add(cfg.panelId);
        continue;
      }
      const list = configsByPanel.get(cfg.panelId) ?? [];
      list.push(cfg);
      configsByPanel.set(cfg.panelId, list);
    }

    const pageSnapshots = new Map<
      string,
      Awaited<ReturnType<PanelBulkSnapshotLoader['loadForPanelPage']>>
    >();
    for (const [panelId, panelConfigs] of configsByPanel) {
      if (signal?.aborted) break;
      if (downPanels.has(panelId)) continue;
      try {
        pageSnapshots.set(
          panelId,
          await snapshotLoader.loadForPanelPage(panelId, panelConfigs, signal)
        );
      } catch (err) {
        if (
          err instanceof RebeccaPanelNotConfiguredError ||
          err instanceof RebeccaOriginDownError
        ) {
          downPanels.add(panelId);
        }
        pageSnapshots.set(panelId, null);
      }
    }

    for (const config of configs) {
      if (signal?.aborted) break;
      if (downPanels.has(config.panelId)) {
        summary.checked += 1;
        summary.skipped += 1;
        continue;
      }
      if (
        'getPanel' in panels &&
        typeof panels.getPanel === 'function' &&
        panels.getPanel(config.panelId)?.enabled === false
      ) {
        downPanels.add(config.panelId);
        summary.checked += 1;
        summary.skipped += 1;
        continue;
      }
      summary.checked += 1;
      try {
        const apiUser = await snapshotLoader.resolveCandidate(
          config,
          pageSnapshots.get(config.panelId) ?? null
        );
        if (apiUser.status === 'deleted') {
          if (candidateStore.disableAutoRenew) {
            await candidateStore.disableAutoRenew(config).catch(() => undefined);
          }
          summary.skipped += 1;
          continue;
        }
        // Never auto-renew unactivated on_hold configs before first use.
        if (apiUser.status === 'on_hold' && apiUser.used_traffic <= 0) {
          summary.skipped += 1;
          continue;
        }

        const assessment = assessNotificationConditions(apiUser, {
          thresholdGb,
          expiryWarningDays,
          now,
        });
        const isExpiredOrExhausted =
          apiUser.status === 'expired' ||
          apiUser.status === 'limited' ||
          (assessment.secondsToExpiry !== null && assessment.secondsToExpiry <= 0);

        // Cap effective low-traffic trigger relative to the config's own data_limit
        // so packages smaller than `low_traffic_threshold_gb` do not re-trigger hourly.
        const effectiveLowTraffic =
          assessment.lowTraffic &&
          typeof apiUser.data_limit === 'number' &&
          apiUser.data_limit > 0 &&
          assessment.remainingBytes !== null &&
          assessment.remainingBytes <=
            Math.min(thresholdGb * AUTO_RENEW_BYTES_PER_GB, Math.floor(apiUser.data_limit * 0.5)) &&
          (apiUser.used_traffic > 0 || assessment.remainingBytes <= 0);

        if (
          !assessment.renewable ||
          (!effectiveLowTraffic && !assessment.nearExpiry && !isExpiredOrExhausted)
        ) {
          await deliveryStore.deactivate(config, 'auto_renew_low_balance', now);
          await deliveryStore.deactivate(config, 'auto_renew_package_missing', now);
          summary.skipped += 1;
          continue;
        }

        const availablePackages =
          pricingService.getPackages?.(config.panelId, config.serviceId, false) ?? [];
        let selectedPackage = availablePackages.find(
          (pkg) => pkg.id === config.autoRenewPackageId && pkg.forRenewal !== false
        );

        // Check fallback via getPackageById:
        // - Static packages: must be enabled and match panel/service.
        // - Custom packages (`custom_XXgb_YYd`): allowed only when custom volume is enabled
        //   and bounds still hold; price ceiling is still enforced below.
        if (!selectedPackage && pricingService.getPackageById && config.autoRenewPackageId) {
          const customMatch = /^custom_(\d+)gb_(\d+)d$/i.exec(config.autoRenewPackageId);
          if (customMatch) {
            const cvEnabled =
              typeof translationService.getSetting === 'function'
                ? translationService
                    .getSetting('custom_volume_enabled', 'true')
                    .trim()
                    .toLowerCase() !== 'false' &&
                  translationService
                    .getSetting('custom_volume_enabled', 'true')
                    .trim()
                    .toLowerCase() !== '0'
                : true;
            const gb = Number(customMatch[1]);
            const days = Number(customMatch[2]);
            const minGb =
              typeof translationService.getSettingNum === 'function'
                ? translationService.getSettingNum('custom_min_gb', 5)
                : 5;
            const maxGb =
              typeof translationService.getSettingNum === 'function'
                ? translationService.getSettingNum('custom_max_gb', 500)
                : 500;
            const minDays =
              typeof translationService.getSettingNum === 'function'
                ? Math.max(1, translationService.getSettingNum('custom_min_days', 1))
                : 1;
            const maxDays =
              typeof translationService.getSettingNum === 'function'
                ? Math.min(
                    365,
                    Math.max(minDays, translationService.getSettingNum('custom_max_days', 365))
                  )
                : 365;
            if (cvEnabled && gb >= minGb && gb <= maxGb && days >= minDays && days <= maxDays) {
              const candidatePkg = pricingService.getPackageById(config.autoRenewPackageId);
              if (candidatePkg && candidatePkg.enabled !== false) {
                selectedPackage = candidatePkg;
              }
            }
          } else {
            const candidatePkg = pricingService.getPackageById(config.autoRenewPackageId);
            if (
              candidatePkg &&
              candidatePkg.enabled !== false &&
              candidatePkg.forRenewal !== false &&
              (candidatePkg.panelId === undefined || candidatePkg.panelId === config.panelId) &&
              (candidatePkg.serviceId === undefined || candidatePkg.serviceId === config.serviceId)
            ) {
              selectedPackage = candidatePkg;
            }
          }
        }

        let userPolicy: Awaited<ReturnType<typeof safeGetEffectiveUserPolicy>>;
        if (policyDeps?.userGroupService) {
          try {
            userPolicy = await policyDeps.userGroupService.getEffectiveUserPolicy(
              config.telegramId,
              now
            );
          } catch (policyErr) {
            // Fail closed on transient DB error instead of falling back to 0% discount
            // and permanently disabling VIP auto-renewal due to a false ceiling mismatch.
            logger.warn(
              {
                err: policyErr,
                telegramId: config.telegramId,
                configUsername: config.configUsername,
              },
              'Auto-renewal deferred: failed to load user group policy'
            );
            summary.skipped += 1;
            continue;
          }
        } else {
          userPolicy = await safeGetEffectiveUserPolicy(undefined, config.telegramId, now);
        }

        let effectivePrice = selectedPackage?.price ?? 0;
        if (selectedPackage) {
          const customMatch = /^custom_(\d+)gb_(\d+)d$/i.exec(selectedPackage.id);
          if (customMatch && typeof pricingService.resolveCustomPriceWithDiscount === 'function') {
            effectivePrice = pricingService.resolveCustomPriceWithDiscount(
              selectedPackage.gbAmount,
              selectedPackage.durationDays,
              activeCatalogDiscounts,
              now,
              userPolicy
            ).effectivePrice;
          } else if (typeof pricingService.resolvePackagePrice === 'function') {
            const priced = pricingService.resolvePackagePrice(
              selectedPackage,
              activeCatalogDiscounts,
              now,
              userPolicy,
              { isRenewal: true, liveUsdRate }
            );
            if (priced.currencyUnavailable) {
              // Fail closed on temporary stale/missing USDT rate: defer without disabling auto-renew.
              summary.skipped += 1;
              continue;
            }
            effectivePrice = priced.effectivePrice;
          }
        }

        const ceilingPrice = config.autoRenewPrice;
        const isPriceExceeded =
          Boolean(selectedPackage) &&
          (typeof ceilingPrice !== 'number' ||
            !Number.isFinite(ceilingPrice) ||
            effectivePrice > ceilingPrice);

        if (!selectedPackage || isPriceExceeded) {
          const reserved = await deliveryStore.reserve(config, 'auto_renew_package_missing', now);
          if (reserved) {
            try {
              const locale = config.locale ?? translationService.resolveLocale();
              const titleKey = isPriceExceeded
                ? 'auto_renew_price_changed_title'
                : 'auto_renew_package_unavailable_title';
              const subtitleKey = isPriceExceeded
                ? 'auto_renew_price_changed_subtitle'
                : 'auto_renew_package_unavailable_subtitle';
              const footerKey = isPriceExceeded
                ? 'auto_renew_price_changed'
                : 'auto_renew_package_unavailable';

              const sent = await withUiMessageRole('notification', () =>
                telegramApi.sendMessage(
                  config.telegramId,
                  buildUserScreen({
                    emoji: '⚠️',
                    title: tForLocale(translationService, locale, titleKey),
                    subtitle: tForLocale(translationService, locale, subtitleKey),
                    primary: {
                      label: tForLocale(translationService, locale, 'auto_renew_service_label'),
                      value: formatTelegramConfigRef(config.configUsername, config.userLabel),
                      inline: true,
                    },
                    footer: tForLocale(translationService, locale, footerKey),
                  }),
                  {
                    parse_mode: 'Markdown',
                    reply_markup: new InlineKeyboard().text(
                      tForLocale(translationService, locale, 'subscription_view_detail'),
                      config.configId ? `config:view:${config.configId}` : 'subs:page:1'
                    ),
                  }
                )
              );
              registerDurablePushMessage(config.telegramId, sent?.message_id);
            } catch (err) {
              if (!isPermanentTelegramDeliveryError(err)) {
                await deliveryStore.release(config, ['auto_renew_package_missing'], now);
              }
              logger.warn(
                { err, configUsername: config.configUsername },
                'Auto-renewal missing package notice delivery failed'
              );
            }
          }
          // Disable auto-renew unconditionally once the package is unavailable or
          // exceeds the approved price ceiling, even if notice delivery was
          // skipped (deduped) or blocked by the user.
          if (candidateStore.disableAutoRenew) {
            await candidateStore.disableAutoRenew(config).catch((disableErr) => {
              logger.warn(
                { err: disableErr, configUsername: config.configUsername },
                'Failed to disable auto-renew after package/price check'
              );
            });
          }
          summary.skipped += 1;
          continue;
        }

        // Cap effective near-expiry trigger relative to selectedPackage duration
        // BEFORE checking wallet balance so short packages (<= expiry_warning_days)
        // never emit premature `auto_renew_low_balance` alerts or drain the wallet hourly.
        if (
          selectedPackage &&
          !isExpiredOrExhausted &&
          !effectiveLowTraffic &&
          assessment.nearExpiry &&
          assessment.secondsToExpiry !== null
        ) {
          const pkgDurationSec =
            typeof (selectedPackage as { durationHours?: number }).durationHours === 'number' &&
            (selectedPackage as { durationHours?: number }).durationHours! > 0
              ? (selectedPackage as { durationHours?: number }).durationHours! * 3_600
              : Math.max(1, selectedPackage.durationDays) * 86_400;
          const effectiveNearExpirySec = Math.min(
            expiryWarningDays * 86_400,
            Math.floor(pkgDurationSec * 0.5)
          );
          if (assessment.secondsToExpiry > effectiveNearExpirySec) {
            await deliveryStore.deactivate(config, 'auto_renew_low_balance', now);
            await deliveryStore.deactivate(config, 'auto_renew_package_missing', now);
            summary.skipped += 1;
            continue;
          }
        }

        const balance =
          typeof walletService.getAvailableBalance === 'function'
            ? await walletService.getAvailableBalance(config.telegramId)
            : await walletService.getBalance(config.telegramId);
        const purchasingPower = Math.max(0, balance + userPolicy.creditLimit);
        if (purchasingPower < effectivePrice) {
          const reserved = await deliveryStore.reserve(config, 'auto_renew_low_balance', now);
          if (reserved) {
            try {
              const locale = config.locale ?? translationService.resolveLocale();
              const sent = await withUiMessageRole('notification', () =>
                telegramApi.sendMessage(
                  config.telegramId,
                  buildUserScreen({
                    emoji: '💳',
                    title: tForLocale(translationService, locale, 'auto_renew_low_balance_title'),
                    subtitle: tForLocale(
                      translationService,
                      locale,
                      'auto_renew_low_balance_subtitle'
                    ),
                    primary: {
                      label: tForLocale(translationService, locale, 'auto_renew_required_label'),
                      value: formatAutoRenewalCurrency(effectivePrice, translationService, locale),
                      emphasizeValue: true,
                    },
                    sections: [
                      {
                        fields: [
                          {
                            label: tForLocale(
                              translationService,
                              locale,
                              'auto_renew_service_label'
                            ),
                            value: formatTelegramConfigRef(config.configUsername, config.userLabel),
                          },
                          {
                            label: tForLocale(
                              translationService,
                              locale,
                              'auto_renew_balance_label'
                            ),
                            value: formatAutoRenewalCurrency(
                              userPolicy.creditLimit > 0 ? purchasingPower : balance,
                              translationService,
                              locale
                            ),
                          },
                        ],
                      },
                    ],
                  }),
                  {
                    parse_mode: 'Markdown',
                    reply_markup: new InlineKeyboard().text(
                      tForLocale(translationService, locale, 'menu_top_up'),
                      'nav:wallet'
                    ),
                  }
                )
              );
              registerDurablePushMessage(config.telegramId, sent?.message_id);
            } catch (err) {
              if (!isPermanentTelegramDeliveryError(err)) {
                await deliveryStore.release(config, ['auto_renew_low_balance'], now);
              }
              logger.warn(
                { err, configUsername: config.configUsername },
                'Auto-renewal low-balance notice delivery failed'
              );
            }
          }
          summary.skipped += 1;
          continue;
        }

        const pkgDurationSec =
          typeof (selectedPackage as { durationHours?: number }).durationHours === 'number' &&
          (selectedPackage as { durationHours?: number }).durationHours! > 0
            ? (selectedPackage as { durationHours?: number }).durationHours! * 3_600
            : Math.max(1, selectedPackage.durationDays) * 86_400;
        const effectiveCooldownMs = Math.min(
          AUTO_RENEWAL_RECENT_COOLDOWN_MS,
          Math.max(5 * 60 * 1000, Math.floor(pkgDurationSec * 400))
        );

        if (candidateStore.verifyStillEligible) {
          const stillEligible = await candidateStore.verifyStillEligible(config, {
            now,
            requireRecentRenewalCooldown: true,
            packageDurationSeconds: pkgDurationSec,
          });
          if (!stillEligible) {
            summary.skipped += 1;
            continue;
          }
        }

        await deliveryStore.deactivate(config, 'auto_renew_low_balance', now);
        await deliveryStore.deactivate(config, 'auto_renew_package_missing', now);
        let sagaResult: Awaited<ReturnType<WalletService['executePurchaseSaga']>>;
        try {
          sagaResult = await walletService.executePurchaseSaga({
            telegramId: config.telegramId,
            amount: effectivePrice,
            type: 'renew_config',
            configUsername: config.configUsername,
            gbAmount: selectedPackage.gbAmount,
            durationDays: selectedPackage.durationDays,
            ...(selectedPackage.durationHours !== undefined
              ? { durationHours: selectedPackage.durationHours }
              : {}),
            panelId: config.panelId,
            serviceId: config.serviceId,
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
              requireExpiredOrExhausted:
                isExpiredOrExhausted && !effectiveLowTraffic && !assessment.nearExpiry,
            },
          });
        } catch (err) {
          if (err instanceof AutoRenewalAlreadySatisfiedError) {
            logger.info(
              { configUsername: config.configUsername },
              'Auto-renewal skipped: renewal already satisfied concurrently'
            );
          } else if (
            err instanceof PurchaseOutcomePendingError ||
            err instanceof PurchaseInProgressError
          ) {
            logger.info(
              { errorName: err.name, configUsername: config.configUsername },
              'Auto-renewal deferred to purchase reconciliation'
            );
          } else if (err instanceof InventoryUnavailableError) {
            logger.info(
              {
                reason: err.reason,
                packageId: selectedPackage.id,
                configUsername: config.configUsername,
              },
              'Auto-renewal skipped because package inventory is unavailable'
            );
          } else {
            logger.warn({ err, configUsername: config.configUsername }, 'Auto-renewal saga failed');
          }
          summary.skipped += 1;
          continue;
        }

        summary.renewed += 1;
        void policyDeps?.reportGroupService
          ?.notifyRenewalOrAddon({
            telegramId: config.telegramId,
            configUsername: config.configUsername,
            kind: 'renew_config',
            packageName: selectedPackage.name,
            amount: effectivePrice,
            gbAmount: selectedPackage.gbAmount,
            durationDays: selectedPackage.durationDays,
            ...(selectedPackage.durationHours !== undefined
              ? { durationHours: selectedPackage.durationHours }
              : {}),
            source: 'auto_renewal',
          })
          .catch(() => {});
        try {
          const locale = config.locale ?? translationService.resolveLocale();
          const fallbackDurationMs =
            typeof selectedPackage.durationHours === 'number' && selectedPackage.durationHours > 0
              ? selectedPackage.durationHours * 3_600_000
              : Math.max(1, selectedPackage.durationDays) * 86_400_000;
          const expireAt =
            typeof sagaResult?.newExpire === 'number' &&
            Number.isFinite(sagaResult.newExpire) &&
            sagaResult.newExpire > 0
              ? new Date(sagaResult.newExpire * 1000)
              : new Date(now.getTime() + fallbackDurationMs);
          const isHourly =
            typeof selectedPackage.durationHours === 'number' &&
            selectedPackage.durationHours > 0 &&
            selectedPackage.durationHours < 24;
          const formattedExpiry = isHourly
            ? expireAt.toLocaleString(locale === 'fa' ? 'fa-IR' : 'en-US', {
                month: 'short',
                day: 'numeric',
                hour: '2-digit',
                minute: '2-digit',
                timeZone: APPLICATION_TIMEZONE,
              })
            : expireAt.toLocaleDateString(locale === 'fa' ? 'fa-IR' : 'en-US', {
                timeZone: APPLICATION_TIMEZONE,
              });
          const sent = await withUiMessageRole('notification', () =>
            telegramApi.sendMessage(
              config.telegramId,
              buildUserScreen({
                emoji: '✅',
                title: tForLocale(translationService, locale, 'auto_renew_success_title'),
                subtitle: tForLocale(translationService, locale, 'auto_renew_success_subtitle'),
                primary: {
                  label: tForLocale(translationService, locale, 'auto_renew_service_label'),
                  value: formatTelegramConfigRef(config.configUsername, config.userLabel),
                  inline: true,
                },
                sections: [
                  {
                    fields: [
                      {
                        label: tForLocale(translationService, locale, 'auto_renew_package_label'),
                        value: escapeTelegramMarkdown(
                          formatAutoRenewalPackageName(
                            translationService,
                            locale,
                            selectedPackage.id,
                            selectedPackage.name
                          )
                        ),
                      },
                      {
                        label: tForLocale(translationService, locale, 'auto_renew_quota_label'),
                        value: `${formatAutoRenewalNumber(selectedPackage.gbAmount, locale)} ${tForLocale(translationService, locale, 'traffic_unit_gb')}`,
                      },
                      {
                        label: tForLocale(translationService, locale, 'auto_renew_expiry_label'),
                        value: formattedExpiry,
                      },
                    ],
                  },
                ],
              }),
              {
                parse_mode: 'Markdown',
                reply_markup: new InlineKeyboard().text(
                  tForLocale(translationService, locale, 'subscription_view_detail'),
                  config.configId ? `config:view:${config.configId}` : 'subs:page:1'
                ),
              }
            )
          );
          registerDurablePushMessage(config.telegramId, sent?.message_id);
        } catch (err) {
          logger.warn(
            { err, configUsername: config.configUsername },
            'Auto-renewal confirmation delivery failed'
          );
        }
      } catch (err) {
        summary.skipped += 1;
        if (err instanceof RebeccaApiError && err.status === 404) {
          if (candidateStore.disableAutoRenew) {
            await candidateStore.disableAutoRenew(config).catch((disableErr) => {
              logger.warn(
                { err: disableErr, configUsername: config.configUsername },
                'Failed to disable auto-renew after panel 404'
              );
            });
          }
          logger.info(
            { panelId: config.panelId, configUsername: config.configUsername },
            'Auto-renewal disabled automatically: config no longer exists on panel (404)'
          );
          continue;
        }
        if (err instanceof RebeccaPanelNotConfiguredError) {
          downPanels.add(config.panelId);
          logger.debug(
            { panelId: config.panelId, configUsername: config.configUsername },
            'Auto-renewal config skipped: panel is disabled or not configured'
          );
          continue;
        }
        if (err instanceof RebeccaOriginDownError) {
          downPanels.add(config.panelId);
          logger.warn(
            { panelId: config.panelId, configUsername: config.configUsername },
            'Auto-renewal config skipped: its Rebecca panel origin is down'
          );
          continue;
        }
        logger.warn({ err, configUsername: config.configUsername }, 'Auto-renewal config skipped');
      }
    }

    if (!usePagination || configs.length < AUTO_RENEWAL_PAGE_SIZE) break;
    cursor = configs[configs.length - 1]!.configId ?? null;
    if (!cursor) break;
  }

  logger.info(summary, 'Auto-renewal sweep complete');
  return summary;
}

function normalizeLocale(locale: string): SupportedLocale | undefined {
  return locale === 'en' || locale === 'fa' ? locale : undefined;
}

function formatAutoRenewalNumber(value: number, locale: SupportedLocale): string {
  return value.toLocaleString(locale === 'fa' ? 'fa-IR' : 'en-US');
}

function formatAutoRenewalPackageName(
  translationService: TranslationService,
  locale: SupportedLocale,
  packageId: string,
  fallback: string
): string {
  if (fallback.includes('|')) {
    const parts = fallback.split('|').map((s) => s.trim());
    return locale === 'fa' ? parts[0] || fallback : parts[1] || parts[0] || fallback;
  }
  const translatedKey = `package_${packageId}_name`;
  const translated = tForLocale(translationService, locale, translatedKey);
  if (translated !== translatedKey) {
    return translated;
  }
  return locale === 'fa' ? fallback.replace(/\b(\d+)\s*GB\b/gi, '$1 گیگ') : fallback;
}

function formatAutoRenewalCurrency(
  value: number,
  translationService: TranslationService,
  locale: SupportedLocale
): string {
  return `${formatAutoRenewalNumber(value, locale)} ${tForLocale(
    translationService,
    locale,
    'currency_toman'
  )}`;
}
