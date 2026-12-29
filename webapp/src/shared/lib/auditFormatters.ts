import { formatMoney, formatReceiptShortId } from './formatters.js';
import type { UserAuditLogItem } from '@/shared/types/admin.js';

export type AuditTone = 'ok' | 'danger' | 'warn' | 'brand' | 'neutral';

export interface FormattedAuditEntry {
  title: string;
  tone: AuditTone;
  details: string[];
  entityBadge: string | null;
  isSystem: boolean;
}

const AUDIT_LABELS: Record<string, { fa: string; en: string; tone: AuditTone }> = {
  topup_receipt_approved: { fa: 'تأیید فیش واریزی', en: 'Receipt Approved', tone: 'ok' },
  receipt_approved: { fa: 'تأیید فیش واریزی', en: 'Receipt Approved', tone: 'ok' },
  topup_receipt_rejected: { fa: 'رد فیش واریزی', en: 'Receipt Rejected', tone: 'danger' },
  topup_receipt_rejected_with_reason: {
    fa: 'رد فیش واریزی',
    en: 'Receipt Rejected',
    tone: 'danger',
  },
  receipt_rejected: { fa: 'رد فیش واریزی', en: 'Receipt Rejected', tone: 'danger' },
  topup_receipt_voided: {
    fa: 'ابطال رسید تأییدشده',
    en: 'Approved Receipt Voided',
    tone: 'danger',
  },
  receipt_voided: { fa: 'ابطال رسید تأییدشده', en: 'Approved Receipt Voided', tone: 'danger' },
  topup_receipt_void_configs_disabled: {
    fa: 'غیرفعال‌سازی سرویس پس از ابطال رسید',
    en: 'Services Disabled on Receipt Void',
    tone: 'danger',
  },
  topup_receipt_superseded_by_forapp_match: {
    fa: 'جایگزینی خودکار رسید با واریز ForApp',
    en: 'Receipt Superseded by ForApp',
    tone: 'neutral',
  },
  topup_receipt_superseded_by_nowpayments: {
    fa: 'جایگزینی خودکار رسید با NOWPayments',
    en: 'Receipt Superseded by NOWPayments',
    tone: 'neutral',
  },
  topup_receipt_auto_rejected_order_completed: {
    fa: 'رد خودکار رسید (سفارش تکمیل‌شده)',
    en: 'Receipt Auto-Rejected (Order Completed)',
    tone: 'neutral',
  },
  manual_topup: { fa: 'افزایش موجودی دستی', en: 'Manual Balance Credit', tone: 'ok' },
  wallet_deposit: { fa: 'افزایش موجودی', en: 'Wallet Credit', tone: 'ok' },
  wallet_add: { fa: 'افزایش موجودی دستی', en: 'Manual Balance Credit', tone: 'ok' },
  manual_deduct: { fa: 'کسر موجودی دستی', en: 'Manual Balance Debit', tone: 'warn' },
  wallet_deduct: { fa: 'کسر موجودی دستی', en: 'Manual Balance Debit', tone: 'warn' },
  balance_set: { fa: 'تنظیم دستی موجودی', en: 'Manual Balance Set', tone: 'warn' },
  wallet_set: { fa: 'تنظیم دستی موجودی', en: 'Manual Balance Set', tone: 'warn' },
  admin_balance_adjustment: {
    fa: 'تغییر دستی موجودی توسط ادمین',
    en: 'Admin Balance Adjustment',
    tone: 'warn',
  },
  user_banned: { fa: 'مسدودسازی کاربر', en: 'User Banned', tone: 'danger' },
  admin_ban_user_with_reason: { fa: 'مسدودسازی کاربر', en: 'User Banned', tone: 'danger' },
  user_unbanned: { fa: 'رفع مسدودی کاربر', en: 'User Unbanned', tone: 'ok' },
  admin_unban_user_with_reason: { fa: 'رفع مسدودی کاربر', en: 'User Unbanned', tone: 'ok' },
  user_group_assigned: { fa: 'تغییر گروه کاربری', en: 'User Group Updated', tone: 'brand' },
  user_group_cleared: { fa: 'حذف گروه کاربری', en: 'User Group Cleared', tone: 'warn' },
  admin_user_group_assigned: { fa: 'تغییر گروه کاربری', en: 'User Group Updated', tone: 'brand' },
  admin_resolve_manual_review_intent: {
    fa: 'تعیین‌تکلیف سفارش نیازمند بررسی',
    en: 'Manual-Review Order Resolved',
    tone: 'brand',
  },
  admin_config_renewed: {
    fa: 'تمدید سرویس توسط ادمین',
    en: 'Service Renewed by Admin',
    tone: 'ok',
  },
  admin_config_created: {
    fa: 'ساخت سرویس توسط ادمین',
    en: 'Service Created by Admin',
    tone: 'brand',
  },
  admin_create_user_config: {
    fa: 'ساخت سرویس توسط ادمین',
    en: 'Service Created by Admin',
    tone: 'brand',
  },
  admin_config_updated: {
    fa: 'ویرایش سرویس توسط ادمین',
    en: 'Service Edited by Admin',
    tone: 'brand',
  },
  admin_edit_user_config: {
    fa: 'ویرایش سرویس توسط ادمین',
    en: 'Service Edited by Admin',
    tone: 'brand',
  },
  admin_config_deleted: {
    fa: 'حذف سرویس توسط ادمین',
    en: 'Service Deleted by Admin',
    tone: 'danger',
  },
  admin_config_toggled: { fa: 'تغییر وضعیت سرویس', en: 'Service Status Toggled', tone: 'warn' },
  admin_toggle_user_config: {
    fa: 'تغییر وضعیت سرویس',
    en: 'Service Status Toggled',
    tone: 'warn',
  },
  admin_config_reset_usage: { fa: 'ریست حجم سرویس', en: 'Service Traffic Reset', tone: 'warn' },
  admin_reset_user_config_usage: {
    fa: 'ریست حجم سرویس',
    en: 'Service Traffic Reset',
    tone: 'warn',
  },
  admin_config_sub_revoked: {
    fa: 'تعویض لینک اتصال',
    en: 'Subscription Link Revoked',
    tone: 'warn',
  },
  admin_revoke_user_config_sub_url: {
    fa: 'تعویض لینک اتصال',
    en: 'Subscription Link Revoked',
    tone: 'warn',
  },
  config_transferred_out: {
    fa: 'انتقال سرویس به کاربر دیگر',
    en: 'Service Transferred Out',
    tone: 'brand',
  },
  subscription_transferred: { fa: 'انتقال سرویس', en: 'Service Transferred', tone: 'brand' },
  config_transferred_in: { fa: 'دریافت سرویس انتقالی', en: 'Service Transferred In', tone: 'ok' },
  refund_processed: { fa: 'عودت وجه سرویس', en: 'Service Refund Processed', tone: 'warn' },
  subscription_refunded_deleted: {
    fa: 'حذف و عودت وجه سرویس',
    en: 'Service Refunded & Deleted',
    tone: 'warn',
  },
  wallet_transfer: { fa: 'انتقال موجودی کیف پول', en: 'Wallet Balance Transfer', tone: 'brand' },
  direct_message_sent: { fa: 'ارسال پیام مستقیم', en: 'Direct Message Sent', tone: 'brand' },
  admin_direct_message: { fa: 'ارسال پیام مستقیم', en: 'Direct Message Sent', tone: 'brand' },
  admin_added: { fa: 'ارتقا به مدیر ربات', en: 'Promoted to Admin', tone: 'brand' },
  admin_removed: { fa: 'عزل از مدیران ربات', en: 'Removed from Admins', tone: 'danger' },
  orphan_local_binding_removed: {
    fa: 'حذف رکورد Orphan',
    en: 'Orphan Binding Removed',
    tone: 'warn',
  },
  orphan_remote_service_assigned: {
    fa: 'تخصیص سرویس Orphan',
    en: 'Orphan Service Assigned',
    tone: 'ok',
  },
  orphan_remote_service_deleted: {
    fa: 'حذف سرویس بدون مالک از پنل',
    en: 'Orphan Remote Service Deleted',
    tone: 'danger',
  },
  expired_config_cleanup: {
    fa: 'پاکسازی خودکار سرویس منقضی',
    en: 'Expired Config Cleanup',
    tone: 'neutral',
  },
  admin_cleanup_expired_configs: {
    fa: 'پاکسازی سرویس‌های منقضی',
    en: 'Expired Configs Cleanup',
    tone: 'neutral',
  },
  forapp_deposit_matched: {
    fa: 'تأیید واریز خودکار ForApp',
    en: 'ForApp Auto-Deposit Matched',
    tone: 'ok',
  },
  forapp_topup_matched: {
    fa: 'تأیید واریز خودکار ForApp',
    en: 'ForApp Auto-Deposit Matched',
    tone: 'ok',
  },
  forapp_topup_round_matched: {
    fa: 'تطبیق هوشمند مبلغ رُند ForApp',
    en: 'ForApp Smart Round-Amount Match',
    tone: 'ok',
  },
  forapp_deposit_manual_matched: {
    fa: 'تطبیق دستی واریز ForApp',
    en: 'ForApp Deposit Manually Matched',
    tone: 'ok',
  },
  forapp_deposit_dismissed: {
    fa: 'بستن واریز تطبیق‌نیافته ForApp',
    en: 'ForApp Deposit Dismissed',
    tone: 'warn',
  },
  nowpayments_topup_completed: {
    fa: 'واریز ارز دیجیتال (NOWPayments)',
    en: 'NOWPayments Crypto Deposit',
    tone: 'ok',
  },
  nowpayments_partially_paid: {
    fa: 'پرداخت ناقص ارز دیجیتال',
    en: 'NOWPayments Partial Payment',
    tone: 'warn',
  },
  nowpayments_settlement_rejected: {
    fa: 'رد تسویه ارز دیجیتال',
    en: 'NOWPayments Settlement Rejected',
    tone: 'danger',
  },
  nowpayments_settlement_rejected_receipt_approved: {
    fa: 'رد تسویه ارز دیجیتال (رسید تأییدشده)',
    en: 'NOWPayments Rejected (Receipt Approved)',
    tone: 'warn',
  },
  bulk_gift_applied: {
    fa: 'اعمال هدیه همگانی روی سرویس',
    en: 'Bulk Gift Applied',
    tone: 'ok',
  },
  pending_username_grant_claimed: {
    fa: 'دریافت خودکار اعتبار پیش‌ثبت‌شده',
    en: 'Pending Username Grant Claimed',
    tone: 'ok',
  },
  broadcast_created: { fa: 'ایجاد پیام همگانی', en: 'Broadcast Created', tone: 'brand' },
  broadcast_cancelled: { fa: 'لغو پیام همگانی', en: 'Broadcast Cancelled', tone: 'warn' },
  admin_create_promo: { fa: 'ساخت کد تخفیف/هدیه', en: 'Promo Code Created', tone: 'ok' },
  admin_create_bulk_promos: {
    fa: 'تولید دسته‌ای کدهای تخفیف/هدیه',
    en: 'Bulk Promo Codes Generated',
    tone: 'ok',
  },
  admin_update_promo: { fa: 'ویرایش کد تخفیف/هدیه', en: 'Promo Code Updated', tone: 'brand' },
  admin_delete_promo: { fa: 'حذف کد تخفیف/هدیه', en: 'Promo Code Deleted', tone: 'danger' },
  admin_create_catalog_discount: {
    fa: 'ساخت تخفیف فصلی',
    en: 'Seasonal Discount Created',
    tone: 'ok',
  },
  admin_update_catalog_discount: {
    fa: 'ویرایش تخفیف فصلی',
    en: 'Seasonal Discount Updated',
    tone: 'brand',
  },
  admin_delete_catalog_discount: {
    fa: 'حذف تخفیف فصلی',
    en: 'Seasonal Discount Deleted',
    tone: 'danger',
  },
  admin_activate_next_plan: {
    fa: 'فعال‌سازی فوری پلن رزرو',
    en: 'Queued Next Plan Activated',
    tone: 'ok',
  },
  admin_config_transferred: {
    fa: 'انتقال مالکیت سرویس توسط ادمین',
    en: 'Service Transferred by Admin',
    tone: 'brand',
  },
  admin_create_purchase_gift: {
    fa: 'ساخت پیشنهاد هدیه خرید',
    en: 'Purchase Gift Created',
    tone: 'ok',
  },
  admin_update_purchase_gift: {
    fa: 'ویرایش پیشنهاد هدیه خرید',
    en: 'Purchase Gift Updated',
    tone: 'brand',
  },
  admin_delete_purchase_gift: {
    fa: 'حذف پیشنهاد هدیه خرید',
    en: 'Purchase Gift Deleted',
    tone: 'danger',
  },
  admin_approve_referral_fraud_flag: {
    fa: 'تأیید گزارش ضدتقلب رفرال',
    en: 'Referral Fraud Flag Approved',
    tone: 'ok',
  },
  admin_reject_referral_fraud_flag: {
    fa: 'رد گزارش ضدتقلب رفرال',
    en: 'Referral Fraud Flag Rejected',
    tone: 'danger',
  },
  admin_set_card_payment_policy: {
    fa: 'تغییر سیاست کارت‌به‌کارت کاربر',
    en: 'User Card Policy Updated',
    tone: 'warn',
  },
  admin_update_report_group: {
    fa: 'ویرایش تنظیمات گروه گزارش',
    en: 'Report Group Updated',
    tone: 'brand',
  },
  admin_auto_create_report_topics: {
    fa: 'ساخت خودکار تاپیک‌های گروه گزارش',
    en: 'Report Group Topics Auto-Created',
    tone: 'ok',
  },
  admin_send_daily_report_now: {
    fa: 'ارسال فوری گزارش روزانه',
    en: 'Daily Report Sent Now',
    tone: 'ok',
  },
  admin_update_tutorials: {
    fa: 'ویرایش آموزش‌های اتصال',
    en: 'Device Tutorials Updated',
    tone: 'brand',
  },
  admin_reset_tutorials: {
    fa: 'بازنشانی آموزش‌های اتصال به پیش‌فرض',
    en: 'Device Tutorials Reset to Defaults',
    tone: 'warn',
  },
  admin_update_bot_text: {
    fa: 'ویرایش متن یا دکمه ربات',
    en: 'Bot Text / Button Updated',
    tone: 'brand',
  },
  admin_reset_bot_text: {
    fa: 'بازگردانی متن یا دکمه ربات به پیش‌فرض',
    en: 'Bot Text / Button Reset to Default',
    tone: 'warn',
  },
};

const ENTITY_TYPE_LABELS: Record<string, { fa: string; en: string }> = {
  topup_receipt: { fa: 'رسید', en: 'Receipt' },
  user_config: { fa: 'سرویس', en: 'Service' },
  user: { fa: 'کاربر', en: 'User' },
  telegram_user: { fa: 'کاربر', en: 'User' },
  forapp_deposit: { fa: 'واریز ForApp', en: 'ForApp Deposit' },
  payment_order: { fa: 'سفارش پرداخت', en: 'Payment Order' },
  purchase_intent: { fa: 'سفارش', en: 'Order' },
  wallet: { fa: 'کیف پول', en: 'Wallet' },
  user_wallet: { fa: 'کیف پول', en: 'Wallet' },
  user_group: { fa: 'گروه کاربری', en: 'User Group' },
  bot_admin: { fa: 'مدیر ربات', en: 'Bot Admin' },
  bulk_gift_job: { fa: 'هدیه همگانی', en: 'Bulk Gift' },
  bulk_gift_item: { fa: 'هدیه همگانی', en: 'Bulk Gift' },
  config_reconciliation_issue: { fa: 'تطبیق سرویس', en: 'Config Reconciliation' },
  pending_username_grant: { fa: 'اعتبار پیش‌ثبت‌شده', en: 'Pending Grant' },
  promo_code: { fa: 'کد تخفیف/هدیه', en: 'Promo Code' },
  catalog_discount: { fa: 'تخفیف فصلی', en: 'Seasonal Discount' },
  purchase_gift: { fa: 'هدیه خرید', en: 'Purchase Gift' },
  referral_fraud_flag: { fa: 'ضدتقلب رفرال', en: 'Referral Anti-Fraud' },
  report_group: { fa: 'گروه گزارش', en: 'Report Group' },
  device_tutorials: { fa: 'آموزش اتصال', en: 'Device Tutorials' },
};

const SHORTENABLE_ID_PREFIX_RE = /^(?:rec|fad|po|pi|uc|tx|aud|audit|co|bg|pug)_/iu;

function humanizeFallbackAction(action: string): string {
  return action.replace(/_/g, ' ').replace(/\b\w/g, (ch) => ch.toUpperCase());
}

export function formatAuditEntry(
  entry: UserAuditLogItem,
  locale: 'fa' | 'en' = 'fa',
  currencyOverride?: string
): FormattedAuditEntry {
  const isFa = locale === 'fa';
  const currency = currencyOverride || (isFa ? 'تومان' : 'Toman');
  const def = AUDIT_LABELS[entry.action];
  const title = def ? (isFa ? def.fa : def.en) : humanizeFallbackAction(entry.action);
  const tone: AuditTone = def?.tone ?? 'neutral';

  const details: string[] = [];
  if (entry.metadata) {
    try {
      const parsed: unknown =
        typeof entry.metadata === 'string' ? JSON.parse(entry.metadata) : entry.metadata;
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
        const meta = parsed as Record<string, unknown>;
        if (meta.amount !== undefined && meta.amount !== null && meta.amount !== '') {
          const num = Number(meta.amount);
          if (Number.isFinite(num) && num !== 0) {
            details.push(`${formatMoney(Math.abs(num), locale)} ${currency}`);
          }
        }
        const cfgName =
          typeof meta.configUsername === 'string'
            ? meta.configUsername.trim()
            : typeof meta.username === 'string'
              ? meta.username.trim()
              : '';
        if (cfgName) {
          details.push(cfgName);
        }
        if (typeof meta.packageName === 'string' && meta.packageName.trim()) {
          details.push(meta.packageName.trim());
        }
        if (typeof meta.groupName === 'string' && meta.groupName.trim()) {
          details.push(meta.groupName.trim());
        }
        if (typeof meta.bank === 'string' && meta.bank.trim()) {
          details.push(meta.bank.trim());
        }
        if (typeof meta.operation === 'string' && meta.operation.trim()) {
          const op = meta.operation.trim().toLowerCase();
          if (op === 'add') details.push(isFa ? 'افزایش' : 'Credit');
          else if (op === 'deduct') details.push(isFa ? 'کسر' : 'Debit');
          else if (op === 'set') details.push(isFa ? 'تنظیم دقیق' : 'Set Balance');
        }
        if (typeof meta.status === 'string' && meta.status.trim()) {
          const st = meta.status.trim().toLowerCase();
          if (st === 'active') details.push(isFa ? 'فعال' : 'Active');
          else if (st === 'disabled') details.push(isFa ? 'غیرفعال' : 'Disabled');
        }
        if (typeof meta.source === 'string' && meta.source.trim()) {
          const src = meta.source.trim();
          if (src === 'webapp') details.push(isFa ? 'وب‌اپ' : 'WebApp');
          else if (src === 'telegram' || src === 'telegram_custom')
            details.push(isFa ? 'تلگرام' : 'Telegram');
        }
        if (typeof meta.reason === 'string' && meta.reason.trim()) {
          details.push(meta.reason.trim());
        }
      }
    } catch {
      // Ignore malformed JSON metadata
    }
  }

  let entityBadge: string | null = null;
  if (entry.entityId && entry.entityType) {
    const etLabel = ENTITY_TYPE_LABELS[entry.entityType];
    const cleanId = SHORTENABLE_ID_PREFIX_RE.test(entry.entityId)
      ? `#${formatReceiptShortId(entry.entityId)}`
      : entry.entityType === 'user_config'
        ? entry.entityId
        : `#${entry.entityId}`;
    entityBadge = etLabel ? `${isFa ? etLabel.fa : etLabel.en} ${cleanId}` : cleanId;
  }

  return {
    title,
    tone,
    details,
    entityBadge,
    isSystem: !entry.actorTelegramId || entry.actorTelegramId <= 0,
  };
}
