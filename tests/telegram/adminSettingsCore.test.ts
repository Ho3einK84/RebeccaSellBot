import { describe, expect, it, vi } from 'vitest';
import {
  backupEnabled,
  backupIncludeEnv,
  backupIntervalHours,
  backupTargetChatId,
} from '../../src/domain/services/FeatureSettings.js';
import { TranslationService } from '../../src/domain/services/TranslationService.js';
import {
  GENERAL_SETTING_GROUPS,
  SETTING_GROUPS,
  getSettingDefinition,
  getSettingGroup,
} from '../../src/telegram/admin/settings/catalog.js';
import {
  activeNamingFormula,
  displayAdminSettingValue,
  truncateButtonLabel,
} from '../../src/telegram/admin/settings/presentation.js';
import {
  isValidNamingTemplate,
  normalizeBackupTarget,
  normalizeSupportDestination,
  validateAdminSetting,
  validateNamingTemplateDetailed,
} from '../../src/telegram/admin/settings/validation.js';
import {
  appendNamingToken,
  buildAdvancedNamingTemplateKeyboard,
  buildAdvancedNamingTemplateScreen,
  createNamingTemplateDraft,
  nextNamingSeparator,
  popLastNamingSegment,
} from '../../src/telegram/admin/settings/namingTemplateBuilder.js';
import {
  clearRegisteredAdminRoutes,
  dispatchAdminRoute,
} from '../../src/telegram/admin/adminRouter.js';
import { registerAdminInputMiddleware } from '../../src/telegram/admin/adminInput.js';
import {
  registerAdminSettingsRoutes,
  renderGeneralSettingsScreen,
  renderPaymentSettingsScreen,
  renderServiceRulesScreen,
  renderWebAppScreen,
} from '../../src/telegram/admin/adminSettingsRoutes.js';
import {
  registerAdminSalesRoutes,
  renderLuckyWheelScreen,
  renderTrialScreen,
} from '../../src/telegram/admin/adminSalesRoutes.js';
import { renderAdminSalesHub } from '../../src/telegram/admin/adminHome.js';
import { validateTelegramMarkdown } from '../../src/telegram/rendering.js';
import type { ConversationContext, MenuContext } from '../../src/telegram/types.js';
import {
  createBotHarness,
  createMockServices,
  extractCallbackDataList,
} from './helpers/botHarness.js';

function createPresentationContext(settings: Record<string, string>): ConversationContext {
  const translationService = {
    getSetting: vi.fn((key: string, fallback = '') => settings[key] ?? fallback),
    getSettingBool: vi.fn((key: string, fallback = false) =>
      settings[key] !== undefined ? settings[key] === 'true' : fallback
    ),
    resolveLocale: vi.fn(() => 'fa'),
    get: vi.fn((key: string, _locale?: string, params?: Record<string, string | number>) => {
      const texts: Record<string, string> = {
        admin_setting_naming_mode_val_prefix_number: 'پیشوند + شمارنده',
        admin_setting_naming_mode_val_telegramid_number: 'آیدی تلگرام + شمارنده',
        admin_setting_naming_mode_val_custom: 'قالب سفارشی',
        admin_setting_enabled_on: '🟢 فعال',
        admin_setting_enabled_off: '🔴 غیرفعال',
      };
      let rendered = texts[key] ?? key;
      for (const [k, v] of Object.entries(params ?? {})) {
        rendered = rendered.replaceAll(`{${k}}`, String(v));
      }
      return rendered;
    }),
  };

  return {
    from: { id: 1, language_code: 'fa' },
    userLocale: 'fa',
    services: { translationService },
  } as unknown as ConversationContext;
}

function createStatelessAdminHarness(initialSettings: Record<string, string> = {}) {
  clearRegisteredAdminRoutes();
  registerAdminSettingsRoutes();
  registerAdminSalesRoutes();

  const realTs = new TranslationService();
  const settings = new Map<string, string>(Object.entries(initialSettings));
  const updateSetting = vi.fn(async (key: string, value: string) => {
    settings.set(key, value);
  });
  const syncCounters = vi.fn(async () => {});
  const services = createMockServices({
    adminIds: [1],
    isAdmin: vi.fn(() => true),
    configService: { syncCounters },
    translationService: {
      resolveLocale: vi.fn((loc?: string | null) => realTs.resolveLocale(loc)),
      getDefaultLocale: vi.fn(() => 'fa' as const),
      get: vi.fn((key: string, loc?: string, params?: Record<string, string | number>) =>
        realTs.get(key, loc, params)
      ),
      getSetting: vi.fn((key: string, fallback = '') => settings.get(key) ?? fallback),
      getSettingBool: vi.fn((key: string, fallback = false) => {
        const raw = settings.get(key);
        if (raw === undefined) return fallback;
        return raw === 'true' || raw === '1';
      }),
      getSettingNum: vi.fn((key: string, fallback = 0) => {
        const raw = settings.get(key);
        if (raw === undefined) return fallback;
        const parsed = Number(raw);
        return Number.isFinite(parsed) ? parsed : fallback;
      }),
      updateSetting,
      updateSettings: vi.fn(async (entries: Record<string, string>) => {
        for (const [k, v] of Object.entries(entries)) settings.set(k, v);
      }),
    },
  });

  const harness = createBotHarness({ services, defaultLocale: 'fa' });
  registerAdminInputMiddleware(harness.bot, dispatchAdminRoute);
  harness.bot.callbackQuery(/^adm:/u, async (ctx) => {
    await ctx.answerCallbackQuery().catch(() => {});
    await dispatchAdminRoute(ctx, ctx.callbackQuery.data);
  });

  return { harness, services, settings, updateSetting, syncCounters };
}

describe('Admin settings presentation & visual naming template builder', () => {
  it('renders localized setting values, naming formulas, and button truncation cleanly', () => {
    const ctx = createPresentationContext({
      naming_mode: 'custom',
      trial_enabled: 'true',
      custom_volume_enabled: 'false',
      naming_prefix: 'h',
      custom_naming_template: 'h_{telegram_id}_{counter}',
    });

    expect(displayAdminSettingValue(ctx, 'naming_mode')).toBe('قالب سفارشی');
    expect(displayAdminSettingValue(ctx, 'trial_enabled')).toBe('🟢 فعال');
    expect(displayAdminSettingValue(ctx, 'custom_volume_enabled')).toBe('🔴 غیرفعال');
    expect(activeNamingFormula('prefix_number', '{prefix}_{counter}')).toBe('{prefix}_{counter}');
    expect(activeNamingFormula('custom', 'vip_{random4}')).toBe('vip_{random4}');
    expect(truncateButtonLabel('short', 10)).toBe('short');
    expect(truncateButtonLabel('a very long button label', 10)).toBe('a very lo…');
  });

  it('builds valid Markdown and 64-byte-safe callbacks for advanced naming template studio', () => {
    const realTs = new TranslationService();
    const ctx = {
      from: { id: 1, language_code: 'fa' },
      userLocale: 'fa',
      services: { translationService: realTs },
    } as unknown as ConversationContext;
    const draft = createNamingTemplateDraft('{prefix}_{telegram_id}_{counter}');
    const screen = buildAdvancedNamingTemplateScreen(ctx, {
      savedTemplate: '{prefix}_{telegram_id}_{counter}',
      draft,
      prefix: 'shop',
    });
    expect(validateTelegramMarkdown(screen).valid).toBe(true);
    expect(screen).toContain('{prefix}_{telegram_id}_{counter}');

    const kb = buildAdvancedNamingTemplateKeyboard(ctx, {
      savedTemplate: '{prefix}_{telegram_id}_{counter}',
      draft: { ...draft, template: '{prefix}_{jyear}_{counter}' },
    });
    for (const cb of extractCallbackDataList(kb)) {
      expect(Buffer.byteLength(cb, 'utf8')).toBeLessThanOrEqual(64);
    }
    expect(extractCallbackDataList(kb)).toContain('adm:cfg:svc:tb:save');
  });
});

describe('Admin settings validation, backup catalog & stateless sales hub', () => {
  it('canonicalizes Persian/Arabic numbers, enforces bounds, and normalizes cards & support handles via SupportDestination', () => {
    expect(validateAdminSetting('low_traffic_threshold_gb', ' ۱۲٫۵ ')).toBe('12.5');
    expect(validateAdminSetting('low_traffic_threshold_gb', '١٬٢٣٤٫٥')).toBe('1234.5');
    expect(validateAdminSetting('expiry_warning_days', '۳۶۵')).toBe('365');
    expect(validateAdminSetting('referral_bonus_toman', '۱٬۰۰۰٬۰۰۰')).toBe('1000000');

    expect(validateAdminSetting('expiry_warning_days', '۰')).toBe('0');
    expect(validateAdminSetting('refund_window_hours', '0')).toBe('0');
    expect(validateAdminSetting('cashback_percent', '0')).toBe('0');
    expect(validateAdminSetting('trial_gb', '0.1')).toBe('0.1');
    expect(validateAdminSetting('trial_gb', '0.05')).toBe('0.05');
    expect(validateAdminSetting('trial_gb', '۰٫۰۵')).toBe('0.05');
    expect(validateAdminSetting('trial_gb', '۰/۱')).toBe('0.1');
    expect(validateAdminSetting('trial_gb', '.5')).toBe('0.5');
    expect(validateAdminSetting('trial_gb', '0.001')).toBe('0.001');
    expect(validateAdminSetting('trial_gb', '0')).toBeUndefined();
    expect(validateAdminSetting('trial_gb', '0.0005')).toBeUndefined();
    expect(validateAdminSetting('trial_gb', '-0.1')).toBeUndefined();
    expect(validateAdminSetting('trial_gb', '10000.1')).toBeUndefined();
    expect(validateAdminSetting('trial_gb', '1/2/3')).toBeUndefined();
    expect(validateAdminSetting('price_per_gb', '-1')).toBeUndefined();
    expect(validateAdminSetting('trial_days', '1.5')).toBeUndefined();
    expect(validateAdminSetting('cashback_percent', '101')).toBeUndefined();
    expect(validateAdminSetting('price_per_gb', 'Infinity')).toBeUndefined();
    expect(validateAdminSetting('price_per_gb', 'NaN')).toBeUndefined();
    expect(validateAdminSetting('price_per_gb', '9007199254740992')).toBeUndefined();
    expect(validateAdminSetting('wallet_transfer_min_amount', '5000')).toBe('5000');
    expect(validateAdminSetting('wallet_transfer_min_amount', '۵٬۰۰۰')).toBe('5000');
    expect(validateAdminSetting('wallet_transfer_min_amount', '0')).toBeUndefined();

    expect(validateAdminSetting('card_number', '۶۰۳۷-۹۹۱۲-۳۴۵۶-۷۸۹۰')).toBe('6037991234567890');
    expect(validateAdminSetting('card_number', '6037 9912 3456')).toBe('603799123456');
    expect(validateAdminSetting('card_number', '1234')).toBeUndefined();
    expect(validateAdminSetting('card_number', '6037x991234567890')).toBeUndefined();

    // Unified SupportDestination normalization
    expect(normalizeSupportDestination('support_team')).toBe('@support_team');
    expect(normalizeSupportDestination(' @support_team ')).toBe('@support_team');
    expect(normalizeSupportDestination('https://t.me/support_team')).toBe('@support_team');
    expect(normalizeSupportDestination('tg://user?id=123456789')).toBe('123456789');
    expect(normalizeSupportDestination('۱۲۳۴۵۶۷۸۹')).toBe('123456789');
    expect(normalizeSupportDestination('-1001234567890')).toBe('-1001234567890');
    expect(normalizeSupportDestination('-۱۰۰۱۲۳۴۵۶۷۸۹۰')).toBe('-1001234567890');
    expect(normalizeSupportDestination('')).toBe('');
    expect(normalizeSupportDestination('@bad')).toBeUndefined();
    expect(normalizeSupportDestination('https://example.com/not-telegram')).toBeUndefined();
  });

  it('validates naming templates, packages_json, and https-only webapp URLs', () => {
    expect(validateAdminSetting('naming_prefix', ' Rebecca_2 ')).toBe('Rebecca_2');
    expect(validateAdminSetting('naming_prefix', ' \u200eRebecca_۲\u200f ')).toBe('Rebecca_2');
    expect(validateAdminSetting('naming_prefix', '_hidden')).toBeUndefined();
    expect(isValidNamingTemplate('{prefix}_{telegram_id}_{counter}')).toBe(true);
    expect(isValidNamingTemplate('\u200e`{PREFIX}_{Telegram_Id}_{Random۴}`\u200f')).toBe(true);
    expect(
      validateAdminSetting(
        'custom_naming_template',
        '\u200e`{PREFIX}_{Telegram_Id}_{Random۴}`\u200f'
      )
    ).toBe('{prefix}_{telegram_id}_{random4}');
    expect(isValidNamingTemplate('{prefix}_{year}_{month}_{counter}')).toBe(true);
    expect(isValidNamingTemplate('{prefix}_{yy}{month}_{counter}')).toBe(true);
    expect(isValidNamingTemplate('{prefix}_{jyear}_{jmonth}_{day}_{counter}')).toBe(true);
    expect(
      isValidNamingTemplate('{prefix}_{jalali_year}_{jalali_month}_{jalali_day}_{counter}')
    ).toBe(true);
    expect(isValidNamingTemplate('{prefix}-{random4}.user')).toBe(true);
    expect(isValidNamingTemplate('{unknown}_{counter}')).toBe(false);
    expect(isValidNamingTemplate('{prefix}_{counter}!')).toBe(false);
    expect(isValidNamingTemplate('{}')).toBe(false);

    expect(validateNamingTemplateDetailed('')).toEqual({ valid: false, reason: 'empty' });
    expect(validateNamingTemplateDetailed('a'.repeat(81))).toEqual({
      valid: false,
      reason: 'too_long',
    });
    expect(validateNamingTemplateDetailed('سرویس_{counter}')).toEqual({
      valid: false,
      reason: 'invalid_chars',
    });
    expect(validateNamingTemplateDetailed('{prefix}_{userid}_{counter}')).toEqual({
      valid: false,
      reason: 'unknown_token',
      unknownToken: '{userid}',
    });
    expect(validateNamingTemplateDetailed('{prefix}_{counter')).toEqual({
      valid: false,
      reason: 'unbalanced_braces',
    });
    expect(validateNamingTemplateDetailed('___')).toEqual({
      valid: false,
      reason: 'no_content',
    });
    expect(validateNamingTemplateDetailed('VIP-{JYEAR}-{Random۴}')).toEqual({
      valid: true,
      normalized: 'VIP-{jyear}-{random4}',
    });

    expect(nextNamingSeparator('_')).toBe('-');
    expect(nextNamingSeparator('-')).toBe('.');
    expect(nextNamingSeparator('.')).toBe('');
    expect(nextNamingSeparator('')).toBe('_');

    expect(appendNamingToken('', '{prefix}', '_')).toEqual({
      template: '{prefix}',
      exceededMaxLength: false,
    });
    expect(appendNamingToken('{prefix}', '{jyear}', '-')).toEqual({
      template: '{prefix}-{jyear}',
      exceededMaxLength: false,
    });
    expect(appendNamingToken('{prefix}-{jyear}', '{jmonth}', '')).toEqual({
      template: '{prefix}-{jyear}{jmonth}',
      exceededMaxLength: false,
    });
    expect(appendNamingToken('a'.repeat(76), '{prefix}', '_')).toEqual({
      template: 'a'.repeat(76),
      exceededMaxLength: true,
    });

    expect(popLastNamingSegment('{prefix}_{telegram_id}_{random4}')).toBe('{prefix}_{telegram_id}');
    expect(popLastNamingSegment('{prefix}_{jyear}{jmonth}')).toBe('{prefix}_{jyear}');
    expect(popLastNamingSegment('vip-{jyear}-pro')).toBe('vip-{jyear}');
    expect(popLastNamingSegment('vip')).toBe('');
    expect(popLastNamingSegment('')).toBe('');

    expect(validateAdminSetting('packages_json', '[]')).toBeUndefined();
    expect(validateAdminSetting('packages_json', '{not json}')).toBeUndefined();
    expect(
      validateAdminSetting(
        'packages_json',
        JSON.stringify([
          { id: 'starter', name: 'Starter', gbAmount: 10, durationDays: 30, price: 50_000 },
        ])
      )
    ).toBe('[{"id":"starter","name":"Starter","gbAmount":10,"durationDays":30,"price":50000}]');

    expect(validateAdminSetting('webapp_url', 'https://app.example.com')).toBe(
      'https://app.example.com'
    );
    expect(validateAdminSetting('webapp_url', ' https://sub.domain.tld:8443 ')).toBe(
      'https://sub.domain.tld:8443'
    );
    expect(validateAdminSetting('webapp_url', 'http://insecure.com')).toBeUndefined();
    expect(validateAdminSetting('webapp_url', 'not-a-url')).toBeUndefined();
    expect(validateAdminSetting('webapp_url', 'ftp://example.com')).toBeUndefined();
  });

  it('registers backup settings in catalog, validates chat targets/intervals, and resolves defaults', () => {
    const group = getSettingGroup('backup');
    expect(group?.id).toBe('backup');
    expect(group?.settings).toEqual(
      expect.arrayContaining([
        'backup_enabled',
        'backup_interval_hours',
        'backup_target_chat_id',
        'backup_include_env',
      ])
    );
    expect(GENERAL_SETTING_GROUPS.some((g) => g.id === 'backup')).toBe(false);
    expect(SETTING_GROUPS.some((g) => g.id === 'backup')).toBe(true);
    expect(getSettingDefinition('backup_enabled')?.editor.type).toBe('boolean');
    expect(getSettingDefinition('backup_interval_hours')?.editor.type).toBe('integer');
    expect(getSettingDefinition('backup_target_chat_id')?.editor.type).toBe('backup_target');
    expect(getSettingDefinition('backup_include_env')?.editor.type).toBe('boolean');

    expect(validateAdminSetting('backup_target_chat_id', '-1001234567890')).toBe('-1001234567890');
    expect(validateAdminSetting('backup_target_chat_id', '-123456789')).toBe('-123456789');
    expect(validateAdminSetting('backup_target_chat_id', '123456789')).toBe('123456789');
    expect(validateAdminSetting('backup_target_chat_id', '@backup_channel')).toBe(
      '@backup_channel'
    );
    expect(validateAdminSetting('backup_target_chat_id', 'backup_channel')).toBe('@backup_channel');
    expect(validateAdminSetting('backup_target_chat_id', '')).toBe('');
    expect(
      validateAdminSetting('backup_target_chat_id', 'invalid target with spaces')
    ).toBeUndefined();
    expect(validateAdminSetting('backup_target_chat_id', 'abc!')).toBeUndefined();

    expect(validateAdminSetting('backup_interval_hours', '1')).toBe('1');
    expect(validateAdminSetting('backup_interval_hours', '24')).toBe('24');
    expect(validateAdminSetting('backup_interval_hours', '720')).toBe('720');
    expect(validateAdminSetting('backup_interval_hours', '0')).toBeUndefined();
    expect(validateAdminSetting('backup_interval_hours', '1000')).toBeUndefined();
    expect(validateAdminSetting('backup_interval_hours', 'invalid')).toBeUndefined();
    expect(normalizeBackupTarget('-۱۰۰۱۲۳۴۵۶۷۸۹۰')).toBe('-1001234567890');

    const mockSettings = {
      getSetting: (key: string, fallback = '') =>
        ({
          backup_enabled: 'true',
          backup_interval_hours: '12',
          backup_target_chat_id: '-100999888',
          backup_include_env: 'false',
        })[key] ?? fallback,
    };
    expect(backupEnabled(mockSettings)).toBe(true);
    expect(backupIntervalHours(mockSettings)).toBe(12);
    expect(backupTargetChatId(mockSettings)).toBe('-100999888');
    expect(backupIncludeEnv(mockSettings)).toBe(false);
  });

  it('renders stateless admin sales hub and settings screens with valid Markdown and 64B-safe callbacks', async () => {
    const { services } = createStatelessAdminHarness({
      trial_enabled: 'true',
      trial_gb: '1',
      trial_days: '3',
      naming_mode: 'custom',
      naming_prefix: 'shop',
      custom_naming_template: '{prefix}_{telegram_id}_{counter}',
      card_holder: 'Name`_*[',
      webapp_url: 'https://app.example.com',
      webapp_enabled: 'true',
    });
    const reply = vi.fn().mockResolvedValue({ message_id: 1 });
    const ctx = {
      from: { id: 1, language_code: 'fa' },
      chat: { id: 1, type: 'private' },
      userLocale: 'fa',
      session: {},
      reply,
      services,
    } as unknown as MenuContext;

    await renderAdminSalesHub(ctx);
    await renderGeneralSettingsScreen(ctx);
    await renderPaymentSettingsScreen(ctx);
    await renderServiceRulesScreen(ctx);
    await renderWebAppScreen(ctx);
    await renderTrialScreen(ctx);
    await renderLuckyWheelScreen(ctx);

    for (const call of reply.mock.calls as Array<[string, { reply_markup?: unknown }]>) {
      expect(validateTelegramMarkdown(call[0]).valid).toBe(true);
      for (const cb of extractCallbackDataList(call[1]?.reply_markup)) {
        expect(Buffer.byteLength(cb, 'utf8')).toBeLessThanOrEqual(64);
      }
    }
  });
});

describe('Stateless adm:cfg & adm:trl/grw admin settings routes', () => {
  it('toggles trial_enabled, lucky_wheel_enabled, and general/naming settings via stateless routes', async () => {
    const { harness, settings, syncCounters } = createStatelessAdminHarness({
      trial_enabled: 'true',
      lucky_wheel_enabled: 'false',
      support_enabled: 'true',
      naming_mode: 'prefix_number',
      naming_prefix: 'rebecca',
      custom_naming_template: '{prefix}_{telegram_id}_{counter}',
    });

    await harness.sendCallback('adm:trl:tg', { userId: 1 });
    expect(settings.get('trial_enabled')).toBe('false');

    await harness.sendCallback('adm:grw:w:tg', { userId: 1 });
    expect(settings.get('lucky_wheel_enabled')).toBe('true');

    await harness.sendCallback('adm:cfg:tg:support_enabled:adm', { userId: 1 });
    expect(settings.get('support_enabled')).toBe('false');

    await harness.sendCallback('adm:cfg:svc:setm:prefix_random', { userId: 1 });
    expect(settings.get('naming_mode')).toBe('prefix_random');

    // Interactive template studio token append & save
    await harness.sendCallback('adm:cfg:svc:tmpl', { userId: 1 });
    await harness.sendCallback('adm:cfg:svc:tb:clear', { userId: 1 });
    await harness.sendCallback('adm:cfg:svc:tb:add:prefix', { userId: 1 });
    await harness.sendCallback('adm:cfg:svc:tb:add:random4', { userId: 1 });
    await harness.sendCallback('adm:cfg:svc:tb:save', { userId: 1 });
    expect(settings.get('naming_mode')).toBe('custom');
    expect(settings.get('custom_naming_template')).toBe('{prefix}_{random4}');
    expect(syncCounters).toHaveBeenCalled();
  });
});
