/**
 * Canonical domain metadata, 2x2 classification (Message vs Button × User vs Admin),
 * sub-categories, essential quick-picks, placeholder metadata, and validation helpers
 * shared identically by both the Telegram Admin editor and the WebApp Admin API.
 */
import {
  validateTranslationOverrideDetailed,
  type DetailedValidationResult,
  type SupportedLocale,
} from './TranslationService.js';

export type TextItemKind = 'message' | 'button';
export type TextAudience = 'user' | 'admin';

export type EssentialTextItem = {
  id: string;
  key: string;
  labelKey: string;
  descKey: string;
};

export type EssentialButtonItem = {
  id: string;
  key: string;
  labelFa: string;
  labelEn: string;
  descFa: string;
  descEn: string;
};

export const ESSENTIAL_USER_TEXTS: readonly EssentialTextItem[] = [
  {
    id: 'onboarding_welcome',
    key: 'onboarding_welcome',
    labelKey: 'admin_text_item_onboarding',
    descKey: 'admin_text_desc_onboarding',
  },
  {
    id: 'home_subtitle',
    key: 'home_subtitle',
    labelKey: 'admin_text_item_home_subtitle',
    descKey: 'admin_text_desc_home_subtitle',
  },
  {
    id: 'shop_subtitle',
    key: 'shop_subtitle',
    labelKey: 'admin_text_item_shop_subtitle',
    descKey: 'admin_text_desc_shop_subtitle',
  },
  {
    id: 'purchase_success_subtitle',
    key: 'purchase_success_subtitle',
    labelKey: 'admin_text_item_purchase_success',
    descKey: 'admin_text_desc_purchase_success',
  },
  {
    id: 'topup_subtitle',
    key: 'topup_subtitle',
    labelKey: 'admin_text_item_topup',
    descKey: 'admin_text_desc_topup',
  },
  {
    id: 'payment_method_card_to_card_desc',
    key: 'payment_method_card_to_card_desc',
    labelKey: 'admin_text_item_card_to_card',
    descKey: 'admin_text_desc_card_to_card',
  },
  {
    id: 'trial_preview_subtitle',
    key: 'trial_preview_subtitle',
    labelKey: 'admin_text_item_trial',
    descKey: 'admin_text_desc_trial',
  },
  {
    id: 'trial_terms',
    key: 'trial_terms',
    labelKey: 'admin_text_item_trial_terms',
    descKey: 'admin_text_desc_trial_terms',
  },
  {
    id: 'referral_subtitle',
    key: 'referral_subtitle',
    labelKey: 'admin_text_item_referral',
    descKey: 'admin_text_desc_referral',
  },
  {
    id: 'wheel_subtitle',
    key: 'wheel_subtitle',
    labelKey: 'admin_text_item_wheel',
    descKey: 'admin_text_desc_wheel',
  },
  {
    id: 'renewal_notification_subtitle',
    key: 'renewal_notification_subtitle',
    labelKey: 'admin_text_item_renewal_notice',
    descKey: 'admin_text_desc_renewal_notice',
  },
  {
    id: 'home_near_expiry_warning',
    key: 'home_near_expiry_warning',
    labelKey: 'admin_text_item_expiry_warning',
    descKey: 'admin_text_desc_expiry_warning',
  },
  {
    id: 'support_message',
    key: 'support_message',
    labelKey: 'admin_text_item_support',
    descKey: 'admin_text_desc_support',
  },
  {
    id: 'bot_maintenance_message',
    key: 'bot_maintenance_message',
    labelKey: 'admin_text_item_maintenance',
    descKey: 'admin_text_desc_maintenance',
  },
  {
    id: 'transfer_subtitle',
    key: 'transfer_subtitle',
    labelKey: 'admin_text_item_service_transfer',
    descKey: 'admin_text_desc_service_transfer',
  },
  {
    id: 'wallet_transfer_subtitle',
    key: 'wallet_transfer_subtitle',
    labelKey: 'admin_text_item_wallet_transfer',
    descKey: 'admin_text_desc_wallet_transfer',
  },
  {
    id: 'registration_closed_message',
    key: 'registration_closed_message',
    labelKey: 'admin_text_item_registration_closed',
    descKey: 'admin_text_desc_registration_closed',
  },
  {
    id: 'registration_invite_only_message',
    key: 'registration_invite_only_message',
    labelKey: 'admin_text_item_registration_invite_only',
    descKey: 'admin_text_desc_registration_invite_only',
  },
];

export const ESSENTIAL_USER_BUTTONS: readonly EssentialButtonItem[] = [
  {
    id: 'menu_buy_subscription',
    key: 'menu_buy_subscription',
    labelFa: '🛍️ دکمه خرید سرویس',
    labelEn: '🛍️ Buy Service button',
    descFa: 'دکمه اصلی ورود به فروشگاه در منوی کاربر',
    descEn: 'Primary button to open the shop from the user menu',
  },
  {
    id: 'menu_my_subscriptions',
    key: 'menu_my_subscriptions',
    labelFa: '📡 دکمه سرویس‌های من',
    labelEn: '📡 My Services button',
    descFa: 'دکمه مشاهده و مدیریت اشتراک‌های کاربر در منوی اصلی',
    descEn: 'Main menu button to list and manage user services',
  },
  {
    id: 'menu_wallet',
    key: 'menu_wallet',
    labelFa: '👛 دکمه کیف پول',
    labelEn: '👛 Wallet button',
    descFa: 'دکمه ورود به صفحه موجودی و شارژ کیف پول',
    descEn: 'Main menu button to open wallet and top-up',
  },
  {
    id: 'menu_free_trial',
    key: 'menu_free_trial',
    labelFa: '🎁 دکمه تست رایگان',
    labelEn: '🎁 Free Trial button',
    descFa: 'دکمه دریافت سرویس تست رایگان در منوی اصلی',
    descEn: 'Main menu button to claim a free trial config',
  },
  {
    id: 'menu_tutorials',
    key: 'menu_tutorials',
    labelFa: '📘 دکمه آموزش اتصال',
    labelEn: '📘 Tutorials button',
    descFa: 'دکمه راهنمای نصب و اتصال دستگاه‌ها در منوی اصلی',
    descEn: 'Main menu button for OS connection tutorials',
  },
  {
    id: 'menu_webapp_launch',
    key: 'menu_webapp_launch',
    labelFa: '✨ دکمه ورود به مینی‌اپ',
    labelEn: '✨ Open Mini App button',
    descFa: 'دکمه باز کردن پورتال وب (مینی‌اپ تلگرام)',
    descEn: 'Button to launch the Telegram Web Mini App',
  },
  {
    id: 'menu_referral',
    key: 'menu_referral',
    labelFa: '🤝 دکمه دعوت دوستان',
    labelEn: '🤝 Referral button',
    descFa: 'دکمه بخش زیرمجموعه‌گیری و لینک دعوت',
    descEn: 'Main menu button for referral links and rewards',
  },
  {
    id: 'menu_lucky_wheel',
    key: 'menu_lucky_wheel',
    labelFa: '🎡 دکمه گردونه شانس',
    labelEn: '🎡 Lucky Wheel button',
    descFa: 'دکمه ورود به گردونه شانس در منوی اصلی',
    descEn: 'Main menu button for the Lucky Wheel feature',
  },
  {
    id: 'menu_support',
    key: 'menu_support',
    labelFa: '💬 دکمه پشتیبانی',
    labelEn: '💬 Support button',
    descFa: 'دکمه تماس با پشتیبانی در منوی اصلی',
    descEn: 'Main menu button for support contact',
  },
  {
    id: 'menu_language',
    key: 'menu_language',
    labelFa: '🌐 دکمه تغییر زبان',
    labelEn: '🌐 Language button',
    descFa: 'دکمه انتخاب زبان فارسی / انگلیسی',
    descEn: 'Button to switch user interface language',
  },
  {
    id: 'buy_confirm_button',
    key: 'buy_confirm_button',
    labelFa: '✅ دکمه تأیید و پرداخت',
    labelEn: '✅ Confirm & Pay button',
    descFa: 'دکمه نهایی‌کردن خرید در صفحه چک‌اوت',
    descEn: 'Final purchase confirmation button on checkout',
  },
  {
    id: 'menu_top_up',
    key: 'menu_top_up',
    labelFa: '➕ دکمه افزایش موجودی',
    labelEn: '➕ Top Up button',
    descFa: 'دکمه شروع شارژ کیف پول',
    descEn: 'Button to start wallet top-up flow',
  },
  {
    id: 'renewal_button',
    key: 'renewal_button',
    labelFa: '🔄 دکمه تمدید سرویس',
    labelEn: '🔄 Renew Service button',
    descFa: 'دکمه تمدید اشتراک در صفحه جزئیات سرویس',
    descEn: 'Button to renew an existing service',
  },
  {
    id: 'addon_extra_gb_button',
    key: 'addon_extra_gb_button',
    labelFa: '➕ دکمه خرید حجم اضافه',
    labelEn: '➕ Buy Extra Traffic button',
    descFa: 'دکمه خرید حجم اضافه بدون ریست ترافیک',
    descEn: 'Non-resetting extra GB add-on button',
  },
  {
    id: 'addon_extra_days_button',
    key: 'addon_extra_days_button',
    labelFa: '📅 دکمه خرید زمان اضافه',
    labelEn: '📅 Buy Extra Days button',
    descFa: 'دکمه خرید روز اضافه روی سرویس فعال',
    descEn: 'Non-resetting extra days add-on button',
  },
  {
    id: 'subscription_qr_button',
    key: 'subscription_qr_button',
    labelFa: '📷 دکمه کد QR سرویس',
    labelEn: '📷 Service QR Code button',
    descFa: 'دکمه نمایش بارکد اتصال سرویس',
    descEn: 'Button to display service subscription QR code',
  },
  {
    id: 'subscription_transfer_button',
    key: 'subscription_transfer_button',
    labelFa: '🔀 دکمه انتقال سرویس',
    labelEn: '🔀 Transfer Service button',
    descFa: 'دکمه انتقال مالکیت اشتراک به کاربر دیگر',
    descEn: 'Button to transfer service ownership to another user',
  },
  {
    id: 'menu_back_main',
    key: 'menu_back_main',
    labelFa: '🏠 دکمه بازگشت به خانه',
    labelEn: '🏠 Back to Home button',
    descFa: 'دکمه بازگشت سریع به منوی اصلی کاربر',
    descEn: 'Quick navigation button back to Home screen',
  },
];

const ESSENTIAL_BY_KEY = new Map<string, EssentialTextItem>(
  ESSENTIAL_USER_TEXTS.map((item) => [item.key, item])
);

const ESSENTIAL_BUTTON_BY_KEY = new Map<string, EssentialButtonItem>(
  ESSENTIAL_USER_BUTTONS.map((item) => [item.key, item])
);

export function getEssentialTextItem(key: string): EssentialTextItem | undefined {
  return ESSENTIAL_BY_KEY.get(key);
}

export function getEssentialButtonItem(key: string): EssentialButtonItem | undefined {
  return ESSENTIAL_BUTTON_BY_KEY.get(key);
}

// ── 2×2 Classifier: Audience (User vs Admin) × Kind (Message vs Button) ─────

const USER_BUTTON_EXACT = new Set([
  'button_share_phone',
  'button_cancel_phone',
  'pagination_previous',
  'pagination_next',
  'tutorial_back_os',
  'tutorial_back_menu',
  'subscription_view_detail',
  'payment_method_card_to_card',
  'payment_method_forapp_auto',
  'payment_method_nowpayments',
]);

const ADMIN_BUTTON_EXACT = new Set([
  'admin_receipt_approve',
  'admin_receipt_reject',
  'admin_balance_add',
  'admin_balance_deduct',
  'admin_balance_set',
  'admin_search_again',
  'admin_pkg_add',
  'admin_yes',
  'admin_no',
  'admin_group_sales',
  'admin_webapp_toggle_enable',
  'admin_webapp_toggle_disable',
  'admin_webapp_edit_url',
  'admin_webapp_change_url',
  'admin_receipt_history_clear_search',
  'admin_groups_delete_transfer_none',
  'admin_groups_delete_transfer_to',
  'admin_user_group_expiry_permanent',
  'admin_text_preview_close',
  'admin_text_search_clear',
  'admin_promo_first_purchase_yes',
  'admin_promo_first_purchase_no',
  'admin_gift_filter_all_services',
]);

const ADMIN_BUTTON_PREFIXES = [
  'admin_nav_',
  'admin_naming_tb_',
  'admin_user_quick_topup_',
  'admin_cdisc_preset_',
  'admin_promo_preset_',
  'admin_forapp_filter_',
  'admin_promo_filter_',
  'admin_fj_scope_',
  'admin_broadcast_audience_',
  'admin_broadcast_group_',
  'admin_receipt_history_source_',
  'admin_text_switch_',
  'admin_text_detail_switch_',
  'admin_text_back_',
  'admin_text_item_',
] as const;

const ADMIN_BUTTON_SUFFIXES = [
  '_button',
  '_btn',
  '_back_hub',
  '_back_settings',
  '_back_to_list',
  '_back_to_detail',
  '_back_to_menu',
  '_back_to_naming',
  '_back_categories',
  '_shortcut',
] as const;

export function classifyTextAudience(key: string): TextAudience {
  return key.startsWith('admin_') ? 'admin' : 'user';
}

export function classifyTextKind(key: string): TextItemKind {
  if (!key.startsWith('admin_')) {
    if (
      key.startsWith('menu_') ||
      key.endsWith('_button') ||
      key.endsWith('_btn') ||
      key.includes('_btn_') ||
      USER_BUTTON_EXACT.has(key)
    ) {
      return 'button';
    }
    return 'message';
  }

  if (ADMIN_BUTTON_EXACT.has(key)) return 'button';
  if (key.includes('_btn_')) return 'button';
  if (ADMIN_BUTTON_SUFFIXES.some((suffix) => key.endsWith(suffix))) return 'button';
  if (ADMIN_BUTTON_PREFIXES.some((prefix) => key.startsWith(prefix))) return 'button';
  if (key.startsWith('admin_menu_') && key !== 'admin_menu_title') return 'button';
  if (
    key.startsWith('admin_text_mode_') &&
    key !== 'admin_text_mode_title' &&
    key !== 'admin_text_mode_subtitle'
  ) {
    return 'button';
  }
  if (key.startsWith('admin_text_cat_') && !key.startsWith('admin_text_cat_desc_')) {
    return 'button';
  }
  return 'message';
}

// ── Mutually Exclusive & Exhaustive Categories ───────────────────────────────

export type TextCategoryId =
  | 'user_home_nav'
  | 'user_shop_offers'
  | 'user_wallet'
  | 'user_services'
  | 'admin_users_receipts'
  | 'admin_sales_promos'
  | 'admin_panels_infra'
  | 'admin_system_texts';

export type TextCategory = {
  id: TextCategoryId;
  audience: TextAudience;
  labelKey: string;
  descriptionKey: string;
  matches: (key: string) => boolean;
};

const ADMIN_USERS_RECEIPTS_PREFIXES = [
  'admin_user_',
  'admin_users_',
  'admin_groups_',
  'admin_search_',
  'admin_username_',
  'admin_name_',
  'admin_target_',
  'admin_invalid_telegram_id',
  'admin_receipt_',
  'admin_renew_',
  'admin_balance_',
  'admin_new_balance_',
  'admin_invalid_balance',
  'admin_broadcast_',
  'admin_gift_',
  'admin_direct_',
  'admin_message_',
  'admin_msg_',
] as const;

const ADMIN_USERS_RECEIPTS_EXACT = new Set([
  'admin_yes',
  'admin_no',
  'admin_banned',
  'admin_active',
  'admin_topup_void_purchase_in_progress',
]);

const ADMIN_SALES_PROMOS_PREFIXES = [
  'admin_pkg_',
  'admin_package_',
  'admin_category_',
  'admin_sales_',
  'admin_bank_cards_',
  'admin_auto_pay_',
  'admin_forapp_',
  'admin_nowpayments_',
  'admin_stats_',
  'admin_promo_',
  'admin_invalid_promo_',
  'admin_growth_',
  'admin_cdisc_',
  'admin_addons_',
] as const;

const ADMIN_SALES_PROMOS_EXACT = new Set(['admin_no_promo_codes']);

const ADMIN_PANELS_INFRA_PREFIXES = [
  'admin_panel_',
  'admin_panels_',
  'admin_rebecca_',
  'admin_orphan_',
  'admin_backup_',
  'admin_webapp_',
] as const;

const ADMIN_SYSTEM_TEXTS_PREFIXES = [
  'admin_setting_',
  'admin_settings_',
  'admin_overview_',
  'admin_naming_',
  'admin_support_',
  'admin_menu_',
  'admin_home_',
  'admin_group_',
  'admin_daily_',
  'admin_system_',
  'admin_registry_',
  'admin_admin_',
  'admin_add_admin_',
  'admin_remove_admin_',
  'admin_detail_',
  'admin_last_admin_',
  'admin_text_',
  'admin_nav_',
  'admin_cfg_',
  'admin_fj_',
  'admin_registration_',
  'admin_confirm_target_',
] as const;

const ADMIN_SYSTEM_TEXTS_EXACT = new Set([
  'admin_bootstrap_env',
  'admin_access_denied',
  'admin_confirm_button',
  'admin_unset_value',
  'admin_bootstrap_owner_cannot_remove',
  'admin_self_cannot_remove',
]);

const USER_HOME_NAV_PREFIXES = [
  'onboarding_',
  'home_',
  'ui_status_',
  'menu_',
  'navigation_',
  'button_',
  'pagination_',
  'language_',
  'support_',
  'bot_maintenance_',
  'operation_',
  'text_input_',
  'photo_input_',
  'forced_join_',
  'registration_',
  'user_group_',
  'version_',
  'tutorial_',
] as const;

const USER_HOME_NAV_EXACT = new Set([
  'main_menu',
  'access_denied',
  'private_chat_only',
  'unexpected_text_hint',
  'user_not_found',
  'user_unit',
  'panel_origin_down_user_notice',
  'currency_toman',
  'currency_rial',
  'service_unit',
  'days_unit',
  'hours_unit',
  'minutes_unit',
  'traffic_unit_gb',
  'cached_data_label',
  'remaining',
  'expiry',
  'renewing',
  'user_confirm_button',
]);

const USER_SHOP_OFFERS_PREFIXES = [
  'shop_',
  'package_',
  'custom_',
  'checkout_',
  'purchase_',
  'buy_',
  'insufficient_balance',
  'trial_',
  'promo_',
  'referral_',
  'wheel_',
] as const;

const USER_SHOP_OFFERS_EXACT = new Set(['unlimited', 'currency_rate_unavailable']);

const USER_WALLET_PREFIXES = [
  'wallet_',
  'balance',
  'topup_',
  'payment_method_',
  'receipt_',
  'tx_type_',
  'forapp_',
  'auto_pay_',
  'nowpayments_',
] as const;

const USER_WALLET_EXACT = new Set(['direct_topup_button']);

const USER_SERVICES_PREFIXES = [
  'subscription_',
  'config_',
  'renewal_',
  'renew_',
  'auto_renew_',
  'claim_',
  'claimed_',
  'webhook_',
  'transfer_',
  'refund_reason_',
  'bulk_gift_',
  'addon_',
] as const;

const USER_SERVICES_EXACT = new Set(['subscriptions_loading', 'traffic_unavailable']);

function matchesAnyPrefix(key: string, prefixes: readonly string[]): boolean {
  return prefixes.some((prefix) => key.startsWith(prefix));
}

/**
 * Deterministic single-owner classifier for every catalog key.
 * Returns `undefined` for unrecognized keys so tests catch missing rules
 * instead of silently sweeping them into a catch-all bucket.
 */
export function classifyTranslationKey(key: string): TextCategoryId | undefined {
  if (key.startsWith('admin_')) {
    if (
      ADMIN_USERS_RECEIPTS_EXACT.has(key) ||
      matchesAnyPrefix(key, ADMIN_USERS_RECEIPTS_PREFIXES)
    ) {
      return 'admin_users_receipts';
    }
    if (ADMIN_SALES_PROMOS_EXACT.has(key) || matchesAnyPrefix(key, ADMIN_SALES_PROMOS_PREFIXES)) {
      return 'admin_sales_promos';
    }
    if (matchesAnyPrefix(key, ADMIN_PANELS_INFRA_PREFIXES)) {
      return 'admin_panels_infra';
    }
    if (ADMIN_SYSTEM_TEXTS_EXACT.has(key) || matchesAnyPrefix(key, ADMIN_SYSTEM_TEXTS_PREFIXES)) {
      return 'admin_system_texts';
    }
    return undefined;
  }

  if (USER_HOME_NAV_EXACT.has(key) || matchesAnyPrefix(key, USER_HOME_NAV_PREFIXES)) {
    return 'user_home_nav';
  }
  if (USER_SHOP_OFFERS_EXACT.has(key) || matchesAnyPrefix(key, USER_SHOP_OFFERS_PREFIXES)) {
    return 'user_shop_offers';
  }
  if (USER_WALLET_EXACT.has(key) || matchesAnyPrefix(key, USER_WALLET_PREFIXES)) {
    return 'user_wallet';
  }
  if (USER_SERVICES_EXACT.has(key) || matchesAnyPrefix(key, USER_SERVICES_PREFIXES)) {
    return 'user_services';
  }
  return undefined;
}

function defineCategory(
  id: TextCategoryId,
  audience: TextAudience,
  labelKey: string,
  descriptionKey: string
): TextCategory {
  return {
    id,
    audience,
    labelKey,
    descriptionKey,
    matches: (key: string) => classifyTranslationKey(key) === id,
  };
}

export const TEXT_CATEGORIES: readonly TextCategory[] = [
  defineCategory(
    'user_home_nav',
    'user',
    'admin_text_cat_user_home_nav',
    'admin_text_cat_desc_user_home_nav'
  ),
  defineCategory(
    'user_shop_offers',
    'user',
    'admin_text_cat_user_shop_offers',
    'admin_text_cat_desc_user_shop_offers'
  ),
  defineCategory(
    'user_wallet',
    'user',
    'admin_text_cat_user_wallet',
    'admin_text_cat_desc_user_wallet'
  ),
  defineCategory(
    'user_services',
    'user',
    'admin_text_cat_user_services',
    'admin_text_cat_desc_user_services'
  ),
  defineCategory(
    'admin_users_receipts',
    'admin',
    'admin_text_cat_admin_users_receipts',
    'admin_text_cat_desc_admin_users_receipts'
  ),
  defineCategory(
    'admin_sales_promos',
    'admin',
    'admin_text_cat_admin_sales_promos',
    'admin_text_cat_desc_admin_sales_promos'
  ),
  defineCategory(
    'admin_panels_infra',
    'admin',
    'admin_text_cat_admin_panels_infra',
    'admin_text_cat_desc_admin_panels_infra'
  ),
  defineCategory(
    'admin_system_texts',
    'admin',
    'admin_text_cat_admin_system_texts',
    'admin_text_cat_desc_admin_system_texts'
  ),
];

export function getTextCategory(categoryId: string): TextCategory | undefined {
  return TEXT_CATEGORIES.find((cat) => cat.id === categoryId);
}

export function getCategoriesForAudience(audience: TextAudience): readonly TextCategory[] {
  return TEXT_CATEGORIES.filter((cat) => cat.audience === audience);
}

export interface TranslationKeyFilter {
  kind?: TextItemKind;
  audience?: TextAudience;
  categoryId?: TextCategoryId;
  onlyEssential?: boolean;
  onlyCustomized?: boolean;
  customizedSet?: ReadonlySet<string>;
}

export function matchesTranslationKeyFilter(key: string, filter: TranslationKeyFilter): boolean {
  if (filter.kind && classifyTextKind(key) !== filter.kind) return false;
  if (filter.audience && classifyTextAudience(key) !== filter.audience) return false;
  if (filter.categoryId && classifyTranslationKey(key) !== filter.categoryId) return false;
  if (filter.onlyCustomized && !filter.customizedSet?.has(key)) return false;
  if (filter.onlyEssential) {
    if (filter.kind === 'button') {
      return ESSENTIAL_BUTTON_BY_KEY.has(key);
    }
    if (filter.kind === 'message') {
      return ESSENTIAL_BY_KEY.has(key);
    }
    return ESSENTIAL_BY_KEY.has(key) || ESSENTIAL_BUTTON_BY_KEY.has(key);
  }
  return true;
}

export function filterTranslationKeys(
  keys: readonly string[],
  filter: TranslationKeyFilter
): string[] {
  if (filter.onlyEssential && !filter.categoryId) {
    const orderedSource =
      filter.kind === 'button'
        ? ESSENTIAL_USER_BUTTONS.map((item) => item.key)
        : filter.kind === 'message'
          ? ESSENTIAL_USER_TEXTS.map((item) => item.key)
          : [
              ...ESSENTIAL_USER_TEXTS.map((item) => item.key),
              ...ESSENTIAL_USER_BUTTONS.map((item) => item.key),
            ];
    const available = new Set(keys);
    return orderedSource.filter(
      (k) => available.has(k) && matchesTranslationKeyFilter(k, { ...filter, onlyEssential: false })
    );
  }
  return keys.filter((key) => matchesTranslationKeyFilter(key, filter));
}

export interface TranslationBucketCounts {
  messageUser: number;
  messageAdmin: number;
  buttonUser: number;
  buttonAdmin: number;
  customizedMessageUser: number;
  customizedMessageAdmin: number;
  customizedButtonUser: number;
  customizedButtonAdmin: number;
  customizedTotal: number;
}

export function countTranslationKeysByBucket(
  allKeys: readonly string[],
  customizedSet?: ReadonlySet<string>
): TranslationBucketCounts {
  const counts: TranslationBucketCounts = {
    messageUser: 0,
    messageAdmin: 0,
    buttonUser: 0,
    buttonAdmin: 0,
    customizedMessageUser: 0,
    customizedMessageAdmin: 0,
    customizedButtonUser: 0,
    customizedButtonAdmin: 0,
    customizedTotal: 0,
  };

  for (const key of allKeys) {
    const kind = classifyTextKind(key);
    const audience = classifyTextAudience(key);
    const isCustom = customizedSet?.has(key) ?? false;
    if (isCustom) counts.customizedTotal += 1;

    if (kind === 'message' && audience === 'user') {
      counts.messageUser += 1;
      if (isCustom) counts.customizedMessageUser += 1;
    } else if (kind === 'message' && audience === 'admin') {
      counts.messageAdmin += 1;
      if (isCustom) counts.customizedMessageAdmin += 1;
    } else if (kind === 'button' && audience === 'user') {
      counts.buttonUser += 1;
      if (isCustom) counts.customizedButtonUser += 1;
    } else {
      counts.buttonAdmin += 1;
      if (isCustom) counts.customizedButtonAdmin += 1;
    }
  }
  return counts;
}

// ── Shared Button + Template Validation (Telegram & WebApp parity) ──────────

export const MAX_BUTTON_LABEL_LENGTH = 120;

export type BotTextValidationResult = {
  valid: boolean;
  errorReason?:
    | DetailedValidationResult['errorReason']
    | 'BUTTON_MULTILINE'
    | 'BUTTON_TOO_LONG'
    | 'INVALID_MARKDOWN';
  missingPlaceholders: string[];
  extraPlaceholders: string[];
  markdownError?: string;
};

function isEscapedCharAt(text: string, index: number): boolean {
  let backslashes = 0;
  for (let i = index - 1; i >= 0 && text[i] === '\\'; i -= 1) {
    backslashes += 1;
  }
  return backslashes % 2 === 1;
}

/**
 * Pure Telegram Markdown v1 syntax checker usable from domain & WebApp API
 * without importing grammY/Telegram transport code.
 */
export function validateTelegramMarkdownSyntax(text: string): { valid: boolean; error?: string } {
  if (!text) return { valid: true };

  let inBacktick = false;
  let inAsterisk = false;
  let inUnderscore = false;
  let inLinkText = false;

  for (let i = 0; i < text.length; i += 1) {
    const char = text[i];
    if (char === '`') {
      if (inBacktick || !isEscapedCharAt(text, i)) {
        inBacktick = !inBacktick;
      }
      continue;
    }
    if (inBacktick) continue;

    if (char === '*') {
      if (!inAsterisk && isEscapedCharAt(text, i)) continue;
      inAsterisk = !inAsterisk;
    } else if (char === '_') {
      if (!inUnderscore && isEscapedCharAt(text, i)) continue;
      inUnderscore = !inUnderscore;
    } else if (char === '[') {
      if (isEscapedCharAt(text, i)) continue;
      inLinkText = true;
    } else if (char === ']') {
      if (isEscapedCharAt(text, i)) continue;
      inLinkText = false;
    }
  }

  if (inBacktick) return { valid: false, error: 'Unmatched backtick (`) marker' };
  if (inAsterisk) return { valid: false, error: 'Unmatched asterisk (*) marker' };
  if (inUnderscore) return { valid: false, error: 'Unmatched underscore (_) marker' };
  if (inLinkText) return { valid: false, error: 'Unclosed link bracket ([)' };
  return { valid: true };
}

export function validateTemplateMarkdownSyntax(template: string): {
  valid: boolean;
  error?: string;
} {
  const placeholderNeutralized = template.replace(/\{[a-z0-9_]+\}/giu, 'X');
  return validateTelegramMarkdownSyntax(placeholderNeutralized);
}

/**
 * Validate a candidate bot text or button override against placeholder rules,
 * single-line button bounds, and Telegram Markdown v1 syntax.
 */
export function validateBotTextOverride(
  key: string,
  value: string,
  hardcoded?: string
): BotTextValidationResult {
  const base = validateTranslationOverrideDetailed(value, hardcoded);
  if (!base.valid) {
    return base;
  }

  const kind = classifyTextKind(key);
  if (kind === 'button') {
    if (/[\r\n]/u.test(value)) {
      return {
        valid: false,
        errorReason: 'BUTTON_MULTILINE',
        missingPlaceholders: [],
        extraPlaceholders: [],
      };
    }
    if ([...value].length > MAX_BUTTON_LABEL_LENGTH) {
      return {
        valid: false,
        errorReason: 'BUTTON_TOO_LONG',
        missingPlaceholders: [],
        extraPlaceholders: [],
      };
    }
  } else if (hardcoded !== undefined && validateTemplateMarkdownSyntax(hardcoded).valid) {
    const md = validateTemplateMarkdownSyntax(value);
    if (!md.valid) {
      return {
        valid: false,
        errorReason: 'INVALID_MARKDOWN',
        missingPlaceholders: [],
        extraPlaceholders: [],
        markdownError: md.error,
      };
    }
  }

  return { valid: true, missingPlaceholders: [], extraPlaceholders: [] };
}

// ── Locale Labels (Mandatory: 🦁 فارسی / 🇬🇧 English) ─────────────────────────

export function localeDisplayLabel(locale: SupportedLocale): string {
  return locale === 'fa' ? '🦁 فارسی' : '🇬🇧 English';
}

export function alternateLocale(locale: SupportedLocale): SupportedLocale {
  return locale === 'fa' ? 'en' : 'fa';
}

// ── Bilingual Placeholder Metadata (100% Catalog Coverage) ───────────────────

export type PlaceholderMeta = {
  fa: string;
  en: string;
  sampleFa: string;
  sampleEn: string;
};

export const PLACEHOLDER_METADATA: Readonly<Record<string, PlaceholderMeta>> = {
  active: {
    fa: 'تعداد یا وضعیت فعال',
    en: 'Active count or status',
    sampleFa: 'فعال',
    sampleEn: 'Active',
  },
  added: {
    fa: 'مقدار اضافه‌شده در تمدید (حجم یا روز)',
    en: 'Added traffic or days in renewal',
    sampleFa: '۳۰',
    sampleEn: '30',
  },
  amount: {
    fa: 'مبلغ تراکنش یا تخفیف',
    en: 'Transaction or discount amount',
    sampleFa: '۵۰٬۰۰۰',
    sampleEn: '50,000',
  },
  api_key: {
    fa: 'کلید امنیتی API درگاه',
    en: 'Gateway API secret key',
    sampleFa: 'fa_sample_key_1234',
    sampleEn: 'fa_sample_key_1234',
  },
  approved: {
    fa: 'تعداد رسیدهای تأییدشده',
    en: 'Approved receipts count',
    sampleFa: '۱۲',
    sampleEn: '12',
  },
  balance: {
    fa: 'موجودی کیف پول',
    en: 'Wallet balance',
    sampleFa: '۱۵۰٬۰۰۰',
    sampleEn: '150,000',
  },
  bank: {
    fa: 'نام بانک',
    en: 'Bank name',
    sampleFa: 'بانک صادرات',
    sampleEn: 'Bank Saderat',
  },
  card: {
    fa: 'شماره کارت بانکی',
    en: 'Bank card number',
    sampleFa: '6037 6981 1130 6846',
    sampleEn: '6037 6981 1130 6846',
  },
  categories: {
    fa: 'تعداد دسته‌بندی‌های فعال',
    en: 'Active categories count',
    sampleFa: '۳',
    sampleEn: '3',
  },
  code: {
    fa: 'کد تخفیف یا هدیه',
    en: 'Promo or gift code',
    sampleFa: 'OFF30',
    sampleEn: 'OFF30',
  },
  configs: {
    fa: 'تعداد سرویس‌های مشمول',
    en: 'Eligible services count',
    sampleFa: '۴۲',
    sampleEn: '42',
  },
  count: {
    fa: 'تعداد موارد',
    en: 'Item count',
    sampleFa: '۱۲',
    sampleEn: '12',
  },
  currency: {
    fa: 'واحد پول',
    en: 'Currency unit',
    sampleFa: 'تومان',
    sampleEn: 'Toman',
  },
  current: {
    fa: 'مقدار یا وضعیت فعلی',
    en: 'Current value or status',
    sampleFa: 'فعال',
    sampleEn: 'Enabled',
  },
  current_value: {
    fa: 'مقدار فعلی تنظیم',
    en: 'Current setting value',
    sampleFa: '5000',
    sampleEn: '5000',
  },
  date: {
    fa: 'تاریخ',
    en: 'Date',
    sampleFa: '۱۴۰۵/۰۸/۳۰',
    sampleEn: '2026-11-20',
  },
  days: {
    fa: 'تعداد روز اعتبار',
    en: 'Validity or remaining days',
    sampleFa: '۳۰',
    sampleEn: '30',
  },
  days_unit: {
    fa: 'واحد زمان (روز)',
    en: 'Day unit',
    sampleFa: 'روز',
    sampleEn: 'days',
  },
  description: {
    fa: 'توضیح بخش',
    en: 'Section description',
    sampleFa: 'تنظیمات فروش و بسته‌ها',
    sampleEn: 'Sales and package settings',
  },
  domain: {
    fa: 'نام دامنه',
    en: 'Domain name',
    sampleFa: 'app.example.com',
    sampleEn: 'app.example.com',
  },
  error: {
    fa: 'متن خطا',
    en: 'Error details',
    sampleFa: 'اتصال برقرار نشد',
    sampleEn: 'Connection timed out',
  },
  failed: {
    fa: 'تعداد موارد ناموفق',
    en: 'Failed items count',
    sampleFa: '۱',
    sampleEn: '1',
  },
  gb: {
    fa: 'میزان حجم (گیگابایت)',
    en: 'Traffic quota (GB)',
    sampleFa: '۵۰',
    sampleEn: '50',
  },
  healthy: {
    fa: 'تعداد پنل‌های سالم',
    en: 'Healthy panels count',
    sampleFa: '۲',
    sampleEn: '2',
  },
  holder: {
    fa: 'نام صاحب کارت بانکی',
    en: 'Bank card holder name',
    sampleFa: 'حسین کریمی',
    sampleEn: 'Hossein Karimi',
  },
  hours: {
    fa: 'تعداد ساعت',
    en: 'Hours count',
    sampleFa: '۵',
    sampleEn: '5',
  },
  hours_unit: {
    fa: 'واحد ساعت',
    en: 'Hours unit',
    sampleFa: 'ساعت',
    sampleEn: 'hours',
  },
  id: {
    fa: 'شناسه عددی',
    en: 'Numeric ID',
    sampleFa: '123456789',
    sampleEn: '123456789',
  },
  ignored: {
    fa: 'تعداد موارد نادیده‌گرفته‌شده',
    en: 'Ignored items count',
    sampleFa: '۲',
    sampleEn: '2',
  },
  inactive: {
    fa: 'تعداد موارد غیرفعال',
    en: 'Inactive items count',
    sampleFa: '۲',
    sampleEn: '2',
  },
  instance: {
    fa: 'نام اینستنس ربات',
    en: 'Bot instance name',
    sampleFa: 'main',
    sampleEn: 'main',
  },
  issues: {
    fa: 'تعداد سرویس‌های دارای هشدار',
    en: 'Services with warnings count',
    sampleFa: '۱',
    sampleEn: '1',
  },
  label: {
    fa: 'برچسب شخصی سرویس',
    en: 'Personal service label',
    sampleFa: 'گوشی شخصی',
    sampleEn: 'My Phone',
  },
  lang: {
    fa: 'برچسب زبان',
    en: 'Language label',
    sampleFa: '🦁 فارسی',
    sampleEn: '🇬🇧 English',
  },
  latency: {
    fa: 'زمان پاسخ (میلی‌ثانیه)',
    en: 'Latency (ms)',
    sampleFa: '۴۲',
    sampleEn: '42',
  },
  local: {
    fa: 'تعداد رکوردهای محلی ناپدیدشده',
    en: 'Missing local records count',
    sampleFa: '۱',
    sampleEn: '1',
  },
  max: {
    fa: 'حداکثر مقدار مجاز',
    en: 'Maximum allowed value',
    sampleFa: '۵۰۰',
    sampleEn: '500',
  },
  min: {
    fa: 'حداقل مقدار مجاز',
    en: 'Minimum allowed value',
    sampleFa: '۵',
    sampleEn: '5',
  },
  minutes: {
    fa: 'تعداد دقیقه',
    en: 'Minutes count',
    sampleFa: '۲۰',
    sampleEn: '20',
  },
  minutes_unit: {
    fa: 'واحد دقیقه',
    en: 'Minutes unit',
    sampleFa: 'دقیقه',
    sampleEn: 'minutes',
  },
  name: {
    fa: 'نام کاربر، بسته یا دسته',
    en: 'User, package, or category name',
    sampleFa: 'بسته نقره‌ای',
    sampleEn: 'Silver Plan',
  },
  packages: {
    fa: 'تعداد بسته‌های فعال',
    en: 'Active packages count',
    sampleFa: '۶',
    sampleEn: '6',
  },
  package: {
    fa: 'نام بستهٔ انتخاب‌شده',
    en: 'Selected package name',
    sampleFa: '۵۰ گیگ · ۳۰ روز',
    sampleEn: '50 GB · 30d',
  },
  page: {
    fa: 'شماره صفحه فعلی',
    en: 'Current page number',
    sampleFa: '۱',
    sampleEn: '1',
  },
  payable: {
    fa: 'مبلغ یکتای قابل پرداخت فاکتور',
    en: 'Unique payable invoice amount',
    sampleFa: '۱۵۰٬۲۰۸',
    sampleEn: '150,208',
  },
  pending: {
    fa: 'تعداد موارد در انتظار',
    en: 'Pending items count',
    sampleFa: '۳',
    sampleEn: '3',
  },
  percent: {
    fa: 'درصد تخفیف',
    en: 'Discount percentage',
    sampleFa: '۲۰',
    sampleEn: '20',
  },
  placeholders: {
    fa: 'فهرست متغیرها',
    en: 'List of placeholders',
    sampleFa: '`{username}`, `{balance}`',
    sampleEn: '`{username}`, `{balance}`',
  },
  prefix_value: {
    fa: 'مقدار پیشوند فعلی',
    en: 'Current prefix value',
    sampleFa: 'reb',
    sampleEn: 'reb',
  },
  price: {
    fa: 'قیمت بسته یا هر گیگ',
    en: 'Package or per-GB price',
    sampleFa: '۱۲۰٬۰۰۰',
    sampleEn: '120,000',
  },
  rate: {
    fa: 'نرخ تبدیل ارز',
    en: 'Currency exchange rate',
    sampleFa: '۸۵٬۰۰۰',
    sampleEn: '85,000',
  },
  reason: {
    fa: 'علت یا جزئیات خطا',
    en: 'Reason or error message',
    sampleFa: 'خطای اتصال به درگاه',
    sampleEn: 'Gateway connection error',
  },
  rejected: {
    fa: 'تعداد موارد ردشده',
    en: 'Rejected items count',
    sampleFa: '۱',
    sampleEn: '1',
  },
  remaining: {
    fa: 'مقدار باقی‌مانده (حجم یا روز)',
    en: 'Remaining traffic or days',
    sampleFa: '۲ گیگ',
    sampleEn: '2 GB',
  },
  requested: {
    fa: 'مبلغ پایه درخواستی کاربر',
    en: 'User requested base amount',
    sampleFa: '۱۵۰٬۰۰۰',
    sampleEn: '150,000',
  },
  remote: {
    fa: 'تعداد سرویس‌های بدون مالک در پنل',
    en: 'Unassigned panel services count',
    sampleFa: '۲',
    sampleEn: '2',
  },
  resolvedIp: {
    fa: 'آی‌پی شناسایی‌شده دامنه',
    en: 'Resolved domain IP',
    sampleFa: '203.0.113.10',
    sampleEn: '203.0.113.10',
  },
  search: {
    fa: 'عبارت جست‌وجوشده',
    en: 'Search query',
    sampleFa: 'فروشگاه',
    sampleEn: 'shop',
  },
  service: {
    fa: 'نام یا شناسهٔ سرویس',
    en: 'Service name or identifier',
    sampleFa: 'reb1042',
    sampleEn: 'reb1042',
  },
  serverIp: {
    fa: 'آی‌پی سرور',
    en: 'Server IP address',
    sampleFa: '198.51.100.42',
    sampleEn: '198.51.100.42',
  },
  short_id: {
    fa: 'شناسه کوتاه رسید',
    en: 'Short receipt ID',
    sampleFa: 'A8F4',
    sampleEn: 'A8F4',
  },
  size: {
    fa: 'حجم فایل بکاپ',
    en: 'Backup file size',
    sampleFa: '4.2 MB',
    sampleEn: '4.2 MB',
  },
  status: {
    fa: 'وضعیت سرویس',
    en: 'Service status',
    sampleFa: 'فعال',
    sampleEn: 'active',
  },
  telegram_id: {
    fa: 'شناسه عددی تلگرام',
    en: 'Telegram user ID',
    sampleFa: '123456789',
    sampleEn: '123456789',
  },
  total: {
    fa: 'تعداد کل',
    en: 'Total count',
    sampleFa: '۱۰',
    sampleEn: '10',
  },
  total_pages: {
    fa: 'تعداد کل صفحات',
    en: 'Total pages count',
    sampleFa: '۴',
    sampleEn: '4',
  },
  updated: {
    fa: 'تعداد موارد به‌روزرسانی‌شده',
    en: 'Updated items count',
    sampleFa: '۳',
    sampleEn: '3',
  },
  url: {
    fa: 'آدرس اینترنتی (URL)',
    en: 'Web URL',
    sampleFa: 'https://app.example.com',
    sampleEn: 'https://app.example.com',
  },
  username: {
    fa: 'نام کاربری سرویس',
    en: 'Service username',
    sampleFa: 'reb1042',
    sampleEn: 'reb1042',
  },
  users: {
    fa: 'تعداد کاربران مشمول',
    en: 'Eligible users count',
    sampleFa: '۲۸',
    sampleEn: '28',
  },
  version: {
    fa: 'نسخه فرمت بکاپ',
    en: 'Backup format version',
    sampleFa: 'v2',
    sampleEn: 'v2',
  },
  volume: {
    fa: 'حجم بسته با واحد',
    en: 'Package volume with unit',
    sampleFa: '۵۰ گیگ',
    sampleEn: '50 GB',
  },
  webhook_url: {
    fa: 'آدرس Webhook درگاه',
    en: 'Gateway Webhook URL',
    sampleFa: 'https://app.example.com/api/webhooks/forapp',
    sampleEn: 'https://app.example.com/api/webhooks/forapp',
  },
};

export const PLACEHOLDER_DESCRIPTIONS: Readonly<Record<string, { fa: string; en: string }>> =
  Object.fromEntries(
    Object.entries(PLACEHOLDER_METADATA).map(([name, meta]) => [name, { fa: meta.fa, en: meta.en }])
  );

export function getSamplePlaceholderValues(locale: SupportedLocale): Record<string, string> {
  return Object.fromEntries(
    Object.entries(PLACEHOLDER_METADATA).map(([name, meta]) => [
      name,
      locale === 'fa' ? meta.sampleFa : meta.sampleEn,
    ])
  );
}
