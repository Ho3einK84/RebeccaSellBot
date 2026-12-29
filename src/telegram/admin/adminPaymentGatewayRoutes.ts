/**
 * Stateless Admin routes for automated wallet payment gateways:
 *  - `adm:pg:fa*` — ForApp automated bank SMS verification & unmatched deposits queue
 *  - `adm:pg:np*` — NOWPayments crypto gateway configuration & connection diagnostics
 *
 * Security: All gateway secret inputs (NOWPayments API Key & IPN Secret) use one-shot
 * non-blocking `startAdminInput` handlers whose middleware deletes the admin's message
 * immediately and never passes secrets through grammY Conversation replay storage.
 */
import crypto from 'node:crypto';
import { InlineKeyboard } from 'grammy';
import {
  AutomatedPaymentError,
  formatPaymentOrderShortId,
  parseForAppDepositNote,
  type EnrichedForAppDeposit,
  type ForAppDepositCandidate,
} from '../../domain/services/AutomatedPaymentService.js';
import {
  localizedDateTime,
  localizedNumber,
  normalizeInputDigits,
  resolveContextLocale,
  t,
} from '../locale.js';
import { escapeTelegramMarkdown, sanitizeTelegramInlineCode } from '../rendering.js';
import {
  buildAdminEmptyState,
  buildAdminPromptScreen,
  buildAdminScreen,
  buildBreadcrumb,
  buildStatusBadge,
  rememberArtifactMessage,
  renderScreen,
  withUiMessageRole,
  type AdminScreenNotice,
} from '../ui.js';
import type { MenuContext } from '../types.js';
import {
  appendAdminFooterNav,
  appendAdminPagination,
  buildAdminConfirmKeyboard,
  markAdminContext,
} from './adminNav.js';
import { callbackData } from '../callbackData.js';
import { registerAdminRoute } from './adminRouter.js';
import {
  adminInputCancelKeyboard,
  registerAdminInputHandler,
  startAdminInput,
} from './adminInput.js';
import { truncateButtonLabel } from './settings/presentation.js';
import {
  deleteOrderTelegramMessages,
  localizeForAppCorrelationReason,
  sendAutomatedTopupSuccessNotification,
} from '../features/admin/adminNotifications.js';

const DEPOSITS_PAGE_SIZE = 5;
const FORAPP_GITHUB_URL = 'https://github.com/erfjab/forapp';
type TelegramDepositFilter = 'unmatched' | 'matched' | 'dismissed' | 'all';

function formatCandidateDisplay(cand: {
  firstName?: string | null;
  lastName?: string | null;
  username?: string | null;
  telegramId: number;
}): string {
  const full = [cand.firstName, cand.lastName].filter(Boolean).join(' ').trim();
  if (full && cand.username) return `${full} (@${cand.username})`;
  if (full) return full;
  if (cand.username) return `@${cand.username}`;
  return String(cand.telegramId);
}

function formatDeltaLabel(ctx: MenuContext, seconds: number): string {
  const locale = resolveContextLocale(ctx);
  const safe = Math.max(0, Math.round(seconds));
  if (safe < 60) {
    return locale === 'fa' ? `${localizedNumber(safe, ctx)} ثانیه بعد` : `${safe}s after`;
  }
  const mins = Math.floor(safe / 60);
  if (mins < 60) {
    return locale === 'fa' ? `${localizedNumber(mins, ctx)} دقیقه بعد` : `${mins}m after`;
  }
  const hrs = Math.floor(mins / 60);
  const rem = mins % 60;
  if (locale === 'fa') {
    return rem > 0
      ? `${localizedNumber(hrs, ctx)} ساعت و ${localizedNumber(rem, ctx)} دقیقه بعد`
      : `${localizedNumber(hrs, ctx)} ساعت بعد`;
  }
  return rem > 0 ? `${hrs}h ${rem}m after` : `${hrs}h after`;
}

function localizeDepositStatus(ctx: MenuContext, status: string): string {
  switch (status) {
    case 'matched':
      return t(ctx, 'admin_forapp_status_matched');
    case 'manual_matched':
      return t(ctx, 'admin_forapp_status_manual');
    case 'unmatched':
      return t(ctx, 'admin_forapp_status_unmatched');
    case 'dismissed':
      return t(ctx, 'admin_forapp_status_dismissed');
    default:
      return t(ctx, 'admin_forapp_status_ignored');
  }
}

function parseBoundedInt(raw: string, min: number, max: number): number | null {
  const cleaned = normalizeInputDigits(raw)
    .replace(/[,_،٬\s]/gu, '')
    .trim();
  if (!/^\d+$/u.test(cleaned)) return null;
  const num = Number(cleaned);
  if (!Number.isSafeInteger(num) || num < min || num > max) return null;
  return num;
}

export function localizeAutomatedPaymentError(ctx: MenuContext, code: string): string {
  switch (code) {
    case 'DEPOSIT_NOT_FOUND':
      return t(ctx, 'admin_forapp_deposit_not_found');
    case 'DEPOSIT_NOT_UNMATCHED':
      return t(ctx, 'admin_forapp_err_deposit_not_unmatched');
    case 'DEPOSIT_IGNORED':
    case 'DEPOSIT_IS_IGNORED':
      return t(ctx, 'admin_forapp_err_deposit_ignored');
    case 'DEPOSIT_ALREADY_MATCHED':
      return t(ctx, 'admin_forapp_err_deposit_already_matched');
    case 'ORDER_ALREADY_COMPLETED':
    case 'ORDER_ALREADY_CREDITED':
    case 'RECEIPT_ALREADY_APPROVED':
      return t(ctx, 'admin_forapp_err_already_credited');
    case 'INVALID_DEPOSIT_AMOUNT':
    case 'INVALID_CREDIT_AMOUNT':
      return t(ctx, 'admin_forapp_err_invalid_amount');
    case 'INVALID_TARGET_USER':
    case 'USER_NOT_FOUND':
      return t(ctx, 'admin_user_not_found');
    case 'INVALID_ADMIN':
      return t(ctx, 'access_denied');
    default:
      return t(ctx, 'operation_failed');
  }
}

// ── 1. ForApp Automated Card-to-Card (`adm:pg:fa`) ───────────────────────────

export async function renderForAppSettingsScreen(
  ctx: MenuContext,
  notice?: AdminScreenNotice
): Promise<void> {
  if (!ctx.services?.automatedPaymentService) return;
  markAdminContext(ctx);
  const cfg = await ctx.services.automatedPaymentService.getForAppAdminConfig();
  const currency = t(ctx, 'currency_toman');
  const stats = cfg.stats;

  const sections: Array<{
    emoji?: string;
    title?: string;
    fields: Array<{ label?: string; value: string }>;
  }> = [
    {
      emoji: '🔐',
      title: t(ctx, 'admin_forapp_connection_section'),
      fields: [
        {
          label: t(ctx, 'admin_forapp_api_key_label'),
          value: cfg.apiKeyConfigured
            ? `${t(ctx, 'admin_auto_pay_configured')} (\`${sanitizeTelegramInlineCode(cfg.apiKeyMasked ?? '••••')}\`)`
            : t(ctx, 'admin_auto_pay_not_configured'),
        },
        {
          label: t(ctx, 'admin_forapp_webhook_url_label'),
          value: cfg.webhookUrl
            ? `\`${sanitizeTelegramInlineCode(cfg.webhookUrl)}\``
            : t(ctx, 'admin_forapp_webhook_missing_hint'),
        },
        {
          label: t(ctx, 'admin_forapp_expiry_label'),
          value: `${localizedNumber(cfg.orderExpiryMinutes, ctx)} ${t(ctx, 'admin_auto_pay_minutes_unit')}`,
        },
        {
          label: t(ctx, 'admin_forapp_round_auto_label'),
          value: cfg.autoMatchRoundAmount
            ? t(ctx, 'admin_forapp_round_auto_on')
            : t(ctx, 'admin_forapp_round_auto_off'),
        },
      ],
    },
  ];

  const statsFields: Array<{ label: string; value: string }> = [
    {
      label: t(ctx, 'admin_forapp_unmatched_label'),
      value:
        cfg.unmatchedCount > 0
          ? buildStatusBadge(ctx, 'warning', localizedNumber(cfg.unmatchedCount, ctx))
          : localizedNumber(0, ctx),
    },
  ];
  if (stats) {
    statsFields.push(
      {
        label: t(ctx, 'admin_forapp_stats_24h_label'),
        value: localizedNumber(stats.matched24h, ctx),
      },
      {
        label: t(ctx, 'admin_forapp_stats_7d_label'),
        value: `${localizedNumber(stats.matched7d + stats.manualMatched7d, ctx)} (${localizedNumber(stats.totalVolume7dToman, ctx)} ${currency})`,
      },
      {
        label: t(ctx, 'admin_forapp_last_webhook_label'),
        value: stats.lastWebhookAt
          ? localizedDateTime(new Date(stats.lastWebhookAt), ctx)
          : t(ctx, 'admin_forapp_last_webhook_never'),
      }
    );
  }
  sections.push({
    emoji: '📊',
    title: t(ctx, 'admin_forapp_stats_section'),
    fields: statsFields,
  });

  const text = buildAdminScreen({
    emoji: '⚡',
    title: t(ctx, 'admin_forapp_title'),
    subtitle: t(ctx, 'admin_forapp_subtitle'),
    breadcrumb: buildBreadcrumb(
      t(ctx, 'admin_menu_settings'),
      t(ctx, 'admin_cfg_payment_button'),
      t(ctx, 'admin_forapp_title')
    ),
    notice,
    primary: {
      emoji: cfg.enabled ? '🟢' : '⚪',
      label: t(ctx, 'admin_forapp_title'),
      value: buildStatusBadge(ctx, cfg.enabled ? 'active' : 'inactive'),
      inline: true,
    },
    sections,
    footer: t(ctx, 'admin_forapp_about_short'),
  });

  const unmatchedBadge =
    cfg.unmatchedCount > 0 ? ` (${localizedNumber(cfg.unmatchedCount, ctx)})` : '';

  const kb = new InlineKeyboard()
    .text(
      truncateButtonLabel(`${t(ctx, 'admin_forapp_toggle_short')}: ${cfg.enabled ? '🟢' : '⚪'}`),
      'adm:pg:fa:tg'
    )
    .text(
      truncateButtonLabel(
        `${t(ctx, 'admin_forapp_round_auto_btn')}: ${cfg.autoMatchRoundAmount ? '🟢' : '⚪'}`
      ),
      'adm:pg:fa:rm'
    )
    .row()
    .text(`${t(ctx, 'admin_forapp_unmatched_button')}${unmatchedBadge}`, 'adm:pg:fad:1')
    .text(t(ctx, 'admin_forapp_history_button'), 'adm:pg:fad:l:matched:1')
    .row()
    .text(t(ctx, 'admin_forapp_edit_expiry_button'), 'adm:pg:fa:exp')
    .text(t(ctx, 'admin_forapp_rotate_key_button'), 'adm:pg:fa:rot')
    .row()
    .text(t(ctx, 'admin_forapp_guide_button'), 'adm:pg:fa:guide')
    .url(t(ctx, 'admin_forapp_github_button'), FORAPP_GITHUB_URL)
    .row();
  appendAdminFooterNav(kb, ctx, {
    backCallback: 'adm:cfg:pay',
    backLabel: `‹ ${t(ctx, 'admin_cfg_payment_button')}`,
    showHome: true,
  });

  await renderScreen(ctx, text, { parse_mode: 'Markdown', reply_markup: kb });
}

export async function renderForAppGuideScreen(ctx: MenuContext): Promise<void> {
  if (!ctx.services?.automatedPaymentService) return;
  markAdminContext(ctx);
  const cfg = await ctx.services.automatedPaymentService.getForAppAdminConfig();

  const text = buildAdminScreen({
    emoji: '📖',
    title: t(ctx, 'admin_forapp_guide_title'),
    subtitle: t(ctx, 'admin_forapp_guide_subtitle'),
    breadcrumb: buildBreadcrumb(
      t(ctx, 'admin_cfg_payment_button'),
      t(ctx, 'admin_forapp_title'),
      t(ctx, 'admin_forapp_guide_title')
    ),
    sections: [
      {
        emoji: '💡',
        title: t(ctx, 'admin_forapp_guide_what_title'),
        fields: [{ value: t(ctx, 'admin_forapp_guide_what_body'), bullet: '' }],
      },
      {
        emoji: '🛠️',
        title: t(ctx, 'admin_forapp_guide_steps_title'),
        fields: [{ value: t(ctx, 'admin_forapp_guide_steps_body'), bullet: '' }],
      },
      {
        emoji: '🌐',
        title: t(ctx, 'admin_forapp_webhook_url_label'),
        fields: [
          {
            label: t(ctx, 'admin_forapp_webhook_url_label'),
            value: cfg.webhookUrl
              ? `\`${sanitizeTelegramInlineCode(cfg.webhookUrl)}\``
              : t(ctx, 'admin_forapp_webhook_missing_hint'),
          },
        ],
      },
    ],
  });

  const kb = new InlineKeyboard()
    .url(t(ctx, 'admin_forapp_github_button'), FORAPP_GITHUB_URL)
    .row();
  appendAdminFooterNav(kb, ctx, {
    backCallback: 'adm:pg:fa',
    backLabel: `‹ ${t(ctx, 'admin_forapp_title')}`,
    showHome: true,
  });

  await renderScreen(ctx, text, { parse_mode: 'Markdown', reply_markup: kb });
}

// ── 2. ForApp Deposits Queue & Smart Match (`adm:pg:fad:*`) ──────────────────

export async function renderForAppDepositsListScreen(
  ctx: MenuContext,
  page = 1,
  filter: TelegramDepositFilter = 'unmatched',
  notice?: AdminScreenNotice
): Promise<void> {
  if (!ctx.services?.automatedPaymentService) return;
  markAdminContext(ctx);
  const res = await ctx.services.automatedPaymentService.listForAppDeposits({
    page,
    pageSize: DEPOSITS_PAGE_SIZE,
    status: filter,
  });
  const currency = t(ctx, 'currency_toman');
  const rialUnit = t(ctx, 'currency_rial');
  const counts = res.counts ?? {
    unmatched: res.unmatchedCount,
    matched: 0,
    dismissed: 0,
    ignored: 0,
    all: res.total,
  };

  const tabLabel = (id: TelegramDepositFilter, label: string, count?: number): string => {
    const suffix = count && count > 0 ? ` (${localizedNumber(count, ctx)})` : '';
    return filter === id ? `• ${label}${suffix} •` : `${label}${suffix}`;
  };

  const buildFilterRow = (kb: InlineKeyboard): void => {
    kb.text(
      tabLabel('unmatched', t(ctx, 'admin_forapp_filter_unmatched'), counts.unmatched),
      'adm:pg:fad:l:unmatched:1'
    )
      .text(tabLabel('matched', t(ctx, 'admin_forapp_filter_matched')), 'adm:pg:fad:l:matched:1')
      .text(tabLabel('all', t(ctx, 'admin_forapp_filter_all')), 'adm:pg:fad:l:all:1')
      .row();
  };

  const titleKey =
    filter === 'unmatched'
      ? 'admin_forapp_unmatched_title'
      : filter === 'matched'
        ? 'admin_forapp_history_title'
        : 'admin_forapp_all_deposits_title';

  if (res.items.length === 0) {
    const kb = new InlineKeyboard();
    buildFilterRow(kb);
    appendAdminFooterNav(kb, ctx, {
      backCallback: 'adm:pg:fa',
      backLabel: `‹ ${t(ctx, 'admin_forapp_title')}`,
      showHome: true,
    });
    await renderScreen(
      ctx,
      buildAdminEmptyState('📥', t(ctx, titleKey), t(ctx, 'admin_forapp_unmatched_empty'), {
        breadcrumb: buildBreadcrumb(
          t(ctx, 'admin_cfg_payment_button'),
          t(ctx, 'admin_forapp_title'),
          t(ctx, titleKey)
        ),
        notice,
      }),
      { parse_mode: 'Markdown', reply_markup: kb }
    );
    return;
  }

  const text = buildAdminScreen({
    emoji: filter === 'unmatched' ? '📥' : '📜',
    title: t(ctx, titleKey),
    breadcrumb: buildBreadcrumb(
      t(ctx, 'admin_cfg_payment_button'),
      t(ctx, 'admin_forapp_title'),
      t(ctx, titleKey)
    ),
    notice,
    sections: [
      {
        fields: res.items.map((dep) => {
          const amountLabel =
            dep.amountToman !== null
              ? `${localizedNumber(dep.amountToman, ctx)} ${currency}`
              : `${localizedNumber(dep.amountRial, ctx)} ${rialUnit}`;
          const candidate = dep.candidates?.[0];
          const hint =
            dep.status === 'unmatched' && candidate
              ? ` · 🎯 ${escapeTelegramMarkdown(formatCandidateDisplay(candidate))}`
              : dep.matchedUser
                ? ` · ${escapeTelegramMarkdown(formatCandidateDisplay(dep.matchedUser))}`
                : filter !== 'unmatched'
                  ? ` · ${localizeDepositStatus(ctx, dep.status)}`
                  : '';
          return {
            label: `#${formatPaymentOrderShortId(dep.id)}`,
            value: `${amountLabel}${dep.bank ? ` · ${escapeTelegramMarkdown(dep.bank)}` : ''}${hint}`,
          };
        }),
      },
    ],
  });

  const kb = new InlineKeyboard();
  buildFilterRow(kb);
  for (const dep of res.items) {
    const amountLabel =
      dep.amountToman !== null
        ? `${localizedNumber(dep.amountToman, ctx)} ${currency}`
        : `${localizedNumber(dep.amountRial, ctx)} ${rialUnit}`;
    const candidate = dep.candidates?.[0];
    const badge =
      dep.status === 'unmatched' && candidate ? ` · 🎯 ${formatCandidateDisplay(candidate)}` : '';
    kb.text(
      truncateButtonLabel(`#${formatPaymentOrderShortId(dep.id)} · ${amountLabel}${badge}`),
      callbackData('adm', 'pg', 'fad', 'v', dep.id)
    ).row();
  }
  appendAdminPagination(kb, ctx, {
    page: res.page,
    totalPages: res.totalPages,
    pageCallback: (p) =>
      filter === 'unmatched' ? `adm:pg:fad:${p}` : `adm:pg:fad:l:${filter}:${p}`,
  });
  appendAdminFooterNav(kb, ctx, {
    backCallback: 'adm:pg:fa',
    backLabel: `‹ ${t(ctx, 'admin_forapp_title')}`,
    showHome: true,
  });

  await renderScreen(ctx, text, { parse_mode: 'Markdown', reply_markup: kb });
}

export async function renderForAppUnmatchedListScreen(
  ctx: MenuContext,
  page = 1,
  notice?: AdminScreenNotice
): Promise<void> {
  await renderForAppDepositsListScreen(ctx, page, 'unmatched', notice);
}

async function loadEnrichedForAppDeposit(
  ctx: MenuContext,
  depositId: string
): Promise<EnrichedForAppDeposit | null> {
  const svc = ctx.services?.automatedPaymentService;
  if (!svc) return null;
  if (typeof svc.getForAppDepositDetail === 'function') {
    const detail = await svc.getForAppDepositDetail(depositId);
    if (detail) return detail;
  }
  const raw = await svc.getForAppDepositById(depositId);
  if (!raw) return null;
  const parsed = parseForAppDepositNote(raw.note);
  return {
    ...raw,
    correlationReason: parsed.reason,
    relatedOrderId: raw.matchedOrderId ?? parsed.orderId,
    candidates: [],
    matchedUser: raw.matchedTelegramId
      ? { telegramId: raw.matchedTelegramId, firstName: null, lastName: null, username: null }
      : null,
  };
}

export async function renderForAppDepositDetailScreen(
  ctx: MenuContext,
  depositId: string,
  notice?: AdminScreenNotice
): Promise<void> {
  if (!ctx.services?.automatedPaymentService) return;
  markAdminContext(ctx);
  const dep = await loadEnrichedForAppDeposit(ctx, depositId);
  if (!dep) {
    await renderForAppUnmatchedListScreen(ctx, 1, {
      tone: 'warning',
      text: t(ctx, 'admin_forapp_deposit_not_found'),
    });
    return;
  }

  const currency = t(ctx, 'currency_toman');
  const rialUnit = t(ctx, 'currency_rial');
  const locale = resolveContextLocale(ctx);
  const reasonLabel = ctx.services.translationService
    ? localizeForAppCorrelationReason(
        ctx.services.translationService,
        locale,
        dep.correlationReason
      )
    : null;

  const fields: Array<{ label: string; value: string }> = [
    {
      label: t(ctx, 'admin_forapp_deposit_id_label'),
      value: `\`#${formatPaymentOrderShortId(dep.id)}\``,
    },
    {
      label: t(ctx, 'admin_forapp_deposit_status_label'),
      value: localizeDepositStatus(ctx, dep.status),
    },
    {
      label: t(ctx, 'forapp_exact_rial_label'),
      value: `${localizedNumber(dep.amountRial, ctx)} ${rialUnit}`,
    },
  ];
  if (dep.bank) {
    fields.push({
      label: t(ctx, 'topup_card_bank_label'),
      value: escapeTelegramMarkdown(dep.bank),
    });
  }
  if (dep.sender) {
    fields.push({
      label: t(ctx, 'admin_forapp_sender_label'),
      value: `\`${sanitizeTelegramInlineCode(dep.sender)}\``,
    });
  }
  fields.push({
    label: t(ctx, 'wallet_pending_submitted'),
    value: localizedDateTime(new Date(dep.receivedAt ?? dep.createdAt), ctx),
  });
  if (dep.matchedUser) {
    fields.push({
      label: t(ctx, 'admin_receipt_user_label'),
      value: `${escapeTelegramMarkdown(formatCandidateDisplay(dep.matchedUser))} (\`${dep.matchedUser.telegramId}\`)`,
    });
  }
  if (dep.rawBody) {
    fields.push({
      label: t(ctx, 'admin_forapp_deposit_sms_label'),
      value: escapeTelegramMarkdown(dep.rawBody.slice(0, 260)),
    });
  }

  const sections: Array<{
    emoji?: string;
    title?: string;
    fields: Array<{ label?: string; value: string }>;
  }> = [{ fields }];

  const candidates: ForAppDepositCandidate[] = dep.candidates ?? [];
  if (dep.status === 'unmatched' && candidates.length > 0) {
    sections.push({
      emoji: '🎯',
      title: t(ctx, 'admin_forapp_smart_suggestion_title'),
      fields: candidates.slice(0, 3).map((cand, idx) => {
        const displayName = formatCandidateDisplay(cand);
        const timing = formatDeltaLabel(ctx, cand.deltaSeconds);
        const reqFmt = localizedNumber(cand.requestedAmount, ctx);
        const payFmt = localizedNumber(cand.payableAmount, ctx);
        const receiptNote = cand.hasPendingReceipt
          ? ` · ⚠️ ${t(ctx, 'admin_forapp_candidate_has_receipt')}`
          : '';
        return {
          label:
            candidates.length > 1
              ? `${t(ctx, 'admin_forapp_candidate_user_label')} #${localizedNumber(idx + 1, ctx)}`
              : t(ctx, 'admin_forapp_candidate_user_label'),
          value: `${escapeTelegramMarkdown(displayName)} (\`${cand.telegramId}\`)\n#${sanitizeTelegramInlineCode(cand.orderShortId)} · ${t(ctx, 'admin_forapp_compare_amounts', { requested: reqFmt, payable: payFmt, currency })} · ${timing}${receiptNote}`,
        };
      }),
    });
  }

  const effectiveNotice: AdminScreenNotice | undefined =
    notice ??
    (reasonLabel && dep.status === 'unmatched'
      ? { tone: 'warning', text: reasonLabel }
      : undefined);

  const text = buildAdminScreen({
    emoji: '📥',
    title: t(ctx, 'admin_forapp_deposit_detail_title'),
    breadcrumb: buildBreadcrumb(
      t(ctx, 'admin_forapp_title'),
      t(ctx, 'admin_forapp_unmatched_title'),
      `#${formatPaymentOrderShortId(dep.id)}`
    ),
    notice: effectiveNotice,
    primary: {
      emoji: '💰',
      label: t(ctx, 'admin_receipt_amount_label'),
      value:
        dep.amountToman !== null
          ? `${localizedNumber(dep.amountToman, ctx)} ${currency}`
          : `${localizedNumber(dep.amountRial, ctx)} ${rialUnit}`,
      inline: true,
      emphasizeValue: true,
    },
    sections,
  });

  const kb = new InlineKeyboard();
  if (dep.status === 'unmatched') {
    const quickPrefix = t(ctx, 'admin_forapp_quick_match_prefix');
    candidates.slice(0, 3).forEach((cand, idx) => {
      if (cand.hasApprovedReceipt) return;
      kb.text(
        truncateButtonLabel(`${quickPrefix} ${formatCandidateDisplay(cand)}`),
        callbackData('adm', 'pg', 'fad', 'qm', dep.id, idx)
      ).row();
    });
    kb.text(
      candidates.length > 0
        ? t(ctx, 'admin_forapp_deposit_match_other_button')
        : t(ctx, 'admin_forapp_deposit_match_button'),
      callbackData('adm', 'pg', 'fad', 'm', dep.id)
    ).row();
    kb.text(
      t(ctx, 'admin_forapp_deposit_dismiss_button'),
      callbackData('adm', 'pg', 'fad', 'd', dep.id)
    ).row();
  } else if (dep.matchedTelegramId) {
    kb.text(
      t(ctx, 'admin_receipt_view_user_button'),
      callbackData('adm', 'usr', 'v', dep.matchedTelegramId)
    ).row();
  }
  appendAdminFooterNav(kb, ctx, {
    backCallback: dep.status === 'unmatched' ? 'adm:pg:fad:1' : 'adm:pg:fad:l:matched:1',
    backLabel: `‹ ${t(ctx, dep.status === 'unmatched' ? 'admin_forapp_unmatched_title' : 'admin_forapp_history_title')}`,
    showHome: true,
  });

  await renderScreen(ctx, text, { parse_mode: 'Markdown', reply_markup: kb });
}

// ── 3. NOWPayments Crypto Gateway (`adm:pg:np`) ──────────────────────────────

export async function renderNowPaymentsSettingsScreen(
  ctx: MenuContext,
  notice?: AdminScreenNotice
): Promise<void> {
  if (!ctx.services?.automatedPaymentService) return;
  markAdminContext(ctx);
  const cfg = await ctx.services.automatedPaymentService.getNowPaymentsAdminConfig();
  const currency = t(ctx, 'currency_toman');

  const text = buildAdminScreen({
    emoji: '🪙',
    title: t(ctx, 'admin_nowpayments_title'),
    subtitle: t(ctx, 'admin_nowpayments_subtitle'),
    breadcrumb: buildBreadcrumb(
      t(ctx, 'admin_menu_settings'),
      t(ctx, 'admin_cfg_payment_button'),
      t(ctx, 'admin_nowpayments_title')
    ),
    notice,
    primary: {
      emoji: cfg.enabled ? '🟢' : '⚪',
      label: t(ctx, 'admin_nowpayments_title'),
      value: buildStatusBadge(ctx, cfg.enabled ? 'active' : 'inactive'),
      inline: true,
    },
    sections: [
      {
        emoji: '🔐',
        title: t(ctx, 'admin_nowpayments_title'),
        fields: [
          {
            label: t(ctx, 'admin_nowpayments_mode_label'),
            value: cfg.sandbox
              ? t(ctx, 'admin_nowpayments_mode_sandbox')
              : t(ctx, 'admin_nowpayments_mode_prod'),
          },
          {
            label: t(ctx, 'admin_nowpayments_api_key_label'),
            value: cfg.apiKeyConfigured
              ? `${t(ctx, 'admin_auto_pay_configured')}${cfg.apiKeyMasked ? ` (\`${sanitizeTelegramInlineCode(cfg.apiKeyMasked)}\`)` : ''}`
              : t(ctx, 'admin_auto_pay_not_configured'),
          },
          {
            label: t(ctx, 'admin_nowpayments_ipn_secret_label'),
            value: cfg.ipnSecretConfigured
              ? `${t(ctx, 'admin_auto_pay_configured')}${cfg.ipnSecretMasked ? ` (\`${sanitizeTelegramInlineCode(cfg.ipnSecretMasked)}\`)` : ''}`
              : t(ctx, 'admin_auto_pay_not_configured'),
          },
          {
            label: t(ctx, 'admin_forapp_webhook_url_label'),
            value: cfg.webhookUrl
              ? `\`${sanitizeTelegramInlineCode(cfg.webhookUrl)}\``
              : t(ctx, 'admin_forapp_webhook_missing_hint'),
          },
        ],
      },
      {
        emoji: '💱',
        title: t(ctx, 'nowpayments_rate_label'),
        fields: [
          {
            label: t(ctx, 'admin_nowpayments_rate_mode_label'),
            value:
              cfg.rateMode === 'auto'
                ? t(ctx, 'admin_nowpayments_rate_mode_auto')
                : t(ctx, 'admin_nowpayments_rate_mode_manual'),
          },
          {
            label: t(ctx, 'admin_nowpayments_manual_rate_label'),
            value: `${localizedNumber(cfg.manualUsdRateToman, ctx)} ${currency}`,
          },
          {
            label: t(ctx, 'admin_nowpayments_effective_rate_label'),
            value: `${localizedNumber(cfg.effectiveUsdRateToman, ctx)} ${currency} (${cfg.effectiveRateProvider ? `${cfg.effectiveRateSource}/${cfg.effectiveRateProvider}` : cfg.effectiveRateSource})`,
          },
          {
            label: t(ctx, 'admin_nowpayments_limits_label'),
            value: `${localizedNumber(cfg.minAmountToman, ctx)} – ${localizedNumber(cfg.maxAmountToman, ctx)} ${currency}`,
          },
          {
            label: t(ctx, 'admin_nowpayments_cashback_label'),
            value: `${localizedNumber(cfg.cashbackPercent, ctx)}${resolveContextLocale(ctx) === 'fa' ? '٪' : '%'}`,
          },
          {
            label: t(ctx, 'admin_forapp_expiry_label'),
            value: `${localizedNumber(cfg.orderExpiryMinutes, ctx)} ${t(ctx, 'admin_auto_pay_minutes_unit')}`,
          },
        ],
      },
    ],
  });

  const kb = new InlineKeyboard()
    .text(
      truncateButtonLabel(`${t(ctx, 'admin_nowpayments_title')}: ${cfg.enabled ? '🟢' : '⚪'}`),
      'adm:pg:np:tg'
    )
    .text(
      truncateButtonLabel(
        `${t(ctx, 'admin_nowpayments_toggle_sandbox_button')}: ${cfg.sandbox ? '🟡' : '🟢'}`
      ),
      'adm:pg:np:sb'
    )
    .row()
    .text(t(ctx, 'admin_nowpayments_set_api_key_button'), 'adm:pg:np:ed:key')
    .text(t(ctx, 'admin_nowpayments_set_ipn_secret_button'), 'adm:pg:np:ed:ipn')
    .row()
    .text(t(ctx, 'admin_nowpayments_toggle_rate_mode_button'), 'adm:pg:np:rm')
    .text(t(ctx, 'admin_nowpayments_edit_rate_button'), 'adm:pg:np:ed:rate')
    .row()
    .text(t(ctx, 'admin_nowpayments_edit_min_button'), 'adm:pg:np:ed:min')
    .text(t(ctx, 'admin_nowpayments_edit_max_button'), 'adm:pg:np:ed:max')
    .row()
    .text(t(ctx, 'admin_nowpayments_edit_cashback_button'), 'adm:pg:np:ed:cb')
    .text(t(ctx, 'admin_nowpayments_edit_expiry_button'), 'adm:pg:np:ed:exp')
    .row()
    .text(t(ctx, 'admin_nowpayments_test_button'), 'adm:pg:np:test')
    .row();
  appendAdminFooterNav(kb, ctx, {
    backCallback: 'adm:cfg:pay',
    backLabel: `‹ ${t(ctx, 'admin_cfg_payment_button')}`,
    showHome: true,
  });

  await renderScreen(ctx, text, { parse_mode: 'Markdown', reply_markup: kb });
}

// ── Route & Input Registration ───────────────────────────────────────────────

export function registerAdminPaymentGatewayRoutes(): void {
  // ForApp routes
  registerAdminRoute('adm:pg:fa', async (ctx, _m, notice) => {
    await renderForAppSettingsScreen(ctx, notice);
  });

  registerAdminRoute('adm:pg:fa:guide', async (ctx) => {
    await renderForAppGuideScreen(ctx);
  });

  registerAdminRoute('adm:pg:fa:tg', async (ctx) => {
    const svc = ctx.services?.automatedPaymentService;
    if (!svc) return;
    const current = await svc.getForAppAdminConfig();
    await svc.updateForAppConfig({ enabled: !current.enabled });
    await renderForAppSettingsScreen(ctx, {
      tone: 'success',
      text: t(ctx, 'admin_auto_pay_saved'),
    });
  });

  registerAdminRoute('adm:pg:fa:rm', async (ctx) => {
    const svc = ctx.services?.automatedPaymentService;
    if (!svc) return;
    const current = await svc.getForAppAdminConfig();
    await svc.updateForAppConfig({ autoMatchRoundAmount: !current.autoMatchRoundAmount });
    await renderForAppSettingsScreen(ctx, {
      tone: 'success',
      text: t(ctx, 'admin_auto_pay_saved'),
    });
  });

  const executeForAppKeyRotation = async (ctx: MenuContext): Promise<void> => {
    const svc = ctx.services?.automatedPaymentService;
    if (!svc) return;
    const rotated = await svc.rotateForAppApiKey();
    const keyMsg = await withUiMessageRole('artifact', () =>
      ctx.reply(
        buildAdminScreen({
          emoji: '🔑',
          title: t(ctx, 'admin_forapp_key_rotated_title'),
          footer: t(ctx, 'admin_forapp_key_rotated_body', {
            api_key: sanitizeTelegramInlineCode(rotated.apiKey),
            webhook_url: sanitizeTelegramInlineCode(
              rotated.webhookUrl ?? t(ctx, 'admin_forapp_webhook_missing_hint')
            ),
          }),
        }),
        {
          parse_mode: 'Markdown',
          reply_markup: new InlineKeyboard().text(t(ctx, 'menu_close'), 'ui:dismiss'),
        }
      )
    );
    if (ctx.session) {
      rememberArtifactMessage(ctx.session, keyMsg.message_id);
    }
    await renderForAppSettingsScreen(ctx, {
      tone: 'success',
      text: t(ctx, 'admin_forapp_key_rotated_title'),
    });
  };

  registerAdminRoute('adm:pg:fa:rot', async (ctx) => {
    const svc = ctx.services?.automatedPaymentService;
    if (!svc) return;
    const current = await svc.getForAppAdminConfig();
    if (!current.apiKeyConfigured) {
      await executeForAppKeyRotation(ctx);
      return;
    }
    markAdminContext(ctx);
    await renderScreen(
      ctx,
      buildAdminScreen({
        emoji: '⚠️',
        title: t(ctx, 'admin_forapp_rotate_confirm_title'),
        subtitle: t(ctx, 'admin_forapp_rotate_confirm_subtitle'),
        breadcrumb: buildBreadcrumb(
          t(ctx, 'admin_cfg_payment_button'),
          t(ctx, 'admin_forapp_title'),
          t(ctx, 'admin_forapp_rotate_key_button')
        ),
      }),
      {
        parse_mode: 'Markdown',
        reply_markup: buildAdminConfirmKeyboard(ctx, {
          confirmCallback: 'adm:pg:fa:rot:go',
          confirmLabel: t(ctx, 'admin_forapp_rotate_confirm_button'),
          cancelCallback: 'adm:pg:fa',
        }),
      }
    );
  });

  registerAdminRoute('adm:pg:fa:rot:go', async (ctx) => {
    await executeForAppKeyRotation(ctx);
  });

  registerAdminRoute('adm:pg:fa:exp', async (ctx) => {
    await startAdminInput(ctx, {
      kind: 'pg_fa_exp',
      returnRoute: 'adm:pg:fa',
      promptText: buildAdminPromptScreen({
        emoji: '⏳',
        title: t(ctx, 'admin_forapp_edit_expiry_button'),
        body: t(ctx, 'admin_forapp_expiry_prompt'),
      }),
      keyboard: adminInputCancelKeyboard(ctx),
    });
  });

  registerAdminRoute(/^adm:pg:fad:(\d+)$/u, async (ctx, match, notice) => {
    const page = Number(match?.[1] ?? 1) || 1;
    await renderForAppDepositsListScreen(ctx, page, 'unmatched', notice);
  });

  registerAdminRoute(
    /^adm:pg:fad:l:(unmatched|matched|dismissed|all):(\d+)$/u,
    async (ctx, match, notice) => {
      const filter = (match?.[1] as TelegramDepositFilter) ?? 'unmatched';
      const page = Number(match?.[2] ?? 1) || 1;
      await renderForAppDepositsListScreen(ctx, page, filter, notice);
    }
  );

  registerAdminRoute(/^adm:pg:fad:v:([a-zA-Z0-9_-]+)$/u, async (ctx, match, notice) => {
    const depositId = match?.[1];
    if (!depositId) return;
    await renderForAppDepositDetailScreen(ctx, depositId, notice);
  });

  // 1-tap Smart Quick-Match directly from Telegram alert or deposit detail screen
  registerAdminRoute(/^adm:pg:fad:qm:([a-zA-Z0-9_-]+):(\d+)$/u, async (ctx, match) => {
    const depositId = match?.[1];
    const candidateIdx = Number(match?.[2] ?? 0) || 0;
    const adminId = ctx.from?.id;
    const svc = ctx.services?.automatedPaymentService;
    if (!depositId || !adminId || !svc) return;

    const detail = await loadEnrichedForAppDeposit(ctx, depositId);
    if (!detail) {
      await ctx
        .answerCallbackQuery({ text: t(ctx, 'admin_forapp_deposit_not_found'), show_alert: true })
        .catch(() => undefined);
      return;
    }
    if (detail.status !== 'unmatched') {
      await ctx
        .answerCallbackQuery({
          text: t(ctx, 'admin_forapp_err_deposit_not_unmatched'),
          show_alert: true,
        })
        .catch(() => undefined);
      await renderForAppDepositDetailScreen(ctx, depositId);
      return;
    }

    const candidate = detail.candidates?.[candidateIdx] ?? detail.candidates?.[0];
    if (!candidate) {
      await ctx
        .answerCallbackQuery({ text: t(ctx, 'admin_forapp_no_candidate_hint'), show_alert: true })
        .catch(() => undefined);
      await renderForAppDepositDetailScreen(ctx, depositId);
      return;
    }

    await ctx.answerCallbackQuery({ text: t(ctx, 'operation_in_progress') }).catch(() => undefined);

    try {
      const matched = await svc.manualMatchForAppDeposit({
        depositId,
        targetTelegramId: candidate.telegramId,
        adminId,
        relatedOrderId: candidate.orderId,
      });

      if (ctx.services?.botApi) {
        if (matched.relatedOrder?.metadata || (matched.invoiceMessageIds?.length ?? 0) > 0) {
          await deleteOrderTelegramMessages(
            ctx.services.botApi,
            matched.telegramId,
            matched.relatedOrder?.metadata,
            matched.invoiceMessageIds ?? [],
            ctx.services.scheduledMessageDeletionService
          );
        }
        await sendAutomatedTopupSuccessNotification(ctx.services.botApi, ctx.services, {
          telegramId: matched.telegramId,
          amount: matched.creditedAmount,
          balanceAfter: matched.balanceAfter,
          provider: 'forapp_card',
          orderId: matched.relatedOrderId ?? matched.deposit.id,
          orderMetadata: matched.relatedOrder?.metadata,
        });
      }

      const currency = t(ctx, 'currency_toman');
      const userDisplay = formatCandidateDisplay(candidate);
      const resultText = buildAdminScreen({
        emoji: '✅',
        title: t(ctx, 'admin_forapp_quick_match_done_title'),
        notice: {
          tone: 'success',
          text: t(ctx, 'admin_forapp_deposit_matched_notice', {
            amount: localizedNumber(matched.creditedAmount, ctx),
            currency,
            telegram_id: String(matched.telegramId),
          }),
        },
        primary: {
          emoji: '💰',
          label: t(ctx, 'admin_receipt_amount_label'),
          value: `+${localizedNumber(matched.creditedAmount, ctx)} ${currency}`,
          inline: true,
          emphasizeValue: true,
        },
        sections: [
          {
            fields: [
              {
                label: t(ctx, 'admin_receipt_user_label'),
                value: `${escapeTelegramMarkdown(userDisplay)} (\`${matched.telegramId}\`)`,
              },
              {
                label: t(ctx, 'admin_forapp_deposit_id_label'),
                value: `\`#${formatPaymentOrderShortId(depositId)}\``,
              },
              {
                label: t(ctx, 'wallet_available_balance'),
                value: `${localizedNumber(matched.balanceAfter, ctx)} ${currency}`,
              },
            ],
          },
        ],
      });

      const resultKb = new InlineKeyboard()
        .text(
          t(ctx, 'admin_receipt_view_user_button'),
          callbackData('adm', 'usr', 'v', matched.telegramId)
        )
        .text(t(ctx, 'admin_forapp_unmatched_button'), 'adm:pg:fad:1')
        .row()
        .text(t(ctx, 'menu_close'), 'ui:dismiss');

      if (ctx.callbackQuery?.message) {
        try {
          await ctx.editMessageText(resultText, {
            parse_mode: 'Markdown',
            reply_markup: resultKb,
          });
          return;
        } catch {
          // Fall back to renderScreen if the source message cannot be edited
        }
      }
      await renderScreen(ctx, resultText, { parse_mode: 'Markdown', reply_markup: resultKb });
    } catch (err) {
      const msg =
        err instanceof AutomatedPaymentError
          ? localizeAutomatedPaymentError(ctx, err.code)
          : t(ctx, 'operation_failed');
      await renderForAppDepositDetailScreen(ctx, depositId, { tone: 'warning', text: msg });
    }
  });

  registerAdminRoute(/^adm:pg:fad:m:([a-zA-Z0-9_-]+)$/u, async (ctx, match) => {
    const depositId = match?.[1];
    if (!depositId) return;
    await startAdminInput(ctx, {
      kind: 'pg_fad_match',
      payload: { depositId },
      returnRoute: `adm:pg:fad:v:${depositId}`,
      promptText: buildAdminPromptScreen({
        emoji: '✅',
        title: t(ctx, 'admin_forapp_deposit_match_button'),
        body: t(ctx, 'admin_forapp_deposit_match_prompt'),
      }),
      keyboard: adminInputCancelKeyboard(ctx),
    });
  });

  registerAdminRoute(/^adm:pg:fad:d:([a-zA-Z0-9_-]+)$/u, async (ctx, match) => {
    const depositId = match?.[1];
    const adminId = ctx.from?.id;
    const svc = ctx.services?.automatedPaymentService;
    if (!depositId || !adminId || !svc) return;
    await svc.dismissForAppDeposit({ depositId, adminId });
    const cbMsgId = ctx.callbackQuery?.message?.message_id;
    const isTrackedUi = Boolean(cbMsgId && ctx.session?.uiMessageIds?.includes(cbMsgId));
    if (cbMsgId && !isTrackedUi) {
      const dismissedText = buildAdminScreen({
        emoji: '⚪',
        title: t(ctx, 'admin_forapp_deposit_detail_title'),
        notice: {
          tone: 'info',
          text: t(ctx, 'admin_forapp_deposit_dismissed_notice'),
        },
        sections: [
          {
            fields: [
              {
                label: t(ctx, 'admin_forapp_deposit_id_label'),
                value: `\`#${formatPaymentOrderShortId(depositId)}\``,
              },
            ],
          },
        ],
      });
      const dismissedKb = new InlineKeyboard()
        .text(t(ctx, 'admin_forapp_unmatched_button'), 'adm:pg:fad:1')
        .text(t(ctx, 'menu_close'), 'ui:dismiss');
      try {
        await ctx.editMessageText(dismissedText, {
          parse_mode: 'Markdown',
          reply_markup: dismissedKb,
        });
        return;
      } catch {
        // Fall through to standard list screen
      }
    }
    await renderForAppUnmatchedListScreen(ctx, 1, {
      tone: 'info',
      text: t(ctx, 'admin_forapp_deposit_dismissed_notice'),
    });
  });

  // NOWPayments routes
  registerAdminRoute('adm:pg:np', async (ctx, _m, notice) => {
    await renderNowPaymentsSettingsScreen(ctx, notice);
  });

  registerAdminRoute('adm:pg:np:tg', async (ctx) => {
    const svc = ctx.services?.automatedPaymentService;
    if (!svc) return;
    const current = await svc.getNowPaymentsAdminConfig();
    await svc.updateNowPaymentsConfig({ enabled: !current.enabled });
    await renderNowPaymentsSettingsScreen(ctx, {
      tone: 'success',
      text: t(ctx, 'admin_auto_pay_saved'),
    });
  });

  registerAdminRoute('adm:pg:np:sb', async (ctx) => {
    const svc = ctx.services?.automatedPaymentService;
    if (!svc) return;
    const current = await svc.getNowPaymentsAdminConfig();
    await svc.updateNowPaymentsConfig({ sandbox: !current.sandbox });
    await renderNowPaymentsSettingsScreen(ctx, {
      tone: 'success',
      text: t(ctx, 'admin_auto_pay_saved'),
    });
  });

  registerAdminRoute('adm:pg:np:rm', async (ctx) => {
    const svc = ctx.services?.automatedPaymentService;
    if (!svc) return;
    const current = await svc.getNowPaymentsAdminConfig();
    await svc.updateNowPaymentsConfig({
      rateMode: current.rateMode === 'auto' ? 'manual' : 'auto',
    });
    await renderNowPaymentsSettingsScreen(ctx, {
      tone: 'success',
      text: t(ctx, 'admin_auto_pay_saved'),
    });
  });

  registerAdminRoute(/^adm:pg:np:ed:(key|ipn|rate|min|max|cb|exp)$/u, async (ctx, match) => {
    const field = match?.[1] as 'key' | 'ipn' | 'rate' | 'min' | 'max' | 'cb' | 'exp' | undefined;
    if (!field) return;
    const promptKeyMap: Record<typeof field, { title: string; body: string; emoji: string }> = {
      key: {
        emoji: '🔑',
        title: t(ctx, 'admin_nowpayments_set_api_key_button'),
        body: t(ctx, 'admin_nowpayments_api_key_prompt'),
      },
      ipn: {
        emoji: '🔐',
        title: t(ctx, 'admin_nowpayments_set_ipn_secret_button'),
        body: t(ctx, 'admin_nowpayments_ipn_secret_prompt'),
      },
      rate: {
        emoji: '💱',
        title: t(ctx, 'admin_nowpayments_edit_rate_button'),
        body: t(ctx, 'admin_nowpayments_rate_prompt'),
      },
      min: {
        emoji: '📉',
        title: t(ctx, 'admin_nowpayments_edit_min_button'),
        body: t(ctx, 'admin_nowpayments_min_prompt'),
      },
      max: {
        emoji: '📈',
        title: t(ctx, 'admin_nowpayments_edit_max_button'),
        body: t(ctx, 'admin_nowpayments_max_prompt'),
      },
      cb: {
        emoji: '🎁',
        title: t(ctx, 'admin_nowpayments_edit_cashback_button'),
        body: t(ctx, 'admin_nowpayments_cashback_prompt'),
      },
      exp: {
        emoji: '⏳',
        title: t(ctx, 'admin_nowpayments_edit_expiry_button'),
        body: t(ctx, 'admin_nowpayments_expiry_prompt'),
      },
    };
    const meta = promptKeyMap[field];
    await startAdminInput(ctx, {
      kind: 'pg_np_edit',
      payload: { field },
      returnRoute: 'adm:pg:np',
      promptText: buildAdminPromptScreen({
        emoji: meta.emoji,
        title: meta.title,
        body: meta.body,
      }),
      keyboard: adminInputCancelKeyboard(ctx),
    });
  });

  registerAdminRoute('adm:pg:np:test', async (ctx) => {
    const svc = ctx.services?.automatedPaymentService;
    if (!svc) return;
    const res = await svc.testNowPaymentsConnection();
    const providerTag = res.rateProvider ? `${res.rateSource}/${res.rateProvider}` : res.rateSource;
    const diagSummary = [
      `API: ${res.apiReachable ? '🟢' : '🔴'}`,
      `Key: ${res.apiKeyValid === true ? '🟢' : res.apiKeyConfigured ? '🔴' : '⚪'}`,
      `IPN: ${res.ipnSecretConfigured ? '🟢' : '⚪'}`,
      `Webhook: ${res.webhookConfigured ? '🟢' : '⚪'}`,
    ].join(' · ');

    await renderNowPaymentsSettingsScreen(ctx, {
      tone: res.ok ? 'success' : 'warning',
      text: res.ok
        ? `${t(ctx, 'admin_nowpayments_test_ok', {
            rate: `${localizedNumber(res.rateToman, ctx)} ${t(ctx, 'currency_toman')} (${providerTag})`,
          })}\n${diagSummary}`
        : `${t(ctx, 'admin_nowpayments_test_failed', {
            reason: escapeTelegramMarkdown(res.message || t(ctx, 'operation_failed')),
          })}\n${diagSummary}`,
    });
  });

  // ── Non-Blocking Input Handlers ────────────────────────────────────────────

  registerAdminInputHandler('pg_fa_exp', async (ctx, rawText) => {
    const svc = ctx.services?.automatedPaymentService;
    if (!svc) return { status: 'done', redirectRoute: 'adm:pg:fa' };
    const minutes = parseBoundedInt(rawText, 5, 120);
    if (minutes === null) {
      return {
        status: 'retry',
        promptText: buildAdminPromptScreen({
          emoji: '⚠️',
          title: t(ctx, 'admin_forapp_edit_expiry_button'),
          body: t(ctx, 'admin_forapp_expiry_invalid'),
        }),
      };
    }
    await svc.updateForAppConfig({ orderExpiryMinutes: minutes });
    return {
      status: 'done',
      redirectRoute: 'adm:pg:fa',
      notice: { tone: 'success', text: t(ctx, 'admin_auto_pay_saved') },
    };
  });

  registerAdminRoute(/^adm:pg:fad_cfmt:([a-f0-9]{12})$/u, async (ctx, match) => {
    const svc = ctx.services?.automatedPaymentService;
    const adminId = ctx.from?.id;
    const token = match?.[1];
    if (!token) return;
    const pending = ctx.session.adminTargetConfirm;
    if (
      !svc ||
      !adminId ||
      !pending ||
      pending.kind !== 'pg_fad_match' ||
      pending.token !== token ||
      !pending.depositId ||
      Date.now() - pending.createdAt > 5 * 60_000
    ) {
      delete ctx.session.adminTargetConfirm;
      await ctx
        .answerCallbackQuery({ text: t(ctx, 'purchase_confirmation_expired'), show_alert: true })
        .catch(() => undefined);
      return;
    }
    delete ctx.session.adminTargetConfirm;
    await ctx.answerCallbackQuery({ text: t(ctx, 'operation_in_progress') }).catch(() => undefined);

    try {
      const matched = await svc.manualMatchForAppDeposit({
        depositId: pending.depositId,
        targetTelegramId: pending.targetTelegramId,
        adminId,
      });
      if (ctx.services?.botApi) {
        if (matched.relatedOrder?.metadata || (matched.invoiceMessageIds?.length ?? 0) > 0) {
          await deleteOrderTelegramMessages(
            ctx.services.botApi,
            matched.telegramId,
            matched.relatedOrder?.metadata,
            matched.invoiceMessageIds ?? [],
            ctx.services.scheduledMessageDeletionService
          );
        }
        await sendAutomatedTopupSuccessNotification(ctx.services.botApi, ctx.services, {
          telegramId: matched.telegramId,
          amount: matched.creditedAmount,
          balanceAfter: matched.balanceAfter,
          provider: 'forapp_card',
          orderId: matched.relatedOrderId ?? matched.deposit.id,
          orderMetadata: matched.relatedOrder?.metadata,
        });
      }
      await renderForAppUnmatchedListScreen(ctx, 1, {
        tone: 'success',
        text: t(ctx, 'admin_forapp_deposit_matched_notice', {
          amount: localizedNumber(matched.creditedAmount, ctx),
          currency: t(ctx, 'currency_toman'),
          telegram_id: String(matched.telegramId),
        }),
      });
    } catch (err) {
      const msg =
        err instanceof AutomatedPaymentError
          ? localizeAutomatedPaymentError(ctx, err.code)
          : t(ctx, 'operation_failed');
      await renderForAppUnmatchedListScreen(ctx, 1, { tone: 'warning', text: msg });
    }
  });

  registerAdminInputHandler('pg_fad_match', async (ctx, rawText, state) => {
    const svc = ctx.services?.automatedPaymentService;
    const adminId = ctx.from?.id;
    const depositId = typeof state.payload?.depositId === 'string' ? state.payload.depositId : '';
    if (!svc || !adminId || !depositId) {
      return { status: 'done', redirectRoute: 'adm:pg:fad:1' };
    }

    // Preserve underscores and `@` while converting Persian/Arabic digits to ASCII.
    const query = rawText
      .replace(/[\u06F0-\u06F9]/gu, (ch) => String(ch.charCodeAt(0) - 0x06f0))
      .replace(/[\u0660-\u0669]/gu, (ch) => String(ch.charCodeAt(0) - 0x0660))
      .replace(/[\u200e\u200f\u202a-\u202e\u2066-\u2069]/gu, '')
      .trim();
    const userSvc = ctx.services?.userService;
    const profile =
      typeof userSvc?.findExactProfileByIdentifier === 'function'
        ? await userSvc.findExactProfileByIdentifier(query)
        : await userSvc?.findProfile?.(query);
    if (!profile) {
      return {
        status: 'retry',
        promptText: buildAdminPromptScreen({
          emoji: '⚠️',
          title: t(ctx, 'admin_forapp_deposit_match_button'),
          body: t(ctx, 'admin_user_not_found'),
        }),
      };
    }

    const token = crypto.randomBytes(6).toString('hex');
    const fullName = [profile.firstName, profile.lastName].filter(Boolean).join(' ').trim();
    const handle = profile.username ? `@${escapeTelegramMarkdown(profile.username)}` : '';
    const targetLabel = [
      fullName ? escapeTelegramMarkdown(fullName) : '',
      handle,
      `\`${profile.telegramId}\``,
    ]
      .filter(Boolean)
      .join(' · ');

    ctx.session.adminTargetConfirm = {
      token,
      kind: 'pg_fad_match',
      targetTelegramId: profile.telegramId,
      targetLabel,
      depositId,
      createdAt: Date.now(),
    };
    delete ctx.session.adminInput;
    markAdminContext(ctx);
    await renderScreen(
      ctx,
      buildAdminScreen({
        emoji: '⚠️',
        title: t(ctx, 'admin_confirm_target_title'),
        breadcrumb: buildBreadcrumb(
          t(ctx, 'admin_cfg_payment_button'),
          t(ctx, 'admin_forapp_title'),
          t(ctx, 'admin_forapp_unmatched_title')
        ),
        subtitle: t(ctx, 'admin_confirm_target_subtitle'),
        primary: {
          label: t(ctx, 'admin_registry_id_label'),
          value: targetLabel,
          inline: true,
        },
      }),
      {
        parse_mode: 'Markdown',
        reply_markup: buildAdminConfirmKeyboard(ctx, {
          confirmCallback: callbackData('adm', 'pg', 'fad_cfmt', token),
          confirmLabel: t(ctx, 'admin_confirm_target_button'),
          cancelCallback: 'adm:pg:fad:1',
        }),
      }
    );
    return { status: 'handled' };
  });

  registerAdminInputHandler('pg_np_edit', async (ctx, rawText, state) => {
    const svc = ctx.services?.automatedPaymentService;
    const field = typeof state.payload?.field === 'string' ? state.payload.field : '';
    if (!svc || !field) return { status: 'done', redirectRoute: 'adm:pg:np' };

    try {
      if (field === 'key') {
        const trimmed = rawText.trim();
        await svc.updateNowPaymentsConfig({ apiKey: trimmed });
      } else if (field === 'ipn') {
        const trimmed = rawText.trim();
        await svc.updateNowPaymentsConfig({ ipnSecret: trimmed });
      } else if (field === 'rate') {
        const val = parseBoundedInt(rawText, 10_000, 5_000_000);
        if (val === null) throw new AutomatedPaymentError('INVALID_USD_RATE');
        await svc.updateNowPaymentsConfig({ manualUsdRateToman: val });
      } else if (field === 'min') {
        const val = parseBoundedInt(rawText, 10_000, Number.MAX_SAFE_INTEGER);
        if (val === null) throw new AutomatedPaymentError('INVALID_MIN_AMOUNT');
        await svc.updateNowPaymentsConfig({ minAmountToman: val });
      } else if (field === 'max') {
        const val = parseBoundedInt(rawText, 10_000, Number.MAX_SAFE_INTEGER);
        if (val === null) throw new AutomatedPaymentError('INVALID_MAX_AMOUNT');
        await svc.updateNowPaymentsConfig({ maxAmountToman: val });
      } else if (field === 'cb') {
        const val = parseBoundedInt(rawText, 0, 50);
        if (val === null) throw new AutomatedPaymentError('INVALID_CASHBACK_PERCENT');
        await svc.updateNowPaymentsConfig({ cashbackPercent: val });
      } else if (field === 'exp') {
        const val = parseBoundedInt(rawText, 10, 1440);
        if (val === null) throw new AutomatedPaymentError('INVALID_EXPIRY_MINUTES');
        await svc.updateNowPaymentsConfig({ orderExpiryMinutes: val });
      }

      return {
        status: 'done',
        redirectRoute: 'adm:pg:np',
        notice: { tone: 'success', text: t(ctx, 'admin_auto_pay_saved') },
      };
    } catch {
      return {
        status: 'retry',
        promptText: buildAdminPromptScreen({
          emoji: '⚠️',
          title: t(ctx, 'admin_nowpayments_title'),
          body: t(ctx, 'admin_auto_pay_invalid_value'),
        }),
      };
    }
  });
}
