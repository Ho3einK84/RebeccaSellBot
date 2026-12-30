import { formatMoney, formatReceiptShortId } from './formatters.js';
import type { GlobalAuditLogCategory, UserAuditLogItem } from '@/shared/types/admin.js';

export type AuditTone = 'ok' | 'danger' | 'warn' | 'brand' | 'neutral';

export interface FormattedAuditEntry {
  title: string;
  tone: AuditTone;
  category: GlobalAuditLogCategory;
  details: string[];
  entityBadge: string | null;
  isSystem: boolean;
  metadataPairs: Array<{ key: string; value: string }>;
}

interface AuditActionDef {
  fa: string;
  en: string;
  tone: AuditTone;
  category: GlobalAuditLogCategory;
}

const AUDIT_LABELS: Record<string, AuditActionDef> = {
  // Payments, Receipts, Wallet & Bank Cards
  topup_receipt_approved: {
    fa: 'تأیید فیش واریزی',
    en: 'Receipt Approved',
    tone: 'ok',
    category: 'payments',
  },
  receipt_approved: {
    fa: 'تأیید فیش واریزی',
    en: 'Receipt Approved',
    tone: 'ok',
    category: 'payments',
  },
  topup_receipt_rejected: {
    fa: 'رد فیش واریزی',
    en: 'Receipt Rejected',
    tone: 'danger',
    category: 'payments',
  },
  topup_receipt_rejected_with_reason: {
    fa: 'رد فیش واریزی',
    en: 'Receipt Rejected',
    tone: 'danger',
    category: 'payments',
  },
  receipt_rejected: {
    fa: 'رد فیش واریزی',
    en: 'Receipt Rejected',
    tone: 'danger',
    category: 'payments',
  },
  topup_receipt_voided: {
    fa: 'ابطال رسید تأییدشده',
    en: 'Approved Receipt Voided',
    tone: 'danger',
    category: 'payments',
  },
  receipt_voided: {
    fa: 'ابطال رسید تأییدشده',
    en: 'Approved Receipt Voided',
    tone: 'danger',
    category: 'payments',
  },
  topup_receipt_void_configs_disabled: {
    fa: 'غیرفعال‌سازی سرویس پس از ابطال رسید',
    en: 'Services Disabled on Receipt Void',
    tone: 'danger',
    category: 'payments',
  },
  topup_receipt_superseded_by_forapp_match: {
    fa: 'جایگزینی خودکار رسید با واریز ForApp',
    en: 'Receipt Superseded by ForApp',
    tone: 'neutral',
    category: 'payments',
  },
  topup_receipt_superseded_by_nowpayments: {
    fa: 'جایگزینی خودکار رسید با NOWPayments',
    en: 'Receipt Superseded by NOWPayments',
    tone: 'neutral',
    category: 'payments',
  },
  topup_receipt_auto_rejected_order_completed: {
    fa: 'رد خودکار رسید (سفارش تکمیل‌شده)',
    en: 'Receipt Auto-Rejected (Order Completed)',
    tone: 'neutral',
    category: 'payments',
  },
  manual_topup: {
    fa: 'افزایش موجودی دستی',
    en: 'Manual Balance Credit',
    tone: 'ok',
    category: 'payments',
  },
  wallet_deposit: {
    fa: 'افزایش موجودی',
    en: 'Wallet Credit',
    tone: 'ok',
    category: 'payments',
  },
  wallet_add: {
    fa: 'افزایش موجودی دستی',
    en: 'Manual Balance Credit',
    tone: 'ok',
    category: 'payments',
  },
  manual_deduct: {
    fa: 'کسر موجودی دستی',
    en: 'Manual Balance Debit',
    tone: 'warn',
    category: 'payments',
  },
  wallet_deduct: {
    fa: 'کسر موجودی دستی',
    en: 'Manual Balance Debit',
    tone: 'warn',
    category: 'payments',
  },
  balance_set: {
    fa: 'تنظیم دستی موجودی',
    en: 'Manual Balance Set',
    tone: 'warn',
    category: 'payments',
  },
  wallet_set: {
    fa: 'تنظیم دستی موجودی',
    en: 'Manual Balance Set',
    tone: 'warn',
    category: 'payments',
  },
  admin_balance_adjustment: {
    fa: 'تغییر دستی موجودی توسط ادمین',
    en: 'Admin Balance Adjustment',
    tone: 'warn',
    category: 'payments',
  },
  wallet_transfer: {
    fa: 'انتقال موجودی کیف پول',
    en: 'Wallet Balance Transfer',
    tone: 'brand',
    category: 'payments',
  },
  refund_processed: {
    fa: 'عودت وجه سرویس',
    en: 'Service Refund Processed',
    tone: 'warn',
    category: 'payments',
  },
  subscription_refunded_deleted: {
    fa: 'حذف و عودت وجه سرویس',
    en: 'Service Refunded & Deleted',
    tone: 'warn',
    category: 'payments',
  },
  admin_resolve_manual_review_intent: {
    fa: 'تعیین‌تکلیف سفارش نیازمند بررسی',
    en: 'Manual-Review Order Resolved',
    tone: 'brand',
    category: 'payments',
  },
  forapp_deposit_matched: {
    fa: 'تأیید واریز خودکار ForApp',
    en: 'ForApp Auto-Deposit Matched',
    tone: 'ok',
    category: 'payments',
  },
  forapp_topup_matched: {
    fa: 'تأیید واریز خودکار ForApp',
    en: 'ForApp Auto-Deposit Matched',
    tone: 'ok',
    category: 'payments',
  },
  forapp_topup_round_matched: {
    fa: 'تطبیق هوشمند مبلغ رُند ForApp',
    en: 'ForApp Smart Round-Amount Match',
    tone: 'ok',
    category: 'payments',
  },
  forapp_deposit_manual_matched: {
    fa: 'تطبیق دستی واریز ForApp',
    en: 'ForApp Deposit Manually Matched',
    tone: 'ok',
    category: 'payments',
  },
  forapp_deposit_dismissed: {
    fa: 'بستن واریز تطبیق‌نیافته ForApp',
    en: 'ForApp Deposit Dismissed',
    tone: 'warn',
    category: 'payments',
  },
  nowpayments_topup_completed: {
    fa: 'واریز ارز دیجیتال (NOWPayments)',
    en: 'NOWPayments Crypto Deposit',
    tone: 'ok',
    category: 'payments',
  },
  nowpayments_partially_paid: {
    fa: 'پرداخت ناقص ارز دیجیتال',
    en: 'NOWPayments Partial Payment',
    tone: 'warn',
    category: 'payments',
  },
  nowpayments_settlement_rejected: {
    fa: 'رد تسویه ارز دیجیتال',
    en: 'NOWPayments Settlement Rejected',
    tone: 'danger',
    category: 'payments',
  },
  nowpayments_settlement_rejected_receipt_approved: {
    fa: 'رد تسویه ارز دیجیتال (رسید تأییدشده)',
    en: 'NOWPayments Rejected (Receipt Approved)',
    tone: 'warn',
    category: 'payments',
  },
  admin_add_bank_card: {
    fa: 'افزودن کارت بانکی',
    en: 'Bank Card Added',
    tone: 'ok',
    category: 'payments',
  },
  admin_update_bank_card: {
    fa: 'ویرایش کارت بانکی',
    en: 'Bank Card Updated',
    tone: 'brand',
    category: 'payments',
  },
  admin_enable_bank_card: {
    fa: 'فعال‌سازی کارت بانکی',
    en: 'Bank Card Enabled',
    tone: 'ok',
    category: 'payments',
  },
  admin_disable_bank_card: {
    fa: 'غیرفعال‌سازی کارت بانکی',
    en: 'Bank Card Disabled',
    tone: 'warn',
    category: 'payments',
  },
  admin_import_legacy_bank_card: {
    fa: 'انتقال کارت بانکی قدیمی',
    en: 'Legacy Bank Card Imported',
    tone: 'brand',
    category: 'payments',
  },
  admin_delete_bank_card: {
    fa: 'حذف کارت بانکی',
    en: 'Bank Card Deleted',
    tone: 'danger',
    category: 'payments',
  },
  admin_update_forapp_config: {
    fa: 'ویرایش تنظیمات درگاه ForApp',
    en: 'ForApp Config Updated',
    tone: 'brand',
    category: 'payments',
  },
  admin_rotate_forapp_api_key: {
    fa: 'تعویض کلید API درگاه ForApp',
    en: 'ForApp API Key Rotated',
    tone: 'warn',
    category: 'payments',
  },
  admin_update_nowpayments_config: {
    fa: 'ویرایش تنظیمات NOWPayments',
    en: 'NOWPayments Config Updated',
    tone: 'brand',
    category: 'payments',
  },

  // Services, Configs, Panels & Orphans
  admin_config_renewed: {
    fa: 'تمدید سرویس توسط ادمین',
    en: 'Service Renewed by Admin',
    tone: 'ok',
    category: 'services',
  },
  admin_config_created: {
    fa: 'ساخت سرویس توسط ادمین',
    en: 'Service Created by Admin',
    tone: 'brand',
    category: 'services',
  },
  admin_create_user_config: {
    fa: 'ساخت سرویس توسط ادمین',
    en: 'Service Created by Admin',
    tone: 'brand',
    category: 'services',
  },
  admin_config_updated: {
    fa: 'ویرایش سرویس توسط ادمین',
    en: 'Service Edited by Admin',
    tone: 'brand',
    category: 'services',
  },
  admin_edit_user_config: {
    fa: 'ویرایش سرویس توسط ادمین',
    en: 'Service Edited by Admin',
    tone: 'brand',
    category: 'services',
  },
  admin_config_deleted: {
    fa: 'حذف سرویس توسط ادمین',
    en: 'Service Deleted by Admin',
    tone: 'danger',
    category: 'services',
  },
  admin_config_toggled: {
    fa: 'تغییر وضعیت سرویس',
    en: 'Service Status Toggled',
    tone: 'warn',
    category: 'services',
  },
  admin_toggle_user_config: {
    fa: 'تغییر وضعیت سرویس',
    en: 'Service Status Toggled',
    tone: 'warn',
    category: 'services',
  },
  admin_config_reset_usage: {
    fa: 'ریست حجم سرویس',
    en: 'Service Traffic Reset',
    tone: 'warn',
    category: 'services',
  },
  admin_reset_user_config_usage: {
    fa: 'ریست حجم سرویس',
    en: 'Service Traffic Reset',
    tone: 'warn',
    category: 'services',
  },
  admin_config_sub_revoked: {
    fa: 'تعویض لینک اتصال',
    en: 'Subscription Link Revoked',
    tone: 'warn',
    category: 'services',
  },
  admin_revoke_user_config_sub_url: {
    fa: 'تعویض لینک اتصال',
    en: 'Subscription Link Revoked',
    tone: 'warn',
    category: 'services',
  },
  config_transferred_out: {
    fa: 'انتقال سرویس به کاربر دیگر',
    en: 'Service Transferred Out',
    tone: 'brand',
    category: 'services',
  },
  subscription_transferred: {
    fa: 'انتقال سرویس',
    en: 'Service Transferred',
    tone: 'brand',
    category: 'services',
  },
  config_transferred_in: {
    fa: 'دریافت سرویس انتقالی',
    en: 'Service Transferred In',
    tone: 'ok',
    category: 'services',
  },
  admin_config_transferred: {
    fa: 'انتقال مالکیت سرویس توسط ادمین',
    en: 'Service Transferred by Admin',
    tone: 'brand',
    category: 'services',
  },
  admin_activate_next_plan: {
    fa: 'فعال‌سازی فوری پلن رزرو',
    en: 'Queued Next Plan Activated',
    tone: 'ok',
    category: 'services',
  },
  admin_create_panel: {
    fa: 'افزودن پنل جدید',
    en: 'Panel Added',
    tone: 'ok',
    category: 'services',
  },
  admin_update_panel: {
    fa: 'ویرایش تنظیمات پنل',
    en: 'Panel Updated',
    tone: 'brand',
    category: 'services',
  },
  admin_toggle_panel: {
    fa: 'تغییر وضعیت پنل',
    en: 'Panel Status Toggled',
    tone: 'warn',
    category: 'services',
  },
  admin_set_default_panel: {
    fa: 'تنظیم پنل پیش‌فرض',
    en: 'Default Panel Changed',
    tone: 'brand',
    category: 'services',
  },
  admin_delete_panel: {
    fa: 'حذف پنل',
    en: 'Panel Deleted',
    tone: 'danger',
    category: 'services',
  },
  admin_add_panel_service: {
    fa: 'افزودن سرویس به پنل',
    en: 'Panel Service Added',
    tone: 'ok',
    category: 'services',
  },
  admin_update_panel_service: {
    fa: 'ویرایش سرویس پنل',
    en: 'Panel Service Updated',
    tone: 'brand',
    category: 'services',
  },
  admin_set_default_panel_service: {
    fa: 'تنظیم سرویس پیش‌فرض پنل',
    en: 'Default Panel Service Set',
    tone: 'brand',
    category: 'services',
  },
  admin_set_custom_volume_target_service: {
    fa: 'تنظیم سرویس مقصد حجم دلخواه',
    en: 'Custom-Volume Target Service Set',
    tone: 'brand',
    category: 'services',
  },
  admin_delete_panel_service: {
    fa: 'حذف سرویس از پنل',
    en: 'Panel Service Deleted',
    tone: 'danger',
    category: 'services',
  },
  admin_panel_services_sync: {
    fa: 'همگام‌سازی سرویس‌های پنل',
    en: 'Panel Services Synced',
    tone: 'ok',
    category: 'services',
  },
  orphan_local_binding_removed: {
    fa: 'حذف رکورد Orphan',
    en: 'Orphan Binding Removed',
    tone: 'warn',
    category: 'services',
  },
  orphan_remote_service_assigned: {
    fa: 'تخصیص سرویس Orphan',
    en: 'Orphan Service Assigned',
    tone: 'ok',
    category: 'services',
  },
  orphan_remote_service_deleted: {
    fa: 'حذف سرویس بدون مالک از پنل',
    en: 'Orphan Remote Service Deleted',
    tone: 'danger',
    category: 'services',
  },
  orphan_issue_ignored: {
    fa: 'نادیده‌گرفتن مغایرت Orphan',
    en: 'Orphan Issue Ignored',
    tone: 'neutral',
    category: 'services',
  },
  orphan_issue_reopened: {
    fa: 'بازگشایی مجدد مغایرت Orphan',
    en: 'Orphan Issue Reopened',
    tone: 'warn',
    category: 'services',
  },
  orphan_remote_baseline_established: {
    fa: 'ثبت خط مبنای سرویس‌های پنل',
    en: 'Panel Baseline Established',
    tone: 'neutral',
    category: 'services',
  },
  expired_config_cleanup: {
    fa: 'پاکسازی خودکار سرویس منقضی',
    en: 'Expired Config Cleanup',
    tone: 'neutral',
    category: 'services',
  },
  admin_cleanup_expired_configs: {
    fa: 'پاکسازی سرویس‌های منقضی',
    en: 'Expired Configs Cleanup',
    tone: 'neutral',
    category: 'services',
  },

  // Users, Groups, Admins, Anti-Fraud & Direct Messaging
  user_banned: { fa: 'مسدودسازی کاربر', en: 'User Banned', tone: 'danger', category: 'users' },
  admin_ban_user_with_reason: {
    fa: 'مسدودسازی کاربر',
    en: 'User Banned',
    tone: 'danger',
    category: 'users',
  },
  user_unbanned: { fa: 'رفع مسدودی کاربر', en: 'User Unbanned', tone: 'ok', category: 'users' },
  admin_unban_user_with_reason: {
    fa: 'رفع مسدودی کاربر',
    en: 'User Unbanned',
    tone: 'ok',
    category: 'users',
  },
  user_group_created: {
    fa: 'ساخت گروه کاربری',
    en: 'User Group Created',
    tone: 'ok',
    category: 'users',
  },
  user_group_updated: {
    fa: 'ویرایش گروه کاربری',
    en: 'User Group Updated',
    tone: 'brand',
    category: 'users',
  },
  user_group_deleted: {
    fa: 'حذف گروه کاربری',
    en: 'User Group Deleted',
    tone: 'danger',
    category: 'users',
  },
  user_group_assigned: {
    fa: 'تغییر گروه کاربری',
    en: 'User Group Updated',
    tone: 'brand',
    category: 'users',
  },
  user_group_cleared: {
    fa: 'حذف گروه کاربری',
    en: 'User Group Cleared',
    tone: 'warn',
    category: 'users',
  },
  admin_user_group_assigned: {
    fa: 'تغییر گروه کاربری',
    en: 'User Group Updated',
    tone: 'brand',
    category: 'users',
  },
  direct_message_sent: {
    fa: 'ارسال پیام مستقیم',
    en: 'Direct Message Sent',
    tone: 'brand',
    category: 'users',
  },
  admin_direct_message: {
    fa: 'ارسال پیام مستقیم',
    en: 'Direct Message Sent',
    tone: 'brand',
    category: 'users',
  },
  admin_added: {
    fa: 'ارتقا به مدیر ربات',
    en: 'Promoted to Admin',
    tone: 'brand',
    category: 'users',
  },
  admin_removed: {
    fa: 'عزل از مدیران ربات',
    en: 'Removed from Admins',
    tone: 'danger',
    category: 'users',
  },
  admin_approve_referral_fraud_flag: {
    fa: 'تأیید گزارش ضدتقلب رفرال',
    en: 'Referral Fraud Flag Approved',
    tone: 'ok',
    category: 'users',
  },
  admin_reject_referral_fraud_flag: {
    fa: 'رد گزارش ضدتقلب رفرال',
    en: 'Referral Fraud Flag Rejected',
    tone: 'danger',
    category: 'users',
  },
  admin_update_referral_fraud_settings: {
    fa: 'ویرایش تنظیمات ضدتقلب رفرال',
    en: 'Referral Fraud Settings Updated',
    tone: 'brand',
    category: 'users',
  },
  admin_set_card_payment_policy: {
    fa: 'تغییر سیاست کارت‌به‌کارت کاربر',
    en: 'User Card Policy Updated',
    tone: 'warn',
    category: 'users',
  },
  admin_upsert_pending_username_grant: {
    fa: 'ثبت اعتبار پیش‌ثبت‌شده',
    en: 'Pending Username Grant Saved',
    tone: 'ok',
    category: 'users',
  },
  admin_delete_pending_username_grant: {
    fa: 'حذف اعتبار پیش‌ثبت‌شده',
    en: 'Pending Username Grant Deleted',
    tone: 'danger',
    category: 'users',
  },
  pending_username_grant_claimed: {
    fa: 'دریافت خودکار اعتبار پیش‌ثبت‌شده',
    en: 'Pending Username Grant Claimed',
    tone: 'ok',
    category: 'users',
  },

  // System, Settings, Promos, Gifts, Channels, Broadcast & Cleanup
  bulk_gift_queued: {
    fa: 'ثبت صف هدیه همگانی',
    en: 'Bulk Gift Queued',
    tone: 'brand',
    category: 'system',
  },
  bulk_gift_applied: {
    fa: 'اعمال هدیه همگانی روی سرویس',
    en: 'Bulk Gift Applied',
    tone: 'ok',
    category: 'system',
  },
  bulk_gift_completed: {
    fa: 'تکمیل هدیه همگانی',
    en: 'Bulk Gift Completed',
    tone: 'ok',
    category: 'system',
  },
  bulk_gift_cancel_requested: {
    fa: 'درخواست لغو هدیه همگانی',
    en: 'Bulk Gift Cancel Requested',
    tone: 'warn',
    category: 'system',
  },
  bulk_gift_cancelled: {
    fa: 'لغو هدیه همگانی',
    en: 'Bulk Gift Cancelled',
    tone: 'warn',
    category: 'system',
  },
  broadcast_created: {
    fa: 'ایجاد پیام همگانی',
    en: 'Broadcast Created',
    tone: 'brand',
    category: 'system',
  },
  broadcast_queued: {
    fa: 'ثبت صف پیام همگانی',
    en: 'Broadcast Queued',
    tone: 'brand',
    category: 'system',
  },
  broadcast_completed: {
    fa: 'تکمیل ارسال پیام همگانی',
    en: 'Broadcast Completed',
    tone: 'ok',
    category: 'system',
  },
  broadcast_cancel_requested: {
    fa: 'درخواست لغو پیام همگانی',
    en: 'Broadcast Cancel Requested',
    tone: 'warn',
    category: 'system',
  },
  broadcast_cancelled: {
    fa: 'لغو پیام همگانی',
    en: 'Broadcast Cancelled',
    tone: 'warn',
    category: 'system',
  },
  admin_create_promo: {
    fa: 'ساخت کد تخفیف/هدیه',
    en: 'Promo Code Created',
    tone: 'ok',
    category: 'system',
  },
  admin_create_bulk_promos: {
    fa: 'تولید دسته‌ای کدهای تخفیف/هدیه',
    en: 'Bulk Promo Codes Generated',
    tone: 'ok',
    category: 'system',
  },
  admin_update_promo: {
    fa: 'ویرایش کد تخفیف/هدیه',
    en: 'Promo Code Updated',
    tone: 'brand',
    category: 'system',
  },
  admin_delete_promo: {
    fa: 'حذف کد تخفیف/هدیه',
    en: 'Promo Code Deleted',
    tone: 'danger',
    category: 'system',
  },
  admin_create_catalog_discount: {
    fa: 'ساخت تخفیف فصلی',
    en: 'Seasonal Discount Created',
    tone: 'ok',
    category: 'system',
  },
  admin_update_catalog_discount: {
    fa: 'ویرایش تخفیف فصلی',
    en: 'Seasonal Discount Updated',
    tone: 'brand',
    category: 'system',
  },
  admin_delete_catalog_discount: {
    fa: 'حذف تخفیف فصلی',
    en: 'Seasonal Discount Deleted',
    tone: 'danger',
    category: 'system',
  },
  admin_create_purchase_gift: {
    fa: 'ساخت پیشنهاد هدیه خرید',
    en: 'Purchase Gift Created',
    tone: 'ok',
    category: 'system',
  },
  admin_update_purchase_gift: {
    fa: 'ویرایش پیشنهاد هدیه خرید',
    en: 'Purchase Gift Updated',
    tone: 'brand',
    category: 'system',
  },
  admin_delete_purchase_gift: {
    fa: 'حذف پیشنهاد هدیه خرید',
    en: 'Purchase Gift Deleted',
    tone: 'danger',
    category: 'system',
  },
  admin_update_report_group: {
    fa: 'ویرایش تنظیمات گروه گزارش و بکاپ',
    en: 'Report Group & Backup Updated',
    tone: 'brand',
    category: 'system',
  },
  admin_auto_create_report_topics: {
    fa: 'ساخت خودکار تاپیک‌های گروه گزارش',
    en: 'Report Group Topics Auto-Created',
    tone: 'ok',
    category: 'system',
  },
  admin_send_daily_report_now: {
    fa: 'ارسال فوری گزارش روزانه',
    en: 'Daily Report Sent Now',
    tone: 'ok',
    category: 'system',
  },
  admin_send_backup_now: {
    fa: 'ارسال فوری بکاپ دیتابیس',
    en: 'Manual Backup Sent Now',
    tone: 'ok',
    category: 'system',
  },
  admin_update_tutorials: {
    fa: 'ویرایش آموزش‌های اتصال',
    en: 'Device Tutorials Updated',
    tone: 'brand',
    category: 'system',
  },
  admin_reset_tutorials: {
    fa: 'بازنشانی آموزش‌های اتصال به پیش‌فرض',
    en: 'Device Tutorials Reset to Defaults',
    tone: 'warn',
    category: 'system',
  },
  admin_update_bot_text: {
    fa: 'ویرایش متن یا دکمه ربات',
    en: 'Bot Text / Button Updated',
    tone: 'brand',
    category: 'system',
  },
  admin_reset_bot_text: {
    fa: 'بازگردانی متن یا دکمه ربات به پیش‌فرض',
    en: 'Bot Text / Button Reset to Default',
    tone: 'warn',
    category: 'system',
  },
  forced_join_scope_updated: {
    fa: 'تغییر محدوده عضویت اجباری',
    en: 'Forced-Join Scope Updated',
    tone: 'brand',
    category: 'system',
  },
  admin_update_forced_join_scope: {
    fa: 'تغییر محدوده عضویت اجباری',
    en: 'Forced-Join Scope Updated',
    tone: 'brand',
    category: 'system',
  },
  admin_add_forced_join_channel: {
    fa: 'افزودن کانال عضویت اجباری',
    en: 'Forced-Join Channel Added',
    tone: 'ok',
    category: 'system',
  },
  admin_update_forced_join_channel: {
    fa: 'ویرایش کانال عضویت اجباری',
    en: 'Forced-Join Channel Updated',
    tone: 'brand',
    category: 'system',
  },
  admin_toggle_forced_join_channel: {
    fa: 'تغییر وضعیت کانال عضویت اجباری',
    en: 'Forced-Join Channel Toggled',
    tone: 'warn',
    category: 'system',
  },
  admin_delete_forced_join_channel: {
    fa: 'حذف کانال عضویت اجباری',
    en: 'Forced-Join Channel Deleted',
    tone: 'danger',
    category: 'system',
  },
  admin_upsert_managed_channel: {
    fa: 'ثبت/ویرایش کانال مدیریتی',
    en: 'Managed Channel Saved',
    tone: 'brand',
    category: 'system',
  },
  admin_delete_managed_channel: {
    fa: 'حذف کانال مدیریتی',
    en: 'Managed Channel Deleted',
    tone: 'danger',
    category: 'system',
  },
  admin_delete_channel_post: {
    fa: 'حذف پست کانال',
    en: 'Channel Post Deleted',
    tone: 'danger',
    category: 'system',
  },
  admin_update_cleanup_settings: {
    fa: 'ویرایش تنظیمات پاکسازی خودکار',
    en: 'Cleanup Settings Updated',
    tone: 'brand',
    category: 'system',
  },
  admin_manual_data_prune: {
    fa: 'پاکسازی دستی سوابق دیتابیس',
    en: 'Manual Database Prune',
    tone: 'warn',
    category: 'system',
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
  broadcast_job: { fa: 'پیام همگانی', en: 'Broadcast' },
  config_reconciliation_issue: { fa: 'تطبیق سرویس', en: 'Config Reconciliation' },
  pending_username_grant: { fa: 'اعتبار پیش‌ثبت‌شده', en: 'Pending Grant' },
  promo_code: { fa: 'کد تخفیف/هدیه', en: 'Promo Code' },
  catalog_discount: { fa: 'تخفیف فصلی', en: 'Seasonal Discount' },
  purchase_gift: { fa: 'هدیه خرید', en: 'Purchase Gift' },
  referral_fraud_flag: { fa: 'ضدتقلب رفرال', en: 'Referral Anti-Fraud' },
  referral_fraud_settings: { fa: 'ضدتقلب رفرال', en: 'Referral Anti-Fraud' },
  report_group: { fa: 'گروه گزارش', en: 'Report Group' },
  device_tutorials: { fa: 'آموزش اتصال', en: 'Device Tutorials' },
  bot_text: { fa: 'متن ربات', en: 'Bot Text' },
  panel: { fa: 'پنل', en: 'Panel' },
  panel_service: { fa: 'سرویس پنل', en: 'Panel Service' },
  bank_card: { fa: 'کارت بانکی', en: 'Bank Card' },
  forced_join_channel: { fa: 'عضویت اجباری', en: 'Forced-Join' },
  managed_channel: { fa: 'کانال مدیریتی', en: 'Managed Channel' },
  channel_post: { fa: 'پست کانال', en: 'Channel Post' },
  cleanup_settings: { fa: 'پاکسازی', en: 'Cleanup' },
  payment_settings: { fa: 'پرداخت', en: 'Payments' },
  system: { fa: 'سیستم', en: 'System' },
};

const SHORTENABLE_ID_PREFIX_RE = /^(?:rec|fad|po|pi|uc|tx|aud|audit|co|bg|pug|bc)_/iu;

function humanizeFallbackAction(action: string): string {
  return action
    .replace(/^admin_/u, '')
    .replace(/_/g, ' ')
    .replace(/\b\w/g, (ch) => ch.toUpperCase());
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
  const category: GlobalAuditLogCategory = def?.category ?? 'system';

  const details: string[] = [];
  const metadataPairs: Array<{ key: string; value: string }> = [];

  if (entry.metadata) {
    try {
      const parsed: unknown =
        typeof entry.metadata === 'string' ? JSON.parse(entry.metadata) : entry.metadata;
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
        const meta = parsed as Record<string, unknown>;
        for (const [k, v] of Object.entries(meta)) {
          if (v === undefined || v === null || v === '') continue;
          const rendered =
            typeof v === 'string' || typeof v === 'number' || typeof v === 'boolean'
              ? String(v)
              : JSON.stringify(v);
          metadataPairs.push({ key: k, value: rendered });
        }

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
        if (typeof meta.serviceName === 'string' && meta.serviceName.trim()) {
          details.push(meta.serviceName.trim());
        } else if (typeof meta.panelName === 'string' && meta.panelName.trim()) {
          details.push(meta.panelName.trim());
        } else if (typeof meta.name === 'string' && meta.name.trim()) {
          details.push(meta.name.trim());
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
        if (typeof meta.key === 'string' && meta.key.trim()) {
          const loc = typeof meta.locale === 'string' ? `${meta.locale}.` : '';
          details.push(`${loc}${meta.key.trim()}`);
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
        if (typeof meta.enabled === 'boolean') {
          details.push(meta.enabled ? (isFa ? 'فعال' : 'Enabled') : isFa ? 'غیرفعال' : 'Disabled');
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
      : entry.entityType === 'user_config' || entry.entityType === 'bot_text'
        ? entry.entityId
        : `#${entry.entityId}`;
    entityBadge = etLabel ? `${isFa ? etLabel.fa : etLabel.en} ${cleanId}` : cleanId;
  }

  return {
    title,
    tone,
    category,
    details,
    entityBadge,
    isSystem: !entry.actorTelegramId || entry.actorTelegramId <= 0,
    metadataPairs,
  };
}
