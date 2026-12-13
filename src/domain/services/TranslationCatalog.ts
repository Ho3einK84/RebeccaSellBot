/**
 * Immutable translation and operational-setting defaults.
 *
 * Kept separate from the database-backed service so the large bilingual
 * catalog can evolve without obscuring cache/persistence behavior.
 */

import { FA_TEXTS } from './TranslationCatalog.fa.js';
import { EN_TEXTS } from './TranslationCatalog.en.js';

export const SUPPORTED_LOCALES = ['fa', 'en'] as const;
export type SupportedLocale = (typeof SUPPORTED_LOCALES)[number];
export const DEFAULT_LOCALE: SupportedLocale = 'fa';

const DEFAULT_PACKAGES = [
  { id: 'pkg_10gb_30d', name: '10 GB - 30 Days', gbAmount: 10, durationDays: 30, price: 50_000 },
  { id: 'pkg_30gb_30d', name: '30 GB - 30 Days', gbAmount: 30, durationDays: 30, price: 120_000 },
  { id: 'pkg_50gb_30d', name: '50 GB - 30 Days', gbAmount: 50, durationDays: 30, price: 180_000 },
  {
    id: 'pkg_100gb_60d',
    name: '100 GB - 60 Days',
    gbAmount: 100,
    durationDays: 60,
    price: 320_000,
  },
] as const;

export const CONFIGURATION_DEFAULTS: Record<string, string> = {
  // Pricing, packages, and payment instructions.
  price_per_gb: '5000',
  price_per_day: '0',
  // Validated pricing policy inputs. Empty arrays retain the simple
  // price_per_gb + price_per_day calculation until an admin configures rules.
  volume_pricing_tiers_json: '[]',
  custom_price_overrides_json: '[]',
  packages_json: JSON.stringify(DEFAULT_PACKAGES),
  package_display_mode: 'specs',
  // Native Rebecca lifecycle policies: start-on-first-use (`on_hold`) and renewal quota/time rollover.
  on_hold_default_enabled: 'false',
  renewal_rollover_enabled: 'true',
  // Default subscription length (days) applied to the custom-volume flow.
  custom_default_days: '30',
  // Admin switch and GB boundaries for custom-volume purchase and renewal flows.
  custom_volume_enabled: 'true',
  custom_min_gb: '5',
  custom_max_gb: '500',
  custom_volume_target_json: '{}',
  custom_volume_daily_limit: '0',
  // Shop inventory display & warning policies.
  shop_show_out_of_stock: 'true',
  shop_low_stock_threshold: '5',
  card_number: '6037997900000000',
  card_holder: 'Name',
  topup_min_amount: '10000',
  topup_max_amount: '10000000',
  wallet_transfer_enabled: 'true',
  wallet_transfer_min_amount: '5000',
  receipt_notify_enabled: 'true',
  receipt_notify_mode: 'full',
  receipt_notify_admins: '',
  receipt_duplicate_policy: 'warn',
  bank_cards_json: '[]',
  unique_topup_amount_enabled: 'false',
  payment_message_auto_delete_hours: '0',
  // Automated wallet payment gateways (ForApp SMS verification & NOWPayments crypto).
  forapp_enabled: 'false',
  forapp_api_key_encrypted: '',
  forapp_order_expiry_minutes: '20',
  forapp_auto_match_round_amount: 'false',
  nowpayments_enabled: 'false',
  nowpayments_sandbox: 'false',
  nowpayments_api_key_encrypted: '',
  nowpayments_ipn_secret_encrypted: '',
  nowpayments_rate_mode: 'manual',
  nowpayments_usd_rate_toman: '80000',
  nowpayments_min_amount_toman: '100000',
  nowpayments_max_amount_toman: '50000000',
  nowpayments_cashback_percent: '0',
  nowpayments_order_expiry_minutes: '60',
  support_message: 'برای پشتیبانی با مدیر در تماس باشید.',
  support_destination: '',
  support_enabled: 'true',

  // Notification thresholds & retention / expired cleanup policies. Rebecca
  // connection/service configuration lives in normalized, encrypted panel tables
  // rather than this generic K/V store.
  low_traffic_threshold_gb: '2',
  expiry_warning_days: '3',
  refund_window_hours: '0',
  first_use_nudge_enabled: 'true',
  expired_cleanup_enabled: 'false',
  expired_cleanup_grace_days: '14',
  expired_cleanup_warn_days: '3,1',
  expired_cleanup_enabled_at: '',

  // Phone verification gates (privacy-preserving HMAC-SHA256 hash).
  require_phone_for_trial: 'false',
  require_phone_for_purchase: 'false',
  phone_verify_iran_only: 'true',

  // Trial, referral, cashback, and dynamic naming.
  trial_enabled: 'true',
  trial_gb: '1',
  trial_days: '3',
  trial_daily_limit: '0',
  referral_bonus_toman: '10000',
  cashback_percent: '5',
  lucky_wheel_enabled: 'true',
  lucky_wheel_min_amount: '1000',
  lucky_wheel_max_amount: '50000',
  lucky_wheel_base_luck_percent: '50',
  lucky_wheel_decay_percent: '10',
  lucky_wheel_cooldown_hours: '24',
  lucky_wheel_max_spins: '5',
  naming_mode: 'custom',
  custom_naming_template: '{prefix}_{telegram_id}_{counter}',
  naming_prefix: 'rebecca',
  custom_service_name_enabled: 'false',

  // System, maintenance, and language settings.
  bot_enabled: 'true',
  registration_mode: 'open',
  language_selection_enabled: 'true',
  default_locale: 'fa',
  webapp_enabled: 'false',
  webapp_url: '',

  // Automated backup settings.
  backup_enabled: 'false',
  backup_interval_hours: '24',
  backup_target_chat_id: '',
  backup_include_env: 'true',
  backup_last_run_at: '',
  backup_last_status: '',

  // Forced channel join lock settings.
  forced_join_scope: 'off',
  forced_join_channels_json: '[]',
};

function qualify(locale: SupportedLocale, texts: Record<string, string>): Record<string, string> {
  return Object.fromEntries(
    Object.entries(texts).map(([key, value]) => [`${locale}.${key}`, value])
  );
}

/**
 * Complete hardcoded safety net. Rows in `settings` override these values, but
 * translation handlers always have a usable string if a row was never seeded
 * or has been deleted by an administrator.
 */
export const DEFAULT_SETTINGS: Readonly<Record<string, string>> = Object.freeze({
  ...CONFIGURATION_DEFAULTS,
  ...qualify('fa', FA_TEXTS),
  ...qualify('en', EN_TEXTS),
});
