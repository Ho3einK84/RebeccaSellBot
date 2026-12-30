/**
 * Canonical audit action metadata, categories, and human-readable labels
 * shared across domain services, Telegram Admin UI, and API filters.
 */

export type AuditActionCategory = 'payments' | 'services' | 'users' | 'system';

export type AuditActionTone = 'ok' | 'danger' | 'warn' | 'brand' | 'neutral';

export interface AuditActionMeta {
  fa: string;
  en: string;
  emoji: string;
  tone: AuditActionTone;
  category: AuditActionCategory;
}

export const AUDIT_ACTION_CATEGORIES: readonly {
  id: AuditActionCategory;
  shortCode: string;
  emoji: string;
  fa: string;
  en: string;
}[] = [
  { id: 'payments', shortCode: 'pay', emoji: '💳', fa: 'مالی و رسید', en: 'Payments' },
  { id: 'services', shortCode: 'svc', emoji: '📡', fa: 'سرویس و پنل', en: 'Services' },
  { id: 'users', shortCode: 'usr', emoji: '👥', fa: 'کاربران', en: 'Users' },
  { id: 'system', shortCode: 'sys', emoji: '⚙️', fa: 'تنظیمات', en: 'System' },
];

export const AUDIT_ACTION_CATALOG: Readonly<Record<string, AuditActionMeta>> = {
  // ── Payments, Receipts, Wallet & Bank Cards ───────────────────────────
  topup_receipt_approved: {
    fa: 'تأیید فیش واریزی',
    en: 'Receipt Approved',
    emoji: '✅',
    tone: 'ok',
    category: 'payments',
  },
  receipt_approved: {
    fa: 'تأیید فیش واریزی',
    en: 'Receipt Approved',
    emoji: '✅',
    tone: 'ok',
    category: 'payments',
  },
  topup_receipt_rejected: {
    fa: 'رد فیش واریزی',
    en: 'Receipt Rejected',
    emoji: '❌',
    tone: 'danger',
    category: 'payments',
  },
  topup_receipt_rejected_with_reason: {
    fa: 'رد فیش واریزی',
    en: 'Receipt Rejected',
    emoji: '❌',
    tone: 'danger',
    category: 'payments',
  },
  receipt_rejected: {
    fa: 'رد فیش واریزی',
    en: 'Receipt Rejected',
    emoji: '❌',
    tone: 'danger',
    category: 'payments',
  },
  topup_receipt_voided: {
    fa: 'ابطال رسید تأییدشده',
    en: 'Approved Receipt Voided',
    emoji: '🚫',
    tone: 'danger',
    category: 'payments',
  },
  receipt_voided: {
    fa: 'ابطال رسید تأییدشده',
    en: 'Approved Receipt Voided',
    emoji: '🚫',
    tone: 'danger',
    category: 'payments',
  },
  topup_receipt_void_configs_disabled: {
    fa: 'غیرفعال‌سازی سرویس پس از ابطال رسید',
    en: 'Services Disabled on Receipt Void',
    emoji: '🚫',
    tone: 'danger',
    category: 'payments',
  },
  topup_receipt_superseded_by_forapp_match: {
    fa: 'جایگزینی خودکار رسید با ForApp',
    en: 'Receipt Superseded by ForApp',
    emoji: '⚡',
    tone: 'neutral',
    category: 'payments',
  },
  topup_receipt_superseded_by_nowpayments: {
    fa: 'جایگزینی خودکار رسید با NOWPayments',
    en: 'Receipt Superseded by NOWPayments',
    emoji: '🪙',
    tone: 'neutral',
    category: 'payments',
  },
  topup_receipt_auto_rejected_order_completed: {
    fa: 'رد خودکار رسید (سفارش تکمیل‌شده)',
    en: 'Receipt Auto-Rejected',
    emoji: 'ℹ️',
    tone: 'neutral',
    category: 'payments',
  },
  manual_topup: {
    fa: 'افزایش موجودی دستی',
    en: 'Manual Balance Credit',
    emoji: '💳',
    tone: 'ok',
    category: 'payments',
  },
  wallet_deposit: {
    fa: 'افزایش موجودی کیف پول',
    en: 'Wallet Credit',
    emoji: '💳',
    tone: 'ok',
    category: 'payments',
  },
  wallet_add: {
    fa: 'افزایش موجودی دستی',
    en: 'Manual Balance Credit',
    emoji: '💳',
    tone: 'ok',
    category: 'payments',
  },
  manual_deduct: {
    fa: 'کسر موجودی دستی',
    en: 'Manual Balance Debit',
    emoji: '💳',
    tone: 'warn',
    category: 'payments',
  },
  wallet_deduct: {
    fa: 'کسر موجودی دستی',
    en: 'Manual Balance Debit',
    emoji: '💳',
    tone: 'warn',
    category: 'payments',
  },
  balance_set: {
    fa: 'تنظیم دستی موجودی',
    en: 'Manual Balance Set',
    emoji: '💳',
    tone: 'warn',
    category: 'payments',
  },
  wallet_set: {
    fa: 'تنظیم دستی موجودی',
    en: 'Manual Balance Set',
    emoji: '💳',
    tone: 'warn',
    category: 'payments',
  },
  admin_balance_adjustment: {
    fa: 'تغییر دستی موجودی',
    en: 'Balance Adjustment',
    emoji: '💳',
    tone: 'warn',
    category: 'payments',
  },
  wallet_transfer: {
    fa: 'انتقال موجودی کیف پول',
    en: 'Wallet Balance Transfer',
    emoji: '🔁',
    tone: 'brand',
    category: 'payments',
  },
  refund_processed: {
    fa: 'عودت وجه سرویس',
    en: 'Service Refund Processed',
    emoji: '💸',
    tone: 'warn',
    category: 'payments',
  },
  subscription_refunded_deleted: {
    fa: 'حذف و عودت وجه سرویس',
    en: 'Service Refunded & Deleted',
    emoji: '💸',
    tone: 'warn',
    category: 'payments',
  },
  forapp_deposit_matched: {
    fa: 'واریز خودکار ForApp',
    en: 'ForApp Auto-Deposit Matched',
    emoji: '⚡',
    tone: 'ok',
    category: 'payments',
  },
  forapp_topup_matched: {
    fa: 'واریز خودکار ForApp',
    en: 'ForApp Auto-Deposit Matched',
    emoji: '⚡',
    tone: 'ok',
    category: 'payments',
  },
  forapp_topup_round_matched: {
    fa: 'تطبیق هوشمند مبلغ رُند ForApp',
    en: 'ForApp Round-Amount Match',
    emoji: '⚡',
    tone: 'ok',
    category: 'payments',
  },
  forapp_deposit_manual_matched: {
    fa: 'تطبیق دستی واریز ForApp',
    en: 'ForApp Manual Match',
    emoji: '⚡',
    tone: 'ok',
    category: 'payments',
  },
  forapp_deposit_dismissed: {
    fa: 'بستن واریز تطبیق‌نیافته ForApp',
    en: 'ForApp Deposit Dismissed',
    emoji: '❌',
    tone: 'warn',
    category: 'payments',
  },
  nowpayments_topup_completed: {
    fa: 'واریز ارز دیجیتال (NOWPayments)',
    en: 'NOWPayments Deposit',
    emoji: '🪙',
    tone: 'ok',
    category: 'payments',
  },
  nowpayments_partially_paid: {
    fa: 'پرداخت ناقص ارز دیجیتال',
    en: 'NOWPayments Partial Payment',
    emoji: '⚠️',
    tone: 'warn',
    category: 'payments',
  },
  nowpayments_settlement_rejected: {
    fa: 'رد تسویه ارز دیجیتال',
    en: 'NOWPayments Settlement Rejected',
    emoji: '❌',
    tone: 'danger',
    category: 'payments',
  },
  nowpayments_settlement_rejected_receipt_approved: {
    fa: 'رد تسویه ارز دیجیتال (رسید تأییدشده)',
    en: 'NOWPayments Rejected (Receipt Approved)',
    emoji: '⚠️',
    tone: 'warn',
    category: 'payments',
  },
  admin_resolve_manual_review_intent: {
    fa: 'تعیین‌تکلیف سفارش نیازمند بررسی',
    en: 'Manual-Review Order Resolved',
    emoji: '🛠️',
    tone: 'brand',
    category: 'payments',
  },
  admin_add_bank_card: {
    fa: 'افزودن کارت بانکی',
    en: 'Bank Card Added',
    emoji: '🏦',
    tone: 'ok',
    category: 'payments',
  },
  admin_update_bank_card: {
    fa: 'ویرایش کارت بانکی',
    en: 'Bank Card Updated',
    emoji: '🏦',
    tone: 'brand',
    category: 'payments',
  },
  admin_enable_bank_card: {
    fa: 'فعال‌سازی کارت بانکی',
    en: 'Bank Card Enabled',
    emoji: '🟢',
    tone: 'ok',
    category: 'payments',
  },
  admin_disable_bank_card: {
    fa: 'غیرفعال‌سازی کارت بانکی',
    en: 'Bank Card Disabled',
    emoji: '⚪',
    tone: 'warn',
    category: 'payments',
  },
  admin_import_legacy_bank_card: {
    fa: 'انتقال کارت بانکی قدیمی',
    en: 'Legacy Bank Card Imported',
    emoji: '🏦',
    tone: 'brand',
    category: 'payments',
  },
  admin_delete_bank_card: {
    fa: 'حذف کارت بانکی',
    en: 'Bank Card Deleted',
    emoji: '🗑️',
    tone: 'danger',
    category: 'payments',
  },
  admin_update_forapp_config: {
    fa: 'ویرایش تنظیمات ForApp',
    en: 'ForApp Config Updated',
    emoji: '⚡',
    tone: 'brand',
    category: 'payments',
  },
  admin_rotate_forapp_api_key: {
    fa: 'تعویض کلید API درگاه ForApp',
    en: 'ForApp API Key Rotated',
    emoji: '🔑',
    tone: 'warn',
    category: 'payments',
  },
  admin_update_nowpayments_config: {
    fa: 'ویرایش تنظیمات NOWPayments',
    en: 'NOWPayments Config Updated',
    emoji: '🪙',
    tone: 'brand',
    category: 'payments',
  },

  // ── Services, Subscriptions, Panels & Orphans ─────────────────────────
  admin_config_renewed: {
    fa: 'تمدید سرویس توسط ادمین',
    en: 'Service Renewed by Admin',
    emoji: '🔄',
    tone: 'ok',
    category: 'services',
  },
  admin_config_created: {
    fa: 'ساخت سرویس توسط ادمین',
    en: 'Service Created by Admin',
    emoji: '➕',
    tone: 'brand',
    category: 'services',
  },
  admin_create_user_config: {
    fa: 'ساخت سرویس توسط ادمین',
    en: 'Service Created by Admin',
    emoji: '➕',
    tone: 'brand',
    category: 'services',
  },
  admin_config_updated: {
    fa: 'ویرایش سرویس توسط ادمین',
    en: 'Service Edited by Admin',
    emoji: '✏️',
    tone: 'brand',
    category: 'services',
  },
  admin_edit_user_config: {
    fa: 'ویرایش سرویس توسط ادمین',
    en: 'Service Edited by Admin',
    emoji: '✏️',
    tone: 'brand',
    category: 'services',
  },
  admin_config_deleted: {
    fa: 'حذف سرویس توسط ادمین',
    en: 'Service Deleted by Admin',
    emoji: '🗑️',
    tone: 'danger',
    category: 'services',
  },
  admin_config_toggled: {
    fa: 'تغییر وضعیت سرویس',
    en: 'Service Status Toggled',
    emoji: '🔌',
    tone: 'warn',
    category: 'services',
  },
  admin_toggle_user_config: {
    fa: 'تغییر وضعیت سرویس',
    en: 'Service Status Toggled',
    emoji: '🔌',
    tone: 'warn',
    category: 'services',
  },
  admin_config_reset_usage: {
    fa: 'ریست حجم مصرفی سرویس',
    en: 'Service Traffic Reset',
    emoji: '♻️',
    tone: 'warn',
    category: 'services',
  },
  admin_reset_user_config_usage: {
    fa: 'ریست حجم مصرفی سرویس',
    en: 'Service Traffic Reset',
    emoji: '♻️',
    tone: 'warn',
    category: 'services',
  },
  admin_config_sub_revoked: {
    fa: 'تعویض لینک اشتراک',
    en: 'Subscription Link Revoked',
    emoji: '🔑',
    tone: 'warn',
    category: 'services',
  },
  admin_revoke_user_config_sub_url: {
    fa: 'تعویض لینک اشتراک',
    en: 'Subscription Link Revoked',
    emoji: '🔑',
    tone: 'warn',
    category: 'services',
  },
  config_transferred_out: {
    fa: 'انتقال سرویس به کاربر دیگر',
    en: 'Service Transferred Out',
    emoji: '🔁',
    tone: 'brand',
    category: 'services',
  },
  config_transferred_in: {
    fa: 'دریافت سرویس انتقالی',
    en: 'Service Transferred In',
    emoji: '🔁',
    tone: 'ok',
    category: 'services',
  },
  subscription_transferred: {
    fa: 'انتقال مالکیت سرویس',
    en: 'Service Transferred',
    emoji: '🔁',
    tone: 'brand',
    category: 'services',
  },
  admin_config_transferred: {
    fa: 'انتقال سرویس توسط ادمین',
    en: 'Service Transferred by Admin',
    emoji: '🔁',
    tone: 'brand',
    category: 'services',
  },
  admin_activate_next_plan: {
    fa: 'فعال‌سازی فوری پلن رزرو',
    en: 'Queued Next Plan Activated',
    emoji: '⏭️',
    tone: 'ok',
    category: 'services',
  },
  admin_create_panel: {
    fa: 'افزودن پنل جدید',
    en: 'Panel Added',
    emoji: '🖥️',
    tone: 'ok',
    category: 'services',
  },
  admin_update_panel: {
    fa: 'ویرایش تنظیمات پنل',
    en: 'Panel Updated',
    emoji: '🖥️',
    tone: 'brand',
    category: 'services',
  },
  admin_toggle_panel: {
    fa: 'تغییر وضعیت پنل',
    en: 'Panel Status Toggled',
    emoji: '🔌',
    tone: 'warn',
    category: 'services',
  },
  admin_set_default_panel: {
    fa: 'تنظیم پنل پیش‌فرض',
    en: 'Default Panel Changed',
    emoji: '⭐',
    tone: 'brand',
    category: 'services',
  },
  admin_delete_panel: {
    fa: 'حذف پنل',
    en: 'Panel Deleted',
    emoji: '🗑️',
    tone: 'danger',
    category: 'services',
  },
  admin_add_panel_service: {
    fa: 'افزودن سرویس به پنل',
    en: 'Panel Service Added',
    emoji: '📡',
    tone: 'ok',
    category: 'services',
  },
  admin_update_panel_service: {
    fa: 'ویرایش سرویس پنل',
    en: 'Panel Service Updated',
    emoji: '📡',
    tone: 'brand',
    category: 'services',
  },
  admin_set_default_panel_service: {
    fa: 'تنظیم سرویس پیش‌فرض پنل',
    en: 'Default Panel Service Set',
    emoji: '⭐',
    tone: 'brand',
    category: 'services',
  },
  admin_set_custom_volume_target_service: {
    fa: 'تنظیم سرویس مقصد حجم دلخواه',
    en: 'Custom-Volume Target Service Set',
    emoji: '🎯',
    tone: 'brand',
    category: 'services',
  },
  admin_delete_panel_service: {
    fa: 'حذف سرویس از پنل',
    en: 'Panel Service Deleted',
    emoji: '🗑️',
    tone: 'danger',
    category: 'services',
  },
  admin_panel_services_sync: {
    fa: 'همگام‌سازی سرویس‌های پنل',
    en: 'Panel Services Synced',
    emoji: '🔄',
    tone: 'ok',
    category: 'services',
  },
  orphan_local_binding_removed: {
    fa: 'حذف رکورد بدون مالک (Orphan)',
    en: 'Orphan Binding Removed',
    emoji: '🧹',
    tone: 'warn',
    category: 'services',
  },
  orphan_remote_service_assigned: {
    fa: 'تخصیص سرویس بدون مالک به کاربر',
    en: 'Orphan Service Assigned',
    emoji: '🔗',
    tone: 'ok',
    category: 'services',
  },
  orphan_remote_service_deleted: {
    fa: 'حذف سرویس بدون مالک از پنل',
    en: 'Orphan Remote Service Deleted',
    emoji: '🗑️',
    tone: 'danger',
    category: 'services',
  },
  orphan_issue_ignored: {
    fa: 'نادیده‌گرفتن مغایرت Orphan',
    en: 'Orphan Issue Ignored',
    emoji: '🙈',
    tone: 'neutral',
    category: 'services',
  },
  orphan_issue_reopened: {
    fa: 'بازگشایی مجدد مغایرت Orphan',
    en: 'Orphan Issue Reopened',
    emoji: '🔄',
    tone: 'warn',
    category: 'services',
  },
  orphan_remote_baseline_established: {
    fa: 'ثبت خط مبنای سرویس‌های پنل',
    en: 'Panel Baseline Established',
    emoji: '🧭',
    tone: 'neutral',
    category: 'services',
  },
  expired_config_cleanup: {
    fa: 'پاکسازی خودکار سرویس منقضی',
    en: 'Expired Service Auto-Cleanup',
    emoji: '🧹',
    tone: 'neutral',
    category: 'services',
  },
  admin_cleanup_expired_configs: {
    fa: 'پاکسازی سرویس‌های منقضی',
    en: 'Expired Services Cleaned Up',
    emoji: '🧹',
    tone: 'neutral',
    category: 'services',
  },

  // ── Users, Groups, Admins, Anti-Fraud & Direct Messaging ──────────────
  user_banned: {
    fa: 'مسدودسازی کاربر',
    en: 'User Banned',
    emoji: '⛔',
    tone: 'danger',
    category: 'users',
  },
  admin_ban_user_with_reason: {
    fa: 'مسدودسازی کاربر',
    en: 'User Banned',
    emoji: '⛔',
    tone: 'danger',
    category: 'users',
  },
  user_unbanned: {
    fa: 'رفع مسدودی کاربر',
    en: 'User Unbanned',
    emoji: '🟢',
    tone: 'ok',
    category: 'users',
  },
  admin_unban_user_with_reason: {
    fa: 'رفع مسدودی کاربر',
    en: 'User Unbanned',
    emoji: '🟢',
    tone: 'ok',
    category: 'users',
  },
  user_group_created: {
    fa: 'ساخت گروه کاربری',
    en: 'User Group Created',
    emoji: '🏷️',
    tone: 'ok',
    category: 'users',
  },
  user_group_updated: {
    fa: 'ویرایش گروه کاربری',
    en: 'User Group Updated',
    emoji: '🏷️',
    tone: 'brand',
    category: 'users',
  },
  user_group_deleted: {
    fa: 'حذف گروه کاربری',
    en: 'User Group Deleted',
    emoji: '🗑️',
    tone: 'danger',
    category: 'users',
  },
  user_group_assigned: {
    fa: 'تغییر گروه کاربر',
    en: 'User Group Assigned',
    emoji: '🏷️',
    tone: 'brand',
    category: 'users',
  },
  user_group_cleared: {
    fa: 'حذف کاربر از گروه',
    en: 'User Group Cleared',
    emoji: '🏷️',
    tone: 'warn',
    category: 'users',
  },
  admin_user_group_assigned: {
    fa: 'تغییر گروه کاربر',
    en: 'User Group Assigned',
    emoji: '🏷️',
    tone: 'brand',
    category: 'users',
  },
  admin_added: {
    fa: 'ارتقا به مدیر ربات',
    en: 'Promoted to Admin',
    emoji: '👑',
    tone: 'brand',
    category: 'users',
  },
  admin_removed: {
    fa: 'عزل از مدیران ربات',
    en: 'Removed from Admins',
    emoji: '👑',
    tone: 'danger',
    category: 'users',
  },
  admin_set_card_payment_policy: {
    fa: 'سیاست کارت‌به‌کارت کاربر',
    en: 'User Card Policy Updated',
    emoji: '🛡️',
    tone: 'warn',
    category: 'users',
  },
  admin_approve_referral_fraud_flag: {
    fa: 'تأیید گزارش ضدتقلب رفرال',
    en: 'Referral Fraud Approved',
    emoji: '✅',
    tone: 'ok',
    category: 'users',
  },
  admin_reject_referral_fraud_flag: {
    fa: 'رد گزارش ضدتقلب رفرال',
    en: 'Referral Fraud Rejected',
    emoji: '🚫',
    tone: 'danger',
    category: 'users',
  },
  admin_update_referral_fraud_settings: {
    fa: 'تنظیمات ضدتقلب رفرال',
    en: 'Referral Anti-Fraud Settings Updated',
    emoji: '🛡️',
    tone: 'brand',
    category: 'users',
  },
  direct_message_sent: {
    fa: 'ارسال پیام مستقیم به کاربر',
    en: 'Direct Message Sent',
    emoji: '✉️',
    tone: 'brand',
    category: 'users',
  },
  admin_direct_message: {
    fa: 'ارسال پیام مستقیم به کاربر',
    en: 'Direct Message Sent',
    emoji: '✉️',
    tone: 'brand',
    category: 'users',
  },
  admin_upsert_pending_username_grant: {
    fa: 'ثبت اعتبار پیش‌ثبت‌شده کاربر',
    en: 'Pending Username Grant Saved',
    emoji: '🎁',
    tone: 'ok',
    category: 'users',
  },
  admin_delete_pending_username_grant: {
    fa: 'حذف اعتبار پیش‌ثبت‌شده',
    en: 'Pending Username Grant Deleted',
    emoji: '🗑️',
    tone: 'danger',
    category: 'users',
  },
  pending_username_grant_claimed: {
    fa: 'دریافت اعتبار پیش‌ثبت‌شده',
    en: 'Pending Grant Claimed',
    emoji: '🎁',
    tone: 'ok',
    category: 'users',
  },

  // ── System, Settings, Promos, Gifts, Channels, Broadcast & Cleanup ────
  admin_update_report_group: {
    fa: 'ویرایش تنظیمات گروه گزارش و بکاپ',
    en: 'Report Group & Backup Updated',
    emoji: '📣',
    tone: 'brand',
    category: 'system',
  },
  admin_auto_create_report_topics: {
    fa: 'ساخت خودکار تاپیک‌های گروه گزارش',
    en: 'Report Topics Auto-Created',
    emoji: '✨',
    tone: 'ok',
    category: 'system',
  },
  admin_send_daily_report_now: {
    fa: 'ارسال فوری گزارش روزانه',
    en: 'Daily Report Sent Now',
    emoji: '📊',
    tone: 'ok',
    category: 'system',
  },
  admin_send_backup_now: {
    fa: 'ارسال فوری بکاپ دیتابیس',
    en: 'Manual Backup Sent Now',
    emoji: '💾',
    tone: 'ok',
    category: 'system',
  },
  admin_update_tutorials: {
    fa: 'ویرایش آموزش‌های اتصال',
    en: 'Device Tutorials Updated',
    emoji: '📖',
    tone: 'brand',
    category: 'system',
  },
  admin_reset_tutorials: {
    fa: 'بازنشانی آموزش‌های اتصال',
    en: 'Device Tutorials Reset',
    emoji: '🔄',
    tone: 'warn',
    category: 'system',
  },
  admin_update_bot_text: {
    fa: 'ویرایش متن یا دکمه ربات',
    en: 'Bot Text / Button Updated',
    emoji: '📝',
    tone: 'brand',
    category: 'system',
  },
  admin_reset_bot_text: {
    fa: 'بازگردانی متن یا دکمه ربات',
    en: 'Bot Text / Button Reset',
    emoji: '↩️',
    tone: 'warn',
    category: 'system',
  },
  admin_create_promo: {
    fa: 'ساخت کد تخفیف/هدیه',
    en: 'Promo Code Created',
    emoji: '🎟️',
    tone: 'ok',
    category: 'system',
  },
  admin_create_bulk_promos: {
    fa: 'تولید دسته‌ای کدهای تخفیف',
    en: 'Bulk Promo Codes Generated',
    emoji: '🎟️',
    tone: 'ok',
    category: 'system',
  },
  admin_update_promo: {
    fa: 'ویرایش کد تخفیف/هدیه',
    en: 'Promo Code Updated',
    emoji: '🎟️',
    tone: 'brand',
    category: 'system',
  },
  admin_delete_promo: {
    fa: 'حذف کد تخفیف/هدیه',
    en: 'Promo Code Deleted',
    emoji: '🗑️',
    tone: 'danger',
    category: 'system',
  },
  admin_create_catalog_discount: {
    fa: 'ساخت تخفیف فصلی',
    en: 'Seasonal Discount Created',
    emoji: '🔥',
    tone: 'ok',
    category: 'system',
  },
  admin_update_catalog_discount: {
    fa: 'ویرایش تخفیف فصلی',
    en: 'Seasonal Discount Updated',
    emoji: '🔥',
    tone: 'brand',
    category: 'system',
  },
  admin_delete_catalog_discount: {
    fa: 'حذف تخفیف فصلی',
    en: 'Seasonal Discount Deleted',
    emoji: '🗑️',
    tone: 'danger',
    category: 'system',
  },
  admin_create_purchase_gift: {
    fa: 'ساخت پیشنهاد هدیه خرید',
    en: 'Purchase Gift Created',
    emoji: '🎁',
    tone: 'ok',
    category: 'system',
  },
  admin_update_purchase_gift: {
    fa: 'ویرایش پیشنهاد هدیه خرید',
    en: 'Purchase Gift Updated',
    emoji: '🎁',
    tone: 'brand',
    category: 'system',
  },
  admin_delete_purchase_gift: {
    fa: 'حذف پیشنهاد هدیه خرید',
    en: 'Purchase Gift Deleted',
    emoji: '🗑️',
    tone: 'danger',
    category: 'system',
  },
  bulk_gift_queued: {
    fa: 'ثبت صف هدیه همگانی',
    en: 'Bulk Gift Queued',
    emoji: '🎁',
    tone: 'brand',
    category: 'system',
  },
  bulk_gift_applied: {
    fa: 'اعمال هدیه همگانی روی سرویس',
    en: 'Bulk Gift Applied',
    emoji: '🎁',
    tone: 'ok',
    category: 'system',
  },
  bulk_gift_completed: {
    fa: 'تکمیل هدیه همگانی',
    en: 'Bulk Gift Completed',
    emoji: '✅',
    tone: 'ok',
    category: 'system',
  },
  bulk_gift_cancel_requested: {
    fa: 'درخواست لغو هدیه همگانی',
    en: 'Bulk Gift Cancel Requested',
    emoji: '⚠️',
    tone: 'warn',
    category: 'system',
  },
  bulk_gift_cancelled: {
    fa: 'لغو هدیه همگانی',
    en: 'Bulk Gift Cancelled',
    emoji: '🚫',
    tone: 'warn',
    category: 'system',
  },
  broadcast_created: {
    fa: 'ایجاد پیام همگانی',
    en: 'Broadcast Created',
    emoji: '📣',
    tone: 'brand',
    category: 'system',
  },
  broadcast_queued: {
    fa: 'ثبت صف پیام همگانی',
    en: 'Broadcast Queued',
    emoji: '📣',
    tone: 'brand',
    category: 'system',
  },
  broadcast_completed: {
    fa: 'تکمیل ارسال پیام همگانی',
    en: 'Broadcast Completed',
    emoji: '✅',
    tone: 'ok',
    category: 'system',
  },
  broadcast_cancel_requested: {
    fa: 'درخواست لغو پیام همگانی',
    en: 'Broadcast Cancel Requested',
    emoji: '⚠️',
    tone: 'warn',
    category: 'system',
  },
  broadcast_cancelled: {
    fa: 'لغو پیام همگانی',
    en: 'Broadcast Cancelled',
    emoji: '🚫',
    tone: 'warn',
    category: 'system',
  },
  forced_join_scope_updated: {
    fa: 'تغییر محدوده عضویت اجباری',
    en: 'Forced-Join Scope Updated',
    emoji: '🔒',
    tone: 'brand',
    category: 'system',
  },
  admin_update_forced_join_scope: {
    fa: 'تغییر محدوده عضویت اجباری',
    en: 'Forced-Join Scope Updated',
    emoji: '🔒',
    tone: 'brand',
    category: 'system',
  },
  admin_add_forced_join_channel: {
    fa: 'افزودن کانال عضویت اجباری',
    en: 'Forced-Join Channel Added',
    emoji: '📢',
    tone: 'ok',
    category: 'system',
  },
  admin_update_forced_join_channel: {
    fa: 'ویرایش کانال عضویت اجباری',
    en: 'Forced-Join Channel Updated',
    emoji: '📢',
    tone: 'brand',
    category: 'system',
  },
  admin_toggle_forced_join_channel: {
    fa: 'تغییر وضعیت کانال عضویت اجباری',
    en: 'Forced-Join Channel Toggled',
    emoji: '🔌',
    tone: 'warn',
    category: 'system',
  },
  admin_delete_forced_join_channel: {
    fa: 'حذف کانال عضویت اجباری',
    en: 'Forced-Join Channel Deleted',
    emoji: '🗑️',
    tone: 'danger',
    category: 'system',
  },
  admin_upsert_managed_channel: {
    fa: 'ثبت/ویرایش کانال مدیریتی',
    en: 'Managed Channel Saved',
    emoji: '📡',
    tone: 'brand',
    category: 'system',
  },
  admin_delete_managed_channel: {
    fa: 'حذف کانال مدیریتی',
    en: 'Managed Channel Deleted',
    emoji: '🗑️',
    tone: 'danger',
    category: 'system',
  },
  admin_delete_channel_post: {
    fa: 'حذف پست کانال',
    en: 'Channel Post Deleted',
    emoji: '🗑️',
    tone: 'danger',
    category: 'system',
  },
  admin_update_cleanup_settings: {
    fa: 'ویرایش تنظیمات پاکسازی خودکار',
    en: 'Cleanup Settings Updated',
    emoji: '🧹',
    tone: 'brand',
    category: 'system',
  },
  admin_manual_data_prune: {
    fa: 'پاکسازی دستی سوابق دیتابیس',
    en: 'Manual Database Prune',
    emoji: '🧹',
    tone: 'warn',
    category: 'system',
  },
};

export function getAuditActionMeta(action: string): AuditActionMeta | undefined {
  return AUDIT_ACTION_CATALOG[action];
}

export function humanizeAuditAction(action: string): string {
  return action
    .replace(/^admin_/u, '')
    .replace(/_/gu, ' ')
    .replace(/\b\w/gu, (ch) => ch.toUpperCase());
}

export function getAuditActionsForCategory(category: AuditActionCategory): string[] {
  return Object.entries(AUDIT_ACTION_CATALOG)
    .filter(([, meta]) => meta.category === category)
    .map(([key]) => key);
}

export function parseAuditCategory(raw: string | undefined): AuditActionCategory | undefined {
  switch (raw?.trim().toLowerCase()) {
    case 'payments':
    case 'pay':
      return 'payments';
    case 'services':
    case 'svc':
      return 'services';
    case 'users':
    case 'usr':
      return 'users';
    case 'system':
    case 'sys':
      return 'system';
    default:
      return undefined;
  }
}
