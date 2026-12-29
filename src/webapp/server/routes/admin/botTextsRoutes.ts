import type { FastifyInstance } from 'fastify';
import {
  DEFAULT_SETTINGS,
  templatePlaceholders,
  type SupportedLocale,
  type TranslationService,
} from '../../../../domain/services/TranslationService.js';
import {
  classifyTextAudience,
  classifyTextKind,
  classifyTranslationKey,
  countTranslationKeysByBucket,
  ESSENTIAL_USER_BUTTONS,
  ESSENTIAL_USER_TEXTS,
  filterTranslationKeys,
  getCategoriesForAudience,
  getEssentialButtonItem,
  getEssentialTextItem,
  getTextCategory,
  matchesTranslationKeyFilter,
  MAX_BUTTON_LABEL_LENGTH,
  PLACEHOLDER_METADATA,
  validateBotTextOverride,
  type TextAudience,
  type TextCategoryId,
  type TextItemKind,
} from '../../../../domain/services/TranslationTextCatalog.js';
import { clampPositiveInt, type AdminRoutesServices } from './shared.js';

export interface BotTextItemDto {
  key: string;
  kind: TextItemKind;
  audience: TextAudience;
  categoryId: TextCategoryId | null;
  isEssential: boolean;
  labelFa: string | null;
  labelEn: string | null;
  descFa: string | null;
  descEn: string | null;
  currentValue: string;
  defaultValue: string;
  otherLocaleValue: string;
  otherLocaleDefaultValue: string;
  otherLocaleCustomized: boolean;
  isCustomized: boolean;
  maxLength: number;
  placeholders: Array<{
    name: string;
    descFa: string;
    descEn: string;
    sampleFa: string;
    sampleEn: string;
  }>;
}

function extraSearchTerms(key: string): string[] | undefined {
  const essText = getEssentialTextItem(key);
  if (essText) {
    return [
      DEFAULT_SETTINGS[`fa.${essText.labelKey}`] ?? '',
      DEFAULT_SETTINGS[`fa.${essText.descKey}`] ?? '',
      DEFAULT_SETTINGS[`en.${essText.labelKey}`] ?? '',
      DEFAULT_SETTINGS[`en.${essText.descKey}`] ?? '',
    ];
  }
  const essBtn = getEssentialButtonItem(key);
  if (essBtn) {
    return [essBtn.labelFa, essBtn.labelEn, essBtn.descFa, essBtn.descEn];
  }
  return undefined;
}

function buildBotTextItemDto(
  ts: TranslationService,
  key: string,
  locale: SupportedLocale,
  customizedSet: ReadonlySet<string>,
  otherCustomizedSet: ReadonlySet<string>
): BotTextItemDto {
  const otherLocale: SupportedLocale = locale === 'fa' ? 'en' : 'fa';
  const kind = classifyTextKind(key);
  const audience = classifyTextAudience(key);
  const categoryId = classifyTranslationKey(key) ?? null;
  const essText = getEssentialTextItem(key);
  const essBtn = getEssentialButtonItem(key);

  const defaultValue = DEFAULT_SETTINGS[`${locale}.${key}`] ?? '';
  const otherLocaleDefaultValue = DEFAULT_SETTINGS[`${otherLocale}.${key}`] ?? '';
  const currentValue = ts.getRawTemplate(key, locale);
  const otherLocaleValue = ts.getRawTemplate(key, otherLocale);
  const placeholders = templatePlaceholders(defaultValue).map((name) => {
    const meta = PLACEHOLDER_METADATA[name];
    return {
      name,
      descFa: meta?.fa ?? name,
      descEn: meta?.en ?? name,
      sampleFa: meta?.sampleFa ?? name,
      sampleEn: meta?.sampleEn ?? name,
    };
  });

  return {
    key,
    kind,
    audience,
    categoryId,
    isEssential: Boolean(essText || essBtn),
    labelFa: essText
      ? (DEFAULT_SETTINGS[`fa.${essText.labelKey}`] ?? null)
      : (essBtn?.labelFa ?? null),
    labelEn: essText
      ? (DEFAULT_SETTINGS[`en.${essText.labelKey}`] ?? null)
      : (essBtn?.labelEn ?? null),
    descFa: essText
      ? (DEFAULT_SETTINGS[`fa.${essText.descKey}`] ?? null)
      : (essBtn?.descFa ?? null),
    descEn: essText
      ? (DEFAULT_SETTINGS[`en.${essText.descKey}`] ?? null)
      : (essBtn?.descEn ?? null),
    currentValue,
    defaultValue,
    otherLocaleValue,
    otherLocaleDefaultValue,
    otherLocaleCustomized: otherCustomizedSet.has(key),
    isCustomized: customizedSet.has(key),
    maxLength: kind === 'button' ? MAX_BUTTON_LABEL_LENGTH : 4_096,
    placeholders,
  };
}

export function registerAdminBotTextsRoutes(
  adminScope: FastifyInstance,
  services: AdminRoutesServices
): void {
  adminScope.get<{
    Querystring: {
      locale?: string;
      kind?: string;
      audience?: string;
      category?: string;
      filter?: string;
      search?: string;
      page?: string;
      limit?: string;
    };
  }>('/api/admin/bot-texts', async (request, reply) => {
    const ts = services.translationService;
    if (!ts) {
      return reply.code(503).send({ error: 'Translation service unavailable' });
    }

    const locale: SupportedLocale = request.query.locale === 'en' ? 'en' : 'fa';
    const otherLocale: SupportedLocale = locale === 'fa' ? 'en' : 'fa';
    const kind: TextItemKind | undefined =
      request.query.kind === 'button'
        ? 'button'
        : request.query.kind === 'message'
          ? 'message'
          : undefined;
    const audience: TextAudience | undefined =
      request.query.audience === 'admin'
        ? 'admin'
        : request.query.audience === 'user'
          ? 'user'
          : undefined;
    const rawCategory = request.query.category?.trim();
    const validCat = rawCategory ? getTextCategory(rawCategory) : undefined;
    const categoryId = validCat?.id;
    const filterMode =
      request.query.filter === 'essential'
        ? 'essential'
        : request.query.filter === 'customized'
          ? 'customized'
          : 'all';
    const search = request.query.search?.trim() ?? '';
    const page = clampPositiveInt(request.query.page, 1, 500);
    const limit = clampPositiveInt(request.query.limit, 30, 100);

    const allKeys = ts.getTranslationKeys();
    const customizedSet = new Set(ts.getCustomizedKeys(locale));
    const otherCustomizedSet = new Set(ts.getCustomizedKeys(otherLocale));
    const counts = countTranslationKeysByBucket(allKeys, customizedSet);

    const keyFilter = {
      kind,
      audience,
      categoryId,
      onlyEssential: filterMode === 'essential',
      onlyCustomized: filterMode === 'customized',
      customizedSet,
    };

    let matchedKeys: string[];
    if (search) {
      matchedKeys = ts.searchTranslations(search, locale, {
        filter: (k) => matchesTranslationKeyFilter(k, keyFilter),
        extraText: extraSearchTerms,
      });
    } else {
      matchedKeys = filterTranslationKeys(allKeys, keyFilter);
      if (filterMode === 'all') {
        const essentialRank = new Map<string, number>();
        ESSENTIAL_USER_TEXTS.forEach((item, idx) => essentialRank.set(item.key, idx));
        ESSENTIAL_USER_BUTTONS.forEach((item, idx) => essentialRank.set(item.key, idx));
        matchedKeys.sort((a, b) => {
          const aEss = essentialRank.has(a);
          const bEss = essentialRank.has(b);
          if (aEss !== bEss) return aEss ? -1 : 1;
          if (aEss && bEss) return (essentialRank.get(a) ?? 0) - (essentialRank.get(b) ?? 0);
          const aCust = customizedSet.has(a);
          const bCust = customizedSet.has(b);
          if (aCust !== bCust) return aCust ? -1 : 1;
          return a.localeCompare(b);
        });
      }
    }

    const total = matchedKeys.length;
    const totalPages = Math.max(1, Math.ceil(total / limit));
    const clampedPage = Math.min(page, totalPages);
    const start = (clampedPage - 1) * limit;
    const pageKeys = matchedKeys.slice(start, start + limit);

    const scopeCategories = (audience ? getCategoriesForAudience(audience) : []).map((cat) => {
      const catKeys = filterTranslationKeys(allKeys, {
        kind,
        audience,
        categoryId: cat.id,
      });
      return {
        id: cat.id,
        count: catKeys.length,
        customizedCount: catKeys.filter((k) => customizedSet.has(k)).length,
      };
    });

    const items = pageKeys.map((key) =>
      buildBotTextItemDto(ts, key, locale, customizedSet, otherCustomizedSet)
    );

    return reply.code(200).send({
      locale,
      kind: kind ?? 'all',
      audience: audience ?? 'all',
      counts,
      categories: scopeCategories,
      items,
      pagination: {
        page: clampedPage,
        limit,
        total,
        totalPages,
      },
    });
  });

  adminScope.get<{
    Params: { key: string };
    Querystring: { locale?: string };
  }>('/api/admin/bot-texts/:key', async (request, reply) => {
    const ts = services.translationService;
    if (!ts) {
      return reply.code(503).send({ error: 'Translation service unavailable' });
    }

    const key = request.params.key?.trim();
    if (!key || !ts.hasTranslationKey(key)) {
      return reply
        .code(404)
        .send({ error: 'Translation key not found', code: 'BOT_TEXT_KEY_NOT_FOUND' });
    }

    const locale: SupportedLocale = request.query.locale === 'en' ? 'en' : 'fa';
    const otherLocale: SupportedLocale = locale === 'fa' ? 'en' : 'fa';
    const customizedSet = new Set(ts.getCustomizedKeys(locale));
    const otherCustomizedSet = new Set(ts.getCustomizedKeys(otherLocale));
    const item = buildBotTextItemDto(ts, key, locale, customizedSet, otherCustomizedSet);
    return reply.code(200).send({ ok: true, item });
  });

  adminScope.put<{
    Params: { key: string };
    Body: { locale?: string; value?: string };
  }>('/api/admin/bot-texts/:key', async (request, reply) => {
    const ts = services.translationService;
    if (!ts) {
      return reply.code(503).send({ error: 'Translation service unavailable' });
    }

    const key = request.params.key?.trim();
    if (!key || !ts.hasTranslationKey(key)) {
      return reply
        .code(404)
        .send({ error: 'Translation key not found', code: 'BOT_TEXT_KEY_NOT_FOUND' });
    }

    const locale: SupportedLocale = request.body?.locale === 'en' ? 'en' : 'fa';
    const rawValue = typeof request.body?.value === 'string' ? request.body.value : '';
    const trimmedValue = rawValue.trim();
    const qualifiedKey = `${locale}.${key}`;
    const defaultValue = DEFAULT_SETTINGS[qualifiedKey] ?? '';

    const validation = validateBotTextOverride(key, trimmedValue, defaultValue);
    if (!validation.valid) {
      return reply.code(400).send({
        error: validation.errorReason ?? 'TRANSLATION_TEMPLATE_INVALID',
        code: validation.errorReason ?? 'TRANSLATION_TEMPLATE_INVALID',
        missingPlaceholders: validation.missingPlaceholders,
        extraPlaceholders: validation.extraPlaceholders,
        markdownError: validation.markdownError,
        maxLength: classifyTextKind(key) === 'button' ? MAX_BUTTON_LABEL_LENGTH : 4_096,
      });
    }

    const revertedToDefault = trimmedValue === defaultValue;
    if (revertedToDefault) {
      await ts.deleteSetting(qualifiedKey);
    } else {
      await ts.updateSetting(qualifiedKey, trimmedValue);
    }

    await services.userService.recordAdminAction({
      actorTelegramId: request.userSession!.telegramId,
      action: revertedToDefault ? 'admin_reset_bot_text' : 'admin_update_bot_text',
      entityType: 'bot_text',
      entityId: qualifiedKey,
      metadata: {
        locale,
        key,
        kind: classifyTextKind(key),
        audience: classifyTextAudience(key),
        revertedToDefault,
      },
    });

    const otherLocale: SupportedLocale = locale === 'fa' ? 'en' : 'fa';
    const customizedSet = new Set(ts.getCustomizedKeys(locale));
    const otherCustomizedSet = new Set(ts.getCustomizedKeys(otherLocale));
    const item = buildBotTextItemDto(ts, key, locale, customizedSet, otherCustomizedSet);
    return reply.code(200).send({ ok: true, item });
  });

  adminScope.delete<{
    Params: { key: string };
    Querystring: { locale?: string };
  }>('/api/admin/bot-texts/:key', async (request, reply) => {
    const ts = services.translationService;
    if (!ts) {
      return reply.code(503).send({ error: 'Translation service unavailable' });
    }

    const key = request.params.key?.trim();
    if (!key || !ts.hasTranslationKey(key)) {
      return reply
        .code(404)
        .send({ error: 'Translation key not found', code: 'BOT_TEXT_KEY_NOT_FOUND' });
    }

    const locale: SupportedLocale = request.query.locale === 'en' ? 'en' : 'fa';
    const qualifiedKey = `${locale}.${key}`;
    await ts.deleteSetting(qualifiedKey);

    await services.userService.recordAdminAction({
      actorTelegramId: request.userSession!.telegramId,
      action: 'admin_reset_bot_text',
      entityType: 'bot_text',
      entityId: qualifiedKey,
      metadata: {
        locale,
        key,
        kind: classifyTextKind(key),
        audience: classifyTextAudience(key),
      },
    });

    const otherLocale: SupportedLocale = locale === 'fa' ? 'en' : 'fa';
    const customizedSet = new Set(ts.getCustomizedKeys(locale));
    const otherCustomizedSet = new Set(ts.getCustomizedKeys(otherLocale));
    const item = buildBotTextItemDto(ts, key, locale, customizedSet, otherCustomizedSet);
    return reply.code(200).send({ ok: true, item });
  });
}
