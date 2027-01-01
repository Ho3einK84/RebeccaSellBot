import fs from 'node:fs';
import path from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import { Bot, type Api } from 'grammy';
import type { Update } from 'grammy/types';
import { FA_TEXTS } from '../../src/domain/services/TranslationCatalog.fa.js';
import { EN_TEXTS } from '../../src/domain/services/TranslationCatalog.en.js';
import { TranslationService } from '../../src/domain/services/TranslationService.js';
import { TutorialService } from '../../src/domain/services/TutorialService.js';
import type { PackageOption } from '../../src/domain/services/PricingService.js';
import type { RebeccaAdminLimitsSnapshot } from '../../src/domain/services/RebeccaService.js';
import type { RebeccaPanelTelemetrySnapshot } from '../../src/domain/services/RebeccaPanelRegistry.js';
import {
  attachAdminRouter,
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
import { configureBotRuntime } from '../../src/telegram/botRuntime.js';
import {
  sendAutomatedTopupSuccessNotification,
  sendReceiptApprovalNotification,
} from '../../src/telegram/features/admin/adminNotifications.js';
import { registerReceiptAdminRoutes } from '../../src/telegram/features/admin/receiptRoutes.js';
import { registerPaymentOrderRoutes } from '../../src/telegram/features/paymentOrderRoutes.js';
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
  renderSleekProgressBar,
} from '../../src/telegram/designSystem.js';
import { renderBroadcastProgressBar } from '../../src/telegram/features/admin/broadcastRoutes.js';
import { registerSubscriptionRoutes } from '../../src/telegram/features/subscriptions/routes.js';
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
  it('renders menu, OS list, and app detail in valid minimal Rich HTML with <blockquote>, clean BiDi em-dash counts, and zero OS/clutter emojis', async () => {
    const realTs = new TranslationService();
    const tutorialService = new TutorialService(realTs);
    const replies: Array<{ text: string; parseMode?: string; markup?: unknown }> = [];

    const makeCtx = (locale: 'fa' | 'en', match?: RegExpMatchArray) =>
      ({
        from: { id: 42, language_code: locale },
        chat: { id: 42, type: 'private' },
        userLocale: locale,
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

    const disallowedTutorialEmojis = /(?:🤖|🍎|🪟|💻|📘|📱|📲|⭐|📋|💡|⬇️|⚡)/u;

    // 1. Tutorials Menu (FA)
    await renderTutorialsMenu(makeCtx('fa'));
    const menuReply = replies[0]!;
    expect(menuReply.parseMode).toBe('HTML');
    expect(validateTelegramHtml(menuReply.text).valid).toBe(true);
    expect(menuReply.text).toContain('<blockquote>');
    expect(menuReply.text).toContain('<b>آموزش اتصال</b>');
    // Uses RLM-anchored em-dash instead of middle dot `·` so Persian digits never merge into `۴۰` / `۵۰`
    expect(menuReply.text).toContain('\u200f — \u200f\u2067۴ اپلیکیشن\u2069');
    expect(menuReply.text).not.toMatch(disallowedTutorialEmojis);
    const menuButtons = extractButtonTexts(menuReply.markup);
    expect(menuButtons).toContain('اندروید (Android)');
    expect(menuButtons).toContain('آیفون (iOS)');
    expect(menuButtons).toContain('ویندوز (Windows)');
    expect(menuButtons).toContain('مک (macOS)');
    expect(menuButtons.every((b) => !disallowedTutorialEmojis.test(b))).toBe(true);

    // 2. OS & App Detail via registered routes (FA)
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

    await osHandler!.fn(makeCtx('fa', 'tut:os:android'.match(osHandler!.pattern as RegExp)!));
    const osReply = replies[1]!;
    expect(osReply.parseMode).toBe('HTML');
    expect(validateTelegramHtml(osReply.text).valid).toBe(true);
    expect(osReply.text).toContain('<blockquote>');
    expect(osReply.text).toContain('آموزش اتصال › اندروید (Android)');
    expect(osReply.text).not.toMatch(disallowedTutorialEmojis);
    expect(extractButtonTexts(osReply.markup).every((b) => !disallowedTutorialEmojis.test(b))).toBe(
      true
    );

    await appHandler!.fn(
      makeCtx('fa', 'tut:app:android_happ'.match(appHandler!.pattern as RegExp)!)
    );
    const appReply = replies[2]!;
    expect(appReply.parseMode).toBe('HTML');
    expect(validateTelegramHtml(appReply.text).valid).toBe(true);
    expect(appReply.text).toContain('<blockquote>');
    expect(appReply.text).toContain('<b>Happ</b>');
    expect(appReply.text).toContain('آموزش اتصال › اندروید (Android)');
    expect(appReply.text).toContain('اپلیکیشن پیشنهادی');
    expect(appReply.text).toContain('مراحل نصب و اتصال');
    expect(appReply.text).not.toMatch(disallowedTutorialEmojis);
    const appButtons = extractButtonTexts(appReply.markup);
    expect(appButtons).toContain('دانلود و نصب اپلیکیشن');
    expect(appButtons).toContain('اتصال هوشمند در مینی‌اپ');
    expect(appButtons.every((b) => !disallowedTutorialEmojis.test(b))).toBe(true);

    // 3. Non-recommended app (iOS V2Box) omits recommended subtitle cleanly
    await appHandler!.fn(makeCtx('fa', 'tut:app:ios_v2box'.match(appHandler!.pattern as RegExp)!));
    const v2boxReply = replies[3]!;
    expect(validateTelegramHtml(v2boxReply.text).valid).toBe(true);
    expect(v2boxReply.text).toContain('<b>V2Box</b>');
    expect(v2boxReply.text).not.toContain('پیشنهادی');
    expect(v2boxReply.text).not.toMatch(disallowedTutorialEmojis);

    // 4. English locale also stays minimal and emoji-free across menu, OS, and detail
    await renderTutorialsMenu(makeCtx('en'));
    const enMenu = replies[4]!;
    expect(validateTelegramHtml(enMenu.text).valid).toBe(true);
    expect(enMenu.text).toContain('• <b>Android</b> — 4 apps');
    expect(enMenu.text).not.toMatch(disallowedTutorialEmojis);
    expect(extractButtonTexts(enMenu.markup)).toEqual(
      expect.arrayContaining(['Android', 'iOS', 'Windows', 'macOS'])
    );
    expect(extractButtonTexts(enMenu.markup).every((b) => !disallowedTutorialEmojis.test(b))).toBe(
      true
    );

    // 5. Legacy DB overrides containing OS/action emojis (even with leading BiDi marks) are still stripped cleanly
    const legacyEmojiTs = {
      ...realTs,
      get: (k: string, loc?: string, params?: Record<string, string | number>) => {
        if (k === 'tutorial_os_android') return '\u200f🤖 2nd اندروید';
        if (k === 'tutorial_install_button') return '⬇️ دانلود و نصب اپلیکیشن';
        if (k === 'tutorial_smart_connect_button') return '⚡ اتصال هوشمند در مینی‌اپ';
        return realTs.get(k, loc, params);
      },
      resolveLocale: (loc?: string | null) => realTs.resolveLocale(loc),
      getSetting: (k: string, fb = '') => realTs.getSetting(k, fb),
      getSettingBool: (k: string, fb = false) => realTs.getSettingBool(k, fb),
    } as unknown as TranslationService;
    const legacyCtx = {
      ...makeCtx('fa'),
      services: {
        translationService: legacyEmojiTs,
        tutorialService: new TutorialService(legacyEmojiTs),
        webAppUrl: 'https://rs.example.com',
      },
    } as unknown as MenuContext;
    await renderTutorialsMenu(legacyCtx);
    const legacyMenuReply = replies[5]!;
    expect(legacyMenuReply.text).not.toMatch(disallowedTutorialEmojis);
    expect(
      extractButtonTexts(legacyMenuReply.markup).every((b) => !disallowedTutorialEmojis.test(b))
    ).toBe(true);
    await appHandler!.fn({
      ...legacyCtx,
      match: 'tut:app:android_happ'.match(appHandler!.pattern as RegExp)!,
    } as unknown as MenuContext);
    const legacyDetailReply = replies[6]!;
    expect(
      extractButtonTexts(legacyDetailReply.markup).every((b) => !disallowedTutorialEmojis.test(b))
    ).toBe(true);

    // 6. Empty tutorials state renders valid minimal HTML without emojis
    const disabledTs = {
      ...realTs,
      get: (k: string, loc?: string, params?: Record<string, string | number>) =>
        realTs.get(k, loc, params),
      resolveLocale: (loc?: string | null) => realTs.resolveLocale(loc),
      getSetting: (k: string, fb = '') => (k === 'device_tutorials_enabled' ? 'false' : fb),
      getSettingBool: (k: string, fb = false) => (k === 'device_tutorials_enabled' ? false : fb),
    } as unknown as TranslationService;
    const emptyCtx = {
      ...makeCtx('fa'),
      services: {
        translationService: disabledTs,
        tutorialService: new TutorialService(disabledTs),
      },
    } as unknown as MenuContext;
    await renderTutorialsMenu(emptyCtx);
    const emptyReply = replies[7]!;
    expect(validateTelegramHtml(emptyReply.text).valid).toBe(true);
    expect(emptyReply.text).toContain('<blockquote>');
    expect(emptyReply.text).not.toMatch(disallowedTutorialEmojis);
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

describe('v0.9.7 Approved Receipts Close Button (ui:dismiss)', () => {
  it('includes a close button on admin DM approved/rejected/already-reviewed receipt photos and omits it in Report Group', async () => {
    clearRegisteredAdminRoutes();
    const realTs = new TranslationService();
    const approveTopup = vi
      .fn()
      .mockResolvedValueOnce({ id: 'rec_001_aaaa', telegramId: 5555, amount: 250_000 })
      .mockResolvedValueOnce(null)
      .mockResolvedValueOnce({ id: 'rec_002_bbbb', telegramId: 5555, amount: 150_000 })
      .mockResolvedValueOnce({ id: 'rec_005_eeee', telegramId: 5555, amount: 110_000 })
      .mockResolvedValueOnce({ id: 'rec_003_cccc', telegramId: 5555, amount: 90_000 })
      .mockResolvedValueOnce(null);
    const rejectTopup = vi
      .fn()
      .mockResolvedValueOnce({ id: 'rec_004_dddd', telegramId: 5555, amount: 80_000 });

    const services = createMockServices({
      adminIds: [1],
      isAdmin: vi.fn((id: number) => id === 1),
      userService: {
        getLocale: vi.fn().mockResolvedValue('fa'),
      },
      walletService: {
        approveTopup,
        rejectTopup,
      },
      translationService: {
        resolveLocale: vi.fn((loc?: string | null) => realTs.resolveLocale(loc)),
        getDefaultLocale: vi.fn(() => 'fa' as const),
        get: vi.fn((key: string, loc?: string, params?: Record<string, string | number>) =>
          realTs.get(key, loc, params)
        ),
      },
    });

    const harness = createBotHarness({ services, defaultLocale: 'fa' });
    registerReceiptAdminRoutes(harness.bot);
    attachAdminRouter(harness.bot);

    // 1. Admin DM quick-approve on a photo receipt edits caption in-place & includes `✕ بستن` (`ui:dismiss`)
    await harness.bot.handleUpdate({
      update_id: 9001,
      callback_query: {
        id: 'cb_dm_qa',
        from: { id: 1, is_bot: false, first_name: 'Admin', username: 'admin' },
        chat_instance: 'ci_1',
        data: 'receipt:quick_approve:rec_001_aaaa',
        message: {
          message_id: 701,
          date: Math.floor(Date.now() / 1000),
          chat: { id: 1, type: 'private' },
          photo: [{ file_id: 'ph_1', file_unique_id: 'phu_1', width: 100, height: 100 }],
          caption: 'Pending receipt',
        },
      },
    } as unknown as Update);

    const dmApproveCaption = harness.callsFor('editMessageCaption').at(-1)?.payload;
    expect(dmApproveCaption).toBeDefined();
    expect(extractCallbackDataList(dmApproveCaption?.reply_markup)).toEqual(
      expect.arrayContaining([
        'adm:rcpt:vp:rec_001_aaaa:1',
        'adm:usr:v:5555',
        'adm:rcpt:q:1',
        'adm:home',
        'ui:dismiss',
      ])
    );
    expect(extractButtonTexts(dmApproveCaption?.reply_markup)).toContain(FA_TEXTS.menu_close);

    // Customer approval push notification ALSO carries `✕ بستن` (`ui:dismiss`)
    const userApprovalMsg = harness.callsFor('sendMessage').find((c) => c.payload.chat_id === 5555);
    expect(userApprovalMsg).toBeDefined();
    expect(extractCallbackDataList(userApprovalMsg?.payload.reply_markup)).toEqual(
      expect.arrayContaining(['nav:shop', 'subs:page:1', 'nav:wallet', 'ui:dismiss'])
    );
    expect(extractButtonTexts(userApprovalMsg?.payload.reply_markup)).toContain(
      FA_TEXTS.menu_close
    );

    // 2. Admin DM already-reviewed photo receipt ALSO retains `ui:dismiss`
    harness.clearCalls();
    await harness.bot.handleUpdate({
      update_id: 9002,
      callback_query: {
        id: 'cb_dm_dup',
        from: { id: 1, is_bot: false, first_name: 'Admin', username: 'admin' },
        chat_instance: 'ci_1',
        data: 'receipt:quick_approve:rec_001_aaaa',
        message: {
          message_id: 702,
          date: Math.floor(Date.now() / 1000),
          chat: { id: 1, type: 'private' },
          photo: [{ file_id: 'ph_1', file_unique_id: 'phu_1', width: 100, height: 100 }],
          caption: 'Pending receipt',
        },
      },
    } as unknown as Update);
    const alreadyReviewedCaption = harness.callsFor('editMessageCaption').at(-1)?.payload;
    expect(extractCallbackDataList(alreadyReviewedCaption?.reply_markup)).toContain('ui:dismiss');

    // 3. Admin DM queue route (`adm:rcpt:ok:*`), legacy confirm (`receipt:approve_confirm:*` on document),
    // and rejection (`adm:rcpt:rej:*`) include `ui:dismiss`
    harness.clearCalls();
    await harness.sendCallback('adm:rcpt:ok:rec_002_bbbb:1', { userId: 1 });
    const queueApproveMarkup = (
      harness.callsFor('editMessageText').at(-1) ??
      harness.callsFor('sendMessage').find((c) => c.payload.chat_id === 1)
    )?.payload.reply_markup;
    expect(extractCallbackDataList(queueApproveMarkup)).toContain('ui:dismiss');

    harness.clearCalls();
    await harness.bot.handleUpdate({
      update_id: 90025,
      callback_query: {
        id: 'cb_dm_doc_ac',
        from: { id: 1, is_bot: false, first_name: 'Admin', username: 'admin' },
        chat_instance: 'ci_1',
        data: 'receipt:approve_confirm:rec_005_eeee',
        message: {
          message_id: 703,
          date: Math.floor(Date.now() / 1000),
          chat: { id: 1, type: 'private' },
          document: { file_id: 'doc_1', file_unique_id: 'docu_1', file_name: 'receipt.pdf' },
          caption: 'Pending document receipt',
        },
      },
    } as unknown as Update);
    expect(
      extractCallbackDataList(harness.callsFor('editMessageCaption').at(-1)?.payload.reply_markup)
    ).toContain('ui:dismiss');

    harness.clearCalls();
    await harness.sendCallback('adm:rcpt:rej:rec_004_dddd:1:u', { userId: 1 });
    const rejectMarkup = (
      harness.callsFor('editMessageText').at(-1) ??
      harness.callsFor('sendMessage').find((c) => c.payload.chat_id === 1)
    )?.payload.reply_markup;
    expect(extractCallbackDataList(rejectMarkup)).toContain('ui:dismiss');

    // 4. Report Group (supergroup) quick-approve & already-reviewed MUST NOT include `ui:dismiss`
    harness.clearCalls();
    await harness.bot.handleUpdate({
      update_id: 9003,
      callback_query: {
        id: 'cb_grp_qa',
        from: { id: 1, is_bot: false, first_name: 'Admin', username: 'admin' },
        chat_instance: 'ci_grp',
        data: 'receipt:quick_approve:rec_003_cccc',
        message: {
          message_id: 801,
          date: Math.floor(Date.now() / 1000),
          chat: { id: -100999888, type: 'supergroup' },
          photo: [{ file_id: 'ph_3', file_unique_id: 'phu_3', width: 100, height: 100 }],
          caption: 'Group receipt',
        },
      },
    } as unknown as Update);
    const groupApproveCall = harness.callsFor('editMessageCaption').at(-1)?.payload;
    expect(String(groupApproveCall?.caption)).toContain(
      FA_TEXTS.admin_receipt_result_approved_title
    );
    expect(extractCallbackDataList(groupApproveCall?.reply_markup)).not.toContain('ui:dismiss');

    harness.clearCalls();
    await harness.bot.handleUpdate({
      update_id: 9004,
      callback_query: {
        id: 'cb_grp_dup',
        from: { id: 1, is_bot: false, first_name: 'Admin', username: 'admin' },
        chat_instance: 'ci_grp',
        data: 'receipt:quick_approve:rec_003_cccc',
        message: {
          message_id: 802,
          date: Math.floor(Date.now() / 1000),
          chat: { id: -100999888, type: 'supergroup' },
          photo: [{ file_id: 'ph_3', file_unique_id: 'phu_3', width: 100, height: 100 }],
          caption: 'Group receipt',
        },
      },
    } as unknown as Update);
    const groupAlreadyCall = harness.callsFor('editMessageCaption').at(-1)?.payload;
    expect(String(groupAlreadyCall?.caption)).toContain(
      FA_TEXTS.admin_receipt_already_reviewed_title
    );
    expect(extractCallbackDataList(groupAlreadyCall?.reply_markup)).not.toContain('ui:dismiss');
  });

  it('includes ui:dismiss on approved receipt details (text, media Void->Cancel, ForApp) & photo void result while keeping tracked back navigation in-place', async () => {
    clearRegisteredAdminRoutes();
    const realTs = new TranslationService();
    const manualApproved = {
      id: 'rec_1700000005_abcd',
      telegramId: 5555,
      amount: 180_000,
      status: 'approved',
      createdAt: new Date('2026-12-28T10:00:00Z'),
    };
    const forappApproved = {
      id: 'fad_1700000006_efgh',
      telegramId: 5555,
      amount: 150_120,
      status: 'approved',
      source: 'forapp_auto' as const,
      bankName: 'بانک صادرات',
      createdAt: new Date('2026-12-28T11:00:00Z'),
    };

    const services = createMockServices({
      adminIds: [1],
      isAdmin: vi.fn((id: number) => id === 1),
      walletService: {
        getUnifiedTopupById: vi.fn(async (id: string) =>
          id.startsWith('fad_') ? forappApproved : manualApproved
        ),
        getTopupById: vi.fn(async () => manualApproved),
        listTopupsPage: vi.fn(async () => ({
          items: [manualApproved],
          total: 1,
          page: 1,
          totalPages: 1,
        })),
        voidApprovedTopup: vi.fn(async () => ({
          receiptId: manualApproved.id,
          telegramId: manualApproved.telegramId,
          originalAmount: manualApproved.amount,
          deductedAmount: manualApproved.amount,
          shortfallAmount: 0,
          disabledConfigs: [],
          alreadyVoided: false,
        })),
      },
      translationService: {
        resolveLocale: vi.fn((loc?: string | null) => realTs.resolveLocale(loc)),
        getDefaultLocale: vi.fn(() => 'fa' as const),
        get: vi.fn((key: string, loc?: string, params?: Record<string, string | number>) =>
          realTs.get(key, loc, params)
        ),
      },
    });

    const harness = createBotHarness({ services, defaultLocale: 'fa' });
    registerReceiptAdminRoutes(harness.bot);
    attachAdminRouter(harness.bot);

    // 1. Tracked text approved receipt detail includes `ui:dismiss`, and tapping Back still edits in-place
    harness.setSession(1, { uiMessageIds: [200] });
    await harness.sendCallback(`adm:rcpt:va:${manualApproved.id}:1`, { userId: 1, messageId: 200 });
    const detailEdit = harness.callsFor('editMessageText').at(-1)?.payload;
    expect(extractCallbackDataList(detailEdit?.reply_markup)).toEqual(
      expect.arrayContaining([
        `rcpt:vp:${manualApproved.id}:1`,
        'adm:usr:v:5555',
        'adm:rcpt:h:1',
        'adm:home',
        'ui:dismiss',
      ])
    );

    harness.clearCalls();
    await harness.sendCallback('adm:rcpt:h:1', { userId: 1, messageId: 200 });
    expect(harness.callsFor('editMessageText')).toHaveLength(1);
    expect(harness.callsFor('sendMessage')).toHaveLength(0);

    // 2. ForApp approved detail also includes `ui:dismiss` (and still omits Void button)
    harness.clearCalls();
    await harness.sendCallback(`adm:rcpt:va:${forappApproved.id}:1`, { userId: 1, messageId: 200 });
    const forappCbs = extractCallbackDataList(
      harness.callsFor('editMessageText').at(-1)?.payload.reply_markup
    );
    expect(forappCbs).toContain('ui:dismiss');
    expect(forappCbs.some((cb) => cb.startsWith('rcpt:vp:'))).toBe(false);

    // 3. Returning to detail from a photo receipt (e.g., Void -> Cancel) keeps `ui:dismiss` on caption
    harness.clearCalls();
    await harness.bot.handleUpdate({
      update_id: 9101,
      callback_query: {
        id: 'cb_photo_va',
        from: { id: 1, is_bot: false, first_name: 'Admin', username: 'admin' },
        chat_instance: 'ci_1',
        data: `rcpt:va:${manualApproved.id}:1`,
        message: {
          message_id: 750,
          date: Math.floor(Date.now() / 1000),
          chat: { id: 1, type: 'private' },
          photo: [{ file_id: 'ph_x', file_unique_id: 'phu_x', width: 100, height: 100 }],
          caption: 'Void prompt',
        },
      },
    } as unknown as Update);
    expect(
      extractCallbackDataList(harness.callsFor('editMessageCaption').at(-1)?.payload.reply_markup)
    ).toContain('ui:dismiss');

    // 4. Voiding from a photo receipt keeps `ui:dismiss` on the void result caption
    harness.clearCalls();
    await harness.bot.handleUpdate({
      update_id: 9102,
      callback_query: {
        id: 'cb_photo_vc',
        from: { id: 1, is_bot: false, first_name: 'Admin', username: 'admin' },
        chat_instance: 'ci_1',
        data: `rcpt:vc:${manualApproved.id}:1:0`,
        message: {
          message_id: 750,
          date: Math.floor(Date.now() / 1000),
          chat: { id: 1, type: 'private' },
          photo: [{ file_id: 'ph_x', file_unique_id: 'phu_x', width: 100, height: 100 }],
          caption: 'Void prompt',
        },
      },
    } as unknown as Update);
    expect(
      extractCallbackDataList(harness.callsFor('editMessageCaption').at(-1)?.payload.reply_markup)
    ).toContain('ui:dismiss');
  });

  it('includes ui:dismiss on customer approval/auto-topup notifications (FA & EN) and payment order completion receipts, and dismisses cleanly at runtime without deleting active menus', async () => {
    const realTs = new TranslationService();
    const sendMessage = vi.fn().mockResolvedValue({ message_id: 901 });
    const fakeApi = { sendMessage } as unknown as Api;

    // 1. Customer manual receipt approval notification (EN locale)
    await sendReceiptApprovalNotification(
      fakeApi,
      {
        translationService: realTs,
        userService: { getLocale: vi.fn().mockResolvedValue('en') } as never,
      },
      { telegramId: 4242, amount: 120_000, receiptId: 'rec_en_1' }
    );
    const enMarkup = sendMessage.mock.calls[0]?.[2]?.reply_markup;
    expect(extractCallbackDataList(enMarkup)).toEqual(
      expect.arrayContaining(['nav:shop', 'subs:page:1', 'nav:wallet', 'ui:dismiss'])
    );
    expect(extractButtonTexts(enMarkup)).toContain(EN_TEXTS.menu_close);

    // 2. Customer automated top-up success notification (FA locale)
    sendMessage.mockClear();
    await sendAutomatedTopupSuccessNotification(
      fakeApi,
      {
        translationService: realTs,
        userService: { getLocale: vi.fn().mockResolvedValue('fa') } as never,
      },
      {
        telegramId: 4242,
        amount: 200_000,
        balanceAfter: 320_000,
        provider: 'forapp_card',
        orderId: 'po_1700000007_ijkl',
      }
    );
    const autoMarkup = sendMessage.mock.calls[0]?.[2]?.reply_markup;
    expect(extractCallbackDataList(autoMarkup)).toEqual(
      expect.arrayContaining(['nav:shop', 'subs:page:1', 'nav:wallet', 'ui:dismiss'])
    );
    expect(extractButtonTexts(autoMarkup)).toContain(FA_TEXTS.menu_close);

    // 3. Payment order manual check completion artifact includes `ui:dismiss`
    const orderServices = createMockServices({
      translationService: {
        resolveLocale: vi.fn((loc?: string | null) => realTs.resolveLocale(loc)),
        getDefaultLocale: vi.fn(() => 'fa' as const),
        get: vi.fn((key: string, loc?: string, params?: Record<string, string | number>) =>
          realTs.get(key, loc, params)
        ),
      },
      automatedPaymentService: {
        checkOrderStatusForUser: vi.fn(async () => ({
          order: {
            id: 'po_done_close_1',
            telegramId: 5555,
            provider: 'forapp_card',
            status: 'completed',
            payableAmount: 75_000,
            creditedAmount: 75_000,
            cashbackAmount: 0,
            metadata: null,
          },
          newlyCompleted: false,
          balanceAfter: 175_000,
        })),
      },
    });
    const orderHarness = createBotHarness({ services: orderServices, defaultLocale: 'fa' });
    registerPaymentOrderRoutes(orderHarness.bot, orderServices);
    await orderHarness.sendCallback('porder:check:po_done_close_1', {
      userId: 5555,
      messageId: 300,
    });
    const completedArtifact = orderHarness.callsFor('sendMessage').at(-1)?.payload;
    expect(extractCallbackDataList(completedArtifact?.reply_markup)).toEqual(
      expect.arrayContaining(['nav:shop', 'nav:wallet', 'ui:dismiss'])
    );

    // 4. End-to-end runtime `ui:dismiss` deletes only the approved receipt photo and preserves active screen
    const runtimeCalls: Array<{ method: string; payload: Record<string, unknown> }> = [];
    const sessionStore = new Map<string, Record<string, unknown>>([
      ['1:1', { uiMessageIds: [500], artifactMessageIds: [701] }],
      ['4242:4242', { uiMessageIds: [600] }],
    ]);
    const rtServices = createMockServices({
      adminIds: [1],
      isAdmin: vi.fn((id: number) => id === 1),
      userService: {
        exists: vi.fn(async () => true),
        getLocale: vi.fn(async () => 'fa'),
        isBanned: vi.fn(async () => false),
      },
      walletService: {
        getOrCreateUser: vi.fn(async (telegramId: number) => ({
          telegramId,
          locale: 'fa',
          localeManual: false,
          isBanned: false,
          balance: 0,
          reservedBalance: 0,
          totalSpend: 0,
        })),
      },
      translationService: {
        getDefaultLocale: vi.fn(() => 'fa' as const),
        getSetting: vi.fn((_k: string, fb = '') => fb),
        getSettingBool: vi.fn((k: string, fb = false) => (k === 'bot_enabled' ? true : fb)),
        get: vi.fn((key: string, loc?: string, params?: Record<string, string | number>) =>
          realTs.get(key, loc, params)
        ),
      },
    });

    const rtBot = new Bot<MenuContext>('123456:ABC-DEF1234ghIkl-zyx57W2v1u123ew11', {
      client: {
        fetch: vi.fn(async (url: unknown, init?: { body?: unknown }) => {
          const method = String(url).split('/').pop() ?? 'unknown';
          const payload =
            typeof init?.body === 'string'
              ? (JSON.parse(init.body) as Record<string, unknown>)
              : {};
          runtimeCalls.push({ method, payload });
          if (method === 'sendMessage') {
            return {
              ok: true,
              status: 200,
              json: async () => ({
                ok: true,
                result: {
                  message_id: 999,
                  date: 1,
                  chat: { id: payload.chat_id, type: 'private' },
                },
              }),
            };
          }
          return { ok: true, status: 200, json: async () => ({ ok: true, result: true }) };
        }) as unknown as typeof fetch,
      },
    });
    rtBot.botInfo = {
      id: 123456,
      is_bot: true,
      first_name: 'TestBot',
      username: 'rebecca_test_bot',
      can_join_groups: true,
      can_read_all_group_messages: false,
      supports_inline_queries: false,
      can_connect_to_business: false,
      has_main_web_app: false,
    };
    configureBotRuntime(rtBot, rtServices, {
      sessionStorage: {
        read: (key) => sessionStore.get(key),
        write: (key, val) => {
          sessionStore.set(key, val as Record<string, unknown>);
        },
        delete: (key) => {
          sessionStore.delete(key);
        },
      },
    });
    rtBot.callbackQuery('subs:page:1', async (ctx) => {
      await ctx.answerCallbackQuery();
      await ctx.reply('Services list');
    });

    // Admin taps `✕ بستن` (`ui:dismiss`) on approved receipt photo #701
    await rtBot.handleUpdate({
      update_id: 9201,
      callback_query: {
        id: 'cb_dismiss_receipt',
        from: { id: 1, is_bot: false, first_name: 'Admin', username: 'admin' },
        chat_instance: 'ci_1',
        data: 'ui:dismiss',
        message: {
          message_id: 701,
          date: Math.floor(Date.now() / 1000),
          chat: { id: 1, type: 'private' },
          photo: [{ file_id: 'ph_1', file_unique_id: 'phu_1', width: 100, height: 100 }],
          caption: 'Approved receipt',
        },
      },
    } as unknown as Update);

    const adminDeletes = runtimeCalls
      .filter((c) => c.method === 'deleteMessage' && c.payload.chat_id === 1)
      .map((c) => c.payload.message_id);
    expect(adminDeletes).toEqual([701]);
    expect(sessionStore.get('1:1')?.uiMessageIds).toEqual([500]);
    expect(sessionStore.get('1:1')?.artifactMessageIds).toEqual([]);

    // Customer taps `subs:page:1` on an untracked post-restart approval notification carrying `ui:dismiss`
    // -> must NOT edit or delete the approval notification (#880); must reply with new screen instead.
    runtimeCalls.length = 0;
    await rtBot.handleUpdate({
      update_id: 9202,
      callback_query: {
        id: 'cb_user_subs_from_receipt',
        from: { id: 4242, is_bot: false, first_name: 'User', username: 'user' },
        chat_instance: 'ci_2',
        data: 'subs:page:1',
        message: {
          message_id: 880,
          date: Math.floor(Date.now() / 1000),
          chat: { id: 4242, type: 'private' },
          text: 'Wallet credited',
          reply_markup: {
            inline_keyboard: [
              [
                { text: 'Shop', callback_data: 'nav:shop' },
                { text: 'Services', callback_data: 'subs:page:1' },
              ],
              [
                { text: 'Wallet', callback_data: 'nav:wallet' },
                { text: FA_TEXTS.menu_close, callback_data: 'ui:dismiss' },
              ],
            ],
          },
        },
      },
    } as unknown as Update);

    const userDeletes = runtimeCalls
      .filter((c) => c.method === 'deleteMessage' && c.payload.chat_id === 4242)
      .map((c) => c.payload.message_id);
    expect(userDeletes).not.toContain(880);
    expect(runtimeCalls.some((c) => c.method === 'editMessageText')).toBe(false);
    expect(sessionStore.get('4242:4242')?.artifactMessageIds).toContain(880);

    // Customer taps `✕ بستن` (`ui:dismiss`) on approval notification #880 -> deletes only #880 and preserves active screen #999
    runtimeCalls.length = 0;
    await rtBot.handleUpdate({
      update_id: 9203,
      callback_query: {
        id: 'cb_user_dismiss_receipt',
        from: { id: 4242, is_bot: false, first_name: 'User', username: 'user' },
        chat_instance: 'ci_2',
        data: 'ui:dismiss',
        message: {
          message_id: 880,
          date: Math.floor(Date.now() / 1000),
          chat: { id: 4242, type: 'private' },
          text: 'Wallet credited',
        },
      },
    } as unknown as Update);

    const userDismissDeletes = runtimeCalls
      .filter((c) => c.method === 'deleteMessage' && c.payload.chat_id === 4242)
      .map((c) => c.payload.message_id);
    expect(userDismissDeletes).toEqual([880]);
    expect(sessionStore.get('4242:4242')?.uiMessageIds).toContain(999);
    expect(sessionStore.get('4242:4242')?.artifactMessageIds).not.toContain(880);
  });
});

describe('v0.9.7 Service Management UI Overhaul & Persian Left-Side Usage Progress Bar', () => {
  it('places the fillable progress bar on the visual left in Persian RTL and keeps LTR order in English', () => {
    const faBar = renderSleekProgressBar(55.45, 125, { barLength: 8, locale: 'fa' });
    // In Persian RTL, percentage comes first (visual right) and the bar comes second (visual left)
    expect(faBar).toBe('\u2067۴۴٪\u2069\u200f · \u200f\u2067🟩🟩🟩🟩⬜️⬜️⬜️⬜️\u2069');
    expect(faBar.indexOf('۴۴٪')).toBeLessThan(faBar.indexOf('🟩'));

    const faEmptyBroadcast = renderBroadcastProgressBar(0, 0, 8, 'fa');
    expect(faEmptyBroadcast).toBe('\u2067۰٪\u2069\u200f · \u200f\u2067⬜️⬜️⬜️⬜️⬜️⬜️⬜️⬜️\u2069');

    const enBar = renderSleekProgressBar(55.45, 125, { barLength: 8, locale: 'en' });
    expect(enBar).toBe('🟩🟩🟩🟩⬜️⬜️⬜️⬜️ · 44%');
  });

  it('renders an upgraded 3-card Rich HTML service detail screen with unified overview, used/total volume, left-side bar, tap-to-copy link, and crisp buttons', async () => {
    const realTs = new TranslationService();
    const config = {
      id: 'uc_ho3ein_01',
      telegramId: 42,
      configUsername: 'ho3ein',
      userLabel: 'کانفیگ خودم',
      subUrl: 'https://inter.net-highway.ir:2087/sub/ae1706d9b77d2bbc1f95c3a43128111d',
      panelStatus: 'active',
      panelDataLimit: 125 * 1024 ** 3,
      panelUsedTraffic: 55.45 * 1024 ** 3,
      panelExpire: null,
      autoRenewEnabled: false,
      createdAt: new Date('2026-11-20T00:00:00Z'),
    };
    const services = createMockServices({
      translationService: {
        resolveLocale: vi.fn((loc?: string | null) => realTs.resolveLocale(loc)),
        getDefaultLocale: vi.fn(() => 'fa' as const),
        get: vi.fn((key: string, loc?: string, params?: Record<string, string | number>) =>
          realTs.get(key, loc, params)
        ),
      },
      configService: {
        getOwnedConfigById: vi.fn().mockResolvedValue(config),
        getRemoteConfigDetail: vi.fn().mockResolvedValue({
          username: 'ho3ein',
          status: 'active',
          is_online: true,
          data_limit: 125 * 1024 ** 3,
          used_traffic: 55.45 * 1024 ** 3,
          data_limit_reset_strategy: 'month',
          ip_limit: 2,
          speed_limit_kbps: 50_000,
          expire: null,
          online_at: '2026-12-29T19:10:00Z',
          created_at: '2026-11-20T00:00:00Z',
          subscription_url:
            'https://inter.net-highway.ir:2087/sub/ae1706d9b77d2bbc1f95c3a43128111d',
          next_plans: [],
        }),
      },
    });

    const harness = createBotHarness({ services, defaultLocale: 'fa' });
    registerSubscriptionRoutes(harness.bot);
    await harness.sendCallback('config:view:uc_ho3ein_01', { userId: 42, messageId: 10 });

    const editPayload = harness.callsFor('editMessageText').at(-1)?.payload;
    const rawMarkdown = String(editPayload?.text ?? '');
    const richHtml = upgradeMarkdownScreenToRichHtml(rawMarkdown);
    expect(validateTelegramHtml(richHtml).valid).toBe(true);

    // 3 consolidated blockquote cards: Overview (Status+Label+Auto-Renew+Limits), Usage & Validity, Connection
    const blockquotes = richHtml.match(/<blockquote>/gu) ?? [];
    expect(blockquotes).toHaveLength(3);

    // Overview consolidates status, online badge, personal label, auto-renew, and limits
    expect(richHtml).toContain('🟢 فعال');
    expect(richHtml).toContain('آنلاین');
    expect(richHtml).toContain('کانفیگ خودم');
    expect(richHtml).toContain('تمدید خودکار');
    expect(richHtml).toContain('ماهانه');
    expect(richHtml).toContain('۲ دستگاه');
    expect(richHtml).toContain('۵۰ Mbps');

    // Usage card displays remaining, used/total, crisp infinity symbol, and left-side Persian progress bar
    expect(richHtml).toContain('📊 <b>حجم و اعتبار</b>');
    expect(richHtml).toContain('۶۹٫۵۵ گیگ');
    expect(richHtml).toContain('۵۵٫۴۵ از ۱۲۵ گیگ');
    expect(richHtml).toContain('\u2067۴۴٪\u2069\u200f · \u200f\u2067🟩🟩🟩🟩⬜️⬜️⬜️⬜️\u2069');
    expect(richHtml).toContain('∞ بدون انقضا');
    expect(richHtml).not.toContain('♾');

    // Connection card renders subscription URL as tap-to-copy <code> instead of raw <a> link
    expect(richHtml).toContain('🔗 <b>اطلاعات اتصال</b>');
    expect(richHtml).toContain(
      '<code>https://inter.net-highway.ir:2087/sub/ae1706d9b77d2bbc1f95c3a43128111d</code>'
    );
    expect(richHtml).not.toContain('<a href="https://inter.net-highway.ir:2087');

    // Action keyboard uses crisp emoji variants and mobile-friendly button labels
    const btnTexts = extractButtonTexts(editPayload?.reply_markup);
    expect(btnTexts).toContain('⏸️ غیرفعال‌سازی');
    expect(btnTexts).toContain('🗑️ حذف سرویس');
    expect(btnTexts).toContain('🔗 لینک‌ها و آی‌پی');
    expect(btnTexts).toContain('🏷️ برچسب سرویس');
  });
});
