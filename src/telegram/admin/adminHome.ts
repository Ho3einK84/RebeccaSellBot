import { InlineKeyboard } from 'grammy';
import { formatWebAppLaunchUrl } from '../../infra/appBasePath.js';
import {
  buildAdminScreen,
  buildBreadcrumb,
  buildRichHtmlScreen,
  buildStatusBadge,
  type AdminScreenNotice,
} from '../designSystem.js';
import { escapeTelegramHtml } from '../richHtml.js';
import {
  bidiAuto,
  bidiRtl,
  joinRtlSegments,
  localizedNumber,
  resolveContextLocale,
  t,
} from '../locale.js';
import type { MenuContext } from '../types.js';
import { renderScreen } from '../ui.js';
import { appendAdminFooterNav, markAdminContext, resetAdminNav } from './adminNav.js';
import { registerAdminRoute } from './adminRouter.js';
import { formatAdminStatsVersionValue, formatAdminVersionFooter } from '../versionBadge.js';

import {
  getCachedPanelHealth,
  invalidatePanelHealthCache,
  type CachedPanelHealth,
} from '../../domain/services/PanelHealthCache.js';

export { invalidatePanelHealthCache };

const PANEL_HEALTH_FAST_TIMEOUT_MS = 1_500;
const PANEL_HEALTH_STATS_TIMEOUT_MS = 4_000;

async function measurePanelHealth(
  ctx: MenuContext,
  timeoutMs: number,
  useCache: boolean
): Promise<CachedPanelHealth | null> {
  return getCachedPanelHealth(ctx.services?.panelRegistry, { timeoutMs, useCache });
}

export function buildAdminHomeKeyboard(
  ctx: MenuContext,
  counts: { pendingReceipts: number; openOrphans?: number; panelHealth: CachedPanelHealth | null }
): InlineKeyboard {
  const receiptsBase = t(ctx, 'admin_nav_receipts');
  const receiptsLabel =
    counts.pendingReceipts > 0
      ? `${receiptsBase} (${localizedNumber(counts.pendingReceipts, ctx)})`
      : receiptsBase;

  const panelsBase = t(ctx, 'admin_nav_panels');
  let panelsLabel = panelsBase;
  if (counts.panelHealth && counts.panelHealth.configured > 0) {
    const healthIcon = counts.panelHealth.allHealthy ? '🟢' : '⚠️';
    panelsLabel = `${panelsBase} (${healthIcon})`;
  }

  const kb = new InlineKeyboard()
    .text(receiptsLabel, 'adm:rcpt:q:1')
    .text(t(ctx, 'admin_menu_users'), 'adm:usr:p:1')
    .row()
    .text(t(ctx, 'admin_group_sales'), 'adm:sales')
    .text(panelsLabel, 'adm:pnl:p:1')
    .row()
    .text(t(ctx, 'admin_nav_messaging'), 'adm:msg')
    .text(t(ctx, 'admin_menu_stats'), 'adm:stats')
    .row()
    .text(t(ctx, 'admin_menu_settings'), 'adm:cfg');

  if (ctx.services?.webAppUrl) {
    kb.webApp(t(ctx, 'admin_nav_webapp_short'), formatWebAppLaunchUrl(ctx.services.webAppUrl));
  }
  kb.row().text(t(ctx, 'menu_back_main'), 'nav:home');
  return kb;
}

/** Render the sleek, 1-tap Command Center Admin Home screen (stateless). */
export async function renderAdminHomeScreen(
  ctx: MenuContext,
  notice?: AdminScreenNotice
): Promise<void> {
  markAdminContext(ctx);
  resetAdminNav(ctx.session);

  let dailyRevenue: number | undefined;
  let activeSubscriptions: number | undefined;

  const activePackages = ctx.services?.pricingService?.getPackages?.() ?? [];
  const [pendingRes, panelHealth, statsRes, fleetSnapshot, pkgInvRecords, unmatchedForApp] =
    await Promise.all([
      ctx.services?.walletService?.getPendingReceiptCount?.().catch(() => 0) ?? Promise.resolve(0),
      measurePanelHealth(ctx, PANEL_HEALTH_FAST_TIMEOUT_MS, true),
      ctx.services?.walletService?.getDashboardStats?.().catch(() => null) ?? Promise.resolve(null),
      ctx.services?.inventoryService?.getFleetCapacitySnapshot?.().catch(() => null) ??
        Promise.resolve(null),
      ctx.services?.inventoryService
        ?.getPackageInventoryRecords?.(activePackages.map((p) => p.id))
        .catch(() => null) ?? Promise.resolve(null),
      ctx.services?.automatedPaymentService?.getForAppUnmatchedCount?.().catch(() => 0) ??
        Promise.resolve(0),
    ]);

  let pendingReceipts = pendingRes ?? 0;
  if (statsRes) {
    dailyRevenue = statsRes.dailyRevenue;
    activeSubscriptions = statsRes.activeSubscriptions;
    if (pendingReceipts === 0 && statsRes.pendingReceipts > 0) {
      pendingReceipts = statsRes.pendingReceipts;
    }
  }

  const alerts: string[] = [];
  if (pendingReceipts > 0) {
    alerts.push(
      t(ctx, 'admin_home_alert_receipts', { count: localizedNumber(pendingReceipts, ctx) })
    );
  }
  if ((unmatchedForApp ?? 0) > 0) {
    alerts.push(
      t(ctx, 'admin_home_alert_forapp_unmatched', {
        count: localizedNumber(unmatchedForApp ?? 0, ctx),
      })
    );
  }
  if (panelHealth && panelHealth.configured > 0 && !panelHealth.allHealthy) {
    alerts.push(
      t(ctx, 'admin_home_alert_panels', {
        healthy: localizedNumber(panelHealth.healthy, ctx),
        total: localizedNumber(panelHealth.configured, ctx),
      })
    );
  }
  const fullCapacityCount =
    (fleetSnapshot?.summary.fullPanelsCount ?? 0) + (fleetSnapshot?.summary.fullServicesCount ?? 0);
  if (fullCapacityCount > 0) {
    alerts.push(
      t(ctx, 'admin_home_alert_capacity', { count: localizedNumber(fullCapacityCount, ctx) })
    );
  }
  const outOfStockPkgCount = pkgInvRecords
    ? activePackages.filter((pkg) => {
        const rec = pkgInvRecords.get(pkg.id);
        return rec && rec.stockRemaining !== null && rec.stockRemaining <= 0;
      }).length
    : 0;
  if (outOfStockPkgCount > 0) {
    alerts.push(
      t(ctx, 'admin_home_alert_out_of_stock', { count: localizedNumber(outOfStockPkgCount, ctx) })
    );
  }

  const pulseFields = [
    ...(dailyRevenue !== undefined
      ? [
          {
            label: t(ctx, 'admin_stats_today_label'),
            value: `${localizedNumber(dailyRevenue, ctx)} ${t(ctx, 'currency_toman')}`,
          },
        ]
      : []),
    ...(activeSubscriptions !== undefined
      ? [
          {
            label: t(ctx, 'admin_stats_active_label'),
            value: localizedNumber(activeSubscriptions, ctx),
          },
        ]
      : []),
    {
      label: t(ctx, 'admin_home_status_label'),
      value: alerts.length > 0 ? alerts.join(' · ') : t(ctx, 'admin_home_status_healthy'),
    },
  ];

  const text = buildAdminScreen({
    emoji: '🛠️',
    title: t(ctx, 'admin_home_title'),
    subtitle: t(ctx, 'admin_home_subtitle'),
    notice,
    sections: [{ fields: pulseFields }],
    footer: formatAdminVersionFooter(ctx),
  });

  await renderScreen(ctx, text, {
    parse_mode: 'Markdown',
    reply_markup: buildAdminHomeKeyboard(ctx, {
      pendingReceipts,
      panelHealth,
    }),
  });
}

/** Render live dashboard statistics & infrastructure health screen. */
export async function renderAdminStatsScreen(
  ctx: MenuContext,
  notice?: AdminScreenNotice
): Promise<void> {
  if (!ctx.services) return;
  markAdminContext(ctx);

  const dbStartedAt = performance.now();
  const [statsData, panelHealth] = await Promise.all([
    ctx.services.walletService.getDashboardStats().then((stats) => ({
      stats,
      latency: Math.max(0, Math.round(performance.now() - dbStartedAt)),
    })),
    measurePanelHealth(ctx, PANEL_HEALTH_STATS_TIMEOUT_MS, false),
  ]);

  const { stats, latency: dbLatency } = statsData;
  const panelHealthy = Boolean(panelHealth?.allHealthy);
  const panelLatency = panelHealth?.latencyMs ?? 0;

  const text = buildAdminScreen({
    emoji: '📊',
    title: t(ctx, 'admin_stats_title'),
    breadcrumb: buildBreadcrumb(t(ctx, 'admin_home_title'), t(ctx, 'admin_stats_title')),
    notice,
    primary: {
      emoji: '🧾',
      label: t(ctx, 'admin_stats_pending_receipts_label'),
      value: localizedNumber(stats.pendingReceipts, ctx),
      inline: true,
      emphasizeValue: true,
    },
    sections: [
      {
        emoji: '💳',
        title: t(ctx, 'admin_stats_revenue_section'),
        fields: [
          {
            label: t(ctx, 'admin_stats_today_label'),
            value: `${localizedNumber(stats.dailyRevenue, ctx)} ${t(ctx, 'currency_toman')}`,
          },
          {
            label: t(ctx, 'admin_stats_week_label'),
            value: `${localizedNumber(stats.weeklyRevenue, ctx)} ${t(ctx, 'currency_toman')}`,
          },
          {
            label: t(ctx, 'admin_stats_month_label'),
            value: `${localizedNumber(stats.monthlyRevenue, ctx)} ${t(ctx, 'currency_toman')}`,
          },
        ],
      },
      {
        emoji: '👥',
        title: t(ctx, 'admin_stats_customers_section'),
        fields: [
          {
            label: t(ctx, 'admin_stats_total_users_label'),
            value: localizedNumber(stats.totalUsers, ctx),
          },
          {
            label: t(ctx, 'admin_stats_total_sales_label'),
            value: `${localizedNumber(stats.totalSales, ctx)} ${t(ctx, 'currency_toman')}`,
          },
          {
            label: t(ctx, 'admin_stats_active_label'),
            value: localizedNumber(stats.activeSubscriptions, ctx),
          },
          {
            label: t(ctx, 'admin_stats_inactive_label'),
            value: localizedNumber(stats.inactiveSubscriptions, ctx),
          },
        ],
      },
      {
        emoji: '🎁',
        title: t(ctx, 'admin_stats_rewards_section'),
        fields: [
          {
            label: t(ctx, 'admin_stats_referral_label'),
            value: `${localizedNumber(stats.totalReferralBonus, ctx)} ${t(ctx, 'currency_toman')}`,
          },
          {
            label: t(ctx, 'admin_stats_cashback_label'),
            value: `${localizedNumber(stats.totalCashback, ctx)} ${t(ctx, 'currency_toman')}`,
          },
        ],
      },
      {
        emoji: '🩺',
        title: t(ctx, 'admin_stats_health_section'),
        fields: [
          {
            label: t(ctx, 'admin_stats_panel_label'),
            value: `${buildStatusBadge(ctx, panelHealthy ? 'healthy' : 'warning')} · ${localizedNumber(panelLatency, ctx)} ${t(ctx, 'admin_stats_latency_unit')}`,
          },
          {
            label: t(ctx, 'admin_stats_database_label'),
            value: `${buildStatusBadge(ctx, 'healthy')} · ${localizedNumber(dbLatency, ctx)} ${t(ctx, 'admin_stats_latency_unit')}`,
          },
          {
            label: t(ctx, 'admin_stats_version_label'),
            value: formatAdminStatsVersionValue(ctx),
          },
        ],
      },
    ],
  });

  const isFa = resolveContextLocale(ctx) === 'fa';
  const kb = new InlineKeyboard()
    .text(t(ctx, 'admin_broadcast_refresh_button'), 'adm:stats')
    .text(isFa ? '📈 گزارش ۷/۳۰ روزه' : '📈 7d/30d Analytics', 'adm:stats:rep:30d')
    .row();
  appendAdminFooterNav(kb, ctx, {
    backCallback: 'adm:home',
    backLabel: t(ctx, 'admin_menu_back_to_admin'),
  });

  await renderScreen(ctx, text, { parse_mode: 'Markdown', reply_markup: kb });
}

/** Render detailed 7d / 30d / 90d Rich HTML analytics report in Telegram. */
export async function renderAdminAnalyticsReportScreen(
  ctx: MenuContext,
  range: '7d' | '30d' | '90d' = '30d'
): Promise<void> {
  if (!ctx.services?.analyticsService) {
    await renderAdminStatsScreen(ctx);
    return;
  }
  markAdminContext(ctx);
  const isFa = resolveContextLocale(ctx) === 'fa';
  const report = await ctx.services.analyticsService.getReport(range);
  const totalRev = report.dailySeries.reduce((s, d) => s + d.revenue, 0);
  const totalTopups = report.dailySeries.reduce((s, d) => s + d.topups, 0);
  const totalUsers = report.dailySeries.reduce((s, d) => s + d.newUsers, 0);
  const totalPurchases = report.dailySeries.reduce((s, d) => s + d.purchases, 0);
  const trialPct =
    report.funnel.trialClaims > 0
      ? Math.round((report.funnel.trialConverted / report.funnel.trialClaims) * 100)
      : 0;
  const rangeLabel =
    range === '7d'
      ? isFa
        ? '۷ روز اخیر'
        : 'Last 7 Days'
      : range === '90d'
        ? isFa
          ? '۹۰ روز اخیر'
          : 'Last 90 Days'
        : isFa
          ? '۳۰ روز اخیر'
          : 'Last 30 Days';

  const formatPackageLabel = (rawName: string): string => {
    const trimmed = rawName.trim();
    if (!trimmed) return '—';
    const specMatch = /^(\d+(?:\.\d+)?)\s*GB\s*[·•/-]\s*(\d+)\s*d$/iu.exec(trimmed);
    if (specMatch) {
      const gb = Number(specMatch[1]);
      const days = Number(specMatch[2]);
      if (isFa) {
        return `${localizedNumber(gb, ctx)} گیگ · ${localizedNumber(days, ctx)} روز`;
      }
      return `${localizedNumber(gb, ctx)} GB · ${localizedNumber(days, ctx)}d`;
    }
    if (isFa) {
      if (trimmed === 'Renewal') return 'تمدید سرویس';
      if (trimmed === 'New Config') return 'سرویس جدید';
    }
    return trimmed;
  };

  const topPkgsHtml =
    report.topPackages.length > 0
      ? report.topPackages
          .slice(0, 6)
          .map((p, idx) => {
            const labelHtml = `<b>${escapeTelegramHtml(formatPackageLabel(p.packageName))}</b>`;
            const countText = `${localizedNumber(p.count, ctx)}${isFa ? ' فروش' : '×'}`;
            const revText = `(${localizedNumber(p.revenue, ctx)} ${escapeTelegramHtml(t(ctx, 'currency_toman'))})`;
            if (isFa) {
              return `${localizedNumber(idx + 1, ctx)}.\u200f ${joinRtlSegments([bidiAuto(labelHtml), bidiRtl(`${countText} ${revText}`)], ' — ')}`;
            }
            return `${localizedNumber(idx + 1, ctx)}. ${labelHtml} — ${countText} ${revText}`;
          })
          .join('\n')
      : isFa
        ? 'فروشی در این بازه ثبت نشده است.'
        : 'No sales recorded in this range.';

  const localizeMethodLabel = (method: string): string => {
    if (method === 'forapp_card') return isFa ? 'کارت‌به‌کارت خودکار' : 'Auto Card (ForApp)';
    if (method === 'manual_receipt') return isFa ? 'رسید دستی' : 'Manual Receipt';
    if (method === 'nowpayments') return isFa ? 'رمزارز (NOWPayments)' : 'Crypto (NOWPayments)';
    if (method === 'wallet_purchase') return isFa ? 'خرید از کیف پول' : 'Wallet Purchase';
    return method;
  };

  const paymentsHtml =
    report.paymentBreakdown.length > 0
      ? report.paymentBreakdown
          .map((pm) => {
            const methodHtml = `<b>${escapeTelegramHtml(localizeMethodLabel(pm.method))}</b>`;
            const countText = `${localizedNumber(pm.count, ctx)} ${isFa ? 'تراکنش' : 'tx'}`;
            const amtText = `${localizedNumber(pm.amount, ctx)} ${escapeTelegramHtml(t(ctx, 'currency_toman'))}`;
            if (isFa) {
              return `• ${bidiAuto(methodHtml)}\u200f: \u200f${joinRtlSegments([bidiRtl(countText), bidiRtl(amtText)])}`;
            }
            return `• ${methodHtml}: ${countText} · ${amtText}`;
          })
          .join('\n')
      : '—';

  const flowArrow = isFa ? '←' : '→';
  const pctSign = isFa ? '٪' : '%';
  const html = buildRichHtmlScreen({
    emoji: '📈',
    title: isFa ? `گزارش تحلیلی (${rangeLabel})` : `Analytics Report (${rangeLabel})`,
    breadcrumb: `${t(ctx, 'admin_home_title')} › ${t(ctx, 'admin_menu_stats')}`,
    direction: isFa ? 'rtl' : 'ltr',
    sections: [
      {
        emoji: '💰',
        title: isFa ? 'خلاصه عملکرد' : 'Period Summary',
        fields: [
          {
            label: isFa ? 'درآمد فروش' : 'Sales Revenue',
            value: `${localizedNumber(totalRev, ctx)} ${t(ctx, 'currency_toman')}`,
          },
          {
            label: isFa ? 'شارژ کیف پول' : 'Wallet Top-ups',
            value: `${localizedNumber(totalTopups, ctx)} ${t(ctx, 'currency_toman')}`,
          },
          {
            label: isFa ? 'تعداد خریدها' : 'Purchases',
            value: localizedNumber(totalPurchases, ctx),
          },
          {
            label: isFa ? 'کاربران جدید' : 'New Users',
            value: localizedNumber(totalUsers, ctx),
          },
        ],
      },
      {
        emoji: '🔎',
        title: isFa ? 'قیف تبدیل و تعامل' : 'Conversion Funnel',
        fields: [
          {
            label: isFa ? 'استارت / وب‌اپ' : 'Starts / WebApp',
            value: `${localizedNumber(report.funnel.botStarts, ctx)} / ${localizedNumber(report.funnel.webappOpens, ctx)}`,
          },
          {
            label: isFa ? 'فروشگاه ← تسویه ← خرید' : 'Shop → Checkout → Paid',
            value: `${localizedNumber(report.funnel.shopEnters, ctx)} ${flowArrow} ${localizedNumber(report.funnel.checkoutStarts, ctx)} ${flowArrow} ${localizedNumber(report.funnel.purchaseConfirms, ctx)}`,
          },
          {
            label: isFa ? 'تست ← تبدیل به خرید' : 'Trials → Paid',
            value: `${localizedNumber(report.funnel.trialClaims, ctx)} ${flowArrow} ${localizedNumber(report.funnel.trialConverted, ctx)} (${localizedNumber(trialPct, ctx)}${pctSign})`,
          },
          {
            label: isFa ? 'گردونه / معرفی' : 'Wheel / Referrals',
            value: `${localizedNumber(report.funnel.wheelSpins, ctx)} / ${localizedNumber(report.funnel.referralSignups, ctx)}`,
          },
        ],
      },
      {
        emoji: '📦',
        title: isFa ? 'پرفروش‌ترین بسته‌ها' : 'Top Packages',
        expandable: true,
        bodyHtml: topPkgsHtml,
      },
      {
        emoji: '💳',
        title: isFa ? 'تفکیک روش‌های پرداخت' : 'Payment Methods',
        expandable: true,
        bodyHtml: paymentsHtml,
      },
    ],
  });

  const label7d = isFa ? '۷ روز' : '7d';
  const label30d = isFa ? '۳۰ روز' : '30d';
  const label90d = isFa ? '۹۰ روز' : '90d';
  const kb = new InlineKeyboard()
    .text(range === '7d' ? `• ${label7d} •` : label7d, 'adm:stats:rep:7d')
    .text(range === '30d' ? `• ${label30d} •` : label30d, 'adm:stats:rep:30d')
    .text(range === '90d' ? `• ${label90d} •` : label90d, 'adm:stats:rep:90d')
    .row();
  appendAdminFooterNav(kb, ctx, {
    backCallback: 'adm:stats',
    backLabel: t(ctx, 'admin_menu_stats'),
    showHome: true,
  });

  await renderScreen(ctx, html, { parse_mode: 'HTML', reply_markup: kb });
}

/** Build the symmetric 3×2 Sales & Storefront Hub keyboard. */
export function buildAdminSalesHubKeyboard(ctx: MenuContext): InlineKeyboard {
  const isFa = resolveContextLocale(ctx) === 'fa';
  const kb = new InlineKeyboard()
    .text(t(ctx, 'admin_sales_packages_button'), 'adm:pkg:p:1')
    .text(t(ctx, 'admin_sales_custom_volume_button'), 'adm:cv')
    .row()
    .text(t(ctx, 'admin_menu_promo_codes'), 'adm:prm:p:1')
    .text(t(ctx, 'admin_sales_discounts_button'), 'adm:dsc:p:1')
    .row()
    .text(t(ctx, 'admin_sales_trial_button'), 'adm:trl')
    .text(t(ctx, 'admin_sales_growth_button'), 'adm:grw')
    .row()
    .text(t(ctx, 'admin_sales_addons_button'), 'adm:add')
    .text(t(ctx, 'admin_groups_button'), 'adm:grp:l')
    .row()
    .text(isFa ? '🎁 هدیه خرید و تمدید' : '🎁 Purchase & Renewal Gifts', 'adm:pgft:m')
    .row();
  return appendAdminFooterNav(kb, ctx, {
    backCallback: 'adm:home',
    backLabel: t(ctx, 'admin_menu_back_to_admin'),
  });
}

/** Render Sales & Storefront Hub screen. */
export async function renderAdminSalesHub(
  ctx: MenuContext,
  notice?: AdminScreenNotice
): Promise<void> {
  markAdminContext(ctx);
  const ts = ctx.services?.translationService;
  const packageCount = ctx.services?.pricingService?.getPackages?.().length ?? 0;
  const customOn = ts?.getSettingBool?.('custom_volume_enabled', false) ?? false;
  const trialOn = ts?.getSettingBool?.('trial_enabled', false) ?? false;
  const wheelOn = ts?.getSettingBool?.('lucky_wheel_enabled', false) ?? false;

  const text = buildAdminScreen({
    emoji: '🛍️',
    title: t(ctx, 'admin_sales_title'),
    breadcrumb: buildBreadcrumb(t(ctx, 'admin_home_title'), t(ctx, 'admin_sales_title')),
    notice,
    sections: [
      {
        fields: [
          {
            label: t(ctx, 'admin_sales_packages_count_label'),
            value: localizedNumber(packageCount, ctx),
          },
          {
            label: t(ctx, 'admin_sales_custom_volume_label'),
            value: buildStatusBadge(ctx, customOn ? 'active' : 'inactive'),
          },
          {
            label: t(ctx, 'admin_sales_trial_label'),
            value: buildStatusBadge(ctx, trialOn ? 'active' : 'inactive'),
          },
          {
            label: t(ctx, 'admin_sales_wheel_label'),
            value: buildStatusBadge(ctx, wheelOn ? 'active' : 'inactive'),
          },
        ],
      },
    ],
  });

  await renderScreen(ctx, text, {
    parse_mode: 'Markdown',
    reply_markup: buildAdminSalesHubKeyboard(ctx),
  });
}

/** Build the unified Settings Hub keyboard. */
export function buildAdminSettingsHubKeyboard(ctx: MenuContext): InlineKeyboard {
  const isFa = resolveContextLocale(ctx) === 'fa';
  const kb = new InlineKeyboard()
    .text(t(ctx, 'admin_cfg_general_button'), 'adm:cfg:gen')
    .text(t(ctx, 'admin_cfg_payment_button'), 'adm:cfg:pay')
    .row()
    .text(t(ctx, 'admin_cfg_service_button'), 'adm:cfg:svc')
    .text(t(ctx, 'admin_menu_texts'), 'adm:txt:hub')
    .row()
    .text(isFa ? '📣 گروه گزارش و بکاپ' : '📣 Report Group & Backup', 'adm:rg:m')
    .row()
    .text(isFa ? '📖 آموزش اتصال دستگاه‌ها' : '📖 Device Tutorials', 'adm:tut:m')
    .text(t(ctx, 'admin_menu_webapp_settings'), 'adm:cfg:web')
    .row()
    .text(t(ctx, 'admin_fj_menu_button'), 'adm:cfg:fj')
    .text(t(ctx, 'admin_cfg_admins_support_button'), 'adm:cfg:adm')
    .row()
    .text(isFa ? '📋 لاگ ممیزی سراسری' : '📋 Global Audit Log', 'adm:aud:p:1')
    .text(isFa ? '🧹 پاکسازی و نگهداری' : '🧹 Cleanup Center', 'adm:cln')
    .row();
  return appendAdminFooterNav(kb, ctx, {
    backCallback: 'adm:home',
    backLabel: t(ctx, 'admin_menu_back_to_admin'),
  });
}

/** Render unified Settings Hub screen (eliminating the redundant 2-layer System -> Settings nest). */
export async function renderAdminSettingsHub(
  ctx: MenuContext,
  notice?: AdminScreenNotice
): Promise<void> {
  markAdminContext(ctx);
  const ts = ctx.services?.translationService;
  const isFa = resolveContextLocale(ctx) === 'fa';
  const botEnabled = ts?.getSettingBool?.('bot_enabled', true) ?? true;
  const webAppActive = Boolean(ctx.services?.webAppUrl);
  const fjScope = ctx.services?.forcedJoinService?.getScope?.() ?? 'off';
  const rgCfg = ctx.services?.reportGroupService?.getConfig?.();
  const backupOn = rgCfg?.backup.enabled ?? ts?.getSettingBool?.('backup_enabled', false) ?? false;
  const backupHours =
    rgCfg?.backup.intervalHours ?? ts?.getSettingNum?.('backup_interval_hours', 24) ?? 24;
  const reportsOn = rgCfg ? rgCfg.enabled && Boolean(rgCfg.chatId) : false;
  const hasGroup = Boolean(
    rgCfg?.chatId ||
    ts?.getSetting?.('report_group_chat_id', '').trim() ||
    ts?.getSetting?.('backup_target_chat_id', '').trim()
  );

  const opsGroupStatus = !hasGroup
    ? buildStatusBadge(ctx, 'inactive')
    : reportsOn && backupOn
      ? buildStatusBadge(
          ctx,
          'active',
          isFa
            ? `کامل · بکاپ هر ${localizedNumber(backupHours, ctx)} ساعت`
            : `Full · Backup / ${backupHours}h`
        )
      : backupOn
        ? buildStatusBadge(
            ctx,
            'active',
            isFa
              ? `فقط بکاپ · هر ${localizedNumber(backupHours, ctx)} ساعت`
              : `Backup Only · ${backupHours}h`
          )
        : reportsOn
          ? buildStatusBadge(ctx, 'active', isFa ? 'فقط گزارش' : 'Reports Only')
          : rgCfg?.dailyReportEnabled
            ? buildStatusBadge(ctx, 'active', isFa ? 'فقط گزارش روزانه' : 'Daily Digest Only')
            : buildStatusBadge(ctx, 'warning', isFa ? 'متصل (متوقف)' : 'Linked (Paused)');

  const text = buildAdminScreen({
    emoji: '⚙️',
    title: t(ctx, 'admin_menu_settings'),
    breadcrumb: buildBreadcrumb(t(ctx, 'admin_home_title'), t(ctx, 'admin_menu_settings')),
    notice,
    sections: [
      {
        fields: [
          {
            label: t(ctx, 'admin_setting_bot_enabled'),
            value: buildStatusBadge(ctx, botEnabled ? 'active' : 'inactive'),
          },
          {
            label: isFa ? 'گروه گزارش و بکاپ' : 'Report Group & Backup',
            value: opsGroupStatus,
          },
          {
            label: t(ctx, 'admin_fj_title'),
            value: buildStatusBadge(ctx, fjScope === 'off' ? 'inactive' : 'active'),
          },
          {
            label: t(ctx, 'admin_menu_webapp_settings'),
            value: buildStatusBadge(ctx, webAppActive ? 'active' : 'inactive'),
          },
        ],
      },
    ],
    footer: formatAdminVersionFooter(ctx),
  });

  await renderScreen(ctx, text, {
    parse_mode: 'Markdown',
    reply_markup: buildAdminSettingsHubKeyboard(ctx),
  });
}

/** Render unified Messaging & Broadcast Hub screen. */
export async function renderAdminMessagingHub(
  ctx: MenuContext,
  notice?: AdminScreenNotice
): Promise<void> {
  markAdminContext(ctx);
  const [recent, giftRecent] = await Promise.all([
    ctx.services?.broadcastService
      ?.listRecentJobs?.(1, 3)
      .catch(() => ({ items: [], total: 0, page: 1, totalPages: 1, activeCount: 0 })),
    ctx.services?.bulkGiftService
      ?.listRecentJobs?.(1, 3)
      .catch(() => ({ items: [], total: 0, page: 1, totalPages: 1, activeCount: 0 })),
  ]);
  const activeCount = recent?.activeCount ?? 0;
  const totalJobs = recent?.total ?? 0;
  const activeGiftCount = giftRecent?.activeCount ?? 0;

  const jobsLabel =
    activeCount > 0
      ? `${t(ctx, 'admin_msg_jobs_button')} (${localizedNumber(activeCount, ctx)})`
      : t(ctx, 'admin_msg_jobs_button');
  const giftLabel =
    activeGiftCount > 0
      ? `${t(ctx, 'admin_gift_menu_button')} (${localizedNumber(activeGiftCount, ctx)})`
      : t(ctx, 'admin_gift_menu_button');

  const text = buildAdminScreen({
    emoji: '📣',
    title: t(ctx, 'admin_nav_messaging'),
    breadcrumb: buildBreadcrumb(t(ctx, 'admin_home_title'), t(ctx, 'admin_nav_messaging')),
    notice,
    sections: [
      {
        fields: [
          {
            label: t(ctx, 'admin_msg_active_jobs_label'),
            value:
              activeCount > 0
                ? buildStatusBadge(ctx, 'pending', localizedNumber(activeCount, ctx))
                : localizedNumber(0, ctx),
          },
          {
            label: t(ctx, 'admin_msg_total_jobs_label'),
            value: localizedNumber(totalJobs, ctx),
          },
          {
            label: t(ctx, 'admin_gift_active_jobs_label'),
            value:
              activeGiftCount > 0
                ? buildStatusBadge(ctx, 'pending', localizedNumber(activeGiftCount, ctx))
                : localizedNumber(0, ctx),
          },
        ],
      },
    ],
  });

  const isFa = resolveContextLocale(ctx) === 'fa';
  const kb = new InlineKeyboard()
    .text(t(ctx, 'admin_menu_broadcast'), 'adm:msg:bcast')
    .text(t(ctx, 'admin_menu_direct_message'), 'adm:msg:dm')
    .row()
    .text(giftLabel, 'adm:msg:gift')
    .text(jobsLabel, 'adm:msg:jobs:1')
    .row()
    .text(isFa ? '📢 کانال‌ها و پست‌ها' : '📢 Channels & Posts', 'adm:ch:list')
    .row();
  appendAdminFooterNav(kb, ctx, {
    backCallback: 'adm:home',
    backLabel: t(ctx, 'admin_menu_back_to_admin'),
  });

  await renderScreen(ctx, text, { parse_mode: 'Markdown', reply_markup: kb });
}

/** Register core hub routes (`adm:home`, `adm:stats`, `adm:sales`, `adm:cfg`, `adm:msg`). */
export function registerAdminHomeRoutes(): void {
  registerAdminRoute('adm:home', async (ctx, _match, notice) => {
    await renderAdminHomeScreen(ctx, notice);
  });
  registerAdminRoute('adm:stats', async (ctx, _match, notice) => {
    await renderAdminStatsScreen(ctx, notice);
  });
  registerAdminRoute(/^adm:stats:rep:(7d|30d|90d)$/u, async (ctx, match) => {
    await renderAdminAnalyticsReportScreen(ctx, (match?.[1] as '7d' | '30d' | '90d') ?? '30d');
  });
  registerAdminRoute('adm:sales', async (ctx, _match, notice) => {
    await renderAdminSalesHub(ctx, notice);
  });
  registerAdminRoute('adm:cfg', async (ctx, _match, notice) => {
    await renderAdminSettingsHub(ctx, notice);
  });
  registerAdminRoute('adm:msg', async (ctx, _match, notice) => {
    await renderAdminMessagingHub(ctx, notice);
  });
}
