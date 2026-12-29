import { InlineKeyboard } from 'grammy';
import {
  DEFAULT_SETTINGS,
  templatePlaceholders,
  type SupportedLocale,
} from '../../domain/services/TranslationService.js';
import { localizedNumber, resolveContextLocale, stripLeadingEmoji, t } from '../locale.js';
import {
  escapeTelegramMarkdown,
  isEntityParseError,
  sanitizeTelegramInlineCode,
} from '../rendering.js';
import {
  buildAdminPromptScreen,
  buildAdminScreen,
  buildBreadcrumb,
  renderScreen,
  type AdminScreenNotice,
} from '../ui.js';
import type { AdminTextsNavState, MenuContext } from '../types.js';
import {
  alternateLocale,
  classifyTextAudience,
  classifyTextKind,
  countTranslationKeysByBucket,
  filterTranslationKeys,
  getCategoriesForAudience,
  getEssentialButtonItem,
  getEssentialTextItem,
  getSamplePlaceholderValues,
  getTextCategory,
  localeDisplayLabel,
  matchesTranslationKeyFilter,
  MAX_BUTTON_LABEL_LENGTH,
  TEXT_CATEGORIES,
  validateBotTextOverride,
  type TextAudience,
  type TextCategoryId,
  type TextItemKind,
} from './texts/catalog.js';
import {
  formatKeyListButtonLabels,
  formatPlaceholderLines,
  KEYS_PER_PAGE,
  type KeyListEntry,
} from './texts/presentation.js';
import { composeLivePreviewPayload, formatValidationError } from './texts/actions.js';
import {
  appendAdminFooterNav,
  appendAdminPagination,
  buildAdminConfirmKeyboard,
  markAdminContext,
} from './adminNav.js';
import { registerAdminRoute } from './adminRouter.js';
import { registerAdminInputHandler, startAdminInput } from './adminInput.js';

function getTextsState(ctx: MenuContext): AdminTextsNavState {
  if (ctx.session?.adminTextsView) {
    return ctx.session.adminTextsView;
  }
  const initial: AdminTextsNavState = {
    locale: resolveContextLocale(ctx),
    mode: 'hub',
    page: 1,
  };
  if (ctx.session) ctx.session.adminTextsView = initial;
  return initial;
}

function setTextsState(ctx: MenuContext, next: AdminTextsNavState): AdminTextsNavState {
  if (ctx.session) ctx.session.adminTextsView = next;
  return next;
}

function sectionCode(kind: TextItemKind, audience: TextAudience): string {
  const k = kind === 'button' ? 'btn' : 'msg';
  const a = audience === 'admin' ? 'adm' : 'usr';
  return `adm:txt:sec:${k}:${a}`;
}

function sectionLabel(ctx: MenuContext, kind?: TextItemKind, audience?: TextAudience): string {
  if (!kind || !audience) return t(ctx, 'admin_text_mode_title');
  const kLabel = stripLeadingEmoji(
    t(ctx, kind === 'button' ? 'admin_text_kind_button_label' : 'admin_text_kind_message_label')
  );
  const aLabel = stripLeadingEmoji(
    t(
      ctx,
      audience === 'admin' ? 'admin_text_audience_admin_label' : 'admin_text_audience_user_label'
    )
  );
  return `${kLabel} · ${aLabel}`;
}

function keyMetaLabel(ctx: MenuContext, key: string): string | undefined {
  const essText = getEssentialTextItem(key);
  if (essText) return t(ctx, essText.labelKey);
  const essBtn = getEssentialButtonItem(key);
  if (essBtn) {
    return resolveContextLocale(ctx) === 'en' ? essBtn.labelEn : essBtn.labelFa;
  }
  return undefined;
}

function keyMetaDescription(ctx: MenuContext, key: string): string | undefined {
  const essText = getEssentialTextItem(key);
  if (essText) return t(ctx, essText.descKey);
  const essBtn = getEssentialButtonItem(key);
  if (essBtn) {
    return resolveContextLocale(ctx) === 'en' ? essBtn.descEn : essBtn.descFa;
  }
  return undefined;
}

function extraSearchTermsForKey(key: string): string[] | undefined {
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

function readRawTemplate(
  ts: NonNullable<MenuContext['services']>['translationService'],
  key: string,
  locale: SupportedLocale
): string {
  if (typeof ts.getRawTemplate === 'function') {
    return ts.getRawTemplate(key, locale);
  }
  return ts.get(`${locale}.${key}`, locale);
}

function readCustomizedKeys(
  ts: NonNullable<MenuContext['services']>['translationService'],
  locale: SupportedLocale
): string[] {
  if (typeof ts.getCustomizedKeys === 'function') {
    return ts.getCustomizedKeys(locale);
  }
  return [];
}

function readTranslationKeys(
  ts: NonNullable<MenuContext['services']>['translationService']
): string[] {
  if (typeof ts.getTranslationKeys === 'function') {
    const keys = ts.getTranslationKeys();
    if (keys.length > 0) return keys;
  }
  return Object.keys(DEFAULT_SETTINGS)
    .filter((k) => k.startsWith('fa.'))
    .map((k) => k.slice(3))
    .sort();
}

function resolveListKeys(ctx: MenuContext, state: AdminTextsNavState): string[] {
  const ts = ctx.services?.translationService;
  if (!ts) return [];
  const allKeys = readTranslationKeys(ts);
  const customizedSet = new Set(readCustomizedKeys(ts, state.locale));

  if (state.mode === 'essential') {
    const kind = state.kind ?? 'message';
    return filterTranslationKeys(allKeys, {
      kind,
      audience: state.audience ?? 'user',
      onlyEssential: true,
    }).filter((k) =>
      Object.prototype.hasOwnProperty.call(DEFAULT_SETTINGS, `${state.locale}.${k}`)
    );
  }

  if (state.mode === 'customized') {
    return filterTranslationKeys(readCustomizedKeys(ts, state.locale), {
      kind: state.kind,
      audience: state.audience,
      onlyCustomized: true,
      customizedSet,
    });
  }

  if (state.mode === 'all') {
    return filterTranslationKeys(allKeys, {
      kind: state.kind,
      audience: state.audience,
    });
  }

  if (state.mode === 'category' && state.categoryId) {
    const cat = getTextCategory(state.categoryId);
    if (!cat) return [];
    const matcher = (key: string) =>
      matchesTranslationKeyFilter(key, {
        kind: state.kind,
        audience: state.audience,
        categoryId: cat.id,
      });
    if (state.query?.trim()) {
      return ts.searchTranslations(state.query.trim(), state.locale, {
        filter: matcher,
        extraText: extraSearchTermsForKey,
      });
    }
    return allKeys.filter(matcher);
  }

  if (state.mode === 'search' && state.query?.trim()) {
    const matcher =
      state.kind || state.audience
        ? (key: string) =>
            matchesTranslationKeyFilter(key, {
              kind: state.kind,
              audience: state.audience,
            })
        : undefined;
    return ts.searchTranslations(state.query.trim(), state.locale, {
      filter: matcher,
      extraText: extraSearchTermsForKey,
    });
  }

  return filterTranslationKeys(allKeys, {
    kind: state.kind,
    audience: state.audience,
  });
}

function listBackRoute(state: AdminTextsNavState): string {
  if (state.mode === 'category' && state.categoryId) {
    return `adm:txt:cat:${state.categoryId}:${state.page}`;
  }
  if (
    state.mode === 'essential' ||
    state.mode === 'customized' ||
    state.mode === 'search' ||
    state.mode === 'all'
  ) {
    return `adm:txt:list:${state.mode}:${state.page}`;
  }
  if (state.kind && state.audience) {
    return sectionCode(state.kind, state.audience);
  }
  return 'adm:txt:hub';
}

function listParentBackTarget(
  ctx: MenuContext,
  state: AdminTextsNavState
): {
  callback: string;
  label: string;
} {
  if (state.kind && state.audience) {
    return {
      callback: sectionCode(state.kind, state.audience),
      label: `‹ ${sectionLabel(ctx, state.kind, state.audience)}`,
    };
  }
  if (state.mode === 'category') {
    return { callback: 'adm:txt:cats', label: t(ctx, 'admin_text_back_categories') };
  }
  return { callback: 'adm:txt:hub', label: t(ctx, 'admin_text_back_to_menu') };
}

export async function renderTextsHubScreen(
  ctx: MenuContext,
  notice?: AdminScreenNotice
): Promise<void> {
  if (!ctx.services) return;
  markAdminContext(ctx);
  const state = setTextsState(ctx, {
    locale: getTextsState(ctx).locale,
    mode: 'hub',
    kind: undefined,
    audience: undefined,
    categoryId: undefined,
    query: undefined,
    page: 1,
  });
  const ts = ctx.services.translationService;
  const allKeys = readTranslationKeys(ts);
  const customizedSet = new Set(readCustomizedKeys(ts, state.locale));
  const counts = countTranslationKeysByBucket(allKeys, customizedSet);
  const targetLang = localeDisplayLabel(alternateLocale(state.locale));

  const customMsgCount = counts.customizedMessageUser + counts.customizedMessageAdmin;
  const customBtnCount = counts.customizedButtonUser + counts.customizedButtonAdmin;

  const text = buildAdminScreen({
    emoji: '📝',
    title: t(ctx, 'admin_text_mode_title'),
    breadcrumb: buildBreadcrumb(
      t(ctx, 'admin_home_title'),
      t(ctx, 'admin_menu_settings'),
      t(ctx, 'admin_text_mode_title')
    ),
    subtitle: t(ctx, 'admin_text_current_lang', { lang: localeDisplayLabel(state.locale) }),
    notice,
    sections: [
      {
        fields: [
          {
            label: t(ctx, 'admin_text_kind_message_label'),
            value: `${localizedNumber(counts.messageUser + counts.messageAdmin, ctx)} (${localizedNumber(customMsgCount, ctx)} ✏️)`,
          },
          {
            label: t(ctx, 'admin_text_kind_button_label'),
            value: `${localizedNumber(counts.buttonUser + counts.buttonAdmin, ctx)} (${localizedNumber(customBtnCount, ctx)} ✏️)`,
          },
        ],
      },
    ],
    footer: t(ctx, 'admin_text_mode_subtitle'),
  });

  const kb = new InlineKeyboard()
    // Row 1: Messages (User vs Admin)
    .text(
      t(ctx, 'admin_text_sec_msg_user_button', {
        count: localizedNumber(counts.messageUser, ctx),
      }),
      'adm:txt:sec:msg:usr'
    )
    .text(
      t(ctx, 'admin_text_sec_msg_admin_button', {
        count: localizedNumber(counts.messageAdmin, ctx),
      }),
      'adm:txt:sec:msg:adm'
    )
    .row()
    // Row 2: Buttons (User vs Admin)
    .text(
      t(ctx, 'admin_text_sec_btn_user_button', {
        count: localizedNumber(counts.buttonUser, ctx),
      }),
      'adm:txt:sec:btn:usr'
    )
    .text(
      t(ctx, 'admin_text_sec_btn_admin_button', {
        count: localizedNumber(counts.buttonAdmin, ctx),
      }),
      'adm:txt:sec:btn:adm'
    )
    .row()
    // Row 3: Quick global search + edited items
    .text(t(ctx, 'admin_text_mode_search'), 'adm:txt:search')
    .text(
      t(ctx, 'admin_text_mode_customized', {
        count: localizedNumber(counts.customizedTotal, ctx),
      }),
      'adm:txt:list:customized:1'
    )
    .row()
    // Row 4: Language switcher
    .text(t(ctx, 'admin_text_switch_lang', { lang: targetLang }), 'adm:txt:lang')
    .row();

  appendAdminFooterNav(kb, ctx, {
    backCallback: 'adm:cfg',
    backLabel: t(ctx, 'admin_cfg_back_settings'),
    showHome: true,
  });

  await renderScreen(ctx, text, { parse_mode: 'Markdown', reply_markup: kb });
}

export async function renderTextsSectionScreen(
  ctx: MenuContext,
  kind: TextItemKind,
  audience: TextAudience,
  notice?: AdminScreenNotice
): Promise<void> {
  if (!ctx.services) return;
  markAdminContext(ctx);
  const cur = getTextsState(ctx);
  const state = setTextsState(ctx, {
    locale: cur.locale,
    mode: 'section',
    kind,
    audience,
    categoryId: undefined,
    query: undefined,
    page: 1,
  });

  const ts = ctx.services.translationService;
  const allKeys = readTranslationKeys(ts);
  const customizedSet = new Set(readCustomizedKeys(ts, state.locale));
  const scopeKeys = filterTranslationKeys(allKeys, { kind, audience });
  const scopeCustomCount = scopeKeys.filter((k) => customizedSet.has(k)).length;
  const categories = getCategoriesForAudience(audience);
  const targetLang = localeDisplayLabel(alternateLocale(state.locale));
  const title = sectionLabel(ctx, kind, audience);

  const text = buildAdminScreen({
    emoji: kind === 'button' ? '🔘' : '💬',
    title,
    breadcrumb: buildBreadcrumb(t(ctx, 'admin_text_mode_title'), title),
    subtitle: `${localeDisplayLabel(state.locale)} · ${localizedNumber(scopeKeys.length, ctx)} · ✏️ ${localizedNumber(scopeCustomCount, ctx)}`,
    notice,
    footer: t(ctx, 'admin_text_categories_subtitle'),
  });

  const kb = new InlineKeyboard();
  // Quick picks for User side (messages OR buttons)
  if (audience === 'user') {
    kb.text(
      t(
        ctx,
        kind === 'button' ? 'admin_text_sec_essential_btn_button' : 'admin_text_mode_essential'
      ),
      'adm:txt:list:essential:1'
    ).row();
  }

  kb.text(
    t(ctx, 'admin_text_sec_all_button', { count: localizedNumber(scopeKeys.length, ctx) }),
    'adm:txt:list:all:1'
  ).row();

  // 4 clean sub-categories for this audience (2x2 grid)
  const visibleCats = categories.map((cat) => ({
    cat,
    count: filterTranslationKeys(scopeKeys, { categoryId: cat.id as TextCategoryId }).length,
  }));
  visibleCats.forEach(({ cat, count }, idx) => {
    kb.text(`${t(ctx, cat.labelKey)} (${localizedNumber(count, ctx)})`, `adm:txt:cat:${cat.id}:1`);
    if (idx % 2 === 1) kb.row();
  });
  if (visibleCats.length % 2 === 1) kb.row();

  kb.text(t(ctx, 'admin_text_search_button'), 'adm:txt:search')
    .text(
      t(ctx, 'admin_text_mode_customized', { count: localizedNumber(scopeCustomCount, ctx) }),
      'adm:txt:list:customized:1'
    )
    .row()
    .text(t(ctx, 'admin_text_switch_lang', { lang: targetLang }), 'adm:txt:lang')
    .row();

  appendAdminFooterNav(kb, ctx, {
    backCallback: 'adm:txt:hub',
    backLabel: t(ctx, 'admin_text_back_to_menu'),
    showHome: true,
  });

  await renderScreen(ctx, text, { parse_mode: 'Markdown', reply_markup: kb });
}

export async function renderTextsCategoriesScreen(ctx: MenuContext): Promise<void> {
  markAdminContext(ctx);
  const state = setTextsState(ctx, {
    ...getTextsState(ctx),
    mode: 'categories',
    kind: undefined,
    audience: undefined,
    page: 1,
  });
  const text = buildAdminScreen({
    emoji: '📂',
    title: t(ctx, 'admin_text_categories_title'),
    breadcrumb: buildBreadcrumb(
      t(ctx, 'admin_menu_settings'),
      t(ctx, 'admin_text_mode_title'),
      t(ctx, 'admin_text_categories_title')
    ),
    subtitle: t(ctx, 'admin_text_current_lang', { lang: localeDisplayLabel(state.locale) }),
    footer: t(ctx, 'admin_text_categories_subtitle'),
  });

  const kb = new InlineKeyboard();
  TEXT_CATEGORIES.forEach((cat, idx) => {
    kb.text(t(ctx, cat.labelKey), `adm:txt:cat:${cat.id}:1`);
    if (idx % 2 === 1) kb.row();
  });
  if (TEXT_CATEGORIES.length % 2 === 1) kb.row();
  appendAdminFooterNav(kb, ctx, {
    backCallback: 'adm:txt:hub',
    backLabel: t(ctx, 'admin_text_back_to_menu'),
    showHome: true,
  });

  await renderScreen(ctx, text, { parse_mode: 'Markdown', reply_markup: kb });
}

export async function renderTextsListScreen(
  ctx: MenuContext,
  nextState: AdminTextsNavState,
  notice?: AdminScreenNotice
): Promise<void> {
  if (!ctx.services) return;
  markAdminContext(ctx);
  const ts = ctx.services.translationService;
  const allKeys = resolveListKeys(ctx, nextState);
  const totalPages = Math.max(1, Math.ceil(allKeys.length / KEYS_PER_PAGE));
  const page = Math.min(Math.max(1, nextState.page), totalPages);
  const state = setTextsState(ctx, { ...nextState, page });

  const start = (page - 1) * KEYS_PER_PAGE;
  const pageKeys = allKeys.slice(start, start + KEYS_PER_PAGE);
  const cat = state.categoryId ? getTextCategory(state.categoryId) : undefined;
  const title =
    state.mode === 'essential'
      ? stripLeadingEmoji(
          t(
            ctx,
            state.kind === 'button'
              ? 'admin_text_sec_essential_btn_button'
              : 'admin_text_mode_essential'
          )
        )
      : state.mode === 'customized'
        ? stripLeadingEmoji(
            t(ctx, 'admin_text_mode_customized', { count: localizedNumber(allKeys.length, ctx) })
          )
        : state.mode === 'search'
          ? t(ctx, 'admin_text_search_title')
          : state.mode === 'all'
            ? sectionLabel(ctx, state.kind, state.audience)
            : cat
              ? stripLeadingEmoji(t(ctx, cat.labelKey))
              : t(ctx, 'admin_text_mode_title');

  const customizedSet = new Set(readCustomizedKeys(ts, state.locale));
  const entries: KeyListEntry[] = pageKeys.map((key) => ({
    key,
    activeText: readRawTemplate(ts, key, state.locale),
    isCustomized: customizedSet.has(key),
    essentialLabel: keyMetaLabel(ctx, key),
  }));

  const kb = new InlineKeyboard();
  const labels = formatKeyListButtonLabels(entries, state.locale);
  pageKeys.forEach((_key, idx) => {
    kb.text(labels[idx]!, `adm:txt:v:${start + idx}`).row();
  });

  appendAdminPagination(kb, ctx, {
    page,
    totalPages,
    pageCallback: (p) =>
      state.mode === 'category' && state.categoryId
        ? `adm:txt:cat:${state.categoryId}:${p}`
        : `adm:txt:list:${state.mode}:${p}`,
  });

  if (state.mode === 'search' || state.query) {
    kb.text(t(ctx, 'admin_text_search_button'), 'adm:txt:search')
      .text(t(ctx, 'admin_text_search_clear'), 'adm:txt:clear')
      .row();
  } else {
    kb.text(t(ctx, 'admin_text_search_button'), 'adm:txt:search').row();
  }

  const backTarget = listParentBackTarget(ctx, state);
  appendAdminFooterNav(kb, ctx, {
    backCallback: backTarget.callback,
    backLabel: backTarget.label,
    showHome: true,
  });

  const scopeBadge =
    state.kind && state.audience ? ` · ${sectionLabel(ctx, state.kind, state.audience)}` : '';
  const text = buildAdminScreen({
    emoji: state.mode === 'search' ? '🔍' : state.kind === 'button' ? '🔘' : '💬',
    title,
    breadcrumb: buildBreadcrumb(t(ctx, 'admin_text_mode_title'), title),
    subtitle: `${localeDisplayLabel(state.locale)}${scopeBadge} · ${localizedNumber(allKeys.length, ctx)}`,
    notice,
    footer: entries.length === 0 ? t(ctx, 'admin_text_no_keys_found') : undefined,
  });

  await renderScreen(ctx, text, { parse_mode: 'Markdown', reply_markup: kb });
}

export async function renderTextDetailScreen(
  ctx: MenuContext,
  index: number,
  notice?: AdminScreenNotice
): Promise<void> {
  if (!ctx.services) return;
  markAdminContext(ctx);
  const state = getTextsState(ctx);
  const allKeys = resolveListKeys(ctx, state);
  const key = allKeys[index];
  if (!key) {
    await renderTextsHubScreen(ctx);
    return;
  }

  const ts = ctx.services.translationService;
  const qualifiedKey = `${state.locale}.${key}`;
  const defaultValue = DEFAULT_SETTINGS[qualifiedKey] ?? '';
  const currentValue = readRawTemplate(ts, key, state.locale);
  const isCustomized = new Set(readCustomizedKeys(ts, state.locale)).has(key);
  const placeholders = templatePlaceholders(defaultValue);
  const uiLocale: SupportedLocale = resolveContextLocale(ctx);
  const keyKind = classifyTextKind(key);
  const keyAudience = classifyTextAudience(key);
  const metaLabel = keyMetaLabel(ctx, key);
  const metaDesc = keyMetaDescription(ctx, key);
  const title = metaLabel ? stripLeadingEmoji(metaLabel) : t(ctx, 'admin_text_detail_title');

  const sections = [
    ...(metaDesc
      ? [
          {
            emoji: 'ℹ️',
            title: sectionLabel(ctx, keyKind, keyAudience),
            bullet: '',
            fields: [{ value: escapeTelegramMarkdown(metaDesc) }],
          },
        ]
      : []),
    {
      emoji: keyKind === 'button' ? '🔘' : '💬',
      title: t(ctx, 'admin_text_current_value_label'),
      bullet: '',
      fields: [{ value: escapeTelegramMarkdown(currentValue.slice(0, 1_400)) }],
    },
    ...(isCustomized
      ? [
          {
            emoji: '📌',
            title: t(ctx, 'admin_text_default_value_label'),
            bullet: '',
            fields: [{ value: escapeTelegramMarkdown(defaultValue.slice(0, 700)) }],
          },
        ]
      : []),
    ...(placeholders.length > 0
      ? [
          {
            emoji: '🧩',
            title: t(ctx, 'admin_text_placeholders_label'),
            bullet: '',
            fields: [{ value: formatPlaceholderLines(placeholders, uiLocale) }],
          },
        ]
      : []),
  ];

  const text = buildAdminScreen({
    emoji: keyKind === 'button' ? '🔘' : '📝',
    title,
    breadcrumb: buildBreadcrumb(
      t(ctx, 'admin_text_mode_title'),
      sectionLabel(ctx, keyKind, keyAudience)
    ),
    subtitle: `\`${sanitizeTelegramInlineCode(key)}\` · ${localeDisplayLabel(state.locale)} · ${
      isCustomized
        ? `✏️ ${t(ctx, 'admin_text_status_customized')}`
        : t(ctx, 'admin_text_status_default')
    }`,
    notice,
    sections,
    footer: t(ctx, 'admin_text_hint_use_buttons'),
  });

  const otherLang = localeDisplayLabel(alternateLocale(state.locale));
  const kb = new InlineKeyboard()
    .text(t(ctx, 'admin_text_edit_button'), `adm:txt:edit:${index}`)
    .text(t(ctx, 'admin_text_preview_button'), `adm:txt:prev:${index}`)
    .row()
    .text(t(ctx, 'admin_text_detail_switch_lang', { lang: otherLang }), `adm:txt:vlang:${index}`);
  if (isCustomized) {
    kb.text(t(ctx, 'admin_text_reset_button'), `adm:txt:rst:${index}`);
  }
  kb.row();
  appendAdminFooterNav(kb, ctx, {
    backCallback: listBackRoute(state),
    backLabel: t(ctx, 'admin_text_back_to_list'),
    showHome: true,
  });

  await renderScreen(ctx, text, { parse_mode: 'Markdown', reply_markup: kb });
}

export function registerAdminTextsRoutes(): void {
  registerAdminRoute('adm:txt:hub', async (ctx, _m, notice) => renderTextsHubScreen(ctx, notice));

  registerAdminRoute(/^adm:txt:sec:(msg|btn):(usr|adm)$/u, async (ctx, match, notice) => {
    const kind: TextItemKind = match![1] === 'btn' ? 'button' : 'message';
    const audience: TextAudience = match![2] === 'adm' ? 'admin' : 'user';
    await renderTextsSectionScreen(ctx, kind, audience, notice);
  });

  registerAdminRoute('adm:txt:lang', async (ctx) => {
    const cur = getTextsState(ctx);
    const nextLocale = alternateLocale(cur.locale);
    setTextsState(ctx, { ...cur, locale: nextLocale });
    if (cur.mode === 'section' && cur.kind && cur.audience) {
      await renderTextsSectionScreen(ctx, cur.kind, cur.audience);
      return;
    }
    await renderTextsHubScreen(ctx);
  });

  registerAdminRoute('adm:txt:cats', async (ctx) => renderTextsCategoriesScreen(ctx));

  registerAdminRoute(
    /^adm:txt:list:(essential|customized|search|all):(\d+)$/u,
    async (ctx, match, notice) => {
      const cur = getTextsState(ctx);
      const mode = match![1] as 'essential' | 'customized' | 'search' | 'all';
      await renderTextsListScreen(
        ctx,
        { ...cur, mode, categoryId: undefined, page: Number(match![2]) || 1 },
        notice
      );
    }
  );

  registerAdminRoute(/^adm:txt:cat:([a-z0-9_]+):(\d+)$/u, async (ctx, match, notice) => {
    const cur = getTextsState(ctx);
    await renderTextsListScreen(
      ctx,
      { ...cur, mode: 'category', categoryId: match![1]!, page: Number(match![2]) || 1 },
      notice
    );
  });

  registerAdminRoute('adm:txt:clear', async (ctx) => {
    const cur = getTextsState(ctx);
    if (cur.mode === 'category' && cur.categoryId) {
      await renderTextsListScreen(ctx, { ...cur, query: undefined, page: 1 });
      return;
    }
    if (cur.kind && cur.audience) {
      await renderTextsSectionScreen(ctx, cur.kind, cur.audience);
      return;
    }
    await renderTextsHubScreen(ctx);
  });

  registerAdminRoute('adm:txt:search', async (ctx) => {
    const cur = getTextsState(ctx);
    const scopeHint =
      cur.kind && cur.audience ? ` · ${sectionLabel(ctx, cur.kind, cur.audience)}` : '';
    await startAdminInput(ctx, {
      kind: 'txt:search',
      returnRoute: listBackRoute(cur),
      promptText: buildAdminPromptScreen({
        emoji: '🔍',
        title: t(ctx, 'admin_text_search_title'),
        subtitle: `${localeDisplayLabel(cur.locale)}${scopeHint}`,
        body: t(ctx, 'admin_text_search_prompt'),
      }),
    });
  });

  registerAdminInputHandler('txt:search', async (ctx, rawText) => {
    const query = rawText.trim();
    const cur = getTextsState(ctx);
    if (cur.mode === 'category' && cur.categoryId) {
      await renderTextsListScreen(ctx, { ...cur, query, page: 1 });
    } else {
      await renderTextsListScreen(ctx, {
        ...cur,
        mode: 'search',
        categoryId: undefined,
        query,
        page: 1,
      });
    }
    return { status: 'handled' };
  });

  registerAdminRoute(/^adm:txt:v:(\d+)$/u, async (ctx, match, notice) => {
    await renderTextDetailScreen(ctx, Number(match![1]), notice);
  });

  registerAdminRoute(/^adm:txt:open:([a-z0-9_]+)$/u, async (ctx, match) => {
    const targetKey = match![1]!;
    const cur = getTextsState(ctx);
    const keyKind = classifyTextKind(targetKey);
    const keyAudience = classifyTextAudience(targetKey);

    // Prefer essential list when it's an essential key, otherwise open in its exact 2x2 section list
    const isEssential = Boolean(
      getEssentialTextItem(targetKey) ?? getEssentialButtonItem(targetKey)
    );
    const nextState = setTextsState(ctx, {
      ...cur,
      kind: keyKind,
      audience: keyAudience,
      mode: isEssential ? 'essential' : 'all',
      categoryId: undefined,
      query: undefined,
      page: 1,
    });
    const keys = resolveListKeys(ctx, nextState);
    const index = keys.indexOf(targetKey);
    if (index >= 0) {
      await renderTextDetailScreen(ctx, index);
      return;
    }
    await renderTextsHubScreen(ctx);
  });

  registerAdminRoute(/^adm:txt:vlang:(\d+)$/u, async (ctx, match) => {
    const idx = Number(match![1]);
    const cur = getTextsState(ctx);
    const oldKeys = resolveListKeys(ctx, cur);
    const key = oldKeys[idx];
    const nextLocale = alternateLocale(cur.locale);
    let nextState = setTextsState(ctx, { ...cur, locale: nextLocale });
    let newKeys = resolveListKeys(ctx, nextState);
    let nextIdx = key ? newKeys.indexOf(key) : -1;
    // Stay on the exact same key even if it is not present in the other locale's customized/search slice
    if (key && nextIdx === -1) {
      nextState = setTextsState(ctx, {
        locale: nextLocale,
        mode: 'all',
        kind: classifyTextKind(key),
        audience: classifyTextAudience(key),
        categoryId: undefined,
        query: undefined,
        page: 1,
      });
      newKeys = resolveListKeys(ctx, nextState);
      nextIdx = newKeys.indexOf(key);
    }
    if (nextIdx < 0) {
      await renderTextsHubScreen(ctx);
      return;
    }
    await renderTextDetailScreen(ctx, nextIdx);
  });

  registerAdminRoute(/^adm:txt:prev:(\d+)$/u, async (ctx, match) => {
    if (!ctx.services) return;
    const idx = Number(match![1]);
    const state = getTextsState(ctx);
    const key = resolveListKeys(ctx, state)[idx];
    if (!key) {
      await renderTextsHubScreen(ctx);
      return;
    }
    const keyKind = classifyTextKind(key);
    const sampleValues = getSamplePlaceholderValues(state.locale);
    const renderedSample = ctx.services.translationService.get(
      `${state.locale}.${key}`,
      state.locale,
      sampleValues
    );
    const payload = composeLivePreviewPayload(ctx, key, state.locale, renderedSample);
    const kb = new InlineKeyboard();
    if (keyKind === 'button') {
      // Show a genuine Telegram button preview with the exact rendered label
      const previewLabel =
        [...renderedSample.replace(/[\r\n]+/gu, ' ')].slice(0, 64).join('') || key;
      kb.text(previewLabel, `adm:txt:v:${idx}`).row();
    }
    kb.text(t(ctx, 'admin_text_preview_close'), `adm:txt:v:${idx}`).text(
      t(ctx, 'admin_nav_root_short'),
      'adm:home'
    );

    const previewText =
      keyKind === 'button'
        ? payload.parseMode === 'Markdown'
          ? `${payload.text}\n\n_${escapeTelegramMarkdown(t(ctx, 'admin_text_preview_button_hint'))}_`
          : `${payload.text}\n\n${t(ctx, 'admin_text_preview_button_hint')}`
        : payload.text;

    try {
      await renderScreen(ctx, previewText, {
        parse_mode: payload.parseMode,
        reply_markup: kb,
      });
    } catch (err) {
      if (!isEntityParseError(err)) throw err;
      await renderScreen(ctx, payload.plainFallbackText, { reply_markup: kb });
    }
  });

  registerAdminRoute(/^adm:txt:rst:(\d+)$/u, async (ctx, match) => {
    const idx = Number(match![1]);
    const state = getTextsState(ctx);
    const key = resolveListKeys(ctx, state)[idx];
    if (!key) {
      await renderTextsHubScreen(ctx);
      return;
    }
    await renderScreen(
      ctx,
      buildAdminScreen({
        emoji: '⚠️',
        title: t(ctx, 'admin_text_reset_title'),
        subtitle: `\`${sanitizeTelegramInlineCode(key)}\` · ${localeDisplayLabel(state.locale)}`,
        footer: t(ctx, 'admin_text_reset_consequence'),
      }),
      {
        parse_mode: 'Markdown',
        reply_markup: buildAdminConfirmKeyboard(ctx, {
          confirmCallback: `adm:txt:rst_ok:${idx}`,
          cancelCallback: `adm:txt:v:${idx}`,
        }),
      }
    );
  });

  registerAdminRoute(/^adm:txt:rst_ok:(\d+)$/u, async (ctx, match) => {
    if (!ctx.services) return;
    const idx = Number(match![1]);
    const state = getTextsState(ctx);
    const key = resolveListKeys(ctx, state)[idx];
    if (!key) {
      await renderTextsHubScreen(ctx);
      return;
    }
    const qualifiedKey = `${state.locale}.${key}`;
    await ctx.services.translationService.deleteSetting(qualifiedKey);
    if (ctx.from?.id && typeof ctx.services.userService?.recordAdminAction === 'function') {
      await ctx.services.userService
        .recordAdminAction({
          actorTelegramId: ctx.from.id,
          action: 'admin_reset_bot_text',
          entityType: 'bot_text',
          entityId: qualifiedKey,
          metadata: {
            locale: state.locale,
            key,
            kind: classifyTextKind(key),
            audience: classifyTextAudience(key),
            source: 'telegram',
          },
        })
        .catch(() => {});
    }
    const refreshedKeys = resolveListKeys(ctx, state);
    const refreshedIdx = refreshedKeys.indexOf(key);
    if (refreshedIdx >= 0) {
      await renderTextDetailScreen(ctx, refreshedIdx, {
        tone: 'success',
        text: t(ctx, 'admin_text_reset_success'),
      });
      return;
    }
    await renderTextsListScreen(
      ctx,
      { ...state, page: 1 },
      {
        tone: 'success',
        text: t(ctx, 'admin_text_reset_success'),
      }
    );
  });

  registerAdminRoute(/^adm:txt:edit:(\d+)$/u, async (ctx, match) => {
    if (!ctx.services) return;
    const idx = Number(match![1]);
    const state = getTextsState(ctx);
    const key = resolveListKeys(ctx, state)[idx];
    if (!key) {
      await renderTextsHubScreen(ctx);
      return;
    }
    const qualifiedKey = `${state.locale}.${key}`;
    const defaultValue = DEFAULT_SETTINGS[qualifiedKey] ?? '';
    const currentValue = readRawTemplate(ctx.services.translationService, key, state.locale);
    const placeholders = templatePlaceholders(defaultValue);
    const uiLocale = resolveContextLocale(ctx);
    const keyKind = classifyTextKind(key);

    const promptInstruction =
      keyKind === 'button'
        ? t(ctx, 'admin_text_edit_button_prompt', {
            max: localizedNumber(MAX_BUTTON_LABEL_LENGTH, ctx),
          })
        : t(ctx, 'admin_text_edit_prompt');

    const bodyParts = [
      `*${t(ctx, 'admin_text_current_label')}:*\n${escapeTelegramMarkdown(currentValue.slice(0, 1_200))}`,
      ...(placeholders.length > 0
        ? [
            `*${t(ctx, 'admin_text_placeholders_label')}:*\n${formatPlaceholderLines(placeholders, uiLocale)}`,
          ]
        : []),
      promptInstruction,
    ];

    await startAdminInput(ctx, {
      kind: 'txt:edit',
      payload: { idx, key, locale: state.locale },
      returnRoute: `adm:txt:v:${idx}`,
      promptText: buildAdminPromptScreen({
        emoji: keyKind === 'button' ? '🔘' : '✍️',
        title: t(ctx, 'admin_text_edit_title'),
        subtitle: `\`${sanitizeTelegramInlineCode(key)}\` · ${localeDisplayLabel(state.locale)}`,
        body: bodyParts.join('\n\n'),
      }),
    });
  });

  registerAdminInputHandler('txt:edit', async (ctx, rawText, state) => {
    if (!ctx.services) return { status: 'done' };
    const idx = Number(state.payload?.idx ?? 0);
    const key = String(state.payload?.key ?? '');
    const editLocale = (state.payload?.locale === 'en' ? 'en' : 'fa') as SupportedLocale;
    const qualifiedKey = `${editLocale}.${key}`;
    const defaultValue = DEFAULT_SETTINGS[qualifiedKey] ?? '';
    const newText = rawText.trim();
    const keyKind = classifyTextKind(key);
    const promptInstruction =
      keyKind === 'button'
        ? t(ctx, 'admin_text_edit_button_prompt', {
            max: localizedNumber(MAX_BUTTON_LABEL_LENGTH, ctx),
          })
        : t(ctx, 'admin_text_edit_prompt');

    const validation = validateBotTextOverride(key, newText, defaultValue);
    if (!validation.valid) {
      return {
        status: 'retry',
        promptText: buildAdminPromptScreen({
          emoji: keyKind === 'button' ? '🔘' : '✍️',
          title: t(ctx, 'admin_text_edit_title'),
          subtitle: `\`${sanitizeTelegramInlineCode(key)}\` · ${localeDisplayLabel(editLocale)}`,
          body: promptInstruction,
          error: formatValidationError(validation, ctx),
        }),
      };
    }

    const revertedToDefault = newText === defaultValue;
    if (revertedToDefault) {
      await ctx.services.translationService.deleteSetting(qualifiedKey);
    } else {
      await ctx.services.translationService.updateSetting(qualifiedKey, newText);
    }
    if (ctx.from?.id && typeof ctx.services.userService?.recordAdminAction === 'function') {
      await ctx.services.userService
        .recordAdminAction({
          actorTelegramId: ctx.from.id,
          action: revertedToDefault ? 'admin_reset_bot_text' : 'admin_update_bot_text',
          entityType: 'bot_text',
          entityId: qualifiedKey,
          metadata: {
            locale: editLocale,
            key,
            kind: keyKind,
            audience: classifyTextAudience(key),
            revertedToDefault,
            source: 'telegram',
          },
        })
        .catch(() => {});
    }
    const navState = getTextsState(ctx);
    const currentKeys = resolveListKeys(ctx, navState);
    const targetIdx = currentKeys.indexOf(key);
    return {
      status: 'done',
      redirectRoute: targetIdx >= 0 ? `adm:txt:v:${targetIdx}` : `adm:txt:v:${idx}`,
      notice: {
        tone: 'success',
        text: revertedToDefault ? t(ctx, 'admin_text_reset_success') : t(ctx, 'admin_text_saved'),
      },
    };
  });
}
