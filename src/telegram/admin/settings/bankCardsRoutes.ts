import { InlineKeyboard } from 'grammy';
import {
  detectIranianBankName,
  generateBankCardId,
  hasDuplicateCardNumber,
  isValidBankCardNumber,
  isValidLuhnCardNumber,
  maskCardNumberShort,
  MAX_BANK_CARDS,
  normalizeCardNumber,
  parseBankCardsJson,
  serializeBankCardsJson,
  type BankCardConfig,
  type BankCardStatus,
} from '../../../domain/services/PaymentService.js';
import {
  localizedNumber,
  normalizeInputDigits,
  resolveContextLocale,
  t,
  tm,
} from '../../locale.js';
import { escapeTelegramMarkdown, sanitizeTelegramInlineCode } from '../../rendering.js';
import {
  buildAdminEmptyState,
  buildAdminPromptScreen,
  buildAdminScreen,
  buildBreadcrumb,
  buildStatusBadge,
  renderScreen,
  type AdminScreenNotice,
} from '../../ui.js';
import type { MenuContext } from '../../types.js';
import {
  appendAdminFooterNav,
  appendAdminPagination,
  buildAdminConfirmKeyboard,
  markAdminContext,
} from '../adminNav.js';
import { registerAdminRoute } from '../adminRouter.js';
import {
  adminInputCancelKeyboard,
  registerAdminInputHandler,
  startAdminInput,
} from '../adminInput.js';
import { truncateButtonLabel } from './presentation.js';
import { formatCardNumberGrouped } from '../../conversations/user/topupConversation.js';

const CARDS_PAGE_SIZE = 6;
const DAILY_CAP_PRESETS = [5_000_000, 10_000_000, 20_000_000, 50_000_000] as const;

interface BankCardDraft {
  kind: 'bc_add';
  cardNumber?: string;
  cardHolder?: string;
  bankName?: string;
}

// ── Bank Card Helpers ────────────────────────────────────────────────────────

export async function loadBankCardsSnapshot(ctx: MenuContext): Promise<{
  cards: BankCardStatus[];
  legacyCard: BankCardConfig | null;
}> {
  const services = ctx.services;
  const locale = resolveContextLocale(ctx);
  if (!services) return { cards: [], legacyCard: null };

  const paymentService = services.paymentService;
  const ts = services.translationService;

  let cards: BankCardStatus[];
  if (typeof paymentService?.getBankCardsWithDailyUsage === 'function') {
    cards = await paymentService.getBankCardsWithDailyUsage(new Date(), locale);
  } else {
    const raw = parseBankCardsJson(ts.getSetting('bank_cards_json', '[]'));
    cards = raw.map((card) => ({
      ...card,
      dailyUsageToman: 0,
      remainingCapToman: card.dailyCapToman ?? null,
      isCapReached: false,
      detectedBankName: detectIranianBankName(card.cardNumber, locale),
      luhnValid: isValidLuhnCardNumber(card.cardNumber),
    }));
  }

  let legacyCard: BankCardConfig | null = null;
  if (typeof paymentService?.getLegacyDefaultCard === 'function') {
    legacyCard = paymentService.getLegacyDefaultCard(locale);
  } else {
    const legacyNumber = normalizeCardNumber(ts.getSetting('card_number', ''));
    if (legacyNumber) {
      legacyCard = {
        id: 'legacy_default',
        cardNumber: legacyNumber,
        cardHolder: ts.getSetting('card_holder', '').trim(),
        enabled: true,
        dailyCapToman: null,
        bankName: detectIranianBankName(legacyNumber, locale),
      };
    }
  }
  return { cards, legacyCard };
}

function stripCardStatus(card: BankCardStatus): BankCardConfig {
  return {
    id: card.id,
    cardNumber: card.cardNumber,
    cardHolder: card.cardHolder,
    enabled: card.enabled,
    dailyCapToman: card.dailyCapToman ?? null,
    ...(card.bankName ? { bankName: card.bankName } : {}),
    ...(Array.isArray(card.allowedGroupIds) && card.allowedGroupIds.length > 0
      ? { allowedGroupIds: [...card.allowedGroupIds] }
      : {}),
  };
}

async function persistBankCards(
  ctx: MenuContext,
  nextCards: readonly BankCardConfig[]
): Promise<void> {
  if (!ctx.services) return;
  if (typeof ctx.services.paymentService?.updateBankCards === 'function') {
    await ctx.services.paymentService.updateBankCards(nextCards);
  } else {
    await ctx.services.translationService.updateSetting(
      'bank_cards_json',
      serializeBankCardsJson(nextCards)
    );
  }
}

// ── 1. General & Security (`adm:cfg:gen`) ────────────────────────────────────

export async function renderBankCardsListScreen(
  ctx: MenuContext,
  requestedPage = 1,
  notice?: AdminScreenNotice
): Promise<void> {
  if (!ctx.services) return;
  markAdminContext(ctx);
  const { cards, legacyCard } = await loadBankCardsSnapshot(ctx);
  const totalPages = Math.max(1, Math.ceil(cards.length / CARDS_PAGE_SIZE));
  const page = Math.min(Math.max(1, requestedPage), totalPages);
  const visible = cards.slice((page - 1) * CARDS_PAGE_SIZE, page * CARDS_PAGE_SIZE);
  const activeCount = cards.filter((c) => c.enabled).length;

  const kb = new InlineKeyboard();
  for (const card of visible) {
    const icon = !card.enabled ? '⚪' : card.isCapReached ? '🔴' : '🟢';
    const bank = card.bankName || card.detectedBankName;
    kb.text(
      truncateButtonLabel(
        `${icon} ${maskCardNumberShort(card.cardNumber)}${bank ? ` · ${bank}` : ''} · ${card.cardHolder}`
      ),
      `adm:bc:v:${card.id}`
    ).row();
  }

  appendAdminPagination(kb, ctx, {
    page,
    totalPages,
    pageCallback: (p) => `adm:bc:p:${p}`,
  });

  if (cards.length === 0 && legacyCard) {
    kb.text(t(ctx, 'admin_bank_cards_import_legacy_button'), 'adm:bc:imp').row();
  }
  kb.text(t(ctx, 'admin_sales_bank_cards_add_button'), 'adm:bc:add').row();
  const returnToReceipts = ctx.session?.bankCardsReturnTo === 'receipts';
  appendAdminFooterNav(kb, ctx, {
    backCallback: returnToReceipts ? 'adm:rcpt:q:1' : 'adm:cfg:pay',
    backLabel: returnToReceipts
      ? t(ctx, 'admin_receipt_back_queue')
      : `‹ ${t(ctx, 'admin_cfg_payment_button')}`,
    showHome: true,
  });

  const text = buildAdminScreen({
    emoji: '💳',
    title: t(ctx, 'admin_sales_bank_cards_title'),
    breadcrumb: buildBreadcrumb(
      t(ctx, 'admin_menu_settings'),
      t(ctx, 'admin_cfg_payment_button'),
      t(ctx, 'admin_sales_bank_cards_title')
    ),
    notice,
    primary: {
      emoji: '💳',
      label: t(ctx, 'admin_setting_bank_cards_json'),
      value:
        cards.length > 0
          ? t(ctx, 'admin_bank_cards_summary_counts', {
              active: localizedNumber(activeCount, ctx),
              total: localizedNumber(cards.length, ctx),
            })
          : t(ctx, 'admin_bank_cards_summary_fallback'),
      inline: true,
    },
    footer:
      cards.length === 0
        ? t(ctx, 'admin_sales_bank_cards_empty')
        : activeCount >= 2
          ? t(ctx, 'admin_bank_cards_rotation_active', { count: localizedNumber(activeCount, ctx) })
          : cards.length > 0 && activeCount === 0
            ? t(ctx, 'admin_bank_cards_all_disabled_warning')
            : undefined,
  });

  await renderScreen(ctx, text, { parse_mode: 'Markdown', reply_markup: kb });
}

export async function renderBankCardDetailScreen(
  ctx: MenuContext,
  cardId: string,
  notice?: AdminScreenNotice
): Promise<void> {
  if (!ctx.services) return;
  markAdminContext(ctx);
  const { cards } = await loadBankCardsSnapshot(ctx);
  const idx = cards.findIndex((c) => c.id === cardId);
  if (idx === -1) {
    await renderBankCardsListScreen(ctx, 1);
    return;
  }
  const card = cards[idx]!;
  const bankLabel = card.bankName || card.detectedBankName || '—';
  const isFa = resolveContextLocale(ctx) === 'fa';
  const allGroups = (await ctx.services.userGroupService?.listGroups?.().catch(() => [])) ?? [];
  const allowedGroupIds = Array.isArray(card.allowedGroupIds) ? card.allowedGroupIds : [];
  const vipGroupsLabel =
    allowedGroupIds.length === 0
      ? isFa
        ? 'عمومی (همهٔ کاربران)'
        : 'Public (all users)'
      : allowedGroupIds
          .map((gid) => {
            const g = allGroups.find((row) => row.id === gid);
            return g ? g.name : gid;
          })
          .join('، ');

  const text = buildAdminScreen({
    emoji: '💳',
    title: t(ctx, 'admin_bank_cards_detail_title'),
    breadcrumb: buildBreadcrumb(
      t(ctx, 'admin_cfg_payment_button'),
      t(ctx, 'admin_sales_bank_cards_title'),
      maskCardNumberShort(card.cardNumber)
    ),
    notice,
    primary: {
      emoji: card.enabled ? (card.isCapReached ? '🔴' : '🟢') : '⚪️',
      label: t(ctx, 'admin_bank_cards_status_label'),
      value: card.isCapReached
        ? t(ctx, 'admin_bank_cards_cap_reached_badge')
        : buildStatusBadge(ctx, card.enabled ? 'active' : 'inactive'),
      inline: true,
    },
    sections: [
      {
        fields: [
          {
            label: t(ctx, 'topup_card_number_label'),
            value: `\`${sanitizeTelegramInlineCode(formatCardNumberGrouped(card.cardNumber))}\``,
          },
          {
            label: t(ctx, 'topup_card_holder_label'),
            value: escapeTelegramMarkdown(card.cardHolder || '—'),
          },
          {
            label: t(ctx, 'topup_card_bank_label'),
            value: escapeTelegramMarkdown(bankLabel),
          },
          {
            label: t(ctx, 'admin_bank_cards_daily_cap_label'),
            value:
              card.dailyCapToman && card.dailyCapToman > 0
                ? `${localizedNumber(card.dailyCapToman, ctx)} ${t(ctx, 'currency_toman')}`
                : t(ctx, 'admin_bank_cards_unlimited'),
          },
          {
            label: t(ctx, 'admin_bank_cards_daily_usage_label'),
            value: `${localizedNumber(card.dailyUsageToman, ctx)} ${t(ctx, 'currency_toman')}`,
          },
          {
            label: isFa ? 'گروه‌های مجاز (VIP)' : 'Allowed VIP Groups',
            value: escapeTelegramMarkdown(vipGroupsLabel),
          },
        ],
      },
    ],
  });

  const kb = new InlineKeyboard()
    .text(
      card.enabled
        ? t(ctx, 'admin_bank_cards_disable_button')
        : t(ctx, 'admin_bank_cards_enable_button'),
      `adm:bc:tg:${card.id}`
    )
    .row()
    .text(t(ctx, 'admin_bank_cards_edit_number_button'), `adm:bc:ed:num:${card.id}`)
    .text(t(ctx, 'admin_bank_cards_edit_holder_button'), `adm:bc:ed:hld:${card.id}`)
    .row()
    .text(t(ctx, 'admin_bank_cards_edit_bank_button'), `adm:bc:ed:bnk:${card.id}`)
    .text(t(ctx, 'admin_bank_cards_edit_cap_button'), `adm:bc:ed:cap:${card.id}`)
    .row()
    .text(isFa ? '👑 گروه‌های VIP مجاز' : '👑 VIP Allowed Groups', `adm:bc:grp:${card.id}`)
    .row();

  if (idx > 0) kb.text(t(ctx, 'admin_bank_cards_move_up_button'), `adm:bc:mv:up:${card.id}`);
  if (idx < cards.length - 1)
    kb.text(t(ctx, 'admin_bank_cards_move_down_button'), `adm:bc:mv:dn:${card.id}`);
  if (idx > 0 || idx < cards.length - 1) kb.row();

  kb.text(t(ctx, 'admin_bank_cards_delete_button'), `adm:bc:del:${card.id}`).row();
  appendAdminFooterNav(kb, ctx, {
    backCallback: `adm:bc:p:${Math.floor(idx / CARDS_PAGE_SIZE) + 1}`,
    backLabel: `‹ ${t(ctx, 'admin_sales_bank_cards_title')}`,
    showHome: true,
  });

  await renderScreen(ctx, text, { parse_mode: 'Markdown', reply_markup: kb });
}

// ── 3. Naming & Service Rules (`adm:cfg:svc`) ────────────────────────────────

export function registerBankCardsRoutes(): void {
  registerAdminRoute(/^adm:bc:p:(\d+)$/u, async (ctx, match, notice) => {
    await renderBankCardsListScreen(ctx, Number(match?.[1]) || 1, notice);
  });

  registerAdminRoute(/^adm:bc:v:([a-zA-Z0-9_-]{1,64})$/u, async (ctx, match, notice) => {
    await renderBankCardDetailScreen(ctx, match![1]!, notice);
  });

  registerAdminRoute('adm:bc:imp', async (ctx) => {
    const { cards, legacyCard } = await loadBankCardsSnapshot(ctx);
    if (!legacyCard || cards.length > 0) {
      await renderBankCardsListScreen(ctx, 1);
      return;
    }
    const locale = resolveContextLocale(ctx);
    const detected = detectIranianBankName(legacyCard.cardNumber, locale);
    const imported: BankCardConfig = {
      id: generateBankCardId([]),
      cardNumber: legacyCard.cardNumber,
      cardHolder: legacyCard.cardHolder || '—',
      enabled: true,
      dailyCapToman: null,
      ...(detected ? { bankName: detected } : {}),
    };
    await persistBankCards(ctx, [imported]);
    await renderBankCardDetailScreen(ctx, imported.id, {
      tone: 'success',
      text: t(ctx, 'admin_setting_saved_title'),
    });
  });

  registerAdminRoute(/^adm:bc:tg:([a-zA-Z0-9_-]{1,64})$/u, async (ctx, match) => {
    const id = match![1]!;
    const { cards } = await loadBankCardsSnapshot(ctx);
    const next = cards
      .map(stripCardStatus)
      .map((c) => (c.id === id ? { ...c, enabled: !c.enabled } : c));
    await persistBankCards(ctx, next);
    await renderBankCardDetailScreen(ctx, id, {
      tone: 'success',
      text: t(ctx, 'admin_setting_saved_title'),
    });
  });

  registerAdminRoute(/^adm:bc:mv:(up|dn):([a-zA-Z0-9_-]{1,64})$/u, async (ctx, match) => {
    const dir = match![1] === 'up' ? -1 : 1;
    const id = match![2]!;
    const { cards } = await loadBankCardsSnapshot(ctx);
    const list = cards.map(stripCardStatus);
    const idx = list.findIndex((c) => c.id === id);
    const target = idx + dir;
    if (idx >= 0 && target >= 0 && target < list.length) {
      const [moved] = list.splice(idx, 1);
      list.splice(target, 0, moved!);
      await persistBankCards(ctx, list);
    }
    await renderBankCardDetailScreen(ctx, id);
  });

  registerAdminRoute(/^adm:bc:del:([a-zA-Z0-9_-]{1,64})$/u, async (ctx, match) => {
    const id = match![1]!;
    const { cards } = await loadBankCardsSnapshot(ctx);
    const card = cards.find((c) => c.id === id);
    if (!card) {
      await renderBankCardsListScreen(ctx, 1);
      return;
    }
    await renderScreen(
      ctx,
      buildAdminScreen({
        emoji: '🗑️',
        title: t(ctx, 'admin_bank_cards_delete_title'),
        footer: tm(
          ctx,
          'admin_bank_cards_delete_confirm_prompt',
          {
            card: sanitizeTelegramInlineCode(formatCardNumberGrouped(card.cardNumber)),
            holder: card.cardHolder || '—',
          },
          ['card']
        ),
      }),
      {
        parse_mode: 'Markdown',
        reply_markup: buildAdminConfirmKeyboard(ctx, {
          confirmCallback: `adm:bc:del_ok:${id}`,
          cancelCallback: `adm:bc:v:${id}`,
          confirmLabel: t(ctx, 'admin_bank_cards_delete_confirm_button'),
        }),
      }
    );
  });

  registerAdminRoute(/^adm:bc:del_ok:([a-zA-Z0-9_-]{1,64})$/u, async (ctx, match) => {
    const id = match![1]!;
    const { cards } = await loadBankCardsSnapshot(ctx);
    await persistBankCards(
      ctx,
      cards.map(stripCardStatus).filter((c) => c.id !== id)
    );
    await renderBankCardsListScreen(ctx, 1, {
      tone: 'success',
      text: t(ctx, 'admin_setting_saved_title'),
    });
  });

  // Bank Card single-field edits & presets
  registerAdminRoute(/^adm:bc:ed:(num|hld|bnk|cap):([a-zA-Z0-9_-]{1,64})$/u, async (ctx, match) => {
    const field = match![1]!;
    const id = match![2]!;
    const { cards } = await loadBankCardsSnapshot(ctx);
    const card = cards.find((c) => c.id === id);
    if (!card) {
      await renderBankCardsListScreen(ctx, 1);
      return;
    }
    const promptKeyMap: Record<string, string> = {
      num: 'admin_bank_cards_prompt_number',
      hld: 'admin_bank_cards_prompt_holder',
      bnk: 'admin_bank_cards_prompt_bank',
      cap: 'admin_bank_cards_prompt_cap',
    };
    const autoBank = detectIranianBankName(card.cardNumber, resolveContextLocale(ctx));
    const keyboard = adminInputCancelKeyboard(ctx, (kb) => {
      if (field === 'bnk') {
        if (autoBank) {
          kb.text(
            truncateButtonLabel(
              t(ctx, 'admin_bank_cards_bank_auto_button', { bank: autoBank }),
              56
            ),
            `adm:bc:setbnk:${id}:auto`
          ).row();
        }
        kb.text(t(ctx, 'admin_bank_cards_bank_skip_button'), `adm:bc:setbnk:${id}:skip`).row();
      } else if (field === 'cap') {
        kb.text(t(ctx, 'admin_bank_cards_cap_unlimited_button'), `adm:bc:setcap:${id}:0`).row();
        for (let i = 0; i < DAILY_CAP_PRESETS.length; i += 2) {
          const a = DAILY_CAP_PRESETS[i]!;
          kb.text(
            `${localizedNumber(a, ctx)} ${t(ctx, 'currency_toman')}`,
            `adm:bc:setcap:${id}:${a}`
          );
          const b = DAILY_CAP_PRESETS[i + 1];
          if (b !== undefined) {
            kb.text(
              `${localizedNumber(b, ctx)} ${t(ctx, 'currency_toman')}`,
              `adm:bc:setcap:${id}:${b}`
            );
          }
          kb.row();
        }
      }
    });
    await startAdminInput(ctx, {
      kind: 'bc:edit_field',
      payload: { id, field },
      returnRoute: `adm:bc:v:${id}`,
      promptText: buildAdminPromptScreen({
        emoji: '💳',
        title: t(ctx, 'admin_bank_cards_detail_title'),
        body: t(ctx, promptKeyMap[field]!),
      }),
      keyboard,
    });
  });

  registerAdminRoute(/^adm:bc:setbnk:([a-zA-Z0-9_-]{1,64}):(auto|skip)$/u, async (ctx, match) => {
    const id = match![1]!;
    const mode = match![2]!;
    const { cards } = await loadBankCardsSnapshot(ctx);
    const list = cards.map(stripCardStatus).map((c) => {
      if (c.id !== id) return c;
      const autoBank =
        mode === 'auto'
          ? detectIranianBankName(c.cardNumber, resolveContextLocale(ctx))
          : undefined;
      const updated: BankCardConfig = {
        id: c.id,
        cardNumber: c.cardNumber,
        cardHolder: c.cardHolder,
        enabled: c.enabled,
        dailyCapToman: c.dailyCapToman ?? null,
        ...(Array.isArray(c.allowedGroupIds) && c.allowedGroupIds.length > 0
          ? { allowedGroupIds: [...c.allowedGroupIds] }
          : {}),
      };
      if (autoBank) updated.bankName = autoBank;
      return updated;
    });
    await persistBankCards(ctx, list);
    await renderBankCardDetailScreen(ctx, id, {
      tone: 'success',
      text: t(ctx, 'admin_setting_saved_title'),
    });
  });

  registerAdminRoute(/^adm:bc:setcap:([a-zA-Z0-9_-]{1,64}):(\d+)$/u, async (ctx, match) => {
    const id = match![1]!;
    const raw = Number(match![2]);
    const cap = raw === 0 ? null : raw;
    const { cards } = await loadBankCardsSnapshot(ctx);
    await persistBankCards(
      ctx,
      cards.map(stripCardStatus).map((c) => (c.id === id ? { ...c, dailyCapToman: cap } : c))
    );
    await renderBankCardDetailScreen(ctx, id, {
      tone: 'success',
      text: t(ctx, 'admin_setting_saved_title'),
    });
  });

  registerAdminInputHandler('bc:edit_field', async (ctx, rawText, state) => {
    const id = String(state.payload?.id ?? '');
    const field = String(state.payload?.field ?? '');
    const { cards } = await loadBankCardsSnapshot(ctx);
    const list = cards.map(stripCardStatus);
    const promptKeyMap: Record<string, string> = {
      num: 'admin_bank_cards_prompt_number',
      hld: 'admin_bank_cards_prompt_holder',
      bnk: 'admin_bank_cards_prompt_bank',
      cap: 'admin_bank_cards_prompt_cap',
    };
    const retry = (errKey: string) => ({
      status: 'retry' as const,
      promptText: buildAdminPromptScreen({
        emoji: '💳',
        title: t(ctx, 'admin_bank_cards_detail_title'),
        body: t(ctx, promptKeyMap[field] ?? 'admin_bank_cards_prompt_number'),
        error: t(ctx, errKey),
      }),
    });

    if (field === 'num') {
      const normalized = normalizeCardNumber(rawText);
      if (!isValidBankCardNumber(normalized)) return retry('admin_setting_card_invalid');
      if (hasDuplicateCardNumber(list, normalized, id))
        return retry('admin_bank_cards_duplicate_number');
      await persistBankCards(
        ctx,
        list.map((c) => (c.id === id ? { ...c, cardNumber: normalized } : c))
      );
    } else if (field === 'hld') {
      const holder = rawText.trim();
      if (holder.length < 1 || holder.length > 120) return retry('admin_bank_cards_holder_invalid');
      await persistBankCards(
        ctx,
        list.map((c) => (c.id === id ? { ...c, cardHolder: holder } : c))
      );
    } else if (field === 'bnk') {
      const bank = rawText.trim();
      if (bank.length > 60) return retry('admin_bank_cards_bank_invalid');
      await persistBankCards(
        ctx,
        list.map((c) => {
          if (c.id !== id) return c;
          const updated: BankCardConfig = {
            id: c.id,
            cardNumber: c.cardNumber,
            cardHolder: c.cardHolder,
            enabled: c.enabled,
            dailyCapToman: c.dailyCapToman ?? null,
            ...(Array.isArray(c.allowedGroupIds) && c.allowedGroupIds.length > 0
              ? { allowedGroupIds: [...c.allowedGroupIds] }
              : {}),
          };
          if (bank) updated.bankName = bank;
          return updated;
        })
      );
    } else if (field === 'cap') {
      const norm = normalizeInputDigits(rawText.trim());
      if (norm === '0' || rawText.trim() === '-' || rawText.trim().toLowerCase() === 'unlimited') {
        await persistBankCards(
          ctx,
          list.map((c) => (c.id === id ? { ...c, dailyCapToman: null } : c))
        );
      } else if (/^\d+$/u.test(norm) && Number.isSafeInteger(Number(norm)) && Number(norm) > 0) {
        await persistBankCards(
          ctx,
          list.map((c) => (c.id === id ? { ...c, dailyCapToman: Number(norm) } : c))
        );
      } else {
        return retry('admin_bank_cards_cap_invalid');
      }
    }
    return {
      status: 'done',
      redirectRoute: `adm:bc:v:${id}`,
      notice: { tone: 'success', text: t(ctx, 'admin_setting_saved_title') },
    };
  });

  registerAdminRoute(/^adm:bc:grp:([a-zA-Z0-9_-]{1,40})$/u, async (ctx, match, notice) => {
    const id = match![1]!;
    if (!ctx.services) return;
    const isFa = resolveContextLocale(ctx) === 'fa';
    const { cards } = await loadBankCardsSnapshot(ctx);
    const card = cards.find((c) => c.id === id);
    if (!card) {
      await renderBankCardsListScreen(ctx, 1);
      return;
    }
    const groups = (await ctx.services.userGroupService?.listGroups?.().catch(() => [])) ?? [];
    const selected = new Set(card.allowedGroupIds ?? []);
    const text = buildAdminScreen({
      emoji: '👑',
      title: isFa ? 'گروه‌های VIP مجاز کارت' : 'VIP Allowed Groups for Card',
      breadcrumb: buildBreadcrumb(
        t(ctx, 'admin_sales_bank_cards_title'),
        maskCardNumberShort(card.cardNumber),
        'VIP'
      ),
      notice,
      sections: [
        {
          fields: [
            {
              label: isFa ? 'وضعیت فعلی' : 'Current Scope',
              value:
                selected.size === 0
                  ? isFa
                    ? '🌐 استخر عمومی (برای همهٔ کاربران قابل استفاده)'
                    : '🌐 Public pool (available to all users)'
                  : isFa
                    ? `👑 اختصاصی برای ${localizedNumber(selected.size, ctx)} گروه انتخاب‌شده`
                    : `👑 Restricted to ${selected.size} selected group(s)`,
            },
          ],
        },
      ],
      footer: isFa
        ? 'با انتخاب یک یا چند گروه، این کارت فقط برای اعضای همان گروه‌ها نمایش داده می‌شود.'
        : 'Selecting groups restricts this card exclusively to members of those groups.',
    });
    const kb = new InlineKeyboard();
    groups.forEach((g, gIdx) => {
      const active = selected.has(g.id);
      kb.text(
        `${active ? '✅' : '⬜'} ${truncateButtonLabel(g.name, 22)}`,
        `adm:bc:gt:${id}:${gIdx}`
      );
      if (gIdx % 2 === 1 || gIdx === groups.length - 1) kb.row();
    });
    if (selected.size > 0) {
      kb.text(
        isFa ? '🌐 تبدیل به کارت عمومی (حذف محدودیت)' : '🌐 Make Public (Clear Groups)',
        `adm:bc:gclr:${id}`
      ).row();
    }
    appendAdminFooterNav(kb, ctx, {
      backCallback: `adm:bc:v:${id}`,
      backLabel: isFa ? 'بازگشت به کارت' : 'Back to Card',
      showHome: true,
    });
    await renderScreen(ctx, text, { parse_mode: 'Markdown', reply_markup: kb });
  });

  registerAdminRoute(/^adm:bc:gt:([a-zA-Z0-9_-]{1,40}):(\d+)$/u, async (ctx, match) => {
    const id = match![1]!;
    const gIdx = Number(match![2] ?? -1);
    if (!ctx.services) return;
    const groups = (await ctx.services.userGroupService?.listGroups?.().catch(() => [])) ?? [];
    const targetGroup = groups[gIdx];
    const { cards } = await loadBankCardsSnapshot(ctx);
    if (targetGroup) {
      const nextCards = cards.map(stripCardStatus).map((c) => {
        if (c.id !== id) return c;
        const set = new Set(c.allowedGroupIds ?? []);
        if (set.has(targetGroup.id)) set.delete(targetGroup.id);
        else set.add(targetGroup.id);
        const arr = Array.from(set);
        const next: BankCardConfig = { ...c };
        if (arr.length > 0) next.allowedGroupIds = arr;
        else delete next.allowedGroupIds;
        return next;
      });
      await persistBankCards(ctx, nextCards);
    }
    await renderBankCardDetailScreen(ctx, id, {
      tone: 'success',
      text: t(ctx, 'admin_setting_saved_title'),
    });
  });

  registerAdminRoute(/^adm:bc:gclr:([a-zA-Z0-9_-]{1,40})$/u, async (ctx, match) => {
    const id = match![1]!;
    const { cards } = await loadBankCardsSnapshot(ctx);
    const nextCards = cards.map(stripCardStatus).map((c) => {
      if (c.id !== id) return c;
      const next: BankCardConfig = { ...c };
      delete next.allowedGroupIds;
      return next;
    });
    await persistBankCards(ctx, nextCards);
    await renderBankCardDetailScreen(ctx, id, {
      tone: 'success',
      text: t(ctx, 'admin_setting_saved_title'),
    });
  });

  // Add new bank card via non-blocking draft + adminInput
  registerAdminRoute('adm:bc:add', async (ctx) => {
    const { cards } = await loadBankCardsSnapshot(ctx);
    if (cards.length >= MAX_BANK_CARDS) {
      await renderBankCardsListScreen(ctx, 1, {
        tone: 'warning',
        text: t(ctx, 'admin_bank_cards_limit_reached', {
          count: localizedNumber(MAX_BANK_CARDS, ctx),
        }),
      });
      return;
    }
    if (ctx.session) ctx.session.adminDraft = { kind: 'bc_add' } satisfies BankCardDraft;
    await startAdminInput(ctx, {
      kind: 'bc:add:step',
      payload: { step: 'num' },
      returnRoute: 'adm:bc:p:1',
      promptText: buildAdminPromptScreen({
        emoji: '💳',
        title: t(ctx, 'admin_sales_bank_cards_add_button'),
        body: t(ctx, 'admin_bank_cards_prompt_number'),
      }),
    });
  });

  registerAdminRoute('adm:bc:luhn:ok', async (ctx) => {
    await startAdminInput(ctx, {
      kind: 'bc:add:step',
      payload: { step: 'hld' },
      returnRoute: 'adm:bc:p:1',
      promptText: buildAdminPromptScreen({
        emoji: '👤',
        title: t(ctx, 'admin_setting_card_holder'),
        body: t(ctx, 'admin_bank_cards_prompt_holder'),
      }),
    });
  });

  registerAdminInputHandler('bc:add:step', async (ctx, rawText, state) => {
    const step = String(state.payload?.step ?? 'num');
    const draft = (ctx.session?.adminDraft as BankCardDraft | undefined) ?? { kind: 'bc_add' };
    const { cards } = await loadBankCardsSnapshot(ctx);
    const rawList = cards.map(stripCardStatus);

    if (step === 'num') {
      const normalized = normalizeCardNumber(rawText);
      if (!isValidBankCardNumber(normalized)) {
        return {
          status: 'retry',
          promptText: buildAdminPromptScreen({
            emoji: '💳',
            title: t(ctx, 'admin_setting_card_number'),
            body: t(ctx, 'admin_bank_cards_prompt_number'),
            error: t(ctx, 'admin_setting_card_invalid'),
          }),
        };
      }
      if (hasDuplicateCardNumber(rawList, normalized)) {
        return {
          status: 'retry',
          promptText: buildAdminPromptScreen({
            emoji: '💳',
            title: t(ctx, 'admin_setting_card_number'),
            body: t(ctx, 'admin_bank_cards_prompt_number'),
            error: t(ctx, 'admin_bank_cards_duplicate_number'),
          }),
        };
      }
      draft.cardNumber = normalized;
      if (ctx.session) ctx.session.adminDraft = draft as unknown as Record<string, unknown>;
      if (normalized.length === 16 && !isValidLuhnCardNumber(normalized)) {
        await renderScreen(
          ctx,
          buildAdminScreen({
            emoji: '🔎',
            title: t(ctx, 'admin_bank_cards_luhn_warning_title'),
            footer: tm(
              ctx,
              'admin_bank_cards_luhn_warning_body',
              { card: sanitizeTelegramInlineCode(formatCardNumberGrouped(normalized)) },
              ['card']
            ),
          }),
          {
            parse_mode: 'Markdown',
            reply_markup: buildAdminConfirmKeyboard(ctx, {
              confirmCallback: 'adm:bc:luhn:ok',
              cancelCallback: 'adm:bc:add',
              confirmLabel: t(ctx, 'admin_bank_cards_luhn_confirm_button'),
              cancelLabel: t(ctx, 'admin_bank_cards_luhn_retry_button'),
            }),
          }
        );
        return { status: 'handled' };
      }
      await startAdminInput(ctx, {
        kind: 'bc:add:step',
        payload: { step: 'hld' },
        returnRoute: 'adm:bc:p:1',
        promptText: buildAdminPromptScreen({
          emoji: '👤',
          title: t(ctx, 'admin_setting_card_holder'),
          body: t(ctx, 'admin_bank_cards_prompt_holder'),
        }),
      });
      return { status: 'handled' };
    }

    const holder = rawText.trim();
    if (holder.length < 1 || holder.length > 120) {
      return {
        status: 'retry',
        promptText: buildAdminPromptScreen({
          emoji: '👤',
          title: t(ctx, 'admin_setting_card_holder'),
          body: t(ctx, 'admin_bank_cards_prompt_holder'),
          error: t(ctx, 'admin_bank_cards_holder_invalid'),
        }),
      };
    }
    const cardNumber = draft.cardNumber ?? '';
    const autoBank = detectIranianBankName(cardNumber, resolveContextLocale(ctx));
    const created: BankCardConfig = {
      id: generateBankCardId(rawList),
      cardNumber,
      cardHolder: holder,
      enabled: true,
      dailyCapToman: null,
      ...(autoBank ? { bankName: autoBank } : {}),
    };
    await persistBankCards(ctx, [...rawList, created]);
    if (ctx.session) delete ctx.session.adminDraft;
    return {
      status: 'done',
      redirectRoute: `adm:bc:v:${created.id}`,
      notice: { tone: 'success', text: t(ctx, 'admin_setting_saved_title') },
    };
  });

  void buildAdminEmptyState;
}
