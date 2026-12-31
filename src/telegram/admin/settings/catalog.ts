import { MAX_TRIAL_GB, MIN_TRIAL_GB } from '../../../domain/services/TrialService.js';

export const SETTING_KEYS = [
  'bot_enabled',
  'registration_mode',
  'language_selection_enabled',
  'device_tutorials_enabled',
  'default_locale',
  'webapp_enabled',
  'webapp_url',
  'require_phone_for_purchase',
  'phone_verify_iran_only',
  'packages_json',
  'on_hold_default_enabled',
  'renewal_rollover_enabled',
  'next_plans_enabled',
  'low_traffic_threshold_gb',
  'expiry_warning_days',
  'refund_window_hours',
  'custom_volume_enabled',
  'price_per_gb',
  'custom_default_days',
  'addon_extra_gb_enabled',
  'addon_extra_gb_price_per_gb',
  'addon_extra_gb_min',
  'addon_extra_gb_max',
  'addon_extra_days_enabled',
  'addon_extra_days_price_per_day',
  'addon_extra_days_min',
  'addon_extra_days_max',
  'card_number',
  'card_holder',
  'bank_cards_json',
  'card_payment_min_account_days',
  'unique_topup_amount_enabled',
  'payment_message_auto_delete_hours',
  'wallet_transfer_enabled',
  'wallet_transfer_min_amount',
  'topup_min_amount',
  'topup_max_amount',
  'receipt_notify_enabled',
  'receipt_notify_mode',
  'receipt_notify_admins',
  'receipt_duplicate_policy',
  'support_destination',
  'support_enabled',
  'trial_enabled',
  'trial_gb',
  'trial_days',
  'require_phone_for_trial',
  'referral_bonus_toman',
  'cashback_percent',
  'referral_antifraud_enabled',
  'referral_burst_max_signups',
  'referral_burst_window_minutes',
  'referral_idle_min_invited',
  'lucky_wheel_enabled',
  'lucky_wheel_min_amount',
  'lucky_wheel_max_amount',
  'lucky_wheel_base_luck_percent',
  'lucky_wheel_decay_percent',
  'lucky_wheel_cooldown_hours',
  'lucky_wheel_max_spins',
  'naming_mode',
  'naming_prefix',
  'custom_naming_template',
  'custom_service_name_enabled',
  'first_use_nudge_enabled',
  'expired_cleanup_enabled',
  'expired_cleanup_grace_days',
  'expired_cleanup_warn_days',
  'backup_enabled',
  'backup_interval_hours',
  'backup_target_chat_id',
  'backup_include_env',
] as const;

export type SettingKey = (typeof SETTING_KEYS)[number];
export type SettingGroupId =
  | 'system'
  | 'webapp'
  | 'pricing'
  | 'custom_volume'
  | 'payment'
  | 'support'
  | 'trial'
  | 'referral'
  | 'lucky_wheel'
  | 'naming'
  | 'retention'
  | 'backup';

export type SettingEditor =
  | { type: 'packages' }
  | { type: 'boolean' }
  | { type: 'locale' }
  | { type: 'registration_mode' }
  | { type: 'integer'; minimum: number; maximum: number }
  | { type: 'decimal'; minimum: number; maximum: number }
  | { type: 'card_number' }
  | { type: 'bank_cards_json' }
  | { type: 'receipt_duplicate_policy' }
  | { type: 'cleanup_warn_days' }
  | { type: 'text'; minimumLength: number; maximumLength: number }
  | { type: 'support' }
  | { type: 'backup_target' }
  | { type: 'naming_mode' }
  | { type: 'naming_prefix' }
  | { type: 'naming_template' };

export type SettingDefinition = {
  key: SettingKey;
  group: SettingGroupId;
  labelKey: string;
  editor: SettingEditor;
};

export const SETTING_DEFINITIONS: readonly SettingDefinition[] = [
  {
    key: 'bot_enabled',
    group: 'system',
    labelKey: 'admin_setting_bot_enabled',
    editor: { type: 'boolean' },
  },
  {
    key: 'registration_mode',
    group: 'system',
    labelKey: 'admin_setting_registration_mode',
    editor: { type: 'registration_mode' },
  },
  {
    key: 'language_selection_enabled',
    group: 'system',
    labelKey: 'admin_setting_language_selection_enabled',
    editor: { type: 'boolean' },
  },
  {
    key: 'device_tutorials_enabled',
    group: 'system',
    labelKey: 'admin_setting_device_tutorials_enabled',
    editor: { type: 'boolean' },
  },
  {
    key: 'default_locale',
    group: 'system',
    labelKey: 'admin_setting_default_locale',
    editor: { type: 'locale' },
  },
  {
    key: 'webapp_enabled',
    group: 'webapp',
    labelKey: 'admin_setting_webapp_enabled',
    editor: { type: 'boolean' },
  },
  {
    key: 'webapp_url',
    group: 'webapp',
    labelKey: 'admin_setting_webapp_url',
    editor: { type: 'text', minimumLength: 8, maximumLength: 200 },
  },
  {
    key: 'require_phone_for_purchase',
    group: 'system',
    labelKey: 'admin_setting_require_phone_for_purchase',
    editor: { type: 'boolean' },
  },
  {
    key: 'phone_verify_iran_only',
    group: 'system',
    labelKey: 'admin_setting_phone_verify_iran_only',
    editor: { type: 'boolean' },
  },
  {
    key: 'packages_json',
    group: 'pricing',
    labelKey: 'admin_setting_packages_json',
    editor: { type: 'packages' },
  },
  {
    key: 'on_hold_default_enabled',
    group: 'pricing',
    labelKey: 'admin_setting_on_hold_default_enabled',
    editor: { type: 'boolean' },
  },
  {
    key: 'renewal_rollover_enabled',
    group: 'pricing',
    labelKey: 'admin_setting_renewal_rollover_enabled',
    editor: { type: 'boolean' },
  },
  {
    key: 'next_plans_enabled',
    group: 'pricing',
    labelKey: 'admin_setting_next_plans_enabled',
    editor: { type: 'boolean' },
  },
  {
    key: 'low_traffic_threshold_gb',
    group: 'pricing',
    labelKey: 'admin_setting_low_traffic_threshold_gb',
    editor: { type: 'decimal', minimum: 0, maximum: 100_000 },
  },
  {
    key: 'expiry_warning_days',
    group: 'pricing',
    labelKey: 'admin_setting_expiry_warning_days',
    editor: { type: 'integer', minimum: 0, maximum: 3_650 },
  },
  {
    key: 'refund_window_hours',
    group: 'pricing',
    labelKey: 'admin_setting_refund_window_hours',
    editor: { type: 'integer', minimum: 0, maximum: 8_760 },
  },
  {
    key: 'custom_volume_enabled',
    group: 'custom_volume',
    labelKey: 'admin_setting_custom_volume_enabled',
    editor: { type: 'boolean' },
  },
  {
    key: 'price_per_gb',
    group: 'custom_volume',
    labelKey: 'admin_setting_price_per_gb',
    editor: { type: 'integer', minimum: 1, maximum: Number.MAX_SAFE_INTEGER },
  },
  {
    key: 'custom_default_days',
    group: 'custom_volume',
    labelKey: 'admin_setting_custom_default_days',
    editor: { type: 'integer', minimum: 1, maximum: 3_650 },
  },
  {
    key: 'addon_extra_gb_enabled',
    group: 'pricing',
    labelKey: 'admin_setting_addon_extra_gb_enabled',
    editor: { type: 'boolean' },
  },
  {
    key: 'addon_extra_gb_price_per_gb',
    group: 'pricing',
    labelKey: 'admin_setting_addon_extra_gb_price_per_gb',
    editor: { type: 'integer', minimum: 1, maximum: Number.MAX_SAFE_INTEGER },
  },
  {
    key: 'addon_extra_gb_min',
    group: 'pricing',
    labelKey: 'admin_setting_addon_extra_gb_min',
    editor: { type: 'integer', minimum: 1, maximum: 1_000 },
  },
  {
    key: 'addon_extra_gb_max',
    group: 'pricing',
    labelKey: 'admin_setting_addon_extra_gb_max',
    editor: { type: 'integer', minimum: 1, maximum: 10_000 },
  },
  {
    key: 'addon_extra_days_enabled',
    group: 'pricing',
    labelKey: 'admin_setting_addon_extra_days_enabled',
    editor: { type: 'boolean' },
  },
  {
    key: 'addon_extra_days_price_per_day',
    group: 'pricing',
    labelKey: 'admin_setting_addon_extra_days_price_per_day',
    editor: { type: 'integer', minimum: 1, maximum: Number.MAX_SAFE_INTEGER },
  },
  {
    key: 'addon_extra_days_min',
    group: 'pricing',
    labelKey: 'admin_setting_addon_extra_days_min',
    editor: { type: 'integer', minimum: 1, maximum: 365 },
  },
  {
    key: 'addon_extra_days_max',
    group: 'pricing',
    labelKey: 'admin_setting_addon_extra_days_max',
    editor: { type: 'integer', minimum: 1, maximum: 3_650 },
  },
  {
    key: 'card_number',
    group: 'payment',
    labelKey: 'admin_setting_card_number',
    editor: { type: 'card_number' },
  },
  {
    key: 'card_holder',
    group: 'payment',
    labelKey: 'admin_setting_card_holder',
    editor: { type: 'text', minimumLength: 1, maximumLength: 120 },
  },
  {
    key: 'bank_cards_json',
    group: 'payment',
    labelKey: 'admin_setting_bank_cards_json',
    editor: { type: 'bank_cards_json' },
  },
  {
    key: 'unique_topup_amount_enabled',
    group: 'payment',
    labelKey: 'admin_setting_unique_topup_amount_enabled',
    editor: { type: 'boolean' },
  },
  {
    key: 'payment_message_auto_delete_hours',
    group: 'payment',
    labelKey: 'admin_setting_payment_message_auto_delete_hours',
    editor: { type: 'integer', minimum: 0, maximum: 48 },
  },
  {
    key: 'wallet_transfer_enabled',
    group: 'payment',
    labelKey: 'admin_setting_wallet_transfer_enabled',
    editor: { type: 'boolean' },
  },
  {
    key: 'wallet_transfer_min_amount',
    group: 'payment',
    labelKey: 'admin_setting_wallet_transfer_min_amount',
    editor: { type: 'integer', minimum: 1, maximum: Number.MAX_SAFE_INTEGER },
  },
  {
    key: 'topup_min_amount',
    group: 'payment',
    labelKey: 'admin_setting_topup_min_amount',
    editor: { type: 'integer', minimum: 1_000, maximum: 500_000_000 },
  },
  {
    key: 'topup_max_amount',
    group: 'payment',
    labelKey: 'admin_setting_topup_max_amount',
    editor: { type: 'integer', minimum: 10_000, maximum: 500_000_000 },
  },
  {
    key: 'receipt_notify_enabled',
    group: 'payment',
    labelKey: 'admin_setting_receipt_notify_enabled',
    editor: { type: 'boolean' },
  },
  {
    key: 'receipt_notify_mode',
    group: 'payment',
    labelKey: 'admin_setting_receipt_notify_mode',
    editor: { type: 'text', minimumLength: 4, maximumLength: 10 },
  },
  {
    key: 'receipt_notify_admins',
    group: 'payment',
    labelKey: 'admin_setting_receipt_notify_admins',
    editor: { type: 'text', minimumLength: 0, maximumLength: 500 },
  },
  {
    key: 'receipt_duplicate_policy',
    group: 'payment',
    labelKey: 'admin_setting_receipt_duplicate_policy',
    editor: { type: 'receipt_duplicate_policy' },
  },
  {
    key: 'support_destination',
    group: 'support',
    labelKey: 'admin_setting_support_destination',
    editor: { type: 'support' },
  },
  {
    key: 'support_enabled',
    group: 'support',
    labelKey: 'admin_setting_support_enabled',
    editor: { type: 'boolean' },
  },
  {
    key: 'trial_enabled',
    group: 'trial',
    labelKey: 'admin_setting_trial_enabled',
    editor: { type: 'boolean' },
  },
  {
    key: 'trial_gb',
    group: 'trial',
    labelKey: 'admin_setting_trial_gb',
    editor: { type: 'decimal', minimum: MIN_TRIAL_GB, maximum: MAX_TRIAL_GB },
  },
  {
    key: 'trial_days',
    group: 'trial',
    labelKey: 'admin_setting_trial_days',
    editor: { type: 'integer', minimum: 1, maximum: 3_650 },
  },
  {
    key: 'require_phone_for_trial',
    group: 'trial',
    labelKey: 'admin_setting_require_phone_for_trial',
    editor: { type: 'boolean' },
  },
  {
    key: 'referral_bonus_toman',
    group: 'referral',
    labelKey: 'admin_setting_referral_bonus_toman',
    editor: { type: 'integer', minimum: 0, maximum: Number.MAX_SAFE_INTEGER },
  },
  {
    key: 'cashback_percent',
    group: 'referral',
    labelKey: 'admin_setting_cashback_percent',
    editor: { type: 'integer', minimum: 0, maximum: 100 },
  },
  {
    key: 'lucky_wheel_enabled',
    group: 'lucky_wheel',
    labelKey: 'admin_setting_lucky_wheel_enabled',
    editor: { type: 'boolean' },
  },
  {
    key: 'lucky_wheel_min_amount',
    group: 'lucky_wheel',
    labelKey: 'admin_setting_lucky_wheel_min_amount',
    editor: { type: 'integer', minimum: 0, maximum: 10_000_000 },
  },
  {
    key: 'lucky_wheel_max_amount',
    group: 'lucky_wheel',
    labelKey: 'admin_setting_lucky_wheel_max_amount',
    editor: { type: 'integer', minimum: 100, maximum: 50_000_000 },
  },
  {
    key: 'lucky_wheel_base_luck_percent',
    group: 'lucky_wheel',
    labelKey: 'admin_setting_lucky_wheel_base_luck_percent',
    editor: { type: 'integer', minimum: 1, maximum: 100 },
  },
  {
    key: 'lucky_wheel_decay_percent',
    group: 'lucky_wheel',
    labelKey: 'admin_setting_lucky_wheel_decay_percent',
    editor: { type: 'integer', minimum: 0, maximum: 100 },
  },
  {
    key: 'lucky_wheel_cooldown_hours',
    group: 'lucky_wheel',
    labelKey: 'admin_setting_lucky_wheel_cooldown_hours',
    editor: { type: 'integer', minimum: 1, maximum: 720 },
  },
  {
    key: 'lucky_wheel_max_spins',
    group: 'lucky_wheel',
    labelKey: 'admin_setting_lucky_wheel_max_spins',
    editor: { type: 'integer', minimum: 1, maximum: 1000 },
  },
  {
    key: 'naming_mode',
    group: 'naming',
    labelKey: 'admin_setting_naming_mode',
    editor: { type: 'naming_mode' },
  },
  {
    key: 'naming_prefix',
    group: 'naming',
    labelKey: 'admin_setting_naming_prefix',
    editor: { type: 'naming_prefix' },
  },
  {
    key: 'custom_naming_template',
    group: 'naming',
    labelKey: 'admin_setting_custom_naming_template',
    editor: { type: 'naming_template' },
  },
  {
    key: 'custom_service_name_enabled',
    group: 'naming',
    labelKey: 'admin_setting_custom_service_name_enabled',
    editor: { type: 'boolean' },
  },
  {
    key: 'first_use_nudge_enabled',
    group: 'retention',
    labelKey: 'admin_setting_first_use_nudge_enabled',
    editor: { type: 'boolean' },
  },
  {
    key: 'expired_cleanup_enabled',
    group: 'retention',
    labelKey: 'admin_setting_expired_cleanup_enabled',
    editor: { type: 'boolean' },
  },
  {
    key: 'expired_cleanup_grace_days',
    group: 'retention',
    labelKey: 'admin_setting_expired_cleanup_grace_days',
    editor: { type: 'integer', minimum: 1, maximum: 365 },
  },
  {
    key: 'expired_cleanup_warn_days',
    group: 'retention',
    labelKey: 'admin_setting_expired_cleanup_warn_days',
    editor: { type: 'cleanup_warn_days' },
  },
  {
    key: 'backup_enabled',
    group: 'backup',
    labelKey: 'admin_setting_backup_enabled',
    editor: { type: 'boolean' },
  },
  {
    key: 'backup_interval_hours',
    group: 'backup',
    labelKey: 'admin_setting_backup_interval_hours',
    editor: { type: 'integer', minimum: 1, maximum: 720 },
  },
  {
    key: 'backup_target_chat_id',
    group: 'backup',
    labelKey: 'admin_setting_backup_target_chat_id',
    editor: { type: 'backup_target' },
  },
  {
    key: 'backup_include_env',
    group: 'backup',
    labelKey: 'admin_setting_backup_include_env',
    editor: { type: 'boolean' },
  },
  {
    key: 'card_payment_min_account_days',
    group: 'payment',
    labelKey: 'admin_setting_card_payment_min_account_days',
    editor: { type: 'integer', minimum: 0, maximum: 3_650 },
  },
  {
    key: 'referral_antifraud_enabled',
    group: 'referral',
    labelKey: 'admin_setting_referral_antifraud_enabled',
    editor: { type: 'boolean' },
  },
  {
    key: 'referral_burst_max_signups',
    group: 'referral',
    labelKey: 'admin_setting_referral_burst_max_signups',
    editor: { type: 'integer', minimum: 2, maximum: 100 },
  },
  {
    key: 'referral_burst_window_minutes',
    group: 'referral',
    labelKey: 'admin_setting_referral_burst_window_minutes',
    editor: { type: 'integer', minimum: 5, maximum: 1_440 },
  },
  {
    key: 'referral_idle_min_invited',
    group: 'referral',
    labelKey: 'admin_setting_referral_idle_min_invited',
    editor: { type: 'integer', minimum: 3, maximum: 1_000 },
  },
];

export type SettingGroup = {
  id: SettingGroupId;
  labelKey: string;
  descriptionKey: string;
  settings: readonly SettingKey[];
};

export const GENERAL_SETTING_GROUPS: readonly SettingGroup[] = [
  settingGroup('system', 'admin_setting_group_system', 'admin_setting_group_system_desc'),
  settingGroup('support', 'admin_setting_group_support', 'admin_setting_group_support_desc'),
  settingGroup('naming', 'admin_setting_group_naming', 'admin_setting_group_naming_desc'),
  settingGroup('retention', 'admin_setting_group_retention', 'admin_setting_group_retention_desc'),
];

export const SETTING_GROUPS: readonly SettingGroup[] = [
  ...GENERAL_SETTING_GROUPS,
  settingGroup('trial', 'admin_setting_group_trial', 'admin_setting_group_trial_desc'),
  settingGroup('backup', 'admin_setting_group_backup', 'admin_setting_group_backup_desc'),
  settingGroup('pricing', 'admin_setting_group_pricing', 'admin_setting_group_pricing_desc'),
  settingGroup(
    'custom_volume',
    'admin_setting_group_custom_volume',
    'admin_setting_group_custom_volume_desc'
  ),
  settingGroup('payment', 'admin_setting_group_payment', 'admin_setting_group_payment_desc'),
  settingGroup('referral', 'admin_setting_group_referral', 'admin_setting_group_referral_desc'),
  settingGroup(
    'lucky_wheel',
    'admin_setting_group_lucky_wheel',
    'admin_setting_group_lucky_wheel_desc'
  ),
];

export const SETTING_LABELS: Readonly<Record<SettingKey, string>> = Object.fromEntries(
  SETTING_DEFINITIONS.map((definition) => [definition.key, definition.labelKey])
) as Record<SettingKey, string>;

export function getSettingDefinition(key: string): SettingDefinition | undefined {
  return SETTING_DEFINITIONS.find((definition) => definition.key === key);
}

export function getSettingGroup(id: string): SettingGroup | undefined {
  return SETTING_GROUPS.find((group) => group.id === id);
}

export function isSecretSetting(key: string): boolean {
  return /(?:api[_-]?key|token|password|secret)/iu.test(key);
}

export function isNamingSetting(key: SettingKey): boolean {
  return key === 'naming_mode' || key === 'naming_prefix' || key === 'custom_naming_template';
}

/**
 * Persist an admin setting update, automatically recording `expired_cleanup_enabled_at`
 * when `expired_cleanup_enabled` transitions from disabled (`false`) to enabled (`true`)
 * so pre-existing expired configs receive the full grace period + warnings.
 */
export async function applyAdminSettingUpdate(
  translationService: {
    getSetting(key: string, fallback?: string): string;
    updateSetting(key: string, value: string): Promise<void>;
    updateSettings?: (entries: Record<string, string>) => Promise<void>;
  },
  key: SettingKey,
  value: string,
  now = new Date()
): Promise<void> {
  const prevRaw = translationService.getSetting(key, 'false').trim().toLowerCase();
  const wasEnabled = prevRaw === 'true' || prevRaw === '1';
  const batch: Record<string, string> = { [key]: value };
  if (key === 'backup_target_chat_id') {
    const rawReportEnabled = translationService.getSetting('report_group_enabled', '').trim();
    const prevReportChat = translationService.getSetting('report_group_chat_id', '').trim();
    const prevBackupChat = translationService.getSetting('backup_target_chat_id', '').trim();
    const prevUnifiedChat = prevReportChat || prevBackupChat;
    batch.report_group_chat_id = value;
    if (value === '') {
      batch.report_group_enabled = 'false';
      batch.backup_enabled = 'false';
    } else if (prevReportChat === '' && rawReportEnabled === '') {
      // Legacy backup-only target edits must never silently activate live event reporting.
      batch.report_group_enabled = 'false';
    }
    if (prevUnifiedChat !== value) {
      for (const topicKey of [
        'report_topic_purchases',
        'report_topic_renewals',
        'report_topic_receipts',
        'report_topic_errors',
        'report_topic_backups',
        'report_topic_daily_report',
      ]) {
        batch[topicKey] = '';
      }
    }
  }
  if (key === 'expired_cleanup_enabled' && !wasEnabled && value === 'true') {
    batch.expired_cleanup_enabled_at = now.toISOString();
  }
  if (typeof translationService.updateSettings === 'function') {
    await translationService.updateSettings(batch);
  } else {
    for (const [k, v] of Object.entries(batch)) {
      await translationService.updateSetting(k, v);
    }
  }
}

function settingGroup(id: SettingGroupId, labelKey: string, descriptionKey: string): SettingGroup {
  return {
    id,
    labelKey,
    descriptionKey,
    settings: SETTING_DEFINITIONS.filter((definition) => definition.group === id).map(
      (definition) => definition.key
    ),
  };
}
