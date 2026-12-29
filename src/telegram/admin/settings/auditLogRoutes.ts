import { InlineKeyboard } from 'grammy';
import { localizedNumber, resolveContextLocale, t } from '../../locale.js';
import { escapeTelegramMarkdown } from '../../rendering.js';
import {
  buildAdminEmptyState,
  buildAdminScreen,
  buildBreadcrumb,
  renderScreen,
  type AdminScreenNotice,
} from '../../ui.js';
import type { MenuContext } from '../../types.js';
import { appendAdminFooterNav, markAdminContext } from '../adminNav.js';
import { registerAdminRoute } from '../adminRouter.js';

const AUDIT_PAGE_SIZE = 8;

const AUDIT_ACTION_LABELS: Readonly<Record<string, { fa: string; en: string; emoji: string }>> = {
  topup_receipt_approved: { fa: 'تأیید فیش واریزی', en: 'Receipt Approved', emoji: '✅' },
  topup_receipt_rejected: { fa: 'رد فیش واریزی', en: 'Receipt Rejected', emoji: '❌' },
  topup_receipt_voided: { fa: 'ابطال رسید', en: 'Receipt Voided', emoji: '🚫' },
  admin_balance_adjustment: { fa: 'تغییر موجودی دستی', en: 'Balance Adjustment', emoji: '💳' },
  admin_config_renewed: { fa: 'تمدید سرویس (ادمین)', en: 'Admin Config Renew', emoji: '🔄' },
  admin_config_created: { fa: 'ساخت سرویس (ادمین)', en: 'Admin Config Create', emoji: '➕' },
  admin_config_deleted: { fa: 'حذف سرویس (ادمین)', en: 'Admin Config Delete', emoji: '🗑️' },
  admin_config_transferred: {
    fa: 'انتقال سرویس (ادمین)',
    en: 'Admin Config Transfer',
    emoji: '🔁',
  },
  admin_activate_next_plan: { fa: 'فعال‌سازی پلن رزرو', en: 'Activate Next Plan', emoji: '⏭️' },
  admin_update_report_group: { fa: 'تنظیمات گروه گزارش', en: 'Report Group Updated', emoji: '📣' },
  admin_auto_create_report_topics: {
    fa: 'ساخت خودکار تاپیک‌های گزارش',
    en: 'Report Topics Auto-Created',
    emoji: '✨',
  },
  admin_send_daily_report_now: {
    fa: 'ارسال فوری گزارش روزانه',
    en: 'Daily Report Sent',
    emoji: '📊',
  },
  admin_update_tutorials: { fa: 'ویرایش آموزش اتصال', en: 'Tutorials Updated', emoji: '📖' },
  admin_reset_tutorials: { fa: 'بازنشانی آموزش اتصال', en: 'Tutorials Reset', emoji: '🔄' },
  admin_create_purchase_gift: { fa: 'ساخت هدیه خرید', en: 'Purchase Gift Created', emoji: '🎁' },
  admin_update_purchase_gift: { fa: 'ویرایش هدیه خرید', en: 'Purchase Gift Updated', emoji: '🎁' },
  admin_delete_purchase_gift: { fa: 'حذف هدیه خرید', en: 'Purchase Gift Deleted', emoji: '🗑️' },
  admin_approve_referral_fraud_flag: {
    fa: 'تأیید گزارش ضدتقلب رفرال',
    en: 'Referral Fraud Approved',
    emoji: '✅',
  },
  admin_reject_referral_fraud_flag: {
    fa: 'رد گزارش ضدتقلب رفرال',
    en: 'Referral Fraud Rejected',
    emoji: '🚫',
  },
  admin_set_card_payment_policy: {
    fa: 'سیاست کارت‌به‌کارت کاربر',
    en: 'Card Policy Updated',
    emoji: '🛡️',
  },
  user_banned: { fa: 'مسدودسازی کاربر', en: 'User Banned', emoji: '⛔' },
  user_unbanned: { fa: 'رفع مسدودی کاربر', en: 'User Unbanned', emoji: '🟢' },
  refund_processed: { fa: 'عودت وجه سرویس', en: 'Refund Processed', emoji: '💸' },
  forapp_deposit_matched: { fa: 'واریز خودکار ForApp', en: 'ForApp Matched', emoji: '⚡' },
  nowpayments_topup_completed: {
    fa: 'واریز NOWPayments',
    en: 'NOWPayments Completed',
    emoji: '🪙',
  },
};

function formatAuditActionTitle(action: string, isFa: boolean): string {
  const entry = AUDIT_ACTION_LABELS[action];
  if (entry) return `${entry.emoji} ${isFa ? entry.fa : entry.en}`;
  return `📝 \`${escapeTelegramMarkdown(action)}\``;
}

function formatShortTimestamp(raw: Date | string, isFa: boolean): string {
  const d = raw instanceof Date ? raw : new Date(raw);
  if (Number.isNaN(d.getTime())) return '—';
  try {
    return new Intl.DateTimeFormat(isFa ? 'fa-IR' : 'en-GB', {
      month: '2-digit',
      day: '2-digit',
      hour: '2-digit',
      minute: '2-digit',
      hour12: false,
    }).format(d);
  } catch {
    return d.toISOString().slice(5, 16).replace('T', ' ');
  }
}

export async function renderGlobalAuditLogScreen(
  ctx: MenuContext,
  page = 1,
  actionFilter = 'all',
  notice?: AdminScreenNotice
): Promise<void> {
  const userService = ctx.services?.userService;
  if (!userService || typeof userService.listGlobalAuditLogs !== 'function') {
    const isFa = resolveContextLocale(ctx) === 'fa';
    await renderScreen(
      ctx,
      buildAdminEmptyState(
        '📋',
        isFa ? 'لاگ ممیزی سراسری' : 'Global Audit Log',
        isFa ? 'سرویس لاگ ممیزی در دسترس نیست.' : 'Audit log service unavailable.'
      ),
      { parse_mode: 'Markdown' }
    );
    return;
  }

  markAdminContext(ctx);
  const isFa = resolveContextLocale(ctx) === 'fa';
  const safePage = Math.max(1, Math.trunc(page));
  const cleanFilter = actionFilter && actionFilter !== 'all' ? actionFilter : undefined;

  const res = await userService.listGlobalAuditLogs({
    ...(cleanFilter ? { action: cleanFilter } : {}),
    page: safePage,
    limit: AUDIT_PAGE_SIZE,
  });

  const fields =
    res.logs.length > 0
      ? res.logs.map((row) => {
          const ts = formatShortTimestamp(row.createdAt, isFa);
          const actorStr =
            row.actorTelegramId === 0 ? (isFa ? 'سیستم' : 'System') : `\`${row.actorTelegramId}\``;
          const targetStr =
            row.targetTelegramId && row.targetTelegramId > 0
              ? ` ← \`${row.targetTelegramId}\``
              : '';
          return {
            label: `${formatAuditActionTitle(row.action, isFa)} (${ts})`,
            value: `${isFa ? 'عامل' : 'By'}: ${actorStr}${targetStr}`,
          };
        })
      : [
          {
            label: isFa ? 'وضعیت' : 'Status',
            value: isFa ? 'هیچ رویدادی یافت نشد.' : 'No audit events found.',
          },
        ];

  const text = buildAdminScreen({
    emoji: '📋',
    title: isFa ? 'لاگ ممیزی سراسری (Audit Log)' : 'Global Audit Log Explorer',
    breadcrumb: buildBreadcrumb(
      t(ctx, 'admin_home_title'),
      t(ctx, 'admin_menu_settings'),
      isFa ? 'لاگ ممیزی' : 'Audit Logs'
    ),
    notice,
    primary: {
      emoji: '🗂️',
      label: isFa ? 'کل رویدادها' : 'Total Events',
      value: `${localizedNumber(res.total, ctx)} · ${isFa ? 'صفحه' : 'Page'} ${localizedNumber(res.page, ctx)}/${localizedNumber(res.totalPages, ctx)}`,
      inline: true,
    },
    sections: [{ fields }],
  });

  const kb = new InlineKeyboard();
  const quickFilters: Array<{ key: string; labelFa: string; labelEn: string }> = [
    { key: 'all', labelFa: 'همه', labelEn: 'All' },
    { key: 'topup_receipt_approved', labelFa: 'رسیدها', labelEn: 'Receipts' },
    { key: 'admin_balance_adjustment', labelFa: 'موجودی', labelEn: 'Balance' },
    { key: 'admin_update_report_group', labelFa: 'گروه گزارش', labelEn: 'Report Grp' },
  ];
  for (let i = 0; i < quickFilters.length; i += 1) {
    const f = quickFilters[i]!;
    const active = (cleanFilter ?? 'all') === f.key;
    const lbl = isFa ? f.labelFa : f.labelEn;
    kb.text(active ? `• ${lbl} •` : lbl, `adm:aud:f:${f.key}:1`);
    if (i === 1 || i === quickFilters.length - 1) kb.row();
  }

  // Clickable jumps to distinct target user dossiers from current page
  const targetIds = Array.from(
    new Set(
      res.logs
        .map((r) => r.targetTelegramId)
        .filter((id): id is number => typeof id === 'number' && id > 0)
    )
  ).slice(0, 4);
  if (targetIds.length > 0) {
    targetIds.forEach((uid, idx) => {
      kb.text(`👤 ${uid}`, `adm:usr:v:${uid}`);
      if (idx % 2 === 1 || idx === targetIds.length - 1) kb.row();
    });
  }

  // Pagination
  const filterToken = cleanFilter ?? 'all';
  if (res.totalPages > 1) {
    if (res.page > 1) {
      kb.text(isFa ? '◀️ قبلی' : '◀️ Prev', `adm:aud:f:${filterToken}:${res.page - 1}`);
    }
    if (res.page < res.totalPages) {
      kb.text(isFa ? 'بعدی ▶️' : 'Next ▶️', `adm:aud:f:${filterToken}:${res.page + 1}`);
    }
    kb.row();
  }

  kb.text(isFa ? '🔄 بروزرسانی' : '🔄 Refresh', `adm:aud:f:${filterToken}:${res.page}`).row();

  appendAdminFooterNav(kb, ctx, {
    backCallback: 'adm:cfg',
    backLabel: t(ctx, 'admin_cfg_back_settings'),
    showHome: true,
  });

  await renderScreen(ctx, text, { parse_mode: 'Markdown', reply_markup: kb });
}

export function registerAuditLogRoutes(): void {
  registerAdminRoute(/^adm:aud:p:(\d+)$/u, async (ctx, match, notice) => {
    const page = Number(match?.[1] ?? 1);
    await renderGlobalAuditLogScreen(ctx, page, 'all', notice);
  });

  registerAdminRoute(/^adm:aud:f:([a-z0-9_]+):(\d+)$/u, async (ctx, match, notice) => {
    const filter = match?.[1] ?? 'all';
    const page = Number(match?.[2] ?? 1);
    await renderGlobalAuditLogScreen(ctx, page, filter, notice);
  });
}
