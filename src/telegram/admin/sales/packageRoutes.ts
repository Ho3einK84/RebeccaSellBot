import { InlineKeyboard } from 'grammy';
import {
  generatePackageId,
  hasDuplicatePackageName,
  MAX_DURATION_HOURS,
  MAX_GB_AMOUNT,
  MAX_PACKAGE_COUNT,
  type PackageOption,
} from '../../../domain/services/PricingService.js';
import type { RebeccaDataLimitResetStrategy } from '../../../domain/services/RebeccaService.js';
import {
  currencyPriceRoundingStep,
  currencyRateMaxAgeMinutes,
  onHoldDefaultEnabled,
  renewalRolloverEnabled,
  shopShowOutOfStock,
} from '../../../domain/services/FeatureSettings.js';
import { MAX_INVENTORY_VALUE } from '../../../domain/services/InventoryService.js';
import { callbackData } from '../../callbackData.js';
import {
  bidiLtr,
  joinRtlSegments,
  localizedNumber,
  normalizeInputDigits,
  resolveContextLocale,
  t,
} from '../../locale.js';
import { escapeTelegramMarkdown, sanitizeTelegramInlineCode } from '../../rendering.js';
import {
  buildAdminPromptScreen,
  buildAdminScreen,
  buildBreadcrumb,
  buildStatusBadge,
  renderScreen,
  type AdminScreenNotice,
} from '../../ui.js';
import type { MenuContext } from '../../types.js';
import {
  appendAdminFooterNav,
  appendAdminPagination,
  buildAdminConfirmKeyboard,
  markAdminContext,
} from '../adminNav.js';
import { registerAdminRoute } from '../adminRouter.js';
import {
  adminInputCancelKeyboard,
  registerAdminInputHandler,
  startAdminInput,
} from '../adminInput.js';
import { truncateButtonLabel } from '../settings/presentation.js';
import {
  CAT_PAGE_SIZE,
  loadPackages,
  parseNonNegInt,
  parsePosInt,
  PKG_PAGE_SIZE,
  savePackages,
  type PackageDraft,
} from './shared.js';

export const MAX_CALLBACK_PACKAGE_ID_LENGTH = 36;
export const CALLBACK_SAFE_PACKAGE_ID_RE = /^[a-zA-Z0-9_-]{1,36}$/u;

function packageCallbackToken(pkgId: string, index: number): string {
  return CALLBACK_SAFE_PACKAGE_ID_RE.test(pkgId) ? pkgId : `i${index}`;
}

function capGeneratedPackageId(rawId: string, existingPackages: readonly PackageOption[]): string {
  if (CALLBACK_SAFE_PACKAGE_ID_RE.test(rawId)) return rawId;
  const cleaned =
    rawId
      .toLowerCase()
      .replace(/[^a-z0-9_-]+/gu, '_')
      .replace(/^_+|_+$/gu, '')
      .slice(0, MAX_CALLBACK_PACKAGE_ID_LENGTH) || 'pkg_custom';
  const existingIds = new Set(existingPackages.map((p) => p.id));
  if (!existingIds.has(cleaned)) return cleaned;
  for (let suffix = 2; suffix <= 999; suffix++) {
    const suffixStr = `_${suffix}`;
    const candidate = `${cleaned.slice(0, MAX_CALLBACK_PACKAGE_ID_LENGTH - suffixStr.length)}${suffixStr}`;
    if (!existingIds.has(candidate)) return candidate;
  }
  return cleaned;
}

function resolvePackageByToken(
  ctx: MenuContext,
  token: string
): { pkg: PackageOption; index: number; packages: PackageOption[] } | null {
  const packages = loadPackages(ctx);
  const exactIndex = packages.findIndex((p) => p.id === token);
  if (exactIndex >= 0) {
    return { pkg: packages[exactIndex]!, index: exactIndex, packages };
  }
  const idxMatch = /^i(\d+)$/u.exec(token);
  if (idxMatch) {
    const idx = Number(idxMatch[1]);
    if (Number.isSafeInteger(idx) && idx >= 0 && idx < packages.length) {
      return { pkg: packages[idx]!, index: idx, packages };
    }
  }
  return null;
}

function localizeResetStrategyLabel(
  strategy: RebeccaDataLimitResetStrategy | undefined,
  isFa: boolean
): string {
  switch (strategy ?? 'no_reset') {
    case 'day':
      return isFa ? 'روزانه' : 'Daily';
    case 'week':
      return isFa ? 'هفتگی' : 'Weekly';
    case 'month':
      return isFa ? 'ماهانه' : 'Monthly';
    case 'year':
      return isFa ? 'سالانه' : 'Yearly';
    default:
      return isFa ? 'بدون ریست' : 'No Reset';
  }
}

export async function renderPackagesListScreen(
  ctx: MenuContext,
  requestedPage = 1,
  notice?: AdminScreenNotice
): Promise<void> {
  if (!ctx.services) return;
  markAdminContext(ctx);
  const ts = ctx.services.translationService;
  const isFa = resolveContextLocale(ctx) === 'fa';
  const packages = loadPackages(ctx);
  const totalPages = Math.max(1, Math.ceil(packages.length / PKG_PAGE_SIZE));
  const page = Math.min(Math.max(1, requestedPage), totalPages);
  const startIdx = (page - 1) * PKG_PAGE_SIZE;
  const visible = packages.slice(startIdx, startIdx + PKG_PAGE_SIZE);
  const activeCount = packages.filter((p) => p.enabled !== false).length;
  const inactiveCount = packages.length - activeCount;
  const availMap = await ctx.services.inventoryService
    ?.getPackagesAvailabilityMap(visible)
    .catch(() => null);
  const showOutOfStock = shopShowOutOfStock(ts);
  const usdtRoundingStep = currencyPriceRoundingStep(ts, 1_000);
  const usdtMaxAgeMin = currencyRateMaxAgeMinutes(ts, 60);

  const kb = new InlineKeyboard();
  visible.forEach((pkg, offset) => {
    const avail = availMap?.get(pkg.id);
    const icon = pkg.enabled === false ? '⚪' : avail && !avail.available ? '🔴' : '🟢';
    const stockBadge =
      avail && avail.stockRemaining !== null
        ? ` · 📦${localizedNumber(avail.stockRemaining, ctx)}`
        : '';
    const token = packageCallbackToken(pkg.id, startIdx + offset);
    kb.text(
      truncateButtonLabel(
        `${icon} ${pkg.name} · ${localizedNumber(pkg.gbAmount, ctx)} ${t(ctx, 'traffic_unit_gb')}${stockBadge}`
      ),
      callbackData('adm', 'pkg', 'v', token)
    ).row();
  });

  appendAdminPagination(kb, ctx, {
    page,
    totalPages,
    pageCallback: (p) => `adm:pkg:p:${p}`,
  });

  kb.text(t(ctx, 'admin_pkg_add'), 'adm:pkg:add')
    .text(t(ctx, 'admin_pkg_categories_button'), 'adm:cat:p:1')
    .row()
    .text(isFa ? '💱 رُند قیمت دلاری' : '💱 USD Rounding', 'adm:pkg:rnd')
    .text(isFa ? '⏱️ اعتبار نرخ دلار' : '⏱️ USD Rate TTL', 'adm:pkg:age')
    .row()
    .text(
      `${t(ctx, 'admin_pkg_show_out_of_stock_btn')}: ${showOutOfStock ? '🟢' : '⚪'}`,
      'adm:pkg:soos'
    )
    .text(t(ctx, 'admin_cfg_service_button'), 'adm:cfg:svc')
    .row();
  appendAdminFooterNav(kb, ctx, {
    backCallback: 'adm:sales',
    backLabel: t(ctx, 'admin_menu_back_to_sales'),
    showHome: true,
  });

  const sections = [
    ...(visible.length > 0
      ? [
          {
            fields: visible.map((pkg) => {
              const durationText =
                pkg.durationHours && pkg.durationHours > 0
                  ? `${localizedNumber(pkg.durationHours, ctx)} ${t(ctx, 'hours_unit')}`
                  : `${localizedNumber(pkg.durationDays, ctx)} ${t(ctx, 'days_unit')}`;
              const priceText =
                pkg.priceCurrency === 'USDT' && typeof pkg.currencyPrice === 'number'
                  ? isFa
                    ? bidiLtr(`$${pkg.currencyPrice} USDT`)
                    : `$${pkg.currencyPrice} USDT`
                  : `${localizedNumber(pkg.price, ctx)} ${t(ctx, 'currency_toman')}`;
              return {
                emoji: pkg.enabled !== false ? '🟢' : '⚪️',
                label: escapeTelegramMarkdown(pkg.name),
                value: isFa
                  ? joinRtlSegments([
                      `${localizedNumber(pkg.gbAmount, ctx)} ${t(ctx, 'traffic_unit_gb')}`,
                      durationText,
                      priceText,
                    ])
                  : `${localizedNumber(pkg.gbAmount, ctx)} ${t(ctx, 'traffic_unit_gb')} · ${durationText} · ${priceText}`,
              };
            }),
          },
        ]
      : []),
    {
      emoji: '💱',
      title: isFa ? 'قیمت‌گذاری دلاری (USDT)' : 'USD Pricing (USDT)',
      fields: [
        {
          label: isFa ? 'رُند قیمت دلاری' : 'USD Price Rounding',
          value: `${localizedNumber(usdtRoundingStep, ctx)} ${t(ctx, 'currency_toman')}`,
        },
        {
          label: isFa ? 'اعتبار نرخ دلار' : 'USD Rate Validity',
          value: `${localizedNumber(usdtMaxAgeMin, ctx)} ${isFa ? 'دقیقه' : 'min'}`,
        },
      ],
    },
  ];

  const text = buildAdminScreen({
    emoji: '📦',
    title: t(ctx, 'admin_package_manager_title'),
    breadcrumb: buildBreadcrumb(
      t(ctx, 'admin_home_title'),
      t(ctx, 'admin_sales_title'),
      t(ctx, 'admin_package_manager_title')
    ),
    notice,
    primary: {
      emoji: '📦',
      label: t(ctx, 'admin_pkg_total_label'),
      value: t(ctx, 'admin_pkg_summary_value', {
        total: localizedNumber(packages.length, ctx),
        active: localizedNumber(activeCount, ctx),
        inactive: localizedNumber(inactiveCount, ctx),
      }),
      inline: true,
    },
    sections,
    footer:
      packages.length === 0
        ? t(ctx, 'admin_pkg_empty_list_hint')
        : totalPages > 1
          ? t(ctx, 'admin_pkg_page_status', {
              page: localizedNumber(page, ctx),
              total: localizedNumber(totalPages, ctx),
            })
          : undefined,
  });

  await renderScreen(ctx, text, { parse_mode: 'Markdown', reply_markup: kb });
}

export async function renderPackageDetailScreen(
  ctx: MenuContext,
  pkgIdOrToken: string,
  notice?: AdminScreenNotice
): Promise<void> {
  if (!ctx.services) return;
  markAdminContext(ctx);
  const resolved = resolvePackageByToken(ctx, pkgIdOrToken);
  if (!resolved) {
    await renderPackagesListScreen(ctx, 1, {
      tone: 'warning',
      text: t(ctx, 'operation_failed'),
    });
    return;
  }
  const { pkg, index, packages } = resolved;
  const token = packageCallbackToken(pkg.id, index);
  const isEnabled = pkg.enabled !== false;
  const category = pkg.categoryId
    ? await ctx.services.packageCategoryService?.getCategoryById(pkg.categoryId).catch(() => null)
    : null;
  const panel = pkg.panelId ? ctx.services.panelRegistry.getPanel(pkg.panelId) : undefined;
  const serviceName =
    panel?.services.find((s) => s.serviceId === pkg.serviceId)?.name ??
    (pkg.serviceId !== undefined ? `#${pkg.serviceId}` : undefined);
  const targetLabel = panel
    ? `${panel.name}${serviceName ? ` · ${serviceName}` : ''}`
    : t(ctx, 'admin_pkg_default_target');

  const ts = ctx.services.translationService;
  const globalOnHold = onHoldDefaultEnabled(ts);
  const globalRollover = renewalRolloverEnabled(ts);
  const effectiveOnHold = pkg.startOnFirstUse ?? globalOnHold;
  const effectiveRollover = pkg.rolloverQuota ?? globalRollover;
  const onHoldLabel =
    pkg.startOnFirstUse === undefined
      ? `${t(ctx, 'admin_pkg_override_default')} (${globalOnHold ? t(ctx, 'admin_overview_active') : t(ctx, 'admin_overview_inactive')})`
      : buildStatusBadge(ctx, pkg.startOnFirstUse ? 'active' : 'inactive');
  const rolloverLabel =
    pkg.rolloverQuota === undefined
      ? `${t(ctx, 'admin_pkg_override_default')} (${globalRollover ? t(ctx, 'admin_overview_active') : t(ctx, 'admin_overview_inactive')})`
      : buildStatusBadge(ctx, pkg.rolloverQuota ? 'active' : 'inactive');

  const inv = await ctx.services.inventoryService
    ?.getPackageInventoryRecord(pkg.id)
    .catch(() => null);
  const stockDisplay =
    inv && inv.stockRemaining !== null
      ? localizedNumber(inv.stockRemaining, ctx)
      : t(ctx, 'unlimited');
  const userLimitDisplay =
    inv && inv.maxPurchasesPerUser !== null
      ? localizedNumber(inv.maxPurchasesPerUser, ctx)
      : t(ctx, 'unlimited');
  const soldDisplay = localizedNumber(inv?.soldCount ?? 0, ctx);

  const isFa = resolveContextLocale(ctx) === 'fa';
  const visibilityMode =
    pkg.forPurchase === false
      ? isFa
        ? 'فقط تمدید'
        : 'Renewal Only'
      : pkg.forRenewal === false
        ? isFa
          ? 'فقط خرید جدید'
          : 'Purchase Only'
        : isFa
          ? 'خرید و تمدید'
          : 'Purchase & Renewal';
  const resetStrategyLabel = localizeResetStrategyLabel(pkg.dataLimitResetStrategy, isFa);
  const priceDisplay =
    pkg.priceCurrency === 'USDT' && typeof pkg.currencyPrice === 'number'
      ? isFa
        ? pkg.price > 0
          ? `${bidiLtr(`$${pkg.currencyPrice} USDT`)}\u200f (${localizedNumber(pkg.price, ctx)} ${t(ctx, 'currency_toman')})`
          : bidiLtr(`$${pkg.currencyPrice} USDT`)
        : pkg.price > 0
          ? `$${pkg.currencyPrice} USDT (${localizedNumber(pkg.price, ctx)} ${t(ctx, 'currency_toman')})`
          : `$${pkg.currencyPrice} USDT`
      : `${localizedNumber(pkg.price, ctx)} ${t(ctx, 'currency_toman')}`;

  const text = buildAdminScreen({
    emoji: '📦',
    title: escapeTelegramMarkdown(pkg.name),
    breadcrumb: buildBreadcrumb(
      t(ctx, 'admin_sales_title'),
      t(ctx, 'admin_package_manager_title'),
      pkg.name
    ),
    notice,
    primary: {
      emoji: isEnabled ? '🟢' : '⚪️',
      label: t(ctx, 'admin_pkg_status_label'),
      value: buildStatusBadge(ctx, isEnabled ? 'active' : 'inactive'),
      inline: true,
    },
    sections: [
      {
        fields: [
          {
            label: t(ctx, 'admin_pkg_gb_label'),
            value: `${localizedNumber(pkg.gbAmount, ctx)} ${t(ctx, 'traffic_unit_gb')}`,
          },
          {
            label: t(ctx, 'admin_pkg_days_label'),
            value:
              pkg.durationHours && pkg.durationHours > 0
                ? `${localizedNumber(pkg.durationHours, ctx)} ${isFa ? 'ساعت (ساعتی)' : 'h (Hourly)'}`
                : `${localizedNumber(pkg.durationDays, ctx)} ${t(ctx, 'days_unit')}`,
          },
          {
            label: t(ctx, 'admin_pkg_price_label'),
            value: priceDisplay,
          },
          ...(pkg.firstPurchasePrice !== undefined
            ? [
                {
                  label: isFa ? 'قیمت خرید اول' : 'First-Purchase Price',
                  value: `${localizedNumber(pkg.firstPurchasePrice, ctx)} ${t(ctx, 'currency_toman')}`,
                },
              ]
            : []),
          {
            label: isFa ? 'نمایش در فروشگاه' : 'Catalog Visibility',
            value: visibilityMode,
          },
          ...(pkg.checkoutNote
            ? [
                {
                  label: isFa ? 'یادداشت چک‌اوت' : 'Checkout Note',
                  value: escapeTelegramMarkdown(pkg.checkoutNote.slice(0, 120)),
                },
              ]
            : []),
          {
            label: isFa ? 'محدودیت IP / سرعت / ریست' : 'IP / Speed / Reset',
            value: isFa
              ? joinRtlSegments([
                  pkg.ipLimit ? bidiLtr(`${localizedNumber(pkg.ipLimit, ctx)} IP`) : '∞',
                  pkg.speedLimitKbps
                    ? bidiLtr(`${localizedNumber(pkg.speedLimitKbps, ctx)} Kbps`)
                    : '∞',
                  resetStrategyLabel,
                ])
              : `${pkg.ipLimit ? `${localizedNumber(pkg.ipLimit, ctx)} IP` : '∞'} · ${pkg.speedLimitKbps ? `${localizedNumber(pkg.speedLimitKbps, ctx)} Kbps` : '∞'} · ${resetStrategyLabel}`,
          },
          {
            label: t(ctx, 'admin_pkg_stock_label'),
            value: stockDisplay,
          },
          {
            label: t(ctx, 'admin_pkg_user_limit_label'),
            value: userLimitDisplay,
          },
          {
            label: t(ctx, 'admin_pkg_sold_label'),
            value: soldDisplay,
          },
          {
            label: t(ctx, 'admin_pkg_category_label'),
            value: category
              ? escapeTelegramMarkdown(
                  `${category.icon ? `${category.icon} ` : ''}${category.name}`
                )
              : t(ctx, 'admin_pkg_no_category'),
          },
          {
            label: t(ctx, 'admin_pkg_target_label'),
            value: escapeTelegramMarkdown(targetLabel),
          },
          {
            label: t(ctx, 'admin_setting_on_hold_default_enabled'),
            value: onHoldLabel,
          },
          {
            label: t(ctx, 'admin_setting_renewal_rollover_enabled'),
            value: rolloverLabel,
          },
        ],
      },
    ],
  });

  const kb = new InlineKeyboard()
    .text(
      isEnabled ? t(ctx, 'admin_pkg_disable_btn') : t(ctx, 'admin_pkg_enable_btn'),
      callbackData('adm', 'pkg', 'tg', token)
    )
    .text(t(ctx, 'admin_pkg_clone_btn'), callbackData('adm', 'pkg', 'cl', token))
    .row()
    .text(t(ctx, 'admin_pkg_edit_name_btn'), callbackData('adm', 'pkg', 'ed', 'name', token))
    .text(t(ctx, 'admin_pkg_edit_gb_btn'), callbackData('adm', 'pkg', 'ed', 'gb', token))
    .row()
    .text(t(ctx, 'admin_pkg_edit_days_btn'), callbackData('adm', 'pkg', 'ed', 'days', token))
    .text(t(ctx, 'admin_pkg_edit_price_btn'), callbackData('adm', 'pkg', 'ed', 'price', token))
    .row()
    .text(
      isFa ? '⭐ قیمت خرید اول' : '⭐ 1st-Buy Price',
      callbackData('adm', 'pkg', 'ed', 'fp', token)
    )
    .text(
      isFa ? '💱 ارز (تومان/دلار)' : '💱 Currency (IRT/USDT)',
      callbackData('adm', 'pkg', 'ed', 'cur', token)
    )
    .row()
    .text(
      isFa ? `👁️ ${visibilityMode}` : `👁️ ${visibilityMode}`,
      callbackData('adm', 'pkg', 'vis', token)
    )
    .text(isFa ? '⏱️ مدت ساعتی' : '⏱️ Hourly Plan', callbackData('adm', 'pkg', 'ed', 'hrs', token))
    .row()
    .text(
      isFa ? '📝 یادداشت چک‌اوت' : '📝 Checkout Note',
      callbackData('adm', 'pkg', 'ed', 'note', token)
    )
    .text(isFa ? '⚙️ IP/سرعت' : '⚙️ IP/Speed', callbackData('adm', 'pkg', 'ed', 'net', token))
    .row()
    .text(
      isFa ? `♻️ ریست حجم: ${resetStrategyLabel}` : `♻️ Reset: ${resetStrategyLabel}`,
      callbackData('adm', 'pkg', 'rst', token)
    )
    .row()
    .text(t(ctx, 'admin_pkg_edit_stock_btn'), callbackData('adm', 'pkg', 'ed', 'stk', token))
    .text(t(ctx, 'admin_pkg_edit_user_limit_btn'), callbackData('adm', 'pkg', 'ed', 'lim', token))
    .row()
    .text(t(ctx, 'admin_pkg_edit_category_btn'), callbackData('adm', 'pkg', 'cat', token, 1))
    .text(t(ctx, 'admin_pkg_edit_target_btn'), callbackData('adm', 'pkg', 'tgt', token))
    .row()
    .text(
      `${t(ctx, 'admin_pkg_on_hold_btn')}: ${effectiveOnHold ? '🟢' : '⚪'}`,
      callbackData('adm', 'pkg', 'oh', token)
    )
    .text(
      `${t(ctx, 'admin_pkg_rollover_btn')}: ${effectiveRollover ? '🟢' : '⚪'}`,
      callbackData('adm', 'pkg', 'ro', token)
    )
    .row();

  if (index > 0) {
    kb.text(t(ctx, 'admin_pkg_move_up_btn'), callbackData('adm', 'pkg', 'mv', 'up', token));
  }
  if (index < packages.length - 1) {
    kb.text(t(ctx, 'admin_pkg_move_down_btn'), callbackData('adm', 'pkg', 'mv', 'dn', token));
  }
  if (index > 0 || index < packages.length - 1) kb.row();

  kb.text(t(ctx, 'admin_pkg_delete_btn'), callbackData('adm', 'pkg', 'del', token)).row();

  const page = Math.floor(index / PKG_PAGE_SIZE) + 1;
  appendAdminFooterNav(kb, ctx, {
    backCallback: `adm:pkg:p:${page}`,
    backLabel: t(ctx, 'admin_pkg_detail_back_btn'),
    showHome: true,
  });

  await renderScreen(ctx, text, { parse_mode: 'Markdown', reply_markup: kb });
}

export function registerPackageSalesRoutes(): void {
  registerAdminRoute('adm:pkg:soos', async (ctx) => {
    if (!ctx.services) return;
    const next = !shopShowOutOfStock(ctx.services.translationService);
    await ctx.services.translationService.updateSetting('shop_show_out_of_stock', String(next));
    await renderPackagesListScreen(ctx, 1, {
      tone: 'success',
      text: t(ctx, 'admin_setting_saved_title'),
    });
  });

  const handleCycleUsdtRounding = async (ctx: MenuContext): Promise<void> => {
    if (!ctx.services) return;
    const isFa = resolveContextLocale(ctx) === 'fa';
    const cur = currencyPriceRoundingStep(ctx.services.translationService, 1_000);
    const next = cur === 100 ? 1_000 : cur === 1_000 ? 10_000 : 100;
    await ctx.services.translationService.updateSetting(
      'currency_price_rounding_step',
      String(next)
    );
    await renderPackagesListScreen(ctx, 1, {
      tone: 'success',
      text: isFa
        ? `رُند قیمت دلاری روی ${localizedNumber(next, ctx)} ${t(ctx, 'currency_toman')} تنظیم شد.`
        : `USD price rounding set to ${localizedNumber(next, ctx)} ${t(ctx, 'currency_toman')}.`,
    });
  };

  const handlePromptUsdtRateAge = async (ctx: MenuContext): Promise<void> => {
    if (!ctx.services) return;
    const isFa = resolveContextLocale(ctx) === 'fa';
    const cur = currencyRateMaxAgeMinutes(ctx.services.translationService, 60);
    await startAdminInput(ctx, {
      kind: 'pkg:usdt_age',
      returnRoute: 'adm:pkg:p:1',
      promptText: buildAdminPromptScreen({
        emoji: '⏱️',
        title: isFa ? 'اعتبار نرخ دلار (دقیقه)' : 'USD Rate Validity (minutes)',
        breadcrumb: buildBreadcrumb(
          t(ctx, 'admin_sales_title'),
          t(ctx, 'admin_package_manager_title'),
          isFa ? 'اعتبار نرخ دلار' : 'USD Rate TTL'
        ),
        currentLabel: isFa ? 'مقدار فعلی' : 'Current',
        currentValue: `${localizedNumber(cur, ctx)} ${isFa ? 'دقیقه' : 'min'}`,
        body: isFa
          ? 'عددی بین `5` تا `1440` دقیقه ارسال کنید. اگر نرخ دلار از این مدت قدیمی‌تر شود، فروش بسته‌های دلاری جهت جلوگیری از ضرر به‌طور ایمن متوقف می‌شود.'
          : 'Send an integer between `5` and `1440` minutes. If the USD rate becomes older than this window, USD-priced packages pause safely until a fresh rate arrives.',
      }),
    });
  };

  const handleSubmitUsdtRateAge = async (ctx: MenuContext, rawText: string) => {
    if (!ctx.services) return { status: 'done' as const, redirectRoute: 'adm:pkg:p:1' };
    const isFa = resolveContextLocale(ctx) === 'fa';
    const cleaned = normalizeInputDigits(rawText).trim();
    const parsed = Number(cleaned);
    if (!/^\d+$/u.test(cleaned) || !Number.isSafeInteger(parsed) || parsed < 5 || parsed > 1440) {
      return {
        status: 'retry' as const,
        promptText: buildAdminPromptScreen({
          emoji: '⚠️',
          title: isFa ? 'مقدار نامعتبر' : 'Invalid Value',
          body: isFa
            ? 'یک عدد صحیح بین `5` تا `1440` دقیقه ارسال کنید.'
            : 'Send an integer between `5` and `1440`.',
        }),
        keyboard: adminInputCancelKeyboard(ctx),
      };
    }
    await ctx.services.translationService.updateSetting(
      'currency_rate_max_age_minutes',
      String(parsed)
    );
    return {
      status: 'done' as const,
      redirectRoute: 'adm:pkg:p:1',
      notice: {
        tone: 'success' as const,
        text: isFa
          ? `اعتبار نرخ دلار روی ${localizedNumber(parsed, ctx)} دقیقه ذخیره شد.`
          : `USD rate validity saved as ${localizedNumber(parsed, ctx)} min.`,
      },
    };
  };

  registerAdminRoute('adm:pkg:rnd', handleCycleUsdtRounding);
  registerAdminRoute('adm:pkg:age', handlePromptUsdtRateAge);
  // Keep legacy Payment Settings callback aliases pointing to the Packages menu
  registerAdminRoute('adm:cfg:pay:rnd', handleCycleUsdtRounding);
  registerAdminRoute('adm:cfg:pay:age', handlePromptUsdtRateAge);
  registerAdminInputHandler('pkg:usdt_age', handleSubmitUsdtRateAge);
  registerAdminInputHandler('pay:usdt_age', handleSubmitUsdtRateAge);

  registerAdminRoute(/^adm:pkg:p:(\d+)$/u, async (ctx, match, notice) => {
    await renderPackagesListScreen(ctx, Number(match?.[1]) || 1, notice);
  });

  registerAdminRoute(/^adm:pkg:v:([a-zA-Z0-9_-]{1,48})$/u, async (ctx, match, notice) => {
    await renderPackageDetailScreen(ctx, match![1]!, notice);
  });

  registerAdminRoute(/^adm:pkg:tg:([a-zA-Z0-9_-]{1,48})$/u, async (ctx, match) => {
    const resolved = resolvePackageByToken(ctx, match![1]!);
    if (!resolved) {
      await renderPackagesListScreen(ctx, 1);
      return;
    }
    const { pkg, packages } = resolved;
    const next = packages.map((p) =>
      p.id === pkg.id ? { ...p, enabled: p.enabled === false } : p
    );
    await savePackages(ctx, next);
    await renderPackageDetailScreen(ctx, pkg.id, {
      tone: 'success',
      text: t(ctx, 'admin_setting_saved_title'),
    });
  });

  registerAdminRoute(/^adm:pkg:oh:([a-zA-Z0-9_-]{1,48})$/u, async (ctx, match) => {
    const resolved = resolvePackageByToken(ctx, match![1]!);
    if (!resolved) {
      await renderPackagesListScreen(ctx, 1);
      return;
    }
    const { pkg, packages } = resolved;
    const next = packages.map((p) => {
      if (p.id !== pkg.id) return p;
      const nextVal =
        p.startOnFirstUse === undefined ? true : p.startOnFirstUse ? false : undefined;
      return { ...p, startOnFirstUse: nextVal };
    });
    await savePackages(ctx, next);
    await renderPackageDetailScreen(ctx, pkg.id, {
      tone: 'success',
      text: t(ctx, 'admin_setting_saved_title'),
    });
  });

  registerAdminRoute(/^adm:pkg:ro:([a-zA-Z0-9_-]{1,48})$/u, async (ctx, match) => {
    const resolved = resolvePackageByToken(ctx, match![1]!);
    if (!resolved) {
      await renderPackagesListScreen(ctx, 1);
      return;
    }
    const { pkg, packages } = resolved;
    const next = packages.map((p) => {
      if (p.id !== pkg.id) return p;
      const nextVal = p.rolloverQuota === undefined ? true : p.rolloverQuota ? false : undefined;
      return { ...p, rolloverQuota: nextVal };
    });
    await savePackages(ctx, next);
    await renderPackageDetailScreen(ctx, pkg.id, {
      tone: 'success',
      text: t(ctx, 'admin_setting_saved_title'),
    });
  });

  // Cycle forPurchase / forRenewal visibility: both -> purchase_only -> renewal_only -> both
  registerAdminRoute(/^adm:pkg:vis:([a-zA-Z0-9_-]{1,48})$/u, async (ctx, match) => {
    const resolved = resolvePackageByToken(ctx, match![1]!);
    if (!resolved) {
      await renderPackagesListScreen(ctx, 1);
      return;
    }
    const { pkg, packages } = resolved;
    const next = packages.map((p) => {
      if (p.id !== pkg.id) return p;
      if (p.forPurchase !== false && p.forRenewal !== false) {
        return { ...p, forPurchase: true, forRenewal: false };
      }
      if (p.forRenewal === false) {
        return { ...p, forPurchase: false, forRenewal: true };
      }
      return { ...p, forPurchase: true, forRenewal: true };
    });
    await savePackages(ctx, next);
    await renderPackageDetailScreen(ctx, pkg.id, {
      tone: 'success',
      text: t(ctx, 'admin_setting_saved_title'),
    });
  });

  // Cycle native Rebecca dataLimitResetStrategy
  registerAdminRoute(/^adm:pkg:rst:([a-zA-Z0-9_-]{1,48})$/u, async (ctx, match) => {
    const resolved = resolvePackageByToken(ctx, match![1]!);
    if (!resolved) {
      await renderPackagesListScreen(ctx, 1);
      return;
    }
    const order: readonly RebeccaDataLimitResetStrategy[] = [
      'no_reset',
      'day',
      'week',
      'month',
      'year',
    ];
    const { pkg, packages } = resolved;
    const curIdx = order.indexOf(pkg.dataLimitResetStrategy ?? 'no_reset');
    const nextStrategy = order[(curIdx + 1) % order.length]!;
    const next = packages.map((p) =>
      p.id === pkg.id ? { ...p, dataLimitResetStrategy: nextStrategy } : p
    );
    await savePackages(ctx, next);
    await renderPackageDetailScreen(ctx, pkg.id, {
      tone: 'success',
      text: t(ctx, 'admin_setting_saved_title'),
    });
  });

  registerAdminRoute(/^adm:pkg:mv:(up|dn):([a-zA-Z0-9_-]{1,48})$/u, async (ctx, match) => {
    const dir = match![1] === 'up' ? -1 : 1;
    const resolved = resolvePackageByToken(ctx, match![2]!);
    if (!resolved) {
      await renderPackagesListScreen(ctx, 1);
      return;
    }
    const { pkg, index: idx, packages: pkgs } = resolved;
    const target = idx + dir;
    if (idx >= 0 && target >= 0 && target < pkgs.length) {
      const [moved] = pkgs.splice(idx, 1);
      pkgs.splice(target, 0, moved!);
      await savePackages(ctx, pkgs);
    }
    await renderPackageDetailScreen(ctx, pkg.id);
  });

  registerAdminRoute(/^adm:pkg:cl:([a-zA-Z0-9_-]{1,48})$/u, async (ctx, match) => {
    const resolved = resolvePackageByToken(ctx, match![1]!);
    if (!resolved) {
      await renderPackagesListScreen(ctx, 1);
      return;
    }
    const { pkg: source, index: sourceIdx, packages: pkgs } = resolved;
    if (pkgs.length >= MAX_PACKAGE_COUNT) {
      await renderPackageDetailScreen(ctx, source.id, {
        tone: 'warning',
        text: t(ctx, 'admin_pkg_limit_reached', {
          count: localizedNumber(MAX_PACKAGE_COUNT, ctx),
        }),
      });
      return;
    }
    const suffix = t(ctx, 'admin_pkg_copy_suffix');
    let cloneName = `${source.name} ${suffix}`.trim();
    let copyCount = 2;
    while (hasDuplicatePackageName(pkgs, cloneName)) {
      cloneName = `${source.name} ${suffix} ${copyCount++}`.trim();
    }
    const clone: PackageOption = {
      ...source,
      id: capGeneratedPackageId(generatePackageId(cloneName, pkgs), pkgs),
      name: cloneName,
    };
    const next = [...pkgs.slice(0, sourceIdx + 1), clone, ...pkgs.slice(sourceIdx + 1)];
    await savePackages(ctx, next);
    const sourceInv = await ctx.services?.inventoryService
      ?.getPackageInventoryRecord(source.id)
      .catch(() => null);
    if (
      sourceInv &&
      (sourceInv.stockRemaining !== null || sourceInv.maxPurchasesPerUser !== null)
    ) {
      await ctx.services?.inventoryService
        ?.setPackageInventory(clone.id, {
          stockRemaining: sourceInv.stockRemaining,
          maxPurchasesPerUser: sourceInv.maxPurchasesPerUser,
        })
        .catch(() => undefined);
    }
    await renderPackageDetailScreen(ctx, clone.id, {
      tone: 'success',
      text: t(ctx, 'admin_setting_saved_title'),
    });
  });

  registerAdminRoute(/^adm:pkg:del:([a-zA-Z0-9_-]{1,48})$/u, async (ctx, match) => {
    const resolved = resolvePackageByToken(ctx, match![1]!);
    if (!resolved) {
      await renderPackagesListScreen(ctx, 1);
      return;
    }
    const { pkg, index } = resolved;
    const token = packageCallbackToken(pkg.id, index);
    const text = buildAdminScreen({
      emoji: '🗑️',
      title: t(ctx, 'admin_pkg_delete_title'),
      primary: {
        emoji: '📦',
        label: t(ctx, 'admin_pkg_name_label'),
        value: escapeTelegramMarkdown(pkg.name),
        inline: true,
      },
      footer: t(ctx, 'admin_pkg_delete_confirm', { name: escapeTelegramMarkdown(pkg.name) }),
    });
    await renderScreen(ctx, text, {
      parse_mode: 'Markdown',
      reply_markup: buildAdminConfirmKeyboard(ctx, {
        confirmCallback: callbackData('adm', 'pkg', 'del_ok', token),
        cancelCallback: callbackData('adm', 'pkg', 'v', token),
        confirmLabel: t(ctx, 'admin_pkg_delete_btn'),
      }),
    });
  });

  registerAdminRoute(/^adm:pkg:del_ok:([a-zA-Z0-9_-]{1,48})$/u, async (ctx, match) => {
    const resolved = resolvePackageByToken(ctx, match![1]!);
    if (!resolved) {
      await renderPackagesListScreen(ctx, 1);
      return;
    }
    const { pkg, packages } = resolved;
    const next = packages.filter((p) => p.id !== pkg.id);
    await savePackages(ctx, next);
    await ctx.services?.inventoryService?.deletePackageInventory(pkg.id).catch(() => undefined);
    await renderPackagesListScreen(ctx, 1, {
      tone: 'success',
      text: t(ctx, 'admin_setting_saved_title'),
    });
  });

  registerAdminRoute(/^adm:pkg:ul:(stk|lim):([a-zA-Z0-9_-]{1,48})$/u, async (ctx, match) => {
    if (!ctx.services) return;
    if (ctx.session) delete ctx.session.adminInput;
    const field = match![1]!;
    const resolved = resolvePackageByToken(ctx, match![2]!);
    if (!resolved) {
      await renderPackagesListScreen(ctx, 1);
      return;
    }
    const { pkg } = resolved;
    await ctx.services.inventoryService?.setPackageInventory(
      pkg.id,
      field === 'stk' ? { stockRemaining: null } : { maxPurchasesPerUser: null }
    );
    await renderPackageDetailScreen(ctx, pkg.id, {
      tone: 'success',
      text: t(ctx, 'admin_setting_saved_title'),
    });
  });

  // Package single-field edits via non-blocking adminInput
  const formatPkgFieldPrompt = (
    ctx: MenuContext,
    pkg: PackageOption,
    field: string,
    currentOverride?: string
  ): string => {
    const isFa = resolveContextLocale(ctx) === 'fa';
    if (field === 'fp') {
      return isFa
        ? `مبلغ قیمت خرید اول (تومان) را ارسال کنید، یا \`0\` برای حذف قیمت ویژه خرید اول.\nمقدار فعلی: ${pkg.firstPurchasePrice !== undefined ? localizedNumber(pkg.firstPurchasePrice, ctx) : '—'}`
        : `Send first-purchase price in Toman, or \`0\` to clear.\nCurrent: ${pkg.firstPurchasePrice ?? '—'}`;
    }
    if (field === 'hrs') {
      return isFa
        ? `مدت ساعتی بسته را بین \`1\` تا \`${MAX_DURATION_HOURS}\` ساعت وارد کنید، یا \`0\` برای غیرفعال‌سازی حالت ساعتی.\nمقدار فعلی: ${pkg.durationHours ?? '—'}`
        : `Send hourly duration (\`1\`–\`${MAX_DURATION_HOURS}\` hours), or \`0\` to use daily duration.\nCurrent: ${pkg.durationHours ?? '—'}`;
    }
    if (field === 'note') {
      return isFa
        ? 'متن یادداشت چک‌اوت (حداکثر ۵۰۰ کاراکتر) را ارسال کنید، یا `-` برای حذف یادداشت.'
        : 'Send the pre-checkout note (max 500 chars), or `-` to clear it.';
    }
    if (field === 'cur') {
      return isFa
        ? 'برای قیمت‌گذاری دلاری مقدار USDT را ارسال کنید (مثلاً `3.5` یا `USDT 3.5`)، یا کلمه `IRT` را برای بازگشت به تومان بفرستید.'
        : 'Send the USDT price (e.g. `3.5` or `USDT 3.5`), or send `IRT` to switch back to Toman pricing.';
    }
    if (field === 'net') {
      return isFa
        ? `محدودیت IP هم‌زمان و محدودیت سرعت (Kbps) را با \`|\` ارسال کنید (۰ = نامحدود).\nمثال: \`2 | 20480\`\nفعلی: \`${pkg.ipLimit ?? 0} | ${pkg.speedLimitKbps ?? 0}\``
        : `Send \`ipLimit | speedLimitKbps\` (\`0\` = unlimited).\nExample: \`2 | 20480\`\nCurrent: \`${pkg.ipLimit ?? 0} | ${pkg.speedLimitKbps ?? 0}\``;
    }
    const promptKeyMap: Record<string, string> = {
      name: 'admin_pkg_name_prompt',
      gb: 'admin_pkg_gb_prompt',
      days: 'admin_pkg_days_prompt',
      price: 'admin_pkg_price_prompt',
      stk: 'admin_pkg_stock_prompt',
      lim: 'admin_pkg_user_limit_prompt',
    };
    const currentVal =
      currentOverride ??
      (field === 'name'
        ? sanitizeTelegramInlineCode(pkg.name)
        : field === 'gb'
          ? localizedNumber(pkg.gbAmount, ctx)
          : field === 'days'
            ? localizedNumber(pkg.durationDays, ctx)
            : localizedNumber(pkg.price, ctx));
    return t(ctx, promptKeyMap[field]!, { current: currentVal });
  };

  registerAdminRoute(
    /^adm:pkg:ed:(name|gb|days|price|stk|lim|fp|hrs|note|cur|net):([a-zA-Z0-9_-]{1,48})$/u,
    async (ctx, match) => {
      const field = match![1]!;
      const resolved = resolvePackageByToken(ctx, match![2]!);
      if (!resolved) {
        await renderPackagesListScreen(ctx, 1);
        return;
      }
      const { pkg, index } = resolved;
      const id = pkg.id;
      const token = packageCallbackToken(id, index);
      let currentDisplay: string | undefined;
      if (field === 'stk' || field === 'lim') {
        const inv = await ctx.services?.inventoryService
          ?.getPackageInventoryRecord(id)
          .catch(() => null);
        const val =
          field === 'stk' ? (inv?.stockRemaining ?? null) : (inv?.maxPurchasesPerUser ?? null);
        currentDisplay = val === null ? t(ctx, 'unlimited') : localizedNumber(val, ctx);
      }
      await startAdminInput(ctx, {
        kind: 'pkg:edit_field',
        payload: { id, field, ...(currentDisplay !== undefined ? { currentDisplay } : {}) },
        returnRoute: callbackData('adm', 'pkg', 'v', token),
        promptText: buildAdminPromptScreen({
          emoji: '✏️',
          title: escapeTelegramMarkdown(pkg.name),
          body: formatPkgFieldPrompt(ctx, pkg, field, currentDisplay),
        }),
        ...(field === 'stk' || field === 'lim'
          ? {
              keyboard: adminInputCancelKeyboard(ctx, (kb) => {
                kb.text(
                  t(ctx, 'admin_panel_limit_unlimited_button'),
                  callbackData('adm', 'pkg', 'ul', field, token)
                ).row();
              }),
            }
          : {}),
      });
    }
  );

  registerAdminInputHandler('pkg:edit_field', async (ctx, text, state) => {
    const id = String(state.payload?.id ?? '');
    const field = String(state.payload?.field ?? '');
    const currentDisplay =
      typeof state.payload?.currentDisplay === 'string' ? state.payload.currentDisplay : undefined;
    const pkgs = loadPackages(ctx);
    const pkg = pkgs.find((p) => p.id === id);
    if (!pkg) return { status: 'done', redirectRoute: 'adm:pkg:p:1' };

    const retry = (errText: string) => ({
      status: 'retry' as const,
      promptText: buildAdminPromptScreen({
        emoji: '✏️',
        title: escapeTelegramMarkdown(pkg.name),
        body: formatPkgFieldPrompt(ctx, pkg, field, currentDisplay),
        error: errText,
      }),
    });

    if (field === 'name') {
      const trimmed = text.trim();
      if (trimmed.length < 1 || trimmed.length > 120) {
        return retry(t(ctx, 'admin_setting_invalid'));
      }
      const excludeIndex = pkgs.findIndex((p) => p.id === id);
      if (hasDuplicatePackageName(pkgs, trimmed, excludeIndex)) {
        return retry(t(ctx, 'admin_pkg_duplicate_name'));
      }
      await savePackages(
        ctx,
        pkgs.map((p) => (p.id === id ? { ...p, name: trimmed } : p))
      );
    } else if (field === 'gb') {
      const val = parsePosInt(text);
      if (val === undefined || val > MAX_GB_AMOUNT) return retry(t(ctx, 'admin_setting_invalid'));
      await savePackages(
        ctx,
        pkgs.map((p) => (p.id === id ? { ...p, gbAmount: val } : p))
      );
    } else if (field === 'days') {
      const val = parsePosInt(text);
      if (val === undefined || val > 3_650) return retry(t(ctx, 'admin_setting_invalid'));
      await savePackages(
        ctx,
        pkgs.map((p) => (p.id === id ? { ...p, durationDays: val } : p))
      );
    } else if (field === 'price') {
      const val = pkg.priceCurrency === 'USDT' ? parseNonNegInt(text) : parsePosInt(text);
      if (val === undefined || val > 1_000_000_000) return retry(t(ctx, 'admin_setting_invalid'));
      await savePackages(
        ctx,
        pkgs.map((p) => (p.id === id ? { ...p, price: val } : p))
      );
    } else if (field === 'fp') {
      const norm = normalizeInputDigits(text.trim());
      if (norm === '0' || norm === '-') {
        await savePackages(
          ctx,
          pkgs.map((p) => {
            if (p.id !== id) return p;
            const next = { ...p };
            delete next.firstPurchasePrice;
            return next;
          })
        );
      } else {
        const val = parsePosInt(norm);
        if (val === undefined || val > 1_000_000_000) return retry(t(ctx, 'admin_setting_invalid'));
        await savePackages(
          ctx,
          pkgs.map((p) => (p.id === id ? { ...p, firstPurchasePrice: val } : p))
        );
      }
    } else if (field === 'hrs') {
      const norm = normalizeInputDigits(text.trim());
      if (norm === '0' || norm === '-') {
        await savePackages(
          ctx,
          pkgs.map((p) => {
            if (p.id !== id) return p;
            const next = { ...p };
            delete next.durationHours;
            return next;
          })
        );
      } else {
        const val = parsePosInt(norm);
        if (val === undefined || val > MAX_DURATION_HOURS) {
          return retry(t(ctx, 'admin_setting_invalid'));
        }
        await savePackages(
          ctx,
          pkgs.map((p) => (p.id === id ? { ...p, durationHours: val } : p))
        );
      }
    } else if (field === 'note') {
      const trimmed = text.trim();
      if (trimmed === '-' || trimmed === '') {
        await savePackages(
          ctx,
          pkgs.map((p) => {
            if (p.id !== id) return p;
            const next = { ...p };
            delete next.checkoutNote;
            return next;
          })
        );
      } else if (trimmed.length > 500) {
        return retry(t(ctx, 'admin_setting_invalid'));
      } else {
        await savePackages(
          ctx,
          pkgs.map((p) => (p.id === id ? { ...p, checkoutNote: trimmed } : p))
        );
      }
    } else if (field === 'cur') {
      const norm = normalizeInputDigits(text.trim()).replace(/٫/gu, '.');
      if (/^(?:irt|تومان)$/iu.test(norm)) {
        await savePackages(
          ctx,
          pkgs.map((p) => {
            if (p.id !== id) return p;
            const next: PackageOption = {
              ...p,
              priceCurrency: 'IRT',
              price: p.price > 0 ? p.price : 10_000,
            };
            delete next.currencyPrice;
            return next;
          })
        );
      } else {
        const cleanedUsdt = norm
          .replace(/^usdt/iu, '')
          .replace(/usdt$/iu, '')
          .replace(/\$/gu, '')
          .trim();
        const parsedUsdt = Number(cleanedUsdt);
        if (
          !cleanedUsdt ||
          !Number.isFinite(parsedUsdt) ||
          parsedUsdt <= 0 ||
          parsedUsdt > 100_000
        ) {
          return retry(t(ctx, 'admin_setting_invalid'));
        }
        const roundedUsdt = Math.round(parsedUsdt * 10_000) / 10_000;
        await savePackages(
          ctx,
          pkgs.map((p) =>
            p.id === id ? { ...p, priceCurrency: 'USDT', currencyPrice: roundedUsdt } : p
          )
        );
      }
    } else if (field === 'net') {
      const parts = normalizeInputDigits(text.trim())
        .split('|')
        .map((s) => s.trim());
      if (parts.length !== 2) return retry(t(ctx, 'admin_setting_invalid'));
      const ipLimit = parseNonNegInt(parts[0]!);
      const speedLimitKbps = parseNonNegInt(parts[1]!);
      if (
        ipLimit === undefined ||
        ipLimit > 100 ||
        speedLimitKbps === undefined ||
        speedLimitKbps > 10_000_000
      ) {
        return retry(t(ctx, 'admin_setting_invalid'));
      }
      await savePackages(
        ctx,
        pkgs.map((p) => (p.id === id ? { ...p, ipLimit, speedLimitKbps } : p))
      );
    } else if (field === 'stk') {
      const norm = normalizeInputDigits(text.trim()).toLowerCase();
      const isUnlimited = ['-', 'unlimited', 'none', 'نامحدود'].includes(norm);
      const val = isUnlimited ? null : parseNonNegInt(text);
      if (!isUnlimited && (val === undefined || val === null || val > MAX_INVENTORY_VALUE)) {
        return retry(t(ctx, 'admin_setting_invalid'));
      }
      await ctx.services?.inventoryService?.setPackageInventory(id, { stockRemaining: val });
    } else if (field === 'lim') {
      const norm = normalizeInputDigits(text.trim()).toLowerCase();
      const isUnlimited = ['-', 'unlimited', 'none', 'نامحدود'].includes(norm);
      const val = isUnlimited ? null : parsePosInt(text);
      if (!isUnlimited && (val === undefined || val === null || val > MAX_INVENTORY_VALUE)) {
        return retry(t(ctx, 'admin_setting_invalid'));
      }
      await ctx.services?.inventoryService?.setPackageInventory(id, { maxPurchasesPerUser: val });
    }
    const updatedIdx = loadPackages(ctx).findIndex((p) => p.id === id);
    const redirectToken = packageCallbackToken(id, updatedIdx >= 0 ? updatedIdx : 0);
    return {
      status: 'done',
      redirectRoute: callbackData('adm', 'pkg', 'v', redirectToken),
      notice: { tone: 'success', text: t(ctx, 'admin_setting_saved_title') },
    };
  });

  // Package category assignment (paginated; compact index callbacks stay <= 64 bytes)
  registerAdminRoute(/^adm:pkg:cat:([a-zA-Z0-9_-]{1,48}):(\d+)$/u, async (ctx, match) => {
    if (!ctx.services) return;
    const reqPage = Number(match?.[2]) || 1;
    const resolved = resolvePackageByToken(ctx, match![1]!);
    if (!resolved) {
      await renderPackagesListScreen(ctx, 1);
      return;
    }
    const { pkg, index: pkgIdx } = resolved;
    const token = packageCallbackToken(pkg.id, pkgIdx);
    const cats = (await ctx.services.packageCategoryService?.listCategories(true)) ?? [];
    const totalPages = Math.max(1, Math.ceil(cats.length / CAT_PAGE_SIZE));
    const page = Math.min(Math.max(1, reqPage), totalPages);
    const startIdx = (page - 1) * CAT_PAGE_SIZE;
    const visible = cats.slice(startIdx, startIdx + CAT_PAGE_SIZE);

    const kb = new InlineKeyboard()
      .text(t(ctx, 'admin_pkg_no_category'), callbackData('adm', 'pkg', 'sc', pkgIdx, 'n'))
      .row();
    visible.forEach((c, offset) => {
      kb.text(
        truncateButtonLabel(`${c.icon ? `${c.icon} ` : ''}${c.name}`),
        callbackData('adm', 'pkg', 'sc', pkgIdx, startIdx + offset)
      ).row();
    });
    appendAdminPagination(kb, ctx, {
      page,
      totalPages,
      pageCallback: (p) => callbackData('adm', 'pkg', 'cat', token, p),
    });
    appendAdminFooterNav(kb, ctx, { backCallback: callbackData('adm', 'pkg', 'v', token) });

    await renderScreen(
      ctx,
      buildAdminScreen({
        emoji: '📂',
        title: t(ctx, 'admin_pkg_category_label'),
      }),
      { parse_mode: 'Markdown', reply_markup: kb }
    );
  });

  registerAdminRoute(/^adm:pkg:sc:(\d+):(n|\d+)$/u, async (ctx, match) => {
    if (!ctx.services) return;
    const pkgIdx = Number(match![1]);
    const pkgs = loadPackages(ctx);
    const targetPkg = pkgs[pkgIdx];
    if (!targetPkg) {
      await renderPackagesListScreen(ctx, 1);
      return;
    }
    let catId: string | undefined;
    if (match![2] !== 'n') {
      const cats = (await ctx.services.packageCategoryService?.listCategories(true)) ?? [];
      catId = cats[Number(match![2])]?.id;
    }
    const next = pkgs.map((p) => (p.id === targetPkg.id ? { ...p, categoryId: catId } : p));
    await savePackages(ctx, next);
    await renderPackageDetailScreen(ctx, targetPkg.id, {
      tone: 'success',
      text: t(ctx, 'admin_setting_saved_title'),
    });
  });

  registerAdminRoute(
    /^adm:pkg:setcat:([a-zA-Z0-9_-]{1,48}):([a-zA-Z0-9_-]{1,48})$/u,
    async (ctx, match) => {
      const resolved = resolvePackageByToken(ctx, match![1]!);
      if (!resolved) {
        await renderPackagesListScreen(ctx, 1);
        return;
      }
      const { pkg, packages } = resolved;
      const catId = match![2] === 'none' ? undefined : match![2]!;
      const next = packages.map((p) => (p.id === pkg.id ? { ...p, categoryId: catId } : p));
      await savePackages(ctx, next);
      await renderPackageDetailScreen(ctx, pkg.id, {
        tone: 'success',
        text: t(ctx, 'admin_setting_saved_title'),
      });
    }
  );

  // Package target panel/service picker (compact index callbacks stay <= 64 bytes)
  registerAdminRoute(/^adm:pkg:tgt:([a-zA-Z0-9_-]{1,48})$/u, async (ctx, match) => {
    if (!ctx.services) return;
    const resolved = resolvePackageByToken(ctx, match![1]!);
    if (!resolved) {
      await renderPackagesListScreen(ctx, 1);
      return;
    }
    const { pkg, index: pkgIdx } = resolved;
    const token = packageCallbackToken(pkg.id, pkgIdx);
    const panels = ctx.services.panelRegistry.listPanels();
    const kb = new InlineKeyboard()
      .text(t(ctx, 'admin_pkg_default_target'), callbackData('adm', 'pkg', 'st', pkgIdx, 'd', 0))
      .row();
    panels.forEach((panel, panelIdx) => {
      for (const svc of panel.services) {
        kb.text(
          truncateButtonLabel(`${panel.enabled ? '🟢' : '⚪'} ${panel.name} · ${svc.name}`),
          callbackData('adm', 'pkg', 'st', pkgIdx, panelIdx, svc.serviceId)
        ).row();
      }
    });
    appendAdminFooterNav(kb, ctx, { backCallback: callbackData('adm', 'pkg', 'v', token) });
    await renderScreen(
      ctx,
      buildAdminScreen({ emoji: '🖥️', title: t(ctx, 'admin_pkg_target_label') }),
      { parse_mode: 'Markdown', reply_markup: kb }
    );
  });

  registerAdminRoute(/^adm:pkg:st:(\d+):(d|\d+):(\d+)$/u, async (ctx, match) => {
    if (!ctx.services) return;
    const pkgIdx = Number(match![1]);
    const pkgs = loadPackages(ctx);
    const targetPkg = pkgs[pkgIdx];
    if (!targetPkg) {
      await renderPackagesListScreen(ctx, 1);
      return;
    }
    let panelId: string | undefined;
    let serviceId: number | undefined;
    if (match![2] !== 'd') {
      const panels = ctx.services.panelRegistry.listPanels();
      const panel = panels[Number(match![2])];
      if (panel) {
        panelId = panel.id;
        serviceId = Number(match![3]);
      }
    }
    const next = pkgs.map((p) => (p.id === targetPkg.id ? { ...p, panelId, serviceId } : p));
    await savePackages(ctx, next);
    await renderPackageDetailScreen(ctx, targetPkg.id, {
      tone: 'success',
      text: t(ctx, 'admin_setting_saved_title'),
    });
  });

  registerAdminRoute(
    /^adm:pkg:settgt:([a-z0-9_-]{1,64}):([a-z0-9_-]{1,40}):(\d+)$/u,
    async (ctx, match) => {
      const pkgId = match![1]!;
      const panelId = match![2] === 'default' ? undefined : match![2]!;
      const serviceId = panelId ? Number(match![3]) : undefined;
      const next = loadPackages(ctx).map((p) =>
        p.id === pkgId ? { ...p, panelId, serviceId } : p
      );
      await savePackages(ctx, next);
      await renderPackageDetailScreen(ctx, pkgId, {
        tone: 'success',
        text: t(ctx, 'admin_setting_saved_title'),
      });
    }
  );

  // Package creation via non-blocking adminDraft + adminInput (duplicate name checked at step 1!)
  registerAdminRoute('adm:pkg:add', async (ctx) => {
    const pkgs = loadPackages(ctx);
    if (pkgs.length >= MAX_PACKAGE_COUNT) {
      await renderPackagesListScreen(ctx, 1, {
        tone: 'warning',
        text: t(ctx, 'admin_pkg_limit_reached', {
          count: localizedNumber(MAX_PACKAGE_COUNT, ctx),
        }),
      });
      return;
    }
    if (ctx.session) {
      ctx.session.adminDraft = { kind: 'pkg_add' } satisfies PackageDraft;
    }
    await startAdminInput(ctx, {
      kind: 'pkg:add:step',
      payload: { step: 'name' },
      returnRoute: 'adm:pkg:p:1',
      promptText: buildAdminPromptScreen({
        emoji: '➕',
        title: t(ctx, 'admin_pkg_add'),
        body: t(ctx, 'admin_pkg_name_prompt', { current: '—' }),
      }),
    });
  });

  registerAdminInputHandler('pkg:add:step', async (ctx, rawText, state) => {
    const step = String(state.payload?.step ?? 'name');
    const draft = (ctx.session?.adminDraft as PackageDraft | undefined) ?? { kind: 'pkg_add' };
    const pkgs = loadPackages(ctx);

    const retry = (bodyKey: string, errKey: string) => ({
      status: 'retry' as const,
      promptText: buildAdminPromptScreen({
        emoji: '➕',
        title: t(ctx, 'admin_pkg_add'),
        body: t(ctx, bodyKey, { current: '—' }),
        error: t(ctx, errKey),
      }),
    });

    if (step === 'name') {
      const name = rawText.trim();
      if (name.length < 1 || name.length > 120)
        return retry('admin_pkg_name_prompt', 'admin_setting_invalid');
      if (hasDuplicatePackageName(pkgs, name))
        return retry('admin_pkg_name_prompt', 'admin_pkg_duplicate_name');
      draft.name = name;
      if (ctx.session) ctx.session.adminDraft = draft as unknown as Record<string, unknown>;
      await startAdminInput(ctx, {
        kind: 'pkg:add:step',
        payload: { step: 'gb' },
        returnRoute: 'adm:pkg:p:1',
        promptText: buildAdminPromptScreen({
          emoji: '➕',
          title: escapeTelegramMarkdown(name),
          body: t(ctx, 'admin_pkg_gb_prompt', { current: '—' }),
        }),
      });
      return { status: 'handled' };
    }

    if (step === 'gb') {
      const gb = parsePosInt(rawText);
      if (gb === undefined || gb > MAX_GB_AMOUNT)
        return retry('admin_pkg_gb_prompt', 'admin_setting_invalid');
      draft.gbAmount = gb;
      if (ctx.session) ctx.session.adminDraft = draft as unknown as Record<string, unknown>;
      await startAdminInput(ctx, {
        kind: 'pkg:add:step',
        payload: { step: 'days' },
        returnRoute: 'adm:pkg:p:1',
        promptText: buildAdminPromptScreen({
          emoji: '➕',
          title: escapeTelegramMarkdown(draft.name ?? t(ctx, 'admin_pkg_add')),
          body: t(ctx, 'admin_pkg_days_prompt', { current: '—' }),
        }),
      });
      return { status: 'handled' };
    }

    if (step === 'days') {
      const days = parsePosInt(rawText);
      if (days === undefined || days > 3_650)
        return retry('admin_pkg_days_prompt', 'admin_setting_invalid');
      draft.durationDays = days;
      if (ctx.session) ctx.session.adminDraft = draft as unknown as Record<string, unknown>;
      await startAdminInput(ctx, {
        kind: 'pkg:add:step',
        payload: { step: 'price' },
        returnRoute: 'adm:pkg:p:1',
        promptText: buildAdminPromptScreen({
          emoji: '➕',
          title: escapeTelegramMarkdown(draft.name ?? t(ctx, 'admin_pkg_add')),
          body: t(ctx, 'admin_pkg_price_prompt', { current: '—' }),
        }),
      });
      return { status: 'handled' };
    }

    const price = parsePosInt(rawText);
    if (price === undefined || price > 1_000_000_000) {
      return retry('admin_pkg_price_prompt', 'admin_setting_invalid');
    }
    const created: PackageOption = {
      id: capGeneratedPackageId(generatePackageId(draft.name ?? 'package', pkgs), pkgs),
      name: draft.name ?? 'Package',
      gbAmount: draft.gbAmount ?? 10,
      durationDays: draft.durationDays ?? 30,
      price,
      enabled: true,
    };
    const updatedPackages = [...pkgs, created];
    await savePackages(ctx, updatedPackages);
    if (ctx.session) delete ctx.session.adminDraft;
    return {
      status: 'done',
      redirectRoute: callbackData(
        'adm',
        'pkg',
        'v',
        packageCallbackToken(created.id, updatedPackages.length - 1)
      ),
      notice: { tone: 'success', text: t(ctx, 'admin_setting_saved_title') },
    };
  });

  // ── Categories ──
}
