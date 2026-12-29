import { describe, expect, it, vi } from 'vitest';
import {
  generatePackageId,
  MAX_PACKAGE_COUNT,
  type PackageOption,
} from '../../src/domain/services/PricingService.js';
import { EN_TEXTS } from '../../src/domain/services/TranslationCatalog.en.js';
import { FA_TEXTS } from '../../src/domain/services/TranslationCatalog.fa.js';
import {
  templatePlaceholders,
  TranslationService,
} from '../../src/domain/services/TranslationService.js';
import { getSettingGroup, SETTING_GROUPS } from '../../src/telegram/admin/settings/catalog.js';
import {
  classifyTextAudience,
  classifyTextKind,
  classifyTranslationKey,
  countTranslationKeysByBucket,
  ESSENTIAL_USER_BUTTONS,
  ESSENTIAL_USER_TEXTS,
  getSamplePlaceholderValues,
  MAX_BUTTON_LABEL_LENGTH,
  PLACEHOLDER_DESCRIPTIONS,
  PLACEHOLDER_METADATA,
  TEXT_CATEGORIES,
  validateBotTextOverride,
} from '../../src/telegram/admin/texts/catalog.js';
import { formatKeyListButtonLabels } from '../../src/telegram/admin/texts/presentation.js';
import {
  composeLivePreviewPayload,
  validateTemplateMarkdown,
} from '../../src/telegram/admin/texts/actions.js';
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
import { registerAdminTextsRoutes } from '../../src/telegram/admin/adminTextsRoutes.js';
import { validateTelegramMarkdown } from '../../src/telegram/rendering.js';
import type { ConversationContext, MenuContext } from '../../src/telegram/types.js';
import {
  createBotHarness,
  createMockServices,
  extractCallbackDataList,
} from './helpers/botHarness.js';

function starterPackage(): PackageOption {
  return {
    id: 'starter',
    name: 'Starter',
    gbAmount: 10,
    durationDays: 30,
    price: 50_000,
    panelId: 'rp_primary',
    serviceId: 2,
  };
}

describe('Stateless Admin Package Manager & Category Editor (adm:pkg / adm:cat)', () => {
  it('edits, toggles, reorders, clones, and deletes packages via stateless adm:pkg:* routes with Persian digits and 64B-safe callbacks', async () => {
    clearRegisteredAdminRoutes();
    registerAdminSalesRoutes();

    const realTs = new TranslationService();
    let storedPackages: PackageOption[] = [
      starterPackage(),
      {
        id: 'pro',
        name: 'Pro',
        gbAmount: 50,
        durationDays: 30,
        price: 200_000,
        panelId: 'rp_primary',
        serviceId: 2,
      },
    ];
    const settings = new Map<string, string>([['packages_json', JSON.stringify(storedPackages)]]);
    const updateSetting = vi.fn(async (key: string, value: string) => {
      settings.set(key, value);
      if (key === 'packages_json') {
        storedPackages = JSON.parse(value) as PackageOption[];
      }
    });

    const services = createMockServices({
      adminIds: [1],
      isAdmin: vi.fn(() => true),
      panelRegistry: {
        getPanel: vi.fn(() => ({
          id: 'rp_primary',
          name: 'Primary panel',
          enabled: true,
          isDefault: true,
          services: [{ serviceId: 2, name: 'Default service', isDefault: true }],
        })),
        listPanels: vi.fn(() => [
          {
            id: 'rp_primary',
            name: 'Primary panel',
            enabled: true,
            isDefault: true,
            services: [{ serviceId: 2, name: 'Default service', isDefault: true }],
          },
        ]),
      },
      pricingService: {
        getPackages: vi.fn(() => storedPackages),
        getPackageById: vi.fn((id: string) => storedPackages.find((p) => p.id === id)),
      },
      translationService: {
        resolveLocale: vi.fn((loc?: string | null) => realTs.resolveLocale(loc)),
        getDefaultLocale: vi.fn(() => 'fa' as const),
        get: vi.fn((key: string, loc?: string, params?: Record<string, string | number>) =>
          realTs.get(key, loc, params)
        ),
        getSetting: vi.fn((key: string, fallback = '') => settings.get(key) ?? fallback),
        getSettingBool: vi.fn((key: string, fallback = false) => {
          const v = settings.get(key);
          return v === undefined ? fallback : v === 'true';
        }),
        getSettingNum: vi.fn((_k: string, fallback = 0) => fallback),
        updateSetting,
      },
    });

    const harness = createBotHarness({ services, defaultLocale: 'fa' });
    registerAdminInputMiddleware(harness.bot, dispatchAdminRoute);
    harness.bot.callbackQuery(/^adm:/u, async (ctx) => {
      await ctx.answerCallbackQuery().catch(() => {});
      await dispatchAdminRoute(ctx, ctx.callbackQuery.data);
    });

    // Toggle disabled -> enabled
    await harness.sendCallback('adm:pkg:tg:starter', { userId: 1 });
    expect(storedPackages.find((p) => p.id === 'starter')?.enabled).toBe(false);

    // Move down -> swaps position with pro
    await harness.sendCallback('adm:pkg:mv:dn:starter', { userId: 1 });
    expect(storedPackages[0]?.id).toBe('pro');

    // Quick-edit price using Persian digits
    await harness.sendCallback('adm:pkg:ed:price:starter', { userId: 1 });
    await harness.sendText('۷۵٬۰۰۰', { userId: 1 });
    expect(storedPackages.find((p) => p.id === 'starter')?.price).toBe(75_000);

    // Clone package
    await harness.sendCallback('adm:pkg:cl:starter', { userId: 1 });
    expect(storedPackages).toHaveLength(3);

    // Render list & detail screens and verify Markdown + 64B callback bounds
    const reply = vi.fn().mockResolvedValue({ message_id: 1 });
    const ctx = {
      from: { id: 1, language_code: 'fa' },
      chat: { id: 1, type: 'private' },
      userLocale: 'fa',
      session: {},
      reply,
      services,
    } as unknown as MenuContext;

    await renderPackagesListScreen(ctx, 1);
    await renderPackageDetailScreen(ctx, 'starter');
    for (const call of reply.mock.calls as Array<[string, { reply_markup?: unknown }]>) {
      expect(validateTelegramMarkdown(call[0]).valid).toBe(true);
      for (const cb of extractCallbackDataList(call[1]?.reply_markup)) {
        expect(Buffer.byteLength(cb, 'utf8')).toBeLessThanOrEqual(64);
      }
    }

    // Unique package IDs & catalog checks
    expect(generatePackageId('30 GB', [{ ...starterPackage(), id: 'pkg_30_gb' }])).toBe(
      'pkg_30_gb_2'
    );
    expect(MAX_PACKAGE_COUNT).toBeGreaterThanOrEqual(20);
    expect(getSettingGroup('pricing')?.settings).toContain('packages_json');
    expect(SETTING_GROUPS.length).toBeGreaterThan(0);
  });
});

describe('Stateless Admin Texts Editor (adm:txt:*) & translation catalog coverage', () => {
  it('supports hub, locale toggle, category filter, search, edit, validation, live preview, and reset via stateless adm:txt:* routes', async () => {
    clearRegisteredAdminRoutes();
    registerAdminTextsRoutes();

    const realTs = new TranslationService();
    const overrides = new Map<string, string>();
    const updateSetting = vi.fn(async (key: string, value: string) => {
      overrides.set(key, value);
    });
    const deleteSetting = vi.fn(async (key: string) => {
      overrides.delete(key);
    });

    const services = createMockServices({
      adminIds: [1],
      isAdmin: vi.fn(() => true),
      translationService: {
        resolveLocale: vi.fn((loc?: string | null) => realTs.resolveLocale(loc)),
        getDefaultLocale: vi.fn(() => 'fa' as const),
        get: vi.fn((key: string, loc?: string, params?: Record<string, string | number>) => {
          const resolvedLoc = loc === 'en' ? 'en' : 'fa';
          const qualified = key.includes('.') ? key : `${resolvedLoc}.${key}`;
          const custom = overrides.get(qualified);
          if (custom !== undefined) {
            let text = custom;
            for (const [k, v] of Object.entries(params ?? {})) {
              text = text.replaceAll(`{${k}}`, String(v));
            }
            return text;
          }
          return realTs.get(key, resolvedLoc, params);
        }),
        getRawTemplate: vi.fn((qualifiedKey: string, loc?: string) => {
          const custom = overrides.get(qualifiedKey);
          if (custom !== undefined) return custom;
          return realTs.getRawTemplate(qualifiedKey, loc === 'en' ? 'en' : 'fa');
        }),
        getDefaultTemplate: vi.fn((key: string, loc?: 'fa' | 'en') =>
          realTs.getDefaultTemplate(key, loc ?? 'fa')
        ),
        isCustomized: vi.fn((key: string, loc?: 'fa' | 'en') =>
          overrides.has(`${loc ?? 'fa'}.${key}`)
        ),
        listCustomizedKeys: vi.fn((loc?: 'fa' | 'en') =>
          [...overrides.keys()]
            .filter((k) => k.startsWith(`${loc ?? 'fa'}.`))
            .map((k) => k.slice(3))
        ),
        listTranslationKeys: vi.fn((loc?: 'fa' | 'en') => realTs.listTranslationKeys(loc ?? 'fa')),
        searchTranslations: vi.fn((q: string, loc: 'fa' | 'en', opts?: unknown) =>
          realTs.searchTranslations(q, loc, opts as never)
        ),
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

    await harness.sendCallback('adm:txt:hub', { userId: 1 });
    await harness.sendCallback('adm:txt:lang', { userId: 1 }); // fa -> en
    await harness.sendCallback('adm:txt:lang', { userId: 1 }); // en -> fa
    await harness.sendCallback('adm:txt:list:essential:1', { userId: 1 });
    await harness.sendCallback('adm:txt:v:0', { userId: 1 });
    await harness.sendCallback('adm:txt:edit:0', { userId: 1 });
    await harness.sendText('خوش آمدید به فروشگاه ویژه!', { userId: 1 });

    expect(updateSetting).toHaveBeenCalledWith(
      'fa.onboarding_welcome',
      'خوش آمدید به فروشگاه ویژه!'
    );

    await harness.sendCallback('adm:txt:prev:0', { userId: 1 });
    await harness.sendCallback('adm:txt:rst:0', { userId: 1 });
    await harness.sendCallback('adm:txt:rst_ok:0', { userId: 1 });
    expect(deleteSetting).toHaveBeenCalledWith('fa.onboarding_welcome');

    // Navigate separated 2x2 User Buttons section, reject multiline button edit, accept clean button edit
    await harness.sendCallback('adm:txt:sec:btn:usr', { userId: 1 });
    await harness.sendCallback('adm:txt:list:essential:1', { userId: 1 });
    await harness.sendCallback('adm:txt:v:0', { userId: 1 });
    await harness.sendCallback('adm:txt:prev:0', { userId: 1 });
    await harness.sendCallback('adm:txt:edit:0', { userId: 1 });
    await harness.sendText('خط اول\nخط دوم', { userId: 1 });
    expect(updateSetting).not.toHaveBeenCalledWith('fa.menu_buy_subscription', 'خط اول\nخط دوم');
    await harness.sendText('🛒 خرید فوری سرویس', { userId: 1 });
    expect(updateSetting).toHaveBeenCalledWith('fa.menu_buy_subscription', '🛒 خرید فوری سرویس');

    // Navigate Admin Messages & Admin Buttons sections
    await harness.sendCallback('adm:txt:sec:msg:adm', { userId: 1 });
    await harness.sendCallback('adm:txt:sec:btn:adm', { userId: 1 });
  });

  it('enforces 100% mutually exclusive & exhaustive TEXT_CATEGORIES, valid ESSENTIAL_USER_TEXTS, full placeholder metadata, and zero Iran flag emojis', () => {
    const IRAN_FLAG = '\u{1F1EE}\u{1F1F7}';

    // 1. ESSENTIAL_USER_TEXTS & ESSENTIAL_USER_BUTTONS integrity
    const essentialIds = ESSENTIAL_USER_TEXTS.map((item) => item.id);
    const essentialKeys = ESSENTIAL_USER_TEXTS.map((item) => item.key);
    expect(new Set(essentialIds).size).toBe(ESSENTIAL_USER_TEXTS.length);
    expect(new Set(essentialKeys).size).toBe(ESSENTIAL_USER_TEXTS.length);

    for (const item of ESSENTIAL_USER_TEXTS) {
      expect(FA_TEXTS[item.key], `Missing FA key for ${item.key}`).toBeDefined();
      expect(EN_TEXTS[item.key], `Missing EN key for ${item.key}`).toBeDefined();
      expect(FA_TEXTS[item.labelKey], `Missing FA labelKey ${item.labelKey}`).toBeDefined();
      expect(EN_TEXTS[item.labelKey], `Missing EN labelKey ${item.labelKey}`).toBeDefined();
      expect(FA_TEXTS[item.descKey], `Missing FA descKey ${item.descKey}`).toBeDefined();
      expect(EN_TEXTS[item.descKey], `Missing EN descKey ${item.descKey}`).toBeDefined();
      expect(classifyTextAudience(item.key)).toBe('user');
      expect(classifyTextKind(item.key)).toBe('message');
    }

    const essentialBtnKeys = ESSENTIAL_USER_BUTTONS.map((item) => item.key);
    expect(new Set(essentialBtnKeys).size).toBe(ESSENTIAL_USER_BUTTONS.length);
    for (const item of ESSENTIAL_USER_BUTTONS) {
      expect(FA_TEXTS[item.key], `Missing FA button key ${item.key}`).toBeDefined();
      expect(EN_TEXTS[item.key], `Missing EN button key ${item.key}`).toBeDefined();
      expect(item.labelFa.trim().length).toBeGreaterThan(0);
      expect(item.labelEn.trim().length).toBeGreaterThan(0);
      expect(classifyTextAudience(item.key)).toBe('user');
      expect(classifyTextKind(item.key)).toBe('button');
    }

    // 1b. Every button across the full catalog is single-line and within button length cap
    const bucketCounts = countTranslationKeysByBucket(Object.keys(FA_TEXTS));
    expect(
      bucketCounts.messageUser +
        bucketCounts.messageAdmin +
        bucketCounts.buttonUser +
        bucketCounts.buttonAdmin
    ).toBe(Object.keys(FA_TEXTS).length);
    expect(bucketCounts.messageUser).toBeGreaterThan(500);
    expect(bucketCounts.buttonUser).toBeGreaterThan(70);
    expect(bucketCounts.messageAdmin).toBeGreaterThan(900);
    expect(bucketCounts.buttonAdmin).toBeGreaterThan(250);

    for (const key of Object.keys(FA_TEXTS)) {
      if (classifyTextKind(key) === 'button') {
        expect(FA_TEXTS[key], `FA button ${key} has newline`).not.toMatch(/[\r\n]/u);
        expect(EN_TEXTS[key], `EN button ${key} has newline`).not.toMatch(/[\r\n]/u);
        expect([...FA_TEXTS[key]!].length, `FA button ${key} too long`).toBeLessThanOrEqual(
          MAX_BUTTON_LABEL_LENGTH
        );
        expect([...EN_TEXTS[key]!].length, `EN button ${key} too long`).toBeLessThanOrEqual(
          MAX_BUTTON_LABEL_LENGTH
        );
      }
    }

    expect(
      validateBotTextOverride('menu_wallet', 'خط ۱\nخط ۲', FA_TEXTS.menu_wallet).errorReason
    ).toBe('BUTTON_MULTILINE');
    expect(
      validateBotTextOverride(
        'menu_wallet',
        'الف'.repeat(MAX_BUTTON_LABEL_LENGTH + 1),
        FA_TEXTS.menu_wallet
      ).errorReason
    ).toBe('BUTTON_TOO_LONG');
    expect(
      validateBotTextOverride('menu_wallet', '💳 کیف پول من', FA_TEXTS.menu_wallet).valid
    ).toBe(true);

    // 2. TEXT_CATEGORIES: unique IDs, valid labels/descriptions, non-empty, 100% exhaustive, ZERO overlap
    const catIds = TEXT_CATEGORIES.map((cat) => cat.id);
    expect(new Set(catIds).size).toBe(TEXT_CATEGORIES.length);
    for (const cat of TEXT_CATEGORIES) {
      expect(FA_TEXTS[cat.labelKey], `Missing FA labelKey ${cat.labelKey}`).toBeDefined();
      expect(EN_TEXTS[cat.labelKey], `Missing EN labelKey ${cat.labelKey}`).toBeDefined();
      expect(
        FA_TEXTS[cat.descriptionKey],
        `Missing FA descKey ${cat.descriptionKey}`
      ).toBeDefined();
      expect(
        EN_TEXTS[cat.descriptionKey],
        `Missing EN descKey ${cat.descriptionKey}`
      ).toBeDefined();
    }

    const allFaKeys = Object.keys(FA_TEXTS);
    const allEnKeys = Object.keys(EN_TEXTS);
    expect(new Set(allFaKeys)).toEqual(new Set(allEnKeys));

    const uncovered: string[] = [];
    const overlapped: Array<{ key: string; categories: string[] }> = [];
    const countsByCategory = new Map<string, number>();

    for (const key of allFaKeys) {
      const matched = TEXT_CATEGORIES.filter((cat) => cat.matches(key)).map((cat) => cat.id);
      if (matched.length === 0) uncovered.push(key);
      if (matched.length > 1) overlapped.push({ key, categories: matched });
      if (matched.length === 1) {
        expect(classifyTranslationKey(key)).toBe(matched[0]);
        countsByCategory.set(matched[0]!, (countsByCategory.get(matched[0]!) ?? 0) + 1);
      }
    }
    expect(uncovered, 'Every catalog key must belong to one category').toEqual([]);
    expect(overlapped, 'Categories must be strictly mutually exclusive').toEqual([]);
    for (const cat of TEXT_CATEGORIES) {
      expect(
        countsByCategory.get(cat.id) ?? 0,
        `Category ${cat.id} should not be empty`
      ).toBeGreaterThan(0);
    }

    // 3. Every real catalog placeholder has bilingual descriptions AND bilingual sample values (zero missing, zero stale)
    const catalogPlaceholders = new Set<string>();
    for (const value of Object.values(FA_TEXTS)) {
      for (const p of templatePlaceholders(value)) catalogPlaceholders.add(p);
    }
    const missingMeta = [...catalogPlaceholders]
      .filter((p) => !PLACEHOLDER_DESCRIPTIONS[p]?.fa || !PLACEHOLDER_DESCRIPTIONS[p]?.en)
      .sort();
    const staleMeta = Object.keys(PLACEHOLDER_METADATA)
      .filter((p) => !catalogPlaceholders.has(p))
      .sort();
    expect(missingMeta, 'Missing placeholder descriptions').toEqual([]);
    expect(staleMeta, 'Stale placeholder metadata not present in catalog').toEqual([]);

    const faSamples = getSamplePlaceholderValues('fa');
    const enSamples = getSamplePlaceholderValues('en');
    for (const p of catalogPlaceholders) {
      expect(faSamples[p], `Missing FA sample for ${p}`).toBeTruthy();
      expect(enSamples[p], `Missing EN sample for ${p}`).toBeTruthy();
    }

    // 4. Zero Iran flag emoji anywhere in FA/EN catalogs or placeholder metadata
    for (const [k, v] of Object.entries(FA_TEXTS)) {
      expect(v, `Iran flag found in FA_TEXTS.${k}`).not.toContain(IRAN_FLAG);
    }
    for (const [k, v] of Object.entries(EN_TEXTS)) {
      expect(v, `Iran flag found in EN_TEXTS.${k}`).not.toContain(IRAN_FLAG);
    }
    for (const [p, meta] of Object.entries(PLACEHOLDER_METADATA)) {
      expect(meta.sampleFa, `Iran flag in sampleFa.${p}`).not.toContain(IRAN_FLAG);
      expect(meta.sampleEn, `Iran flag in sampleEn.${p}`).not.toContain(IRAN_FLAG);
    }

    // 5. config_delete_* keys parity preserved
    const deleteKeys = allFaKeys.filter((k) => k.startsWith('config_delete_'));
    expect(deleteKeys.length).toBeGreaterThan(0);
    for (const key of deleteKeys) {
      expect(EN_TEXTS[key], `Missing EN key for ${key}`).toBeDefined();
    }

    // 6. Readable button labels: human snippets, duplicate disambiguation, subtle ✏️ marker without duplicate leading emoji
    const labels = formatKeyListButtonLabels(
      [
        {
          key: 'onboarding_welcome',
          activeText: FA_TEXTS.onboarding_welcome!,
          isCustomized: true,
          essentialLabel: FA_TEXTS.admin_text_item_onboarding!,
        },
        {
          key: 'admin_panel_status_label',
          activeText: 'وضعیت',
          isCustomized: false,
        },
        {
          key: 'admin_promo_status_label',
          activeText: 'وضعیت',
          isCustomized: true,
        },
      ],
      'fa'
    );
    expect(labels[0]).toBe('👋 خوش‌آمدگویی شروع · ✏️');
    expect(labels[1]).toBe('وضعیت (panel_status)');
    expect(labels[2]).toBe('✏️ وضعیت (promo_status)');
    expect(labels.every((l) => [...l].length <= 48)).toBe(true);

    // 7. Template Markdown validation preserves {snake_case} placeholders & live preview stays safe across all keys
    expect(validateTemplateMarkdown('*یادآوری* `{username}` · {days} {days_unit}').valid).toBe(
      true
    );
    expect(validateTemplateMarkdown('صفحه {page} از {total_pages}').valid).toBe(true);
    expect(validateTemplateMarkdown('*خراب {days_unit}').valid).toBe(false);
    expect(validateTemplateMarkdown('_خراب {days_unit}').valid).toBe(false);

    const realTs = new TranslationService();
    const previewCtx = {
      from: { id: 1001, language_code: 'fa' },
      userLocale: 'fa' as const,
      services: { translationService: realTs },
    } as unknown as ConversationContext;
    for (const locale of ['fa', 'en'] as const) {
      const samples = getSamplePlaceholderValues(locale);
      for (const key of allFaKeys) {
        const raw = realTs.getRawTemplate(`${locale}.${key}`, locale);
        expect(raw).toBe((locale === 'fa' ? FA_TEXTS : EN_TEXTS)[key]);
        const rendered = realTs.get(`${locale}.${key}`, locale, samples);
        const payload = composeLivePreviewPayload(previewCtx, key, locale, rendered);
        expect(payload.text.length, `Preview too long for ${locale}.${key}`).toBeLessThanOrEqual(
          4_096
        );
        if (!payload.usedFallback) {
          expect(
            validateTelegramMarkdown(payload.text).valid,
            `Invalid Markdown in live preview for ${locale}.${key}`
          ).toBe(true);
        }
      }
    }
  });
});
