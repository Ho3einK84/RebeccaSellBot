import fs from 'node:fs';
import path from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import { Bot } from 'grammy';
import { FA_TEXTS } from '../../src/domain/services/TranslationCatalog.fa.js';
import { EN_TEXTS } from '../../src/domain/services/TranslationCatalog.en.js';
import { TranslationService } from '../../src/domain/services/TranslationService.js';
import { TutorialService } from '../../src/domain/services/TutorialService.js';
import type { PackageOption } from '../../src/domain/services/PricingService.js';
import type { RebeccaAdminLimitsSnapshot } from '../../src/domain/services/RebeccaService.js';
import type { RebeccaPanelTelemetrySnapshot } from '../../src/domain/services/RebeccaPanelRegistry.js';
import {
  clearRegisteredAdminRoutes,
  dispatchAdminRoute,
} from '../../src/telegram/admin/adminRouter.js';
import { registerAdminInputMiddleware } from '../../src/telegram/admin/adminInput.js';
import {
  registerAdminSalesRoutes,
  renderPackageDetailScreen,
  renderPackagesListScreen,
} from '../../src/telegram/admin/adminSalesRoutes.js';
import {
  registerPaymentSettingsRoutes,
  renderPaymentSettingsScreen,
} from '../../src/telegram/admin/settings/paymentSettingsRoutes.js';
import {
  registerReportGroupRoutes,
  renderReportGroupScreen,
} from '../../src/telegram/admin/settings/reportGroupRoutes.js';
import { registerAdminTextsRoutes } from '../../src/telegram/admin/adminTextsRoutes.js';
import { mainMenu } from '../../src/telegram/keyboards/mainMenu.js';
import {
  registerTutorialRoutes,
  renderTutorialsMenu,
} from '../../src/telegram/features/tutorialRoutes.js';
import {
  handlePhoneVerificationCancel,
  handleStatelessPhoneContact,
} from '../../src/telegram/features/phoneVerification.js';
import { renderPanelLimitsHtml } from '../../src/telegram/features/admin/panelLimitsView.js';
import {
  buildBreadcrumb,
  buildRichHtmlScreen,
  buildUserScreen,
} from '../../src/telegram/designSystem.js';
import { formatPackageButtonLabel } from '../../src/telegram/locale.js';
import {
  upgradeMarkdownScreenToRichHtml,
  validateTelegramHtml,
} from '../../src/telegram/richHtml.js';
import { ReportGroupService } from '../../src/domain/services/ReportGroupService.js';
import type { MenuContext } from '../../src/telegram/types.js';
import { validateTelegramMarkdownClient } from '../../webapp/src/features/admin/botTexts/BotTextsModal.js';
import {
  createBotHarness,
  createMockServices,
  extractCallbackDataList,
} from './helpers/botHarness.js';

function extractButtonTexts(replyMarkup: unknown): string[] {
  const rows = (replyMarkup as { inline_keyboard?: Array<Array<{ text?: string }>> })
    ?.inline_keyboard;
  if (!Array.isArray(rows)) return [];
  return rows.flat().map((b) => b.text ?? '');
}

describe('v0.9.7 Fix #1: USDT Pricing Controls Moved to Packages Menu with Clear Labels/Emojis', () => {
  it('removes USDT rounding/TTL from Payment Settings and exposes clear controls in Packages menu', async () => {
    clearRegisteredAdminRoutes();
    registerPaymentSettingsRoutes();
    registerAdminSalesRoutes();

    const realTs = new TranslationService();
    const packages: PackageOption[] = [
      {
        id: 'usdt_hourly',
        name: 'Quick 6H',
        gbAmount: 15,
        durationDays: 1,
        durationHours: 6,
        price: 0,
        priceCurrency: 'USDT',
        currencyPrice: 2.5,
        dataLimitResetStrategy: 'day',
        enabled: true,
      },
    ];
    const store = new Map<string, string>([
      ['packages_json', JSON.stringify(packages)],
      ['currency_price_rounding_step', '1000'],
      ['currency_rate_max_age_minutes', '60'],
    ]);
    const updateSetting = vi.fn(async (key: string, value: string) => {
      store.set(key, value);
    });

    const services = createMockServices({
      adminIds: [1],
      isAdmin: vi.fn(() => true),
      pricingService: {
        getPackages: vi.fn(() => packages),
        getPackageById: vi.fn((id: string) => packages.find((p) => p.id === id)),
      },
      translationService: {
        resolveLocale: vi.fn((loc?: string | null) => realTs.resolveLocale(loc)),
        getDefaultLocale: vi.fn(() => 'fa' as const),
        get: vi.fn((key: string, loc?: string, params?: Record<string, string | number>) =>
          realTs.get(key, loc, params)
        ),
        getSetting: vi.fn((key: string, fallback = '') => store.get(key) ?? fallback),
        getSettingBool: vi.fn((key: string, fallback = false) => {
          const v = store.get(key);
          return v === undefined ? fallback : v === 'true';
        }),
        getSettingNum: vi.fn((key: string, fallback = 0) => {
          const v = store.get(key);
          return v !== undefined && Number.isFinite(Number(v)) ? Number(v) : fallback;
        }),
        updateSetting,
      },
    });

    const payReplies: Array<{ text: string; markup?: unknown }> = [];
    const pkgReplies: Array<{ text: string; markup?: unknown }> = [];
    const makeCtx = (sink: Array<{ text: string; markup?: unknown }>) =>
      ({
        from: { id: 1, language_code: 'fa' },
        chat: { id: 1, type: 'private' },
        userLocale: 'fa',
        session: {},
        reply: vi.fn(async (text: string, opts?: { reply_markup?: unknown }) => {
          sink.push({ text, markup: opts?.reply_markup });
          return { message_id: 1 };
        }),
        services,
      }) as unknown as MenuContext;

    await renderPaymentSettingsScreen(makeCtx(payReplies));
    expect(payReplies).toHaveLength(1);
    const payButtons = extractButtonTexts(payReplies[0]!.markup);
    const payCallbacks = extractCallbackDataList(payReplies[0]!.markup);
    expect(payCallbacks).not.toContain('adm:cfg:pay:rnd');
    expect(payCallbacks).not.toContain('adm:cfg:pay:age');
    expect(payButtons.some((b) => b.includes('💲') || b.includes('رُندینگ'))).toBe(false);
    expect(payReplies[0]!.text).not.toContain('رُندینگ');

    await renderPackagesListScreen(makeCtx(pkgReplies), 1);
    await renderPackageDetailScreen(makeCtx(pkgReplies), 'usdt_hourly');
    expect(pkgReplies).toHaveLength(2);
    const listButtons = extractButtonTexts(pkgReplies[0]!.markup);
    const listCallbacks = extractCallbackDataList(pkgReplies[0]!.markup);
    expect(listCallbacks).toContain('adm:pkg:rnd');
    expect(listCallbacks).toContain('adm:pkg:age');
    expect(listButtons).toContain('💱 رُند قیمت دلاری');
    expect(listButtons).toContain('⏱️ اعتبار نرخ دلار');
    expect(listButtons.some((b) => b.includes('💲') || b.includes('رُندینگ'))).toBe(false);

    // Packages list renders hourly duration, USDT price, and isolates Latin-ending package label before Persian digits
    expect(pkgReplies[0]!.text).toContain('ساعت');
    expect(pkgReplies[0]!.text).toContain('$2.5 USDT');
    expect(pkgReplies[0]!.text).toContain('\u2068Quick 6H\u2069:*\u200f');
    expect(pkgReplies[0]!.text).toContain('رُند قیمت دلاری');
    expect(pkgReplies[0]!.text).toContain('اعتبار نرخ دلار');

    // Package detail avoids dim 💲 emoji, localizes reset strategy, and omits "(۰ تومان)" when price === 0
    const detailButtons = extractButtonTexts(pkgReplies[1]!.markup);
    expect(detailButtons.some((b) => b.includes('💲'))).toBe(false);
    expect(detailButtons).toContain('💱 ارز (تومان/دلار)');
    expect(detailButtons.some((b) => b.includes('روزانه'))).toBe(true);
    expect(pkgReplies[1]!.text).toContain('$2.5 USDT');
    expect(pkgReplies[1]!.text).not.toContain('(۰ تومان)');

    // Interactive cycle + TTL update + legacy alias support via harness
    const harness = createBotHarness({ services, defaultLocale: 'fa' });
    registerAdminInputMiddleware(harness.bot, dispatchAdminRoute);
    harness.bot.callbackQuery(/^adm:/u, async (ctx) => {
      await ctx.answerCallbackQuery().catch(() => {});
      await dispatchAdminRoute(ctx, ctx.callbackQuery.data);
    });

    await harness.sendCallback('adm:pkg:rnd', { userId: 1 });
    expect(store.get('currency_price_rounding_step')).toBe('10000');

    // Legacy Payment Settings callback still cycles cleanly
    await harness.sendCallback('adm:cfg:pay:rnd', { userId: 1 });
    expect(store.get('currency_price_rounding_step')).toBe('100');

    // Rate TTL rejects out-of-range input and accepts valid Persian digits
    await harness.sendCallback('adm:pkg:age', { userId: 1 });
    await harness.sendText('۳', { userId: 1 }); // below min 5
    expect(store.get('currency_rate_max_age_minutes')).toBe('60');
    await harness.sendText('۱۴۴۱', { userId: 1 }); // above max 1440
    expect(store.get('currency_rate_max_age_minutes')).toBe('60');
    await harness.sendText('۱۲۰', { userId: 1 });
    expect(store.get('currency_rate_max_age_minutes')).toBe('120');

    // Currency editor accepts Persian decimals (۲٫۵), trailing USDT ($3.5 USDT), and Persian تومان -> IRT
    await harness.sendCallback('adm:pkg:ed:cur:usdt_hourly', { userId: 1 });
    await harness.sendText('۲٫۵', { userId: 1 });
    const afterPersianDec = JSON.parse(store.get('packages_json')!) as PackageOption[];
    expect(afterPersianDec[0]?.priceCurrency).toBe('USDT');
    expect(afterPersianDec[0]?.currencyPrice).toBe(2.5);

    await harness.sendCallback('adm:pkg:ed:cur:usdt_hourly', { userId: 1 });
    await harness.sendText('$3.75 USDT', { userId: 1 });
    const afterTrailingUsdt = JSON.parse(store.get('packages_json')!) as PackageOption[];
    expect(afterTrailingUsdt[0]?.priceCurrency).toBe('USDT');
    expect(afterTrailingUsdt[0]?.currencyPrice).toBe(3.75);

    await harness.sendCallback('adm:pkg:ed:cur:usdt_hourly', { userId: 1 });
    await harness.sendText('تومان', { userId: 1 });
    const afterToman = JSON.parse(store.get('packages_json')!) as PackageOption[];
    expect(afterToman[0]?.priceCurrency).toBe('IRT');
    expect(afterToman[0]?.currencyPrice).toBeUndefined();

    // Hourly package user-facing button label displays hours instead of days
    const hourlyBtnLabel = formatPackageButtonLabel(
      {
        from: { id: 2, language_code: 'fa' },
        userLocale: 'fa',
        services: { translationService: realTs },
      },
      packages[0]!
    );
    expect(hourlyBtnLabel).toContain('ساعت');
    expect(hourlyBtnLabel).not.toContain('روز');
  });
});

describe('v0.9.7 Fix #2: Connection Tutorials Full Richtext / Blockquote Rendering', () => {
  it('renders menu, OS list, and app detail in valid Rich HTML with <blockquote> and zero duplicate OS emojis', async () => {
    const realTs = new TranslationService();
    const tutorialService = new TutorialService(realTs);
    const replies: Array<{ text: string; parseMode?: string; markup?: unknown }> = [];

    const makeCtx = (match?: RegExpMatchArray) =>
      ({
        from: { id: 42, language_code: 'fa' },
        chat: { id: 42, type: 'private' },
        userLocale: 'fa',
        session: {},
        match,
        answerCallbackQuery: vi.fn(async () => true),
        reply: vi.fn(
          async (text: string, opts?: { parse_mode?: string; reply_markup?: unknown }) => {
            replies.push({ text, parseMode: opts?.parse_mode, markup: opts?.reply_markup });
            return { message_id: replies.length };
          }
        ),
        services: {
          translationService: realTs,
          tutorialService,
          webAppUrl: 'https://panel.example.com/app',
        },
      }) as unknown as MenuContext;

    // 1. Tutorials Menu
    await renderTutorialsMenu(makeCtx());
    expect(replies[0]?.parseMode).toBe('HTML');
    expect(validateTelegramHtml(replies[0]!.text).valid).toBe(true);
    expect(replies[0]!.text).toContain('<blockquote>');
    expect(replies[0]!.text).toContain('<b>آموزش اتصال</b>');

    // 2. OS & App Detail via registered routes
    const handlers: Array<{
      pattern: string | RegExp;
      fn: (ctx: MenuContext) => Promise<void>;
    }> = [];
    const fakeBot = {
      callbackQuery: (pattern: string | RegExp, fn: (ctx: MenuContext) => Promise<void>) => {
        handlers.push({ pattern, fn });
      },
    } as unknown as Bot<MenuContext>;
    registerTutorialRoutes(fakeBot);

    const osHandler = handlers.find(
      (h) => h.pattern instanceof RegExp && h.pattern.test('tut:os:android')
    );
    const appHandler = handlers.find(
      (h) => h.pattern instanceof RegExp && h.pattern.test('tut:app:android_happ')
    );
    expect(osHandler).toBeTruthy();
    expect(appHandler).toBeTruthy();

    await osHandler!.fn(makeCtx('tut:os:android'.match(osHandler!.pattern as RegExp)!));
    const osReply = replies[1]!;
    expect(osReply.parseMode).toBe('HTML');
    expect(validateTelegramHtml(osReply.text).valid).toBe(true);
    expect(osReply.text).toContain('<blockquote>');
    expect(osReply.text).toContain('آموزش اتصال › اندروید (Android)');

    await appHandler!.fn(makeCtx('tut:app:android_happ'.match(appHandler!.pattern as RegExp)!));
    const appReply = replies[2]!;
    expect(appReply.parseMode).toBe('HTML');
    expect(validateTelegramHtml(appReply.text).valid).toBe(true);
    expect(appReply.text).toContain('<blockquote>');
    expect(appReply.text).toContain('<b>Happ</b>');
    expect(appReply.text).toContain('آموزش اتصال › اندروید (Android)');
    expect(appReply.text).toContain('مراحل نصب و اتصال');
    // Must NOT repeat 🤖 emoji on both header and platform subtitle
    const robotCount = (appReply.text.match(/🤖/gu) ?? []).length;
    expect(robotCount).toBe(1);
  });
});

describe('v0.9.7 Fix #3: Panel Limits Telemetry BiDi/RTL Isolation & Rich HTML Breadcrumb Safety', () => {
  it('isolates Latin node names, Xray versions, CPU/RAM, and Persian traffic units in RTL mode', () => {
    const limits: RebeccaAdminLimitsSnapshot = {
      fetchedAt: '2026-12-29T20:00:00.000Z',
      username: 'SkyLink',
      role: 'full_access',
      status: 'active',
      expire: null,
      trafficBasis: 'used_traffic',
      dataLimit: null,
      usedTraffic: Math.round(9.93 * 1024 ** 4),
      remainingData: null,
      usersLimit: null,
      currentUsersCount: 48,
      remainingUsers: null,
      useServiceTrafficLimits: false,
      allowedServices: [1],
      userPermissions: null,
      serviceLimits: [],
    };
    const telemetry: RebeccaPanelTelemetrySnapshot = {
      fetchedAt: '2026-12-29T20:00:00.000Z',
      panelId: 'p1',
      panelName: 'پنل اصلی',
      credentialMode: 'api_key',
      system: {
        version: 'dev-c810fdb',
        xray_version: '26.11.9',
        xray_running: true,
        online_users: 112,
        total_user: 791,
        cpu_usage: 16.4,
        memory: { total: 8_000_000_000, used: 3_176_000_000, percent: 39.7 },
        total_outgoing_bandwidth_speed: Math.round(14.4 * 1024 ** 2),
        total_incoming_bandwidth_speed: 0,
        incoming_bandwidth: 0,
        outgoing_bandwidth: 0,
      } as never,
      nodes: [
        {
          id: 1,
          name: 'DE 🇩🇪',
          status: 'connected',
          cpu_usage_percent: 0,
          memory_usage_percent: 0,
          uplink: Math.round(20 * 1024 ** 4),
          downlink: Math.round(29.99 * 1024 ** 4),
          xray_version: '26.11.9',
        } as never,
      ],
      accountNodes: [],
      nodeSource: 'nodes',
    };

    const html = renderPanelLimitsHtml({
      panelName: 'پنل اصلی',
      breadcrumb: buildBreadcrumb('مدیریت', 'پنل‌ها', 'main_panel'),
      locale: 'fa',
      limits,
      telemetry,
    });

    expect(validateTelegramHtml(html).valid).toBe(true);
    // Breadcrumb must NOT leak Markdown escape backslashes (`main\_panel`) into HTML
    expect(html).toContain('main_panel');
    expect(html).not.toContain('main\\_panel');

    // Panel version and Xray core are separated onto distinct lines with BiDi isolation
    expect(html).toContain('<b>نسخه پنل:</b> \u2066<code>dev-c810fdb</code>\u2069');
    expect(html).toContain(
      '<b>\u2068هسته Xray\u2069:</b>\u200f 🟢\u200f \u2066<code>Xray 26.11.9</code>\u2069'
    );
    // Uses crisp foreground ∞ instead of dark-mode-dim ♾️
    expect(html).toContain('∞ نامحدود');
    expect(html).not.toContain('♾️');

    // Node line isolates DE 🇩🇪 (FSI), Xray 26.11.9 (LRI), and ۴۹٫۹۹ ترابایت (RLI) with RLM-anchored separators
    expect(html).toContain(
      '🟢\u200f \u2068<b>DE 🇩🇪</b>\u2069\u200f — \u200f\u2066Xray 26.11.9\u2069\u200f · \u200f\u2067۴۹٫۹۹ ترابایت\u2069'
    );

    // Server CPU/RAM are independently isolated with RLM-anchored middle dot
    expect(html).toContain('\u2066CPU ۱۶٫۴٪\u2069\u200f · \u200f\u2066RAM ۳۹٫۷٪\u2069');
  });

  it('unescapes buildBreadcrumb Markdown escapes inside buildRichHtmlScreen', () => {
    const html = buildRichHtmlScreen({
      emoji: '📋',
      title: 'تست',
      breadcrumb: buildBreadcrumb('تنظیمات', 'panel_alpha*1'),
      direction: 'rtl',
    });
    expect(validateTelegramHtml(html).valid).toBe(true);
    expect(html).toContain('panel_alpha*1');
    expect(html).not.toContain('panel\\_alpha\\*1');
  });
});

describe('v0.9.7 Stabilization Audit Regressions (WebApp & Telegram Parity)', () => {
  it('allows {snake_case} placeholders in WebApp BotTextsModal Markdown validator while catching broken syntax', () => {
    expect(validateTelegramMarkdownClient('سلام {first_name} عزیز!')).toBe(true);
    expect(validateTelegramMarkdownClient('*بسته* {package_name} · {days} {days_unit}')).toBe(true);
    expect(validateTelegramMarkdownClient('لینک شما: `{sub_url}`\nکد: {promo_code}')).toBe(true);
    expect(validateTelegramMarkdownClient('*بسته ناتمام {days_unit}')).toBe(false);
    expect(validateTelegramMarkdownClient('_ایتالیک ناتمام {first_name}')).toBe(false);
    expect(validateTelegramMarkdownClient('کد `ناتمام')).toBe(false);
  });

  it('keeps Telegram Bot Texts detail focused on same key when switching locale in customized mode and records audit logs', async () => {
    clearRegisteredAdminRoutes();
    registerAdminTextsRoutes();

    const realTs = new TranslationService();
    const overrides = new Map<string, string>([['fa.menu_support', '💬 پشتیبانی ویژه']]);
    const recordAdminAction = vi.fn(async () => undefined);
    const deleteSetting = vi.fn(async (key: string) => {
      overrides.delete(key);
    });
    const updateSetting = vi.fn(async (key: string, val: string) => {
      overrides.set(key, val);
    });

    const services = createMockServices({
      adminIds: [1],
      isAdmin: vi.fn(() => true),
      userService: { recordAdminAction },
      translationService: {
        resolveLocale: vi.fn((loc?: string | null) => realTs.resolveLocale(loc)),
        getDefaultLocale: vi.fn(() => 'fa' as const),
        get: vi.fn((key: string, loc?: string, params?: Record<string, string | number>) => {
          const resolvedLoc = loc === 'en' ? 'en' : 'fa';
          const qualified = key.includes('.') ? key : `${resolvedLoc}.${key}`;
          return overrides.get(qualified) ?? realTs.get(key, resolvedLoc, params);
        }),
        getRawTemplate: vi.fn((key: string, loc?: string) => {
          const resolvedLoc = loc === 'en' ? 'en' : 'fa';
          return overrides.get(`${resolvedLoc}.${key}`) ?? realTs.getRawTemplate(key, resolvedLoc);
        }),
        getCustomizedKeys: vi.fn((loc: 'fa' | 'en') =>
          [...overrides.keys()].filter((k) => k.startsWith(`${loc}.`)).map((k) => k.slice(3))
        ),
        getTranslationKeys: vi.fn(() => realTs.getTranslationKeys()),
        updateSetting,
        deleteSetting,
      },
    });

    const harness = createBotHarness({ services, defaultLocale: 'fa' });
    registerAdminInputMiddleware(harness.bot, dispatchAdminRoute);
    harness.bot.callbackQuery(/^adm:/u, async (ctx) => {
      await ctx.answerCallbackQuery().catch(() => {});
      await dispatchAdminRoute(ctx, ctx.callbackQuery.data);
    });

    // Open customized list in FA -> open index 0 (menu_support) -> switch to EN (not customized in EN)
    await harness.sendCallback('adm:txt:list:customized:1', { userId: 1 });
    await harness.sendCallback('adm:txt:v:0', { userId: 1 });
    await harness.sendCallback('adm:txt:vlang:0', { userId: 1 });

    // Last rendered screen must still show `menu_support` in English (not bounced to hub or another key)
    const renderedCalls = harness.apiCalls.filter(
      (c) => c.method === 'editMessageText' || c.method === 'sendMessage'
    );
    const lastText = String(renderedCalls.at(-1)?.payload.text ?? '');
    expect(lastText).toContain('menu_support');
    expect(lastText).toContain('English');

    // Switch locale back to FA from Hub, open customized list, and reset; verify audit log recorded
    await harness.sendCallback('adm:txt:hub', { userId: 1 });
    await harness.sendCallback('adm:txt:lang', { userId: 1 }); // en -> fa
    await harness.sendCallback('adm:txt:list:customized:1', { userId: 1 });
    await harness.sendCallback('adm:txt:v:0', { userId: 1 });
    await harness.sendCallback('adm:txt:rst_ok:0', { userId: 1 });
    expect(deleteSetting).toHaveBeenCalledWith('fa.menu_support');
    expect(recordAdminAction).toHaveBeenCalledWith(
      expect.objectContaining({
        action: 'admin_reset_bot_text',
        entityId: 'fa.menu_support',
      })
    );

    // Reverting to default via Edit from customized mode keeps focus on the exact edited key (adm:txt:open:<key>)
    overrides.set('fa.menu_support', '💬 پشتیبانی خاص');
    overrides.set('fa.menu_wallet', '💰 کیف پول خاص');
    await harness.sendCallback('adm:txt:list:customized:1', { userId: 1 });
    await harness.sendCallback('adm:txt:v:0', { userId: 1 });
    await harness.sendCallback('adm:txt:edit:0', { userId: 1 });
    await harness.sendText(FA_TEXTS.menu_support!, { userId: 1 });
    expect(overrides.has('fa.menu_support')).toBe(false);
    const afterRevertCalls = harness.apiCalls.filter(
      (c) => c.method === 'editMessageText' || c.method === 'sendMessage'
    );
    const revertText = String(afterRevertCalls.at(-1)?.payload.text ?? '');
    expect(revertText).toContain('menu_support');
    expect(revertText).not.toContain('menu_wallet');
  });

  it('boxes Support screen in true <blockquote>, passes parse_mode in phone verification, and isolates Report Group negative IDs + logs audits', async () => {
    const realTs = new TranslationService();
    const recordAdminAction = vi.fn(async () => undefined);

    // 1. Phone verification result & cancel screens always pass parse_mode: 'Markdown' (never leaking raw *title*)
    const phoneReplies: Array<{ text: string; parseMode?: string }> = [];
    const phoneServices = createMockServices({
      translationService: {
        resolveLocale: vi.fn((loc?: string | null) => realTs.resolveLocale(loc)),
        getDefaultLocale: vi.fn(() => 'fa' as const),
        get: vi.fn((key: string, loc?: string, params?: Record<string, string | number>) =>
          realTs.get(key, loc, params)
        ),
        getSetting: vi.fn((_k: string, fb = '') => fb),
        getSettingBool: vi.fn((_k: string, fb = false) => fb),
        getSettingNum: vi.fn((_k: string, fb = 0) => fb),
      },
    });
    const phoneCtx = {
      from: { id: 55, language_code: 'fa' },
      chat: { id: 55, type: 'private' },
      userLocale: 'fa',
      session: { pendingPhoneVerification: { returnAction: 'shop', createdAt: Date.now() } },
      message: { contact: { phone_number: '+989121234567', user_id: 999 } },
      reply: vi.fn(async (text: string, opts?: { parse_mode?: string }) => {
        phoneReplies.push({ text, parseMode: opts?.parse_mode });
        return { message_id: phoneReplies.length };
      }),
      services: phoneServices,
    } as unknown as MenuContext;

    await handleStatelessPhoneContact(phoneCtx, phoneServices);
    const nonOwnerScreen = phoneReplies.at(-1)!;
    expect(nonOwnerScreen.parseMode).toBe('Markdown');
    expect(validateTelegramHtml(upgradeMarkdownScreenToRichHtml(nonOwnerScreen.text)).valid).toBe(
      true
    );

    await handlePhoneVerificationCancel(phoneCtx);
    const cancelScreen = phoneReplies.at(-1)!;
    expect(cancelScreen.parseMode).toBe('Markdown');

    // 2. Support screen in mainMenu actually executes and renders a valid HTML <blockquote> card
    const supportHarness = createBotHarness({ services: phoneServices, defaultLocale: 'fa' });
    supportHarness.bot.use(mainMenu);
    supportHarness.bot.command('start', async (ctx) => {
      await ctx.reply('home', { reply_markup: mainMenu });
    });
    await supportHarness.sendText('/start', { userId: 55 });
    const homeMsg = supportHarness.apiCalls.find((c) => c.method === 'sendMessage');
    const homeRows = (
      homeMsg?.payload.reply_markup as {
        inline_keyboard?: Array<Array<{ text?: string; callback_data?: string }>>;
      }
    )?.inline_keyboard;
    const supportBtn = homeRows
      ?.flat()
      .find((b) => b.text === realTs.get('menu_support', 'fa') && b.callback_data);
    expect(supportBtn?.callback_data).toBeTruthy();
    await supportHarness.sendCallback(supportBtn!.callback_data!, { userId: 55 });
    const supportCall = supportHarness.apiCalls
      .filter((c) => c.method === 'editMessageText' || c.method === 'sendMessage')
      .at(-1);
    expect(supportCall?.payload.parse_mode).toBe('HTML');
    const supportHtml = String(supportCall?.payload.text ?? '');
    expect(validateTelegramHtml(supportHtml).valid).toBe(true);
    expect(supportHtml).toContain('<blockquote>');
    expect(supportHtml).toContain(realTs.get('support_message', 'fa'));

    // 3. Report Group isolates negative Chat ID & topic IDs in Persian RTL and logs audit actions on topic/time edits
    clearRegisteredAdminRoutes();
    registerReportGroupRoutes();
    const rgStore = new Map<string, string>([
      ['report_group_enabled', 'true'],
      ['report_group_chat_id', '-1001234567890'],
      ['report_topic_purchases', '42'],
    ]);
    const rgTs = {
      resolveLocale: vi.fn((loc?: string | null) => realTs.resolveLocale(loc)),
      getDefaultLocale: vi.fn(() => 'fa' as const),
      get: vi.fn((key: string, loc?: string, params?: Record<string, string | number>) =>
        realTs.get(key, loc, params)
      ),
      getSetting: vi.fn((key: string, fb = '') => rgStore.get(key) ?? fb),
      getSettingBool: vi.fn((key: string, fb = false) =>
        rgStore.has(key) ? rgStore.get(key) === 'true' : fb
      ),
      getSettingNum: vi.fn((key: string, fb = 0) =>
        rgStore.has(key) ? Number(rgStore.get(key)) : fb
      ),
      updateSetting: vi.fn(async (key: string, val: string) => {
        rgStore.set(key, val);
      }),
      updateSettings: vi.fn(async (entries: Record<string, string>) => {
        for (const [key, val] of Object.entries(entries)) {
          rgStore.set(key, val);
        }
      }),
    };
    const reportGroupService = new ReportGroupService(rgTs as never);
    const rgServices = createMockServices({
      adminIds: [1],
      isAdmin: vi.fn(() => true),
      translationService: rgTs,
      reportGroupService,
      userService: { recordAdminAction },
    });
    const rgReplies: string[] = [];
    await renderReportGroupScreen({
      from: { id: 1, language_code: 'fa' },
      chat: { id: 1, type: 'private' },
      userLocale: 'fa',
      session: {},
      reply: vi.fn(async (text: string) => {
        rgReplies.push(text);
        return { message_id: 1 };
      }),
      services: rgServices,
    } as unknown as MenuContext);
    expect(rgReplies[0]).toContain('\u2066`-1001234567890`\u2069');
    expect(rgReplies[0]).toContain('\u2066`#42`\u2069');

    const rgHarness = createBotHarness({ services: rgServices, defaultLocale: 'fa' });
    registerAdminInputMiddleware(rgHarness.bot, dispatchAdminRoute);
    rgHarness.bot.callbackQuery(/^adm:/u, async (ctx) => {
      await ctx.answerCallbackQuery().catch(() => {});
      await dispatchAdminRoute(ctx, ctx.callbackQuery.data);
    });
    await rgHarness.sendCallback('adm:rg:dtm', { userId: 1 });
    await rgHarness.sendText('۰۹:۳۰', { userId: 1 });
    expect(recordAdminAction).toHaveBeenCalledWith(
      expect.objectContaining({
        action: 'admin_update_report_group',
        metadata: expect.objectContaining({ dailyReportTime: '09:30', source: 'telegram' }),
      })
    );

    // 4. Latin-ending labels before Persian digits are isolated in buildUserScreen
    const rtlScreen = buildUserScreen({
      emoji: '📦',
      title: 'بسته‌ها',
      sections: [{ fields: [{ label: 'Pro 50GB', value: '۵۰ گیگابایت' }] }],
    });
    expect(rtlScreen).toContain('*\u2068Pro 50GB\u2069:*\u200f ۵۰ گیگابایت');
  });

  it('uses crisp dark-mode emojis and avoids broken Tailwind xs: breakpoint, React nested setState, & tiny mobile search inputs', () => {
    expect(FA_TEXTS.admin_text_reset_button).toBe('↩️ پیش‌فرض');
    expect(EN_TEXTS.admin_text_reset_button).toBe('↩️ Reset');
    expect(FA_TEXTS.unlimited).toBe('∞ نامحدود');
    expect(EN_TEXTS.unlimited).toBe('∞ Unlimited');
    expect(FA_TEXTS.config_delete_cancel_button).toBe('❌ لغو');
    expect(EN_TEXTS.config_delete_cancel_button).toBe('❌ Cancel');

    const auditModalSrc = fs.readFileSync(
      path.resolve(process.cwd(), 'webapp/src/features/admin/auditLogs/AuditLogsModal.tsx'),
      'utf8'
    );
    expect(auditModalSrc).not.toContain('xs:inline');
    expect(auditModalSrc).toContain('text-base sm:text-xs');

    const botTextsModalSrc = fs.readFileSync(
      path.resolve(process.cwd(), 'webapp/src/features/admin/botTexts/BotTextsModal.tsx'),
      'utf8'
    );
    expect(botTextsModalSrc).toContain('text-base sm:text-xs');
    expect(botTextsModalSrc).toContain('bg-warn text-warn-ink border-warn');
    expect(botTextsModalSrc).not.toContain(
      'setEditingItem((curr) => {\n            if (!curr || curr.key !== targetKey) return curr;\n            setDraftValue'
    );
    expect(botTextsModalSrc).toContain('validateTelegramMarkdownClient(editingItem.defaultValue)');
  });
});
