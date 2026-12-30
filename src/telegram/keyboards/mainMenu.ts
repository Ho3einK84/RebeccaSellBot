/**
 * Main and sub-menus for the user-facing bot.
 * Context types are imported from ../types — no local re-definitions.
 */
import { InlineKeyboard } from 'grammy';
import { Menu } from '@grammyjs/menu';
import { formatWebAppLaunchUrl } from '../../infra/appBasePath.js';
import type { MenuContext, MyConversation } from '../types.js';
import { languageKeyboard } from './language.js';
import { renderHomeDashboard } from './homeDashboard.js';
import { getPendingPromoPricing } from '../promoSelection.js';
import {
  localizedDate,
  localizedNumber,
  localizedPackageName,
  observedContextLocale,
  resolveContextLocale,
  t,
} from '../locale.js';
import type { LiveUsdRateResult } from '../../infra/ExchangeRateClient.js';
import {
  applyPendingPromoPrice,
  formatRemainingDiscountDuration,
  resolveEffectiveCustomPerGbRate,
  resolvePackagePolicyPricing,
  type PackageOption,
} from '../../domain/services/PricingService.js';
import {
  resolveBestCatalogDiscount,
  safeListActiveDiscounts,
  type CatalogDiscountRow,
  type ResolvedCatalogDiscount,
} from '../../domain/services/CatalogDiscountService.js';
import {
  formatUserGroupDisplayLabel,
  safeGetEffectiveUserPolicy,
  type EffectiveUserGroupPolicy,
} from '../../domain/services/UserGroupService.js';
import { computePurchaseShortfall } from '../../domain/services/WalletSupport.js';
import { ContactVerificationService } from '../../domain/services/ContactVerificationService.js';
import { resolveSupportDestination } from '../../domain/services/SupportDestination.js';
import { startPhoneVerificationPrompt } from '../features/phoneVerification.js';
import { enforceForcedJoin } from '../middleware/forcedJoin.js';
import {
  backKeyboard,
  buildRichHtmlScreen,
  buildUserEmptyState,
  buildUserScreen,
  renderScreen,
} from '../ui.js';
import { convertLegacyMarkdownToHtml } from '../richHtml.js';
import { showUserSubscriptions } from '../features/subscriptions/routes.js';
import { renderLuckyWheelScreen } from '../features/luckyWheelRoutes.js';
import { hasActiveDeviceTutorials, renderTutorialsMenu } from '../features/tutorialRoutes.js';
import { renderAdminHomeScreen } from '../admin/adminHome.js';
import {
  customVolumeEnabled,
  isCustomServiceNameAllowed,
  onHoldDefaultEnabled,
  shopShowOutOfStock,
  walletTransferEnabled,
} from '../../domain/services/FeatureSettings.js';
import {
  InventoryUnavailableError,
  type PackageAvailabilitySnapshot,
} from '../../domain/services/InventoryService.js';
import { inventoryUnavailableMessageKey, purchaseFailureMessage } from '../purchaseFeedback.js';
import { trackFunnelEvent } from '../../domain/services/FunnelTelemetry.js';
import { escapeTelegramMarkdown, sanitizeTelegramInlineCode } from '../rendering.js';
import { formatConfigButtonTitle } from '../../domain/services/TelegramFormatting.js';
import {
  buildInsufficientBalanceKeyboard,
  buildUnifiedCheckoutScreen,
  buildUnifiedInsufficientBalanceScreen,
  formatCompactDiscountedPackageLabel,
} from '../checkoutRenderer.js';

// Re-export so conversations can import from one place
export type { MenuContext, MyConversation };

/**
 * Per-subscription actions only. Navigation belongs to the single completion
 * message emitted after all subscription cards have been sent.
 */
export { buildSubscriptionActionKeyboard } from '../features/subscriptions/routes.js';

export { renderHomeDashboard };

/**
 * Render wallet dashboard summary with available balance and pending topup receipt status.
 */
export async function renderWalletDashboard(ctx: MenuContext): Promise<string> {
  const telegramId = ctx.from?.id;
  if (!telegramId || !ctx.services) return t(ctx, 'balance', { balance: '0' });

  const [balance, availableBalance, pendingReceipt, groupPolicy] = await Promise.all([
    ctx.services.walletService.getBalance(telegramId),
    resolveAvailableWalletBalance(ctx, telegramId),
    ctx.services.walletService.getPendingReceiptForUser?.(telegramId) ?? Promise.resolve(null),
    safeGetEffectiveUserPolicy(ctx.services.userGroupService, telegramId),
  ]);

  const effectiveAvailable = availableBalance ?? balance;
  const currency = t(ctx, 'currency_toman');
  const groupLabel = formatUserGroupDisplayLabel(groupPolicy);
  const debtAmount = Math.max(0, -balance);
  const purchasingPower = Math.max(0, effectiveAvailable + groupPolicy.creditLimit);
  const showCreditInfo = groupPolicy.creditLimit > 0 || balance < 0;

  return buildUserScreen({
    emoji: '💳',
    title: t(ctx, 'wallet_dashboard_title'),
    subtitle: t(ctx, 'wallet_dashboard_subtitle'),
    primary: {
      label: t(ctx, 'wallet_available_balance'),
      value: `${localizedNumber(balance, ctx)} ${currency}`,
      emphasizeValue: true,
    },
    sections: [
      {
        title: t(ctx, 'wallet_user_info_section'),
        fields: [
          {
            label: t(ctx, 'wallet_user_id_label'),
            value: `\`${telegramId}\``,
          },
          ...(groupLabel
            ? [
                {
                  emoji: '🏷️',
                  label: t(ctx, 'user_group_badge_label'),
                  value: escapeTelegramMarkdown(groupLabel),
                },
              ]
            : []),
          ...(debtAmount > 0
            ? [
                {
                  emoji: '🔻',
                  label: t(ctx, 'wallet_debt_label'),
                  value: `${localizedNumber(debtAmount, ctx)} ${currency}`,
                },
              ]
            : []),
          ...(showCreditInfo
            ? [
                {
                  emoji: '💎',
                  label: t(ctx, 'wallet_credit_limit_label'),
                  value: `${localizedNumber(groupPolicy.creditLimit, ctx)} ${currency}`,
                },
                {
                  emoji: '🛒',
                  label: t(ctx, 'wallet_purchasing_power_label'),
                  value: `${localizedNumber(purchasingPower, ctx)} ${currency}`,
                },
              ]
            : []),
        ],
      },
      ...(pendingReceipt
        ? [
            {
              emoji: '⏳',
              title: t(ctx, 'wallet_pending_section'),
              fields: [
                {
                  label: t(ctx, 'wallet_pending_amount'),
                  value: `${localizedNumber(pendingReceipt.amount, ctx)} ${currency}`,
                },
                {
                  label: t(ctx, 'wallet_pending_submitted'),
                  value: localizedDate(pendingReceipt.createdAt, ctx),
                },
                {
                  label: t(ctx, 'wallet_pending_status'),
                  value: t(ctx, 'wallet_pending_status_detail'),
                },
              ],
            },
          ]
        : []),
    ],
    footer: pendingReceipt ? undefined : t(ctx, 'wallet_dashboard_empty_hint'),
  });
}

function formatShopPromoBadge(
  ctx: MenuContext,
  pendingPromo: NonNullable<MenuContext['session']['pendingPromo']>
): string {
  const safeCode = `\`${sanitizeTelegramInlineCode(pendingPromo.code)}\``;
  if (pendingPromo.type === 'discount_percent' && pendingPromo.value > 0) {
    return `${safeCode} ${t(ctx, 'shop_promo_discount_suffix', {
      percent: localizedNumber(pendingPromo.value, ctx),
    })}`;
  }
  if (pendingPromo.type === 'discount_fixed' && pendingPromo.value > 0) {
    return `${safeCode} ${t(ctx, 'shop_promo_fixed_suffix', {
      amount: localizedNumber(pendingPromo.value, ctx),
    })}`;
  }
  if (pendingPromo.type === 'gift_gb' && pendingPromo.value > 0) {
    return `${safeCode} ${t(ctx, 'shop_promo_gift_gb_suffix', {
      gb: localizedNumber(pendingPromo.value, ctx),
    })}`;
  }
  return safeCode;
}

function findFeaturedShopDiscount(
  packages: readonly PackageOption[],
  activeDiscounts: readonly CatalogDiscountRow[]
): ResolvedCatalogDiscount | undefined {
  if (activeDiscounts.length === 0) return undefined;
  let featured: ResolvedCatalogDiscount | undefined;
  for (const pkg of packages) {
    const resolved = resolveBestCatalogDiscount(activeDiscounts, {
      packageId: pkg.id,
      categoryId: pkg.categoryId ?? null,
      originalPrice: pkg.price,
    });
    if (resolved.discountAmount <= 0) continue;
    if (!featured || resolved.discountAmount > featured.discountAmount) {
      featured = resolved;
    }
  }
  if (!featured) {
    const fallbackAll = activeDiscounts.find((d) => d.scope === 'all');
    if (fallbackAll) {
      featured = {
        originalPrice: 0,
        effectivePrice: 0,
        discountAmount: fallbackAll.value,
        activeDiscountId: fallbackAll.id,
        activeDiscountTitle: fallbackAll.title,
        discountExpiresAt: fallbackAll.expiresAt ? new Date(fallbackAll.expiresAt) : null,
      };
    }
  }
  return featured;
}

function buildShopDiscountBannerField(
  ctx: MenuContext,
  featured: ResolvedCatalogDiscount | undefined
): Array<{ emoji?: string; label?: string; value: string }> {
  if (!featured?.activeDiscountTitle) return [];
  const locale = resolveContextLocale(ctx);
  const remaining = formatRemainingDiscountDuration(featured.discountExpiresAt, locale);
  return [
    {
      value: t(ctx, 'shop_discount_banner', {
        name: escapeTelegramMarkdown(featured.activeDiscountTitle),
        remaining,
      }),
    },
  ];
}

async function resolveAvailableWalletBalance(
  ctx: MenuContext,
  telegramId: number
): Promise<number | undefined> {
  const ws = ctx.services?.walletService;
  if (!ws) return undefined;
  try {
    if (typeof ws.getAvailableBalance === 'function') {
      return await ws.getAvailableBalance(telegramId);
    }
    if (typeof ws.getBalance === 'function') {
      return await ws.getBalance(telegramId);
    }
  } catch {
    return undefined;
  }
  return undefined;
}

function resolveEffectiveCustomPricePerGb(
  ctx: MenuContext,
  userPolicy?: EffectiveUserGroupPolicy | null
): number | undefined {
  const basePerGb = ctx.services?.translationService?.getSettingNum('price_per_gb', 5000);
  if (basePerGb === undefined) return undefined;
  return resolveEffectiveCustomPerGbRate(basePerGb, userPolicy);
}

/**
 * Render shop header text with live catalog summary, active category, wallet balance, and promo code if set.
 */
export async function renderShopMenuText(ctx: MenuContext): Promise<string> {
  const telegramId = ctx.from?.id;
  const userPolicy = await safeGetEffectiveUserPolicy(ctx.services?.userGroupService, telegramId);
  const pendingPromo = userPolicy.allowPromoCodes ? ctx.session.pendingPromo : undefined;
  const availableBalance = telegramId
    ? await resolveAvailableWalletBalance(ctx, telegramId)
    : undefined;
  const packages = ctx.services?.pricingService?.getPackages?.() ?? [];
  const categories = (await ctx.services?.packageCategoryService?.listCategories?.(false)) ?? [];
  const activeDiscounts =
    ctx.services && userPolicy.allowCatalogDiscounts
      ? await safeListActiveDiscounts(ctx.services.catalogDiscountService)
      : [];
  const isCustomEnabled = ctx.services?.translationService
    ? customVolumeEnabled(ctx.services.translationService)
    : false;
  const customPricePerGb = resolveEffectiveCustomPricePerGb(ctx, userPolicy);
  const currency = t(ctx, 'currency_toman');
  const groupLabel = formatUserGroupDisplayLabel(userPolicy);
  const groupFields = [
    ...(groupLabel
      ? [
          {
            emoji: '🏷️',
            label: t(ctx, 'user_group_badge_label'),
            value:
              userPolicy.discountPercent > 0
                ? `${escapeTelegramMarkdown(groupLabel)} (-${localizedNumber(userPolicy.discountPercent, ctx)}${resolveContextLocale(ctx) === 'fa' ? '٪' : '%'})`
                : escapeTelegramMarkdown(groupLabel),
          },
        ]
      : []),
  ];
  const walletField =
    availableBalance !== undefined
      ? [
          {
            emoji: '💳',
            label: t(ctx, 'shop_wallet_balance_label'),
            value: `${localizedNumber(availableBalance, ctx)} ${currency}`,
          },
          ...(userPolicy.creditLimit > 0
            ? [
                {
                  emoji: '🛒',
                  label: t(ctx, 'wallet_purchasing_power_label'),
                  value: `${localizedNumber(Math.max(0, availableBalance + userPolicy.creditLimit), ctx)} ${currency}`,
                },
              ]
            : []),
        ]
      : [];

  if (ctx.session.activeShopCategory && ctx.services) {
    const category = await ctx.services.packageCategoryService?.getCategoryById(
      ctx.session.activeShopCategory
    );
    if (category) {
      const catPackages =
        ctx.services.pricingService?.getPackages?.(
          undefined,
          undefined,
          false,
          ctx.session.activeShopCategory
        ) ?? [];
      const featuredCategoryDiscount = findFeaturedShopDiscount(catPackages, activeDiscounts);
      return buildUserScreen({
        emoji: category.icon || '📦',
        title: escapeTelegramMarkdown(category.name),
        subtitle: escapeTelegramMarkdown(category.description || t(ctx, 'shop_category_subtitle')),
        ...(pendingPromo
          ? {
              primary: {
                emoji: '🎟️',
                label: t(ctx, 'shop_promo_section'),
                value: formatShopPromoBadge(ctx, pendingPromo),
              },
            }
          : {}),
        sections: [
          {
            bullet: '',
            fields: [
              ...groupFields,
              ...walletField,
              ...buildShopDiscountBannerField(ctx, featuredCategoryDiscount),
              {
                label: t(ctx, 'shop_available_plans_label'),
                value:
                  catPackages.length > 0
                    ? t(ctx, 'shop_available_plans_plain', {
                        packages: localizedNumber(catPackages.length, ctx),
                      })
                    : t(ctx, 'shop_category_empty'),
              },
            ],
          },
        ],
        footer: t(ctx, 'shop_hint'),
      });
    }
  }

  if (packages.length === 0 && !isCustomEnabled) {
    return buildUserEmptyState('🛍️', t(ctx, 'shop_title'), t(ctx, 'shop_empty_message'));
  }

  const featuredDiscount = findFeaturedShopDiscount(packages, activeDiscounts);
  const nonEmptyCategoryCount = categories.filter((cat) =>
    packages.some((pkg) => pkg.categoryId === cat.id)
  ).length;

  const catalogFields = [
    ...groupFields,
    ...walletField,
    ...buildShopDiscountBannerField(ctx, featuredDiscount),
    ...(packages.length > 0
      ? [
          {
            label: t(ctx, 'shop_available_plans_label'),
            value:
              nonEmptyCategoryCount > 0
                ? t(ctx, 'shop_available_plans_value', {
                    packages: localizedNumber(packages.length, ctx),
                    categories: localizedNumber(nonEmptyCategoryCount, ctx),
                  })
                : t(ctx, 'shop_available_plans_plain', {
                    packages: localizedNumber(packages.length, ctx),
                  }),
          },
        ]
      : []),
    ...(isCustomEnabled && customPricePerGb !== undefined
      ? [
          {
            label: t(ctx, 'shop_custom_volume_label'),
            value: t(ctx, 'shop_custom_volume_value', {
              price: localizedNumber(customPricePerGb, ctx),
            }),
          },
        ]
      : []),
  ];

  return buildUserScreen({
    emoji: '🛍️',
    title: t(ctx, 'shop_title'),
    subtitle: t(ctx, 'shop_subtitle'),
    ...(pendingPromo
      ? {
          primary: {
            emoji: '🎟️',
            label: t(ctx, 'shop_promo_section'),
            value: formatShopPromoBadge(ctx, pendingPromo),
          },
        }
      : {}),
    sections: [
      {
        title: t(ctx, 'shop_catalog_section'),
        fields: catalogFields,
      },
    ],
    footer: t(ctx, 'shop_hint'),
  });
}

function buildInsufficientBalanceScreen(
  ctx: MenuContext,
  packagePrice: number,
  balance: number,
  options?: { creditLimit?: number; includePromoHint?: boolean }
): string {
  return buildUnifiedInsufficientBalanceScreen(ctx, {
    packagePrice,
    balance,
    creditLimit: options?.creditLimit,
    includePromoHint: options?.includePromoHint ?? true,
  });
}

export function buildPurchaseCheckoutScreen(
  ctx: MenuContext,
  pkg: {
    name: string;
    gbAmount: number;
    durationDays: number;
    durationHours?: number;
    checkoutNote?: string;
    price: number;
    id: string;
    startOnFirstUse?: boolean;
  },
  amount: number,
  promoCode?: string,
  walletBalance?: number,
  catalogDiscount?: ResolvedCatalogDiscount,
  options?: {
    bonusGb?: number;
    requestedUsername?: string;
    creditLimit?: number;
    groupLabel?: string | null;
    groupDiscountPercent?: number;
    groupDiscountAmount?: number;
    firstPurchaseApplied?: boolean;
    originalPriceOverride?: number;
  }
): string {
  const defaultOnHold =
    typeof ctx.services?.translationService?.getSetting === 'function'
      ? onHoldDefaultEnabled(ctx.services.translationService)
      : false;
  const originalPrice = options?.originalPriceOverride ?? pkg.price;
  const effectivePrice = catalogDiscount?.effectivePrice ?? originalPrice;
  return buildUnifiedCheckoutScreen(ctx, {
    mode: 'purchase',
    packageName: localizedPackageName(ctx, pkg.id, pkg.name),
    gbAmount: pkg.gbAmount,
    durationDays: pkg.durationDays,
    durationHours: pkg.durationHours,
    checkoutNote: pkg.checkoutNote,
    firstPurchaseApplied: options?.firstPurchaseApplied,
    originalPrice,
    effectivePrice,
    finalAmount: amount,
    walletAvailableBalance: walletBalance,
    creditLimit: options?.creditLimit,
    groupLabel: options?.groupLabel,
    groupDiscountPercent: options?.groupDiscountPercent,
    groupDiscountAmount: options?.groupDiscountAmount,
    requestedUsername: options?.requestedUsername,
    startOnFirstUse: pkg.startOnFirstUse ?? defaultOnHold,
    catalogDiscount,
    ...(promoCode
      ? {
          promo: {
            code: promoCode,
            discountAmount: Math.max(0, effectivePrice - amount),
            bonusGb: options?.bonusGb ?? 0,
          },
        }
      : {}),
  });
}

export function resolveSupportInfo(ctx: MenuContext): {
  url?: string;
  rawValue: string;
  isConfigured: boolean;
} {
  const resolved = resolveSupportDestination({
    rawDestination: ctx.services?.translationService.getSetting('support_destination'),
    supportUrl: ctx.services?.supportUrl,
    fallbackAdminId: ctx.services?.adminService?.adminIds?.[0] ?? ctx.services?.adminIds?.[0],
  });
  return {
    ...(resolved.url ? { url: resolved.url } : {}),
    rawValue: resolved.label,
    isConfigured: resolved.isConfigured,
  };
}

// ── Main Menu ────────────────────────────────────────────────────────────────

export const mainMenu = new Menu<MenuContext>('main-menu', {
  onMenuOutdated: async (ctx) => {
    await ctx.answerCallbackQuery({ text: t(ctx, 'button_refreshed') }).catch(() => {});
    await renderScreen(ctx, await renderHomeDashboard(ctx), {
      parse_mode: 'Markdown',
      reply_markup: mainMenu,
    });
  },
})
  .dynamic(async (ctx, range) => {
    if (ctx.services?.webAppUrl) {
      range
        .webApp((c) => t(c, 'menu_webapp_launch'), formatWebAppLaunchUrl(ctx.services.webAppUrl))
        .row();
    }
    const telegramId = ctx.from?.id;
    if (telegramId && typeof ctx.services?.configService?.listConfigsForOwner === 'function') {
      try {
        const configs = await ctx.services.configService.listConfigsForOwner(telegramId);
        const now = Math.floor(Date.now() / 1000);
        const urgent = configs
          .filter(
            (cfg) =>
              cfg.panelStatus === 'expired' ||
              cfg.panelStatus === 'limited' ||
              (cfg.panelStatus === 'active' &&
                cfg.panelExpire != null &&
                cfg.panelExpire - now <= 3 * 86_400)
          )
          .sort((a, b) => (a.panelExpire ?? 0) - (b.panelExpire ?? 0))[0];
        if (urgent) {
          range
            .text(
              (c) =>
                t(c, 'home_quick_renew_button', {
                  username: formatConfigButtonTitle(urgent.configUsername, urgent.userLabel, 24),
                }),
              async (c) => {
                const { renderRenewalSelection } =
                  await import('../features/subscriptions/routes.js');
                await renderRenewalSelection(c, urgent);
              }
            )
            .row();
        }
      } catch {
        // Quick-renew shortcut is optional; never block main menu rendering.
      }
    }
  })
  .text(
    (ctx) => t(ctx, 'menu_buy_subscription'),
    async (ctx) => {
      trackFunnelEvent('shop_enter');
      await renderScreen(ctx, await renderShopMenuText(ctx), {
        parse_mode: 'Markdown',
        reply_markup: shopMenu,
      });
    }
  )
  .text(
    (ctx) => t(ctx, 'menu_my_subscriptions'),
    async (ctx) => {
      await showUserSubscriptions(ctx);
    }
  )
  .row()
  .text(
    (ctx) => t(ctx, 'menu_wallet'),
    async (ctx) => {
      await renderScreen(ctx, await renderWalletDashboard(ctx), {
        parse_mode: 'Markdown',
        reply_markup: walletMenu,
      });
    }
  )
  .text(
    (ctx) => t(ctx, 'menu_free_trial'),
    async (ctx) => {
      const trialGb = ctx.services?.translationService.getSettingNum('trial_gb', 1) ?? 1;
      const trialDays = ctx.services?.translationService.getSettingNum('trial_days', 3) ?? 3;

      const previewKeyboard = new InlineKeyboard()
        .text(t(ctx, 'trial_start_button'), 'trial:claim')
        .row()
        .text(t(ctx, 'menu_back_main'), 'nav:main');

      const previewText = buildUserScreen({
        emoji: '🎁',
        title: t(ctx, 'trial_preview_heading'),
        subtitle: t(ctx, 'trial_preview_subtitle'),
        sections: [
          {
            bullet: '',
            fields: [
              {
                label: t(ctx, 'trial_traffic_label'),
                value: `${localizedNumber(trialGb, ctx)} ${t(ctx, 'traffic_unit_gb')}`,
              },
              {
                label: t(ctx, 'trial_duration_label'),
                value: `${localizedNumber(trialDays, ctx)} ${t(ctx, 'days_unit')}`,
              },
            ],
          },
        ],
        footer: t(ctx, 'trial_terms'),
      });

      await renderScreen(ctx, previewText, {
        parse_mode: 'Markdown',
        reply_markup: previewKeyboard,
      });
    }
  )
  .row()
  .text(
    (ctx) => t(ctx, 'menu_referral'),
    async (ctx) => {
      const telegramId = ctx.from?.id;
      if (!telegramId || !ctx.services) return;
      const [u, stats, userPolicy] = await Promise.all([
        ctx.services.walletService.getOrCreateUser(
          telegramId,
          ctx.from?.username ?? null,
          ctx.from?.first_name ?? null,
          ctx.from?.last_name ?? null,
          undefined,
          observedContextLocale(ctx)
        ),
        ctx.services.referralService.getReferralStats(telegramId),
        safeGetEffectiveUserPolicy(ctx.services.userGroupService, telegramId),
      ]);
      const botUsername = ctx.services?.botUsername ?? ctx.me?.username ?? 'RebeccaSellBot';
      const refLink = `https://t.me/${botUsername}?start=${u.referralCode}`;
      const bonus = ctx.services.translationService.getSettingNum('referral_bonus_toman', 10_000);
      const cashbackPercent = userPolicy.allowCashback
        ? ctx.services.translationService.getSettingNum('cashback_percent', 0)
        : 0;
      const shareUrl = `https://t.me/share/url?url=${encodeURIComponent(refLink)}`;
      const refKeyboard = new InlineKeyboard()
        .url(t(ctx, 'referral_share_button'), shareUrl)
        .row()
        .text(t(ctx, 'menu_back_main'), 'nav:main');

      await renderScreen(
        ctx,
        buildUserScreen({
          emoji: '🎁',
          title: t(ctx, 'referral_title'),
          subtitle: t(ctx, 'referral_subtitle'),
          primary: {
            emoji: '🔗',
            label: t(ctx, 'referral_link_label'),
            value: `\`${sanitizeTelegramInlineCode(refLink)}\``,
          },
          sections: [
            {
              title: t(ctx, 'referral_terms_section'),
              fields: [
                {
                  label: t(ctx, 'referral_reward_label'),
                  value: `${localizedNumber(bonus, ctx)} ${t(ctx, 'currency_toman')}`,
                },
                ...(cashbackPercent > 0
                  ? [
                      {
                        label: t(ctx, 'referral_cashback_label'),
                        value: `${localizedNumber(cashbackPercent, ctx)}${resolveContextLocale(ctx) === 'fa' ? '٪' : '%'}`,
                      },
                    ]
                  : []),
              ],
            },
            {
              title: t(ctx, 'referral_stats_section'),
              fields: [
                {
                  label: t(ctx, 'referral_total_invited_label'),
                  value: `${localizedNumber(stats.totalInvited, ctx)} ${t(ctx, 'user_unit')}`,
                },
                {
                  label: t(ctx, 'referral_active_buyers_label'),
                  value: `${localizedNumber(stats.activeBuyers, ctx)} ${t(ctx, 'user_unit')}`,
                },
                {
                  label: t(ctx, 'referral_total_earned_label'),
                  value: `${localizedNumber(stats.totalReferralBonus, ctx)} ${t(ctx, 'currency_toman')}`,
                },
              ],
            },
          ],
          footer: t(ctx, 'referral_hint'),
        }),
        { parse_mode: 'Markdown', reply_markup: refKeyboard }
      );
    }
  )
  .dynamic(async (ctx, range) => {
    const wheelEnabled =
      ctx.services?.translationService.getSettingBool('lucky_wheel_enabled', true) ?? true;
    const isAdmin = Boolean(ctx.from?.id && ctx.services?.isAdmin(ctx.from.id));
    const userPolicy =
      wheelEnabled && !isAdmin
        ? await safeGetEffectiveUserPolicy(ctx.services?.userGroupService, ctx.from?.id)
        : null;
    const allowedForUser = userPolicy ? userPolicy.allowLuckyWheel : true;
    if ((wheelEnabled && allowedForUser) || isAdmin) {
      range.text(
        (c) => t(c, 'menu_lucky_wheel'),
        async (c) => {
          await renderLuckyWheelScreen(c);
        }
      );
    }
  })
  .row()
  .dynamic((ctx, range) => {
    if (hasActiveDeviceTutorials(ctx)) {
      range.text(
        (c) => t(c, 'menu_tutorials'),
        async (c) => {
          await renderTutorialsMenu(c);
        }
      );
    }
  })
  .row()
  .dynamic((ctx, range) => {
    const languageSelectionEnabled =
      ctx.services?.translationService.getSettingBool('language_selection_enabled', true) ?? true;
    const supportEnabled =
      ctx.services?.translationService.getSettingBool('support_enabled', true) ?? true;
    if (languageSelectionEnabled || (ctx.from?.id && ctx.services?.isAdmin(ctx.from.id))) {
      range.text(
        (c) => t(c, 'menu_language'),
        async (c) => {
          await renderScreen(
            c,
            buildUserScreen({
              emoji: '🌐',
              title: t(c, 'language_selection_title'),
              subtitle: t(c, 'language_selection_subtitle'),
            }),
            { parse_mode: 'Markdown', reply_markup: languageKeyboard(c, 'main') }
          );
        }
      );
    }
    if (supportEnabled) {
      range.text(
        (c) => t(c, 'menu_support'),
        async (c) => {
          if (!c.services) return;
          const supportInfo = resolveSupportInfo(c);
          const keyboard = new InlineKeyboard();
          if (supportInfo.isConfigured && supportInfo.url) {
            keyboard.url(t(c, 'support_contact_button'), supportInfo.url).row();
          }
          keyboard.text(t(c, 'menu_back_main'), 'nav:main');
          const isFa = resolveContextLocale(c) === 'fa';
          const supportBodyHtml = `${supportInfo.isConfigured ? '📩' : '⚠️'} ${convertLegacyMarkdownToHtml(
            supportInfo.isConfigured ? t(c, 'support_message') : t(c, 'support_not_configured')
          )}`;
          await renderScreen(
            c,
            buildRichHtmlScreen({
              emoji: '💬',
              title: t(c, 'support_title'),
              subtitle: t(c, 'support_subtitle'),
              direction: isFa ? 'rtl' : 'ltr',
              sections: [
                {
                  boxed: true,
                  bodyHtml: supportBodyHtml,
                },
              ],
            }),
            { parse_mode: 'HTML', reply_markup: keyboard }
          );
        }
      );
    }
  })
  .row()
  .dynamic((ctx, range) => {
    if (ctx.from?.id && ctx.services?.isAdmin(ctx.from.id)) {
      range.text(
        (c) => t(c, 'admin_menu_management'),
        async (c) => {
          if (!c.from?.id || !c.services?.isAdmin(c.from.id)) {
            await c.answerCallbackQuery({ text: t(c, 'access_denied'), show_alert: true });
            return;
          }
          await renderAdminHomeScreen(c);
        }
      );
    }
  });

export function getEffectivePackagePrice(
  pkg: { price: number; gbAmount: number },
  pendingPromo?: {
    type: string;
    value: number;
    minPurchaseAmount?: number;
    maxDiscountAmount?: number | null;
  }
): number {
  return applyPendingPromoPrice(pkg.price, pendingPromo);
}

// ── Shop Menu ────────────────────────────────────────────────────────────────

async function enforcePurchasePhoneGate(
  ctx: MenuContext,
  returnAction: 'shop' | 'custom_amount'
): Promise<boolean> {
  const telegramId = ctx.from?.id;
  if (!telegramId || !ctx.services) return false;
  const phoneService =
    ctx.services.contactVerificationService ??
    new ContactVerificationService({
      translationService: ctx.services.translationService,
    });
  if (!(await phoneService.shouldRequirePhoneForPurchase(telegramId))) {
    return false;
  }

  await startPhoneVerificationPrompt(ctx, returnAction);
  return true;
}

function renderPackageButtons(
  range: Parameters<Parameters<typeof shopMenu.dynamic>[0]>[1],
  packages: readonly PackageOption[],
  activeDiscounts: readonly CatalogDiscountRow[] = [],
  userPolicy?: EffectiveUserGroupPolicy | null,
  availabilityMap?: Map<string, PackageAvailabilitySnapshot>,
  pricingContext?: {
    isFirstPurchase?: boolean;
    liveUsdRate?: LiveUsdRateResult | null;
    roundingStep?: 100 | 1000 | 10000;
    maxRateAgeMs?: number;
  }
) {
  for (const pkg of packages) {
    const avail = availabilityMap?.get(pkg.id);
    const isPopular =
      pkg.id.includes('popular') || pkg.id.includes('best') || pkg.id.includes('pro');
    const priced = resolvePackagePolicyPricing(pkg, activeDiscounts, userPolicy, new Date(), {
      isFirstPurchase: pricingContext?.isFirstPurchase,
      isRenewal: false,
      liveUsdRate: pricingContext?.liveUsdRate,
      roundingStep: pricingContext?.roundingStep,
      maxRateAgeMs: pricingContext?.maxRateAgeMs,
    });
    const currencyUnavailable = priced.currencyUnavailable;
    const tag = currencyUnavailable || (avail && !avail.available) ? '' : isPopular ? '⭐ ' : '';

    range
      .text(
        (c) => {
          if (currencyUnavailable) {
            return `⚠️ ${localizedPackageName(c, pkg.id, pkg.name)}`;
          }
          const basePrice = priced.effectivePrice;
          const effectivePrice = getEffectivePackagePrice(
            { price: basePrice, gbAmount: pkg.gbAmount },
            userPolicy?.allowPromoCodes === false ? undefined : c.session.pendingPromo
          );
          const baseLabel = formatCompactDiscountedPackageLabel(c, pkg, {
            effectivePrice,
            tag,
            catalogDiscount: priced.catalogDiscount,
          });
          if (avail && !avail.available) {
            return `${t(c, 'shop_badge_out_of_stock')} · ${baseLabel}`;
          }
          if (avail && avail.lowStock && avail.effectiveRemaining !== null) {
            return `${baseLabel} · ${t(c, 'shop_badge_low_stock', {
              count: localizedNumber(avail.effectiveRemaining, c),
            })}`;
          }
          return baseLabel;
        },
        async (c) => {
          const telegramId = c.from?.id;
          const chatId = c.chat?.id;
          if (!telegramId || !chatId || !c.services) return;

          if (avail && !avail.available && avail.unavailableReason) {
            await c.answerCallbackQuery({
              text: t(c, inventoryUnavailableMessageKey(avail.unavailableReason)),
              show_alert: true,
            });
            return;
          }

          if (await enforceForcedJoin(c, 'purchase', { kind: 'shop' })) {
            return;
          }

          if (await enforcePurchasePhoneGate(c, 'shop')) {
            return;
          }

          const [livePolicy, hasPaidPurchase, liveRate] = await Promise.all([
            safeGetEffectiveUserPolicy(c.services.userGroupService, telegramId),
            pkg.firstPurchasePrice !== undefined &&
            typeof c.services.walletService.hasCompletedPaidPurchase === 'function'
              ? c.services.walletService.hasCompletedPaidPurchase(telegramId).catch(() => true)
              : Promise.resolve(true),
            pkg.priceCurrency === 'USDT' &&
            typeof c.services.pricingService.getLiveUsdRate === 'function'
              ? c.services.pricingService.getLiveUsdRate().catch(() => null)
              : Promise.resolve(null),
          ]);
          const latestDiscounts = livePolicy.allowCatalogDiscounts
            ? await safeListActiveDiscounts(c.services.catalogDiscountService)
            : [];
          const livePriced =
            typeof c.services.pricingService.resolvePackagePrice === 'function'
              ? c.services.pricingService.resolvePackagePrice(
                  pkg,
                  latestDiscounts,
                  new Date(),
                  livePolicy,
                  {
                    isFirstPurchase: !hasPaidPurchase,
                    isRenewal: false,
                    liveUsdRate: liveRate,
                  }
                )
              : resolvePackagePolicyPricing(pkg, latestDiscounts, livePolicy, new Date(), {
                  isFirstPurchase: !hasPaidPurchase,
                  isRenewal: false,
                  liveUsdRate: liveRate,
                });
          if (livePriced.currencyUnavailable) {
            await c.answerCallbackQuery({
              text: t(c, 'currency_rate_unavailable'),
              show_alert: true,
            });
            return;
          }
          const resolvedCatalogDiscount =
            'catalogDiscount' in livePriced
              ? livePriced.catalogDiscount
              : {
                  originalPrice:
                    livePriced.effectivePrice + (livePriced.catalogDiscountAmount ?? 0),
                  effectivePrice: livePriced.effectivePrice,
                  discountAmount: livePriced.catalogDiscountAmount ?? 0,
                  activeDiscountId: livePriced.activeDiscountId,
                  activeDiscountTitle: livePriced.activeDiscountTitle,
                  discountExpiresAt: livePriced.discountExpiresAt,
                };
          const effectivePkg: PackageOption =
            livePriced.effectivePrice !== pkg.price
              ? { ...pkg, price: livePriced.effectivePrice }
              : pkg;

          if (!livePolicy.allowPromoCodes && c.session.pendingPromo) {
            delete c.session.pendingPromo;
          }
          const pendingPromo = livePolicy.allowPromoCodes
            ? await getPendingPromoPricing(c, telegramId, effectivePkg.price, pkg.gbAmount)
            : {};
          if (pendingPromo.messageKey) {
            await renderScreen(
              c,
              buildUserEmptyState(
                '⚠️',
                t(c, 'purchase_review_title'),
                t(c, pendingPromo.messageKey)
              ),
              { parse_mode: 'Markdown', reply_markup: backKeyboard(c, 'shop') }
            );
            return;
          }
          const displayedPrice = pendingPromo.quote?.finalAmount ?? effectivePkg.price;
          const bonusGb = pendingPromo.quote
            ? Math.max(0, pendingPromo.quote.finalGbAmount - pkg.gbAmount)
            : 0;
          const balance = (await resolveAvailableWalletBalance(c, telegramId)) ?? 0;
          const deficitAmount = computePurchaseShortfall(
            displayedPrice,
            balance,
            livePolicy.creditLimit
          );
          if (deficitAmount > 0) {
            c.session.promoCheckoutContext = { kind: 'new_config', packageId: pkg.id };
            c.session.pendingTopupIntent = {
              kind: 'new_config',
              packageId: pkg.id,
              deficitAmount,
              createdAt: Date.now(),
            };
            const insufficientKeyboard = buildInsufficientBalanceKeyboard(c, {
              backLabelKey: 'menu_back_shop',
              backCallback: 'nav:shop',
              ...(livePolicy.allowPromoCodes ? { promoCallback: 'shop:apply_promo' } : {}),
            });

            await renderScreen(
              c,
              buildInsufficientBalanceScreen(c, displayedPrice, balance, {
                creditLimit: livePolicy.creditLimit,
                includePromoHint: livePolicy.allowPromoCodes,
              }),
              {
                parse_mode: 'Markdown',
                reply_markup: insufficientKeyboard,
              }
            );
            return;
          }

          if (
            typeof c.services.translationService?.getSetting === 'function' &&
            isCustomServiceNameAllowed(c.services.translationService, livePolicy)
          ) {
            c.session.pendingCustomNamePurchase = { packageId: pkg.id };
            await c.conversation.enter('buyPackageCustomNameConversation');
            return;
          }

          let checkout;
          try {
            checkout = await c.services.purchaseCheckoutService.create({
              telegramId,
              kind: 'new_config',
              pkg: effectivePkg,
              promoCode: pendingPromo.promoCode,
              ...(livePriced.firstPurchaseApplied ? { firstPurchaseApplied: true } : {}),
              quotedAmount: displayedPrice,
            });
            trackFunnelEvent('checkout_start');
          } catch (err) {
            const reasonText =
              err instanceof InventoryUnavailableError
                ? purchaseFailureMessage(
                    c.services.translationService,
                    err,
                    resolveContextLocale(c)
                  )
                : t(c, 'purchase_target_unavailable');
            await renderScreen(
              c,
              buildUserEmptyState('⚠️', t(c, 'purchase_review_title'), reasonText),
              { parse_mode: 'Markdown', reply_markup: backKeyboard(c, 'shop') }
            );
            return;
          }

          c.session.promoCheckoutContext = { kind: 'new_config', packageId: pkg.id };
          const confirmKeyboard = new InlineKeyboard()
            .text(t(c, 'buy_confirm_button'), `buy:confirm:${checkout.id}`)
            .row();
          if (livePolicy.allowPromoCodes) {
            if (pendingPromo.quote?.code) {
              confirmKeyboard
                .text(t(c, 'shop_change_promo_button'), `checkout:promo:${checkout.id}`)
                .text(t(c, 'shop_clear_promo_button'), `checkout:clear_promo:${checkout.id}`)
                .row();
            } else {
              confirmKeyboard
                .text(t(c, 'shop_apply_promo_button'), `checkout:promo:${checkout.id}`)
                .row();
            }
          }
          confirmKeyboard.text(t(c, 'menu_back_shop'), 'nav:shop');

          await renderScreen(
            c,
            buildPurchaseCheckoutScreen(
              c,
              pkg,
              displayedPrice,
              pendingPromo.quote?.code,
              balance,
              resolvedCatalogDiscount,
              {
                bonusGb,
                creditLimit: livePolicy.creditLimit,
                groupLabel: formatUserGroupDisplayLabel(livePolicy),
                groupDiscountPercent: livePriced.groupDiscountPercent,
                groupDiscountAmount: livePriced.groupDiscountAmount,
                firstPurchaseApplied: Boolean(livePriced.firstPurchaseApplied),
                originalPriceOverride: livePriced.originalPrice,
              }
            ),
            {
              parse_mode: 'Markdown',
              reply_markup: confirmKeyboard,
            }
          );
        }
      )
      .row();
  }
}

export const shopMenu = new Menu<MenuContext>('shop-menu', {
  onMenuOutdated: async (ctx) => {
    await ctx.answerCallbackQuery({ text: t(ctx, 'button_refreshed') }).catch(() => {});
    await renderScreen(ctx, await renderShopMenuText(ctx), {
      parse_mode: 'Markdown',
      reply_markup: shopMenu,
    });
  },
})
  .dynamic(async (ctx, range) => {
    if (!ctx.services) return;
    const userPolicy = await safeGetEffectiveUserPolicy(
      ctx.services.userGroupService,
      ctx.from?.id
    );
    const activeDiscounts = userPolicy.allowCatalogDiscounts
      ? await safeListActiveDiscounts(ctx.services.catalogDiscountService)
      : [];

    const showOutOfStock =
      typeof ctx.services.translationService?.getSetting === 'function'
        ? shopShowOutOfStock(ctx.services.translationService)
        : true;
    const allShopPackages = ctx.services.pricingService
      .getPackages()
      .filter((pkg) => pkg.forPurchase !== false);
    const hasFirstPricePkg = allShopPackages.some((pkg) => pkg.firstPurchasePrice !== undefined);
    const hasUsdtPkg = allShopPackages.some((pkg) => pkg.priceCurrency === 'USDT');
    const [hasPaidPurchase, liveUsdRate] = await Promise.all([
      hasFirstPricePkg &&
      ctx.from?.id &&
      typeof ctx.services.walletService.hasCompletedPaidPurchase === 'function'
        ? ctx.services.walletService.hasCompletedPaidPurchase(ctx.from.id).catch(() => true)
        : Promise.resolve(true),
      hasUsdtPkg && typeof ctx.services.pricingService.getLiveUsdRate === 'function'
        ? ctx.services.pricingService.getLiveUsdRate().catch(() => null)
        : Promise.resolve(null),
    ]);
    const shopPricingCtx = {
      isFirstPurchase: !hasPaidPurchase,
      liveUsdRate,
      ...(typeof ctx.services.pricingService.getCurrencyRoundingStep === 'function'
        ? { roundingStep: ctx.services.pricingService.getCurrencyRoundingStep() }
        : {}),
      ...(typeof ctx.services.pricingService.getCurrencyRateMaxAgeMs === 'function'
        ? { maxRateAgeMs: ctx.services.pricingService.getCurrencyRateMaxAgeMs() }
        : {}),
    };
    const availabilityMap =
      typeof ctx.services.inventoryService?.getPackagesAvailabilityMap === 'function'
        ? await ctx.services.inventoryService
            .getPackagesAvailabilityMap(allShopPackages, { telegramId: ctx.from?.id })
            .catch(() => new Map<string, PackageAvailabilitySnapshot>())
        : undefined;
    const filterVisiblePackages = (list: readonly PackageOption[]) =>
      showOutOfStock || !availabilityMap
        ? list.filter((pkg) => pkg.forPurchase !== false)
        : list.filter(
            (pkg) => pkg.forPurchase !== false && availabilityMap.get(pkg.id)?.available !== false
          );

    if (ctx.session.activeShopCategory) {
      const categoryPackages = filterVisiblePackages(
        ctx.services.pricingService.getPackages(
          undefined,
          undefined,
          false,
          ctx.session.activeShopCategory
        )
      );

      if (categoryPackages.length === 0) {
        range
          .text(
            (c) => t(c, 'shop_category_empty'),
            async () => {}
          )
          .row();
      } else {
        renderPackageButtons(
          range,
          categoryPackages,
          activeDiscounts,
          userPolicy,
          availabilityMap,
          shopPricingCtx
        );
      }

      range
        .text(
          (c) => t(c, 'shop_all_categories_button'),
          async (c) => {
            c.session.activeShopCategory = undefined;
            await renderScreen(c, await renderShopMenuText(c), {
              parse_mode: 'Markdown',
              reply_markup: shopMenu,
            });
          }
        )
        .row();
    } else {
      const categories = (await ctx.services.packageCategoryService?.listCategories(false)) ?? [];
      const allPackages = filterVisiblePackages(allShopPackages);
      const nonEmptyCategories = categories.filter((cat) =>
        allPackages.some((pkg) => pkg.categoryId === cat.id)
      );

      for (const cat of nonEmptyCategories) {
        const count = allPackages.filter((pkg) => pkg.categoryId === cat.id).length;
        const label = `${cat.icon ? `${cat.icon} ` : '📦 '}${cat.name} · ${localizedNumber(count, ctx)}`;
        range
          .text(label, async (c) => {
            c.session.activeShopCategory = cat.id;
            await renderScreen(c, await renderShopMenuText(c), {
              parse_mode: 'Markdown',
              reply_markup: shopMenu,
            });
          })
          .row();
      }

      const uncategorizedPackages = filterVisiblePackages(
        nonEmptyCategories.length > 0
          ? ctx.services.pricingService.getPackages(undefined, undefined, false, null)
          : allShopPackages
      );

      renderPackageButtons(
        range,
        uncategorizedPackages,
        activeDiscounts,
        userPolicy,
        availabilityMap,
        shopPricingCtx
      );

      if (customVolumeEnabled(ctx.services.translationService)) {
        const customPricePerGb = resolveEffectiveCustomPricePerGb(ctx, userPolicy) ?? 5000;
        const customAvail =
          typeof ctx.services.inventoryService?.getCustomVolumeAvailability === 'function'
            ? await ctx.services.inventoryService
                .getCustomVolumeAvailability(ctx.services.pricingService.getCustomVolumeTarget())
                .catch(() => null)
            : null;
        range
          .text(
            (c) => {
              const base = t(c, 'menu_custom_amount', {
                price: localizedNumber(customPricePerGb, c),
              });
              if (customAvail && !customAvail.available) {
                return `${t(c, 'shop_badge_out_of_stock')} · ${base}`;
              }
              return base;
            },
            async (c) => {
              if (!c.services || !customVolumeEnabled(c.services.translationService)) {
                await renderScreen(
                  c,
                  buildUserEmptyState('⚠️', t(c, 'shop_title'), t(c, 'custom_volume_unavailable')),
                  {
                    parse_mode: 'Markdown',
                    reply_markup: backKeyboard(c, 'main'),
                  }
                );
                return;
              }
              if (customAvail && !customAvail.available && customAvail.unavailableReason) {
                await c.answerCallbackQuery({
                  text: t(c, inventoryUnavailableMessageKey(customAvail.unavailableReason)),
                  show_alert: true,
                });
                return;
              }
              if (await enforceForcedJoin(c, 'purchase', { kind: 'custom_amount' })) {
                return;
              }
              if (await enforcePurchasePhoneGate(c, 'custom_amount')) {
                return;
              }
              await c.conversation.enter('customAmountConversation');
            }
          )
          .row();
      }
    }

    if (userPolicy.allowPromoCodes) {
      if (ctx.session.pendingPromo) {
        range
          .text(
            (c) => `${t(c, 'shop_clear_promo_button')} · ${c.session.pendingPromo?.code}`,
            async (c) => {
              delete c.session.pendingPromo;
              await c.answerCallbackQuery({ text: t(c, 'button_refreshed') });
              await renderScreen(c, await renderShopMenuText(c), {
                parse_mode: 'Markdown',
                reply_markup: shopMenu,
              });
            }
          )
          .row();
      } else {
        range
          .text(
            (c) => t(c, 'shop_apply_promo_button'),
            async (c) => {
              delete c.session.promoCheckoutContext;
              c.session.promoReturnDestination = 'shop';
              await c.conversation.enter('promoConversation');
            }
          )
          .row();
      }
    }
  })
  .row()
  .text(
    (ctx) => t(ctx, 'menu_back_main'),
    async (ctx) => {
      ctx.session.activeShopCategory = undefined;
      await renderScreen(ctx, await renderHomeDashboard(ctx), {
        parse_mode: 'Markdown',
        reply_markup: mainMenu,
      });
    }
  );

// ── Wallet Statement Renderer ───────────────────────────────────────────────

export async function renderWalletStatementScreen(
  ctx: MenuContext,
  requestedPage = 1
): Promise<void> {
  const telegramId = ctx.from?.id;
  if (!telegramId || !ctx.services) return;

  const result = await ctx.services.walletService.listTransactionsForUser(
    telegramId,
    requestedPage,
    5
  );
  if (result.transactions.length === 0) {
    await renderScreen(
      ctx,
      buildUserEmptyState('📜', t(ctx, 'wallet_history_title'), t(ctx, 'wallet_history_empty')),
      { parse_mode: 'Markdown', reply_markup: backKeyboard(ctx, 'wallet') }
    );
    return;
  }

  const keyboard = new InlineKeyboard();
  if (result.totalPages > 1) {
    if (result.page > 1) {
      keyboard.text(t(ctx, 'pagination_previous'), `wallet:history:page:${result.page - 1}`);
    }
    keyboard.text(
      `${localizedNumber(result.page, ctx)} / ${localizedNumber(result.totalPages, ctx)}`,
      'ui:noop'
    );
    if (result.page < result.totalPages) {
      keyboard.text(t(ctx, 'pagination_next'), `wallet:history:page:${result.page + 1}`);
    }
    keyboard.row();
  }
  keyboard.text(t(ctx, 'menu_back_wallet'), 'nav:wallet');

  const typeIcon = (type: string, amount: number) => {
    switch (type) {
      case 'topup':
        return '➕';
      case 'topup_void':
        return '🚫';
      case 'purchase':
        return '🛍️';
      case 'refund':
        return '↩️';
      case 'referral_bonus':
        return '🎁';
      case 'cashback':
        return '💸';
      case 'transfer_sent':
        return '📤';
      case 'transfer_received':
        return '📥';
      case 'promo':
        return '🎟️';
      case 'lucky_wheel':
        return '🎡';
      case 'trial':
      case 'purchase_gift':
        return '🎁';
      case 'purchase_gift_clawback':
        return '↩️';
      default:
        return amount >= 0 ? '➕' : '➖';
    }
  };

  const TRANSACTION_TYPE_MAP: Record<string, string> = {
    topup: 'tx_type_topup',
    topup_void: 'tx_type_topup_void',
    purchase: 'tx_type_purchase',
    refund: 'tx_type_refund',
    admin_adjustment: 'tx_type_admin_adjustment',
    promo: 'tx_type_promo',
    referral_bonus: 'tx_type_referral_bonus',
    cashback: 'tx_type_cashback',
    trial: 'tx_type_trial',
    transfer_sent: 'tx_type_transfer_sent',
    transfer_received: 'tx_type_transfer_received',
    lucky_wheel: 'tx_type_lucky_wheel',
    purchase_gift: 'tx_type_purchase_gift',
    purchase_gift_clawback: 'tx_type_purchase_gift_clawback',
  };

  const isFa = resolveContextLocale(ctx) === 'fa';
  const currency = t(ctx, 'currency_toman');
  const amountLabel = t(ctx, 'wallet_pending_amount');
  const balanceAfterLabel = t(ctx, 'wallet_transfer_balance_after_label');

  const screen = buildUserScreen({
    emoji: '📜',
    title: t(ctx, 'wallet_history_title'),
    subtitle: t(ctx, 'wallet_dashboard_subtitle'),
    sections: result.transactions.map((tx) => {
      const icon = typeIcon(tx.type, tx.amount);
      const sign = tx.amount > 0 ? (isFa ? '\u200e+' : '+') : '';
      const typeKey = TRANSACTION_TYPE_MAP[tx.type];
      const typeLabel = typeKey ? t(ctx, typeKey) : escapeTelegramMarkdown(tx.type);
      const amountText = `${sign}${localizedNumber(tx.amount, ctx)} ${currency}`;
      const balanceAfterText = `${localizedNumber(tx.balanceAfter, ctx)} ${currency}`;
      return {
        emoji: icon,
        title: `${typeLabel} · ${localizedDate(new Date(tx.createdAt), ctx)}`,
        fields: [
          {
            label: amountLabel,
            value: amountText,
          },
          {
            label: balanceAfterLabel,
            value: balanceAfterText,
          },
        ],
      };
    }),
    footer: t(ctx, 'subscription_list_page', {
      page: localizedNumber(result.page, ctx),
      total_pages: localizedNumber(result.totalPages, ctx),
    }),
  });

  await renderScreen(ctx, screen, { parse_mode: 'Markdown', reply_markup: keyboard });
}

// ── Wallet Menu ──────────────────────────────────────────────────────────────

export const walletMenu = new Menu<MenuContext>('wallet-menu', {
  onMenuOutdated: async (ctx) => {
    await ctx.answerCallbackQuery({ text: t(ctx, 'button_refreshed') }).catch(() => {});
    await renderScreen(ctx, await renderWalletDashboard(ctx), {
      parse_mode: 'Markdown',
      reply_markup: walletMenu,
    });
  },
})
  .text(
    (ctx) => t(ctx, 'menu_top_up'),
    async (ctx) => {
      await ctx.conversation.enter('topupConversation');
    }
  )
  .text(
    (ctx) => t(ctx, 'menu_use_promo'),
    async (ctx) => {
      ctx.session.promoReturnDestination = 'wallet';
      await ctx.conversation.enter('promoConversation');
    }
  )
  .row()
  .text(
    (ctx) => t(ctx, 'wallet_history_button'),
    async (ctx) => {
      await renderWalletStatementScreen(ctx, 1);
    }
  )
  .dynamic((ctx, range) => {
    const transferEnabled = !ctx.services || walletTransferEnabled(ctx.services.translationService);
    if (transferEnabled) {
      range.text(
        (c) => t(c, 'menu_wallet_transfer'),
        async (c) => {
          await c.conversation.enter('transferBalanceConversation');
        }
      );
    }
  })
  .row()
  .text(
    (ctx) => t(ctx, 'menu_back_main'),
    async (ctx) => {
      await renderScreen(ctx, await renderHomeDashboard(ctx), {
        parse_mode: 'Markdown',
        reply_markup: mainMenu,
      });
    }
  );

// Register submenus
mainMenu.register(shopMenu);
mainMenu.register(walletMenu);
