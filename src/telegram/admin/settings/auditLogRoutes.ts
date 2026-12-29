import { InlineKeyboard } from 'grammy';
import {
  AUDIT_ACTION_CATEGORIES,
  getAuditActionMeta,
  humanizeAuditAction,
  parseAuditCategory,
  type AuditActionCategory,
} from '../../../domain/services/AuditActionCatalog.js';
import type { GlobalAuditLogEntry } from '../../../domain/services/UserService.js';
import {
  APPLICATION_TIMEZONE,
  bidiAuto,
  bidiLtr,
  joinRtlSegments,
  localizedNumber,
  resolveContextLocale,
  t,
} from '../../locale.js';
import { escapeTelegramHtml } from '../../richHtml.js';
import {
  buildAdminEmptyState,
  buildBreadcrumb,
  buildRichHtmlScreen,
  renderScreen,
  type AdminScreenNotice,
  type RichHtmlSection,
} from '../../ui.js';
import type { MenuContext } from '../../types.js';
import { appendAdminFooterNav, markAdminContext } from '../adminNav.js';
import { registerAdminRoute } from '../adminRouter.js';

const AUDIT_PAGE_SIZE = 6;

function formatActionHeading(action: string, isFa: boolean): string {
  const meta = getAuditActionMeta(action);
  if (meta) {
    return `${meta.emoji} <b>${escapeTelegramHtml(isFa ? meta.fa : meta.en)}</b>`;
  }
  return `📝 <b>${escapeTelegramHtml(humanizeAuditAction(action))}</b>`;
}

function formatShortTimestamp(raw: Date | string, isFa: boolean): string {
  const d = raw instanceof Date ? raw : new Date(raw);
  if (Number.isNaN(d.getTime())) return '—';
  try {
    return new Intl.DateTimeFormat(isFa ? 'fa-IR' : 'en-GB', {
      month: '2-digit',
      day: '2-digit',
      hour: '2-digit',
      minute: '2-digit',
      hour12: false,
      timeZone: APPLICATION_TIMEZONE,
    }).format(d);
  } catch {
    return d.toISOString().slice(5, 16).replace('T', ' ');
  }
}

function formatActorHtml(row: GlobalAuditLogEntry, isFa: boolean): string {
  if (!row.actorTelegramId || row.actorTelegramId <= 0) {
    return isFa ? '🤖 سیستم (خودکار)' : '🤖 System';
  }
  const prof = row.actorProfile;
  const label = prof?.username
    ? `@${escapeTelegramHtml(prof.username)}`
    : prof?.firstName
      ? escapeTelegramHtml(prof.firstName)
      : '';
  if (!label) return `<code>${row.actorTelegramId}</code>`;
  const idHtml = `<code>${row.actorTelegramId}</code>`;
  if (isFa) {
    return `${bidiAuto(label)}\u200f ${bidiLtr(`(${idHtml})`)}`;
  }
  return `${label} (${idHtml})`;
}

function formatTargetHtml(row: GlobalAuditLogEntry, isFa: boolean): string | null {
  if (!row.targetTelegramId || row.targetTelegramId <= 0) return null;
  const prof = row.targetProfile;
  const label = prof?.username
    ? `@${escapeTelegramHtml(prof.username)}`
    : prof?.firstName
      ? escapeTelegramHtml(prof.firstName)
      : '';
  if (!label) return `<code>${row.targetTelegramId}</code>`;
  const idHtml = `<code>${row.targetTelegramId}</code>`;
  if (isFa) {
    return `${bidiAuto(label)}\u200f ${bidiLtr(`(${idHtml})`)}`;
  }
  return `${label} (${idHtml})`;
}

function formatTargetButtonLabel(row: GlobalAuditLogEntry): string {
  const id = row.targetTelegramId!;
  const prof = row.targetProfile;
  if (prof?.username) return `👤 @${prof.username.slice(0, 18)}`;
  if (prof?.firstName) return `👤 ${prof.firstName.slice(0, 14)} (${id})`;
  return `👤 ${id}`;
}

function extractCompactMetadataDetails(
  ctx: MenuContext,
  row: GlobalAuditLogEntry,
  isFa: boolean
): string[] {
  const parts: string[] = [];
  if (row.metadata) {
    try {
      const parsed: unknown =
        typeof row.metadata === 'string' ? JSON.parse(row.metadata) : row.metadata;
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
        const meta = parsed as Record<string, unknown>;
        if (meta.amount !== undefined && meta.amount !== null && meta.amount !== '') {
          const num = Number(meta.amount);
          if (Number.isFinite(num) && num !== 0) {
            parts.push(`${localizedNumber(Math.abs(num), ctx)} ${t(ctx, 'currency_toman')}`);
          }
        }
        const cfgName =
          typeof meta.configUsername === 'string'
            ? meta.configUsername.trim()
            : typeof meta.username === 'string'
              ? meta.username.trim()
              : '';
        if (cfgName) {
          parts.push(`<code>${escapeTelegramHtml(cfgName)}</code>`);
        }
        if (typeof meta.serviceName === 'string' && meta.serviceName.trim()) {
          parts.push(escapeTelegramHtml(meta.serviceName.trim()));
        } else if (typeof meta.panelName === 'string' && meta.panelName.trim()) {
          parts.push(escapeTelegramHtml(meta.panelName.trim()));
        } else if (typeof meta.name === 'string' && meta.name.trim()) {
          parts.push(escapeTelegramHtml(meta.name.trim()));
        }
        if (typeof meta.key === 'string' && meta.key.trim()) {
          const localePrefix = typeof meta.locale === 'string' ? `${meta.locale}.` : '';
          parts.push(`<code>${escapeTelegramHtml(`${localePrefix}${meta.key.trim()}`)}</code>`);
        }
        if (typeof meta.groupName === 'string' && meta.groupName.trim()) {
          parts.push(escapeTelegramHtml(meta.groupName.trim()));
        }
        if (typeof meta.source === 'string' && meta.source.trim()) {
          const src = meta.source.trim();
          if (src === 'webapp') parts.push(isFa ? 'وب‌اپ' : 'WebApp');
          else if (src === 'telegram' || src === 'telegram_custom')
            parts.push(isFa ? 'تلگرام' : 'Telegram');
        }
        if (typeof meta.reason === 'string' && meta.reason.trim()) {
          const trimmed = meta.reason.trim();
          const clipped = trimmed.length > 48 ? `${trimmed.slice(0, 47)}…` : trimmed;
          parts.push(escapeTelegramHtml(clipped));
        }
      }
    } catch {
      // Ignore malformed JSON metadata
    }
  }
  if (parts.length === 0 && row.entityId) {
    const clippedId = row.entityId.length > 26 ? `${row.entityId.slice(0, 25)}…` : row.entityId;
    parts.push(`<code>${escapeTelegramHtml(clippedId)}</code>`);
  }
  return parts.slice(0, 3);
}

function resolveFilterLabel(filterToken: string, isFa: boolean): string {
  if (!filterToken || filterToken === 'all') {
    return isFa ? 'همه رخدادها' : 'All Events';
  }
  if (filterToken.startsWith('c_')) {
    const cat = parseAuditCategory(filterToken.slice(2));
    const def = AUDIT_ACTION_CATEGORIES.find((c) => c.id === cat);
    if (def) return `${def.emoji} ${isFa ? def.fa : def.en}`;
  }
  const meta = getAuditActionMeta(filterToken);
  if (meta) return `${meta.emoji} ${isFa ? meta.fa : meta.en}`;
  return humanizeAuditAction(filterToken);
}

export async function renderGlobalAuditLogScreen(
  ctx: MenuContext,
  page = 1,
  filterToken = 'all',
  notice?: AdminScreenNotice
): Promise<void> {
  const userService = ctx.services?.userService;
  if (!userService || typeof userService.listGlobalAuditLogs !== 'function') {
    const isFa = resolveContextLocale(ctx) === 'fa';
    await renderScreen(
      ctx,
      buildAdminEmptyState(
        '📋',
        isFa ? 'لاگ ممیزی سراسری' : 'Global Audit Log',
        isFa ? 'سرویس لاگ ممیزی در دسترس نیست.' : 'Audit log service unavailable.'
      ),
      { parse_mode: 'Markdown' }
    );
    return;
  }

  markAdminContext(ctx);
  const isFa = resolveContextLocale(ctx) === 'fa';
  const safePage = Math.max(1, Math.trunc(page));
  const cleanToken = filterToken?.trim() || 'all';

  let categoryFilter: AuditActionCategory | undefined;
  let actionFilter: string | undefined;
  if (cleanToken.startsWith('c_')) {
    categoryFilter = parseAuditCategory(cleanToken.slice(2));
  } else if (cleanToken !== 'all') {
    actionFilter = cleanToken;
  }

  const res = await userService.listGlobalAuditLogs({
    ...(categoryFilter ? { category: categoryFilter } : {}),
    ...(actionFilter ? { action: actionFilter } : {}),
    page: safePage,
    limit: AUDIT_PAGE_SIZE,
  });

  const sections: RichHtmlSection[] =
    res.logs.length > 0
      ? res.logs.map((row) => {
          const ts = formatShortTimestamp(row.createdAt, isFa);
          const headingHtml = formatActionHeading(row.action, isFa);
          const tsHtml = `<code>${escapeTelegramHtml(ts)}</code>`;
          const lines: string[] = [
            isFa
              ? joinRtlSegments([headingHtml, bidiLtr(tsHtml)], '  ·  ')
              : `${headingHtml}  ·  ${tsHtml}`,
            `${isFa ? '👤 عامل:' : '👤 By:'} ${formatActorHtml(row, isFa)}`,
          ];
          const targetHtml = formatTargetHtml(row, isFa);
          if (targetHtml) {
            lines.push(`${isFa ? '🎯 کاربر:' : '🎯 Target:'} ${targetHtml}`);
          }
          const details = extractCompactMetadataDetails(ctx, row, isFa);
          if (details.length > 0) {
            lines.push(
              isFa
                ? `📌 ${joinRtlSegments(details.map((part) => bidiAuto(part)))}`
                : `📌 ${details.join(' · ')}`
            );
          }
          return {
            boxed: true,
            bodyHtml: lines.join('\n'),
          };
        })
      : [
          {
            boxed: true,
            bodyHtml: escapeTelegramHtml(
              isFa
                ? 'هیچ رویدادی با فیلتر انتخاب‌شده یافت نشد.'
                : 'No audit events match the selected filter.'
            ),
          },
        ];

  const activeFilterLabel = resolveFilterLabel(cleanToken, isFa);
  const summaryValue = `${localizedNumber(res.total, ctx)} ${isFa ? 'رخداد' : 'events'} · ${isFa ? 'صفحه' : 'Page'} ${localizedNumber(res.page, ctx)}/${localizedNumber(res.totalPages, ctx)}\n🏷️ <b>${isFa ? 'فیلتر:' : 'Filter:'}</b> ${escapeTelegramHtml(activeFilterLabel)}`;

  const text = buildRichHtmlScreen({
    emoji: '📋',
    title: isFa ? 'لاگ ممیزی سراسری' : 'Global Audit Log',
    breadcrumb: buildBreadcrumb(
      t(ctx, 'admin_home_title'),
      t(ctx, 'admin_menu_settings'),
      isFa ? 'لاگ ممیزی' : 'Audit Logs'
    ),
    notice,
    primary: {
      emoji: '🗂️',
      label: isFa ? 'خلاصه گزارش' : 'Summary',
      value: summaryValue,
      rawHtmlValue: true,
      inline: true,
    },
    sections,
    direction: isFa ? 'rtl' : 'ltr',
  });

  const kb = new InlineKeyboard();
  const quickFilters: Array<{ token: string; labelFa: string; labelEn: string }> = [
    { token: 'all', labelFa: '📋 همه', labelEn: '📋 All' },
    { token: 'c_pay', labelFa: '💳 مالی', labelEn: '💳 Payments' },
    { token: 'c_svc', labelFa: '📡 سرویس', labelEn: '📡 Services' },
    { token: 'c_usr', labelFa: '👥 کاربران', labelEn: '👥 Users' },
    { token: 'c_sys', labelFa: '⚙️ تنظیمات', labelEn: '⚙️ System' },
  ];

  // Row 1: All + Payments + Services (3 compact buttons), Row 2: Users + System
  quickFilters.forEach((f, idx) => {
    const active = cleanToken === f.token;
    const lbl = isFa ? f.labelFa : f.labelEn;
    kb.text(active ? `• ${lbl} •` : lbl, `adm:aud:f:${f.token}:1`);
    if (idx === 2 || idx === quickFilters.length - 1) kb.row();
  });

  // Clickable jumps to distinct target user dossiers from current page
  const targetRows = new Map<number, GlobalAuditLogEntry>();
  for (const row of res.logs) {
    if (row.targetTelegramId && row.targetTelegramId > 0 && !targetRows.has(row.targetTelegramId)) {
      targetRows.set(row.targetTelegramId, row);
    }
  }
  const uniqueTargets = [...targetRows.entries()].slice(0, 4);
  if (uniqueTargets.length > 0) {
    uniqueTargets.forEach(([uid, row], idx) => {
      kb.text(formatTargetButtonLabel(row), `adm:usr:v:${uid}`);
      if (idx % 2 === 1 || idx === uniqueTargets.length - 1) kb.row();
    });
  }

  // Pagination + inline refresh
  if (res.totalPages > 1) {
    if (res.page > 1) {
      kb.text(isFa ? '◀️ قبلی' : '◀️ Prev', `adm:aud:f:${cleanToken}:${res.page - 1}`);
    }
    kb.text(
      `🔄 ${localizedNumber(res.page, ctx)}/${localizedNumber(res.totalPages, ctx)}`,
      `adm:aud:f:${cleanToken}:${res.page}`
    );
    if (res.page < res.totalPages) {
      kb.text(isFa ? 'بعدی ▶️' : 'Next ▶️', `adm:aud:f:${cleanToken}:${res.page + 1}`);
    }
    kb.row();
  } else {
    kb.text(isFa ? '🔄 بروزرسانی' : '🔄 Refresh', `adm:aud:f:${cleanToken}:${res.page}`).row();
  }

  appendAdminFooterNav(kb, ctx, {
    backCallback: 'adm:cfg',
    backLabel: t(ctx, 'admin_cfg_back_settings'),
    showHome: true,
  });

  await renderScreen(ctx, text, { parse_mode: 'HTML', reply_markup: kb });
}

export function registerAuditLogRoutes(): void {
  registerAdminRoute(/^adm:aud:p:(\d+)$/u, async (ctx, match, notice) => {
    const page = Number(match?.[1] ?? 1);
    await renderGlobalAuditLogScreen(ctx, page, 'all', notice);
  });

  registerAdminRoute(/^adm:aud:f:([a-z0-9_]+):(\d+)$/u, async (ctx, match, notice) => {
    const filter = match?.[1] ?? 'all';
    const page = Number(match?.[2] ?? 1);
    await renderGlobalAuditLogScreen(ctx, page, filter, notice);
  });
}
