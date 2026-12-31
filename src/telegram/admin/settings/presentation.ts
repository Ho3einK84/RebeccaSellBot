import { parsePackageOptionsJson } from '../../../domain/services/PricingService.js';
import { parseBankCardsJson } from '../../../domain/services/PaymentService.js';
import { unifiedOpsChatId } from '../../../domain/services/FeatureSettings.js';
import type { ConversationContext } from '../../types.js';
import { localizedNumber, t } from '../../locale.js';
import { getSettingDefinition, isSecretSetting } from './catalog.js';

function parseSettingNum(raw: string | undefined, fallback: number): number {
  const num = Number(raw);
  return Number.isFinite(num) ? num : fallback;
}

export function displayAdminSettingValue(ctx: ConversationContext, key: string): string {
  if (!ctx.services) return '—';
  if (isSecretSetting(key)) {
    return ctx.services.translationService.getSetting(key)
      ? t(ctx, 'admin_setting_configured')
      : t(ctx, 'admin_bootstrap_env');
  }
  if (key === 'packages_json') {
    const packages = parsePackageOptionsJson(ctx.services.translationService.getSetting(key));
    return packages
      ? t(ctx, 'admin_setting_packages_summary', { count: localizedNumber(packages.length, ctx) })
      : t(ctx, 'admin_setting_invalid');
  }
  if (key === 'default_locale') {
    const loc = ctx.services.translationService.getSetting(key, 'fa');
    return loc === 'en' ? t(ctx, 'admin_setting_locale_en') : t(ctx, 'admin_setting_locale_fa');
  }
  if (key === 'registration_mode') {
    const mode = ctx.services.translationService.getSetting(key, 'open').trim().toLowerCase();
    if (mode === 'invite_only') return t(ctx, 'admin_registration_mode_invite_only');
    if (mode === 'closed') return t(ctx, 'admin_registration_mode_closed');
    return t(ctx, 'admin_registration_mode_open');
  }
  if (key === 'payment_message_auto_delete_hours') {
    const hours = Math.min(
      48,
      Math.max(0, Math.trunc(parseSettingNum(ctx.services.translationService.getSetting(key), 0)))
    );
    return hours === 0
      ? t(ctx, 'admin_setting_payment_message_auto_delete_disabled')
      : `${localizedNumber(hours, ctx)} ${t(ctx, 'hours_unit')}`;
  }
  if (key === 'naming_mode') {
    const mode = ctx.services.translationService.getSetting(key, 'custom');
    const labels: Readonly<Record<string, string>> = {
      prefix_number: 'admin_setting_naming_mode_val_prefix_number',
      telegramid_number: 'admin_setting_naming_mode_val_telegramid_number',
      prefix_telegramid_number: 'admin_setting_naming_mode_val_prefix_telegramid_number',
      prefix_random: 'admin_setting_naming_mode_val_prefix_random',
      random_alphanumeric: 'admin_setting_naming_mode_val_random_alphanumeric',
      prefix_date_counter: 'admin_setting_naming_mode_val_prefix_date_counter',
      custom: 'admin_setting_naming_mode_val_custom',
    };
    return labels[mode] ? t(ctx, labels[mode]) : mode;
  }
  if (key === 'support_destination') {
    const value = ctx.services.translationService.getSetting(key)?.trim();
    if (!value) return t(ctx, 'admin_setting_not_configured');
    if (value.startsWith('@') || /^[a-zA-Z0-9_]{5,32}$/u.test(value)) {
      return value.startsWith('@') ? value : `@${value}`;
    }
    return value;
  }
  if (key === 'backup_target_chat_id') {
    const value = unifiedOpsChatId(ctx.services.translationService);
    if (!value) return t(ctx, 'admin_setting_not_configured');
    return value;
  }
  if (key === 'backup_interval_hours') {
    const value = parseSettingNum(ctx.services.translationService.getSetting(key), 24);
    return `${localizedNumber(value, ctx)} ${t(ctx, 'hours_unit')}`;
  }
  if (key === 'expired_cleanup_grace_days') {
    const value = parseSettingNum(ctx.services.translationService.getSetting(key), 14);
    return `${localizedNumber(value, ctx)} ${t(ctx, 'days_unit')}`;
  }
  if (key === 'receipt_duplicate_policy') {
    const policy = ctx.services.translationService.getSetting(key, 'warn').trim().toLowerCase();
    return t(
      ctx,
      policy === 'block'
        ? 'admin_receipt_duplicate_policy_block'
        : 'admin_receipt_duplicate_policy_warn'
    );
  }
  if (key === 'bank_cards_json') {
    const raw = ctx.services.translationService.getSetting(key, '[]');
    try {
      const parsed: unknown = JSON.parse(raw);
      if (!Array.isArray(parsed)) return t(ctx, 'admin_setting_invalid');
      const cards = parseBankCardsJson(raw);
      if (cards.length === 0) {
        return t(ctx, 'admin_bank_cards_summary_fallback');
      }
      const activeCount = cards.filter((card) => card.enabled).length;
      return t(ctx, 'admin_bank_cards_summary_counts', {
        active: localizedNumber(activeCount, ctx),
        total: localizedNumber(cards.length, ctx),
      });
    } catch {
      return t(ctx, 'admin_setting_invalid');
    }
  }
  const definition = getSettingDefinition(key);
  if (definition?.editor.type === 'boolean') {
    return t(
      ctx,
      readSettingBool(ctx, key) ? 'admin_setting_enabled_on' : 'admin_setting_enabled_off'
    );
  }
  return ctx.services.translationService.getSetting(key, '—');
}

export function activeNamingFormula(mode: string, customTemplate: string): string {
  switch (mode) {
    case 'prefix_number':
      return '{prefix}_{counter}';
    case 'telegramid_number':
      return '{telegram_id}_{counter}';
    case 'prefix_telegramid_number':
      return '{prefix}_{telegram_id}_{counter}';
    case 'prefix_random':
      return '{prefix}_{random6}';
    case 'random_alphanumeric':
      return '{prefix}_{random8}';
    case 'prefix_date_counter':
      return '{prefix}_{date}_{counter}';
    default:
      return customTemplate;
  }
}

export function truncateButtonLabel(value: string, maximum = 60): string {
  const characters = [...value];
  return characters.length <= maximum ? value : `${characters.slice(0, maximum - 1).join('')}…`;
}

const DEFAULT_TRUE_BOOL_SETTINGS = new Set([
  'renewal_rollover_enabled',
  'next_plans_enabled',
  'device_tutorials_enabled',
  'referral_antifraud_enabled',
  'first_use_nudge_enabled',
  'phone_verify_iran_only',
]);

export function readSettingBool(ctx: ConversationContext, key: string): boolean {
  const defaultValue = DEFAULT_TRUE_BOOL_SETTINGS.has(key);
  const service = ctx.services?.translationService;
  if (!service) return defaultValue;

  const boolReader = (
    service as typeof service & {
      getSettingBool?: (settingKey: string, fallback?: boolean) => boolean;
    }
  ).getSettingBool;
  if (typeof boolReader === 'function') return boolReader.call(service, key, defaultValue);

  const raw = service
    .getSetting(key, defaultValue ? 'true' : 'false')
    .trim()
    .toLowerCase();
  return defaultValue ? raw !== 'false' && raw !== '0' : raw === 'true' || raw === '1';
}
