import crypto from 'node:crypto';
import { InlineKeyboard, type Bot } from 'grammy';
import {
  BootstrapOwnerRemovalError,
  LastAdminRemovalError,
  SelfAdminRemovalError,
} from '../../../domain/services/AdminService.js';
import type {
  OrphanIssueFilter,
  OrphanQueueSummary,
  RemoteOrphanSnapshot,
} from '../../../domain/services/ConfigReconciliationService.js';
import type { LocalUserProfile } from '../../../domain/services/UserService.js';
import type { ConversationContext, MenuContext } from '../../types.js';
import { localizedDate, localizedNumber, resolveContextLocale, t } from '../../locale.js';
import {
  buildAdminEmptyState,
  buildAdminPromptScreen,
  buildAdminScreen,
  buildBreadcrumb,
  buildStatusBadge,
  guardAdminCallbacks,
  renderScreen,
  type AdminScreenNotice,
  type UserScreenField,
  type UserScreenSection,
} from '../../ui.js';
import { callbackData } from '../../callbackData.js';
import { escapeTelegramMarkdown, sanitizeTelegramInlineCode } from '../../rendering.js';
import {
  appendAdminFooterNav,
  appendAdminPagination,
  buildAdminConfirmKeyboard,
  markAdminContext,
  pushAdminNav,
} from '../../admin/adminNav.js';
import { registerAdminRoute } from '../../admin/adminRouter.js';
import { registerAdminInputHandler, startAdminInput } from '../../admin/adminInput.js';
import {
  createDetachedTaskSnapshot,
  deliverDetachedScreen,
  launchDetachedTelegramTask,
} from '../../detachedTasks.js';
import {
  expiredCleanupExcludeVip,
  expiredCleanupGraceDays,
  expiredCleanupIncludeLimited,
} from '../../../domain/services/FeatureSettings.js';
import { acquireUserActionCooldown } from '../../middleware/actionCooldown.js';

const ORPHAN_PAGE_SIZE = 6;
const UUID_CAPTURE = '([0-9a-fA-F-]{36})';
const BYTES_PER_GB = 1024 ** 3;

export type OrphanIssue = {
  id: string;
  panelId?: string;
  kind: 'local_missing_remote' | 'remote_unbound';
  configUsername: string;
  localOwnerTelegramId: number | null;
  status?: string;
  firstSeenAt: Date;
};

type OrphanIssuePage = {
  issues: OrphanIssue[];
  page: number;
  totalPages: number;
  total: number;
};

type EnrichedOrphanIssue = {
  issue: OrphanIssue;
  ownerProfile: LocalUserProfile | null;
  suggestedOwner: LocalUserProfile | null;
};

export interface RenderOrphanIssuesOptions {
  filter?: OrphanIssueFilter;
  search?: string;
  banner?: string;
  notice?: AdminScreenNotice;
}

/** Extract a candidate Telegram ID embedded in a config username (e.g., h_6698253699_75) or panel note. */
export function extractCandidateTelegramId(
  configUsername: string,
  note?: string | null
): number | null {
  const sources = [configUsername, note ?? ''];
  for (const source of sources) {
    if (!source) continue;
    const match = /(?:^|[^0-9])([1-9]\d{5,14})(?:[^0-9]|$)/u.exec(source);
    if (match?.[1]) {
      const parsed = Number(match[1]);
      if (Number.isSafeInteger(parsed) && parsed > 0) return parsed;
    }
  }
  return null;
}

function formatUserDisplay(profile: LocalUserProfile | null, fallbackId?: number | null): string {
  if (profile) {
    const fullName = [profile.firstName, profile.lastName].filter(Boolean).join(' ').trim();
    const handle = profile.username ? `@${escapeTelegramMarkdown(profile.username)}` : '';
    const nameAndHandle = [
      fullName ? escapeTelegramMarkdown(fullName) : '',
      handle ? (fullName ? `(${handle})` : handle) : '',
    ]
      .filter(Boolean)
      .join(' ');
    return nameAndHandle
      ? `${nameAndHandle} · \`${profile.telegramId}\``
      : `\`${profile.telegramId}\``;
  }
  if (fallbackId !== null && fallbackId !== undefined) {
    return `\`${fallbackId}\``;
  }
  return '—';
}

function formatUserShortBadge(
  profile: LocalUserProfile | null,
  fallbackId?: number | null
): string {
  if (profile?.firstName?.trim()) {
    return profile.firstName.trim().slice(0, 14);
  }
  if (profile?.username?.trim()) {
    return `@${profile.username.trim().slice(0, 13)}`;
  }
  if (fallbackId) {
    return String(fallbackId);
  }
  return '';
}

export function resolveOrphanAssignErrorKey(err: unknown): string {
  const code = err instanceof Error ? err.message : '';
  switch (code) {
    case 'ORPHAN_TARGET_BANNED':
      return 'admin_orphan_assign_target_banned';
    case 'ORPHAN_REMOTE_DELETED':
      return 'admin_orphan_assign_remote_deleted';
    case 'ORPHAN_ALREADY_BOUND':
      return 'admin_orphan_assign_already_bound';
    default:
      return 'admin_orphan_assign_failed';
  }
}

export async function renderAdminRegistry(
  ctx: MenuContext,
  notice?: AdminScreenNotice
): Promise<void> {
  if (!ctx.services) return;
  markAdminContext(ctx);
  const admins = await ctx.services.adminService.listAdmins();
  const adminProfiles = await Promise.all(
    admins.map(async (admin) => ({
      admin,
      profile: await ctx.services?.userService.findProfile(String(admin.telegramId)),
    }))
  );

  const keyboard = new InlineKeyboard();
  for (const { admin, profile } of adminProfiles) {
    const isCurrentAdmin = admin.telegramId === ctx.from?.id;
    const namePart = profile?.username
      ? `@${profile.username}`
      : profile?.firstName
        ? `${profile.firstName} (${admin.telegramId})`
        : String(admin.telegramId);

    const buttonLabel = `${isCurrentAdmin ? '⭐' : '🛡️'} ${namePart}${isCurrentAdmin ? ` · ${t(ctx, 'admin_admin_you')}` : ''}`;
    keyboard.text(buttonLabel, callbackData('admin', 'admins', 'view', admin.telegramId));
    if (!isCurrentAdmin) {
      keyboard.text(
        t(ctx, 'admin_remove_admin_button'),
        callbackData('admin', 'admins', 'remove', admin.telegramId)
      );
    }
    keyboard.row();
  }
  keyboard.text(t(ctx, 'admin_add_admin_button'), 'admin:admins:add').row();
  keyboard
    .text(`‹ ${t(ctx, 'admin_cfg_admins_support_button')}`, 'adm:cfg:adm')
    .text(t(ctx, 'admin_menu_back_to_admin'), 'nav:admin');

  const breadcrumb = buildBreadcrumb(
    t(ctx, 'admin_home_title'),
    t(ctx, 'admin_menu_settings'),
    t(ctx, 'admin_registry_title')
  );
  const text = admins.length
    ? buildAdminScreen({
        emoji: '🛡️',
        title: t(ctx, 'admin_registry_title'),
        breadcrumb,
        notice,
        primary: {
          label: t(ctx, 'admin_registry_count_label'),
          value: localizedNumber(admins.length, ctx),
          inline: true,
          emphasizeValue: true,
        },
        sections: [
          {
            title: t(ctx, 'admin_registry_section'),
            fields: adminProfiles.map(({ admin, profile }) => {
              const isCurrentAdmin = admin.telegramId === ctx.from?.id;
              let label = String(admin.telegramId);
              if (profile?.username) {
                label = `@${escapeTelegramMarkdown(profile.username)} (${admin.telegramId})`;
              } else if (profile?.firstName) {
                label = `${escapeTelegramMarkdown(profile.firstName)} (${admin.telegramId})`;
              }
              return {
                label,
                value: isCurrentAdmin
                  ? buildStatusBadge(ctx, 'active', t(ctx, 'admin_admin_you'))
                  : buildStatusBadge(ctx, 'active'),
              };
            }),
          },
        ],
      })
    : buildAdminEmptyState(
        '🛡️',
        t(ctx, 'admin_registry_empty_title'),
        t(ctx, 'admin_registry_empty_body'),
        { breadcrumb, notice }
      );
  await renderMaintenanceScreen(ctx, text, keyboard);
}

export async function renderOrphanIssues(
  ctx: MenuContext,
  requestedPage?: number,
  options?: RenderOrphanIssuesOptions
): Promise<void> {
  if (!ctx.services) return;
  markAdminContext(ctx);
  const savedView = ctx.session?.adminOrphanView;
  const filter: OrphanIssueFilter = options?.filter ?? savedView?.filter ?? 'all';
  const search =
    options && 'search' in options
      ? options.search?.trim() || undefined
      : savedView?.search?.trim() || undefined;
  const targetPage = requestedPage ?? savedView?.page ?? 1;

  const result = (await ctx.services.configReconciliationService.listIssues(
    targetPage,
    ORPHAN_PAGE_SIZE,
    { filter, search }
  )) as OrphanIssuePage;

  const rawSummary = await ctx.services.configReconciliationService
    .getQueueSummary?.()
    .catch(() => null);
  const summary: OrphanQueueSummary = rawSummary ?? {
    openTotal: filter === 'ignored' ? 0 : result.total,
    remoteUnbound: result.issues.filter((i) => i.kind === 'remote_unbound').length,
    localMissingRemote: result.issues.filter((i) => i.kind === 'local_missing_remote').length,
    ignored: filter === 'ignored' ? result.total : 0,
  };

  if (ctx.session) {
    ctx.session.adminOrphanView = {
      filter,
      page: result.page,
      ...(search ? { search } : {}),
    };
  }

  const enrichedIssues = await enrichOrphanIssuesPage(ctx, result.issues);
  const resolvedNotice: AdminScreenNotice | undefined =
    options?.notice ?? (options?.banner ? { tone: 'info', text: options.banner } : undefined);

  await renderMaintenanceScreen(
    ctx,
    buildOrphanQueueScreen(ctx, result, enrichedIssues, summary, {
      filter,
      search,
      notice: resolvedNotice,
    }),
    buildOrphanQueueKeyboard(ctx, result, enrichedIssues, summary, { filter, search })
  );
}

async function enrichOrphanIssuesPage(
  ctx: MenuContext,
  issues: OrphanIssue[]
): Promise<EnrichedOrphanIssue[]> {
  return Promise.all(
    issues.map(async (issue) => {
      if (issue.kind === 'local_missing_remote' && issue.localOwnerTelegramId) {
        const ownerProfile =
          (await ctx.services?.userService
            ?.findProfile?.(String(issue.localOwnerTelegramId))
            .catch(() => null)) ?? null;
        return { issue, ownerProfile, suggestedOwner: null };
      }
      const candidateId = extractCandidateTelegramId(issue.configUsername);
      const suggestedOwner = candidateId
        ? ((await ctx.services?.userService
            ?.findProfile?.(String(candidateId))
            .catch(() => null)) ?? null)
        : null;
      return {
        issue,
        ownerProfile: null,
        suggestedOwner: suggestedOwner && !suggestedOwner.isBanned ? suggestedOwner : null,
      };
    })
  );
}

function normalizeIdentifierQuery(raw: string): string {
  // Convert Persian/Arabic digits to ASCII and strip bidi marks while preserving `_` and `@`.
  return raw
    .replace(/[\u06F0-\u06F9]/gu, (ch) => String(ch.charCodeAt(0) - 0x06f0))
    .replace(/[\u0660-\u0669]/gu, (ch) => String(ch.charCodeAt(0) - 0x0660))
    .replace(/[\u200e\u200f\u202a-\u202e\u2066-\u2069]/gu, '')
    .trim();
}

function formatAdminConfirmTarget(profile: {
  telegramId: number;
  username?: string | null;
  firstName?: string | null;
  lastName?: string | null;
}): string {
  const fullName = [profile.firstName, profile.lastName].filter(Boolean).join(' ').trim();
  const handle = profile.username ? `@${escapeTelegramMarkdown(profile.username)}` : '';
  const namePart = fullName ? escapeTelegramMarkdown(fullName) : '';
  return [namePart, handle, `\`${profile.telegramId}\``].filter(Boolean).join(' · ');
}

function registerMaintenanceInputHandlers(): void {
  registerAdminInputHandler('orp:search', async (ctx, rawText) => {
    const normalizedSearch = normalizeIdentifierQuery(rawText);
    if (ctx.session) {
      ctx.session.adminOrphanView = {
        filter: ctx.session.adminOrphanView?.filter ?? 'all',
        page: 1,
        ...(normalizedSearch ? { search: normalizedSearch } : {}),
      };
    }
    return { status: 'done', redirectRoute: 'adm:orp:back' };
  });

  registerAdminInputHandler('orp:assign', async (ctx, rawText, state) => {
    if (!ctx.services || !ctx.from) return { status: 'done' };
    const issueId = String(state.payload?.issueId ?? '');
    const configUsername = String(state.payload?.configUsername ?? '');
    const query = normalizeIdentifierQuery(rawText);

    const userSvc = ctx.services.userService;
    const target =
      typeof userSvc.findExactProfileByIdentifier === 'function'
        ? await userSvc.findExactProfileByIdentifier(query)
        : await userSvc.findProfile(query);

    if (!target) {
      return {
        status: 'retry',
        promptText: buildAdminPromptScreen(
          '👤',
          t(ctx, 'admin_orphan_detail_title'),
          t(ctx, 'admin_orphan_assign_prompt'),
          {
            breadcrumb: buildBreadcrumb(t(ctx, 'admin_home_title'), t(ctx, 'admin_nav_panels')),
            currentLabel: t(ctx, 'admin_orphan_service_label'),
            currentValue: `\`${sanitizeTelegramInlineCode(configUsername)}\``,
            error: t(ctx, 'admin_user_not_found'),
          }
        ),
      };
    }

    const token = crypto.randomBytes(6).toString('hex');
    const targetLabel = formatAdminConfirmTarget(target);
    ctx.session.adminTargetConfirm = {
      token,
      kind: 'orp_assign',
      targetTelegramId: target.telegramId,
      targetLabel,
      issueId,
      configUsername,
      createdAt: Date.now(),
    };
    delete ctx.session.adminInput;
    await renderMaintenanceScreen(
      ctx,
      buildAdminScreen({
        emoji: '⚠️',
        title: t(ctx, 'admin_confirm_target_title'),
        breadcrumb: buildBreadcrumb(t(ctx, 'admin_home_title'), t(ctx, 'admin_nav_panels')),
        subtitle: t(ctx, 'admin_confirm_target_subtitle'),
        sections: [
          {
            fields: [
              {
                label: t(ctx, 'admin_orphan_service_label'),
                value: `\`${sanitizeTelegramInlineCode(configUsername)}\``,
              },
              {
                label: t(ctx, 'admin_registry_id_label'),
                value: targetLabel,
              },
            ],
          },
        ],
      }),
      buildAdminConfirmKeyboard(ctx, {
        confirmCallback: callbackData('adm', 'cfmt', token),
        confirmLabel: t(ctx, 'admin_confirm_target_button'),
        cancelCallback: 'adm:orp:back',
      })
    );
    return { status: 'handled' };
  });

  registerAdminInputHandler('adm:add', async (ctx, rawText) => {
    if (!ctx.services || !ctx.from) return { status: 'done' };
    const query = normalizeIdentifierQuery(rawText);
    const numericId = /^[1-9]\d*$/u.test(query) ? Number(query) : undefined;
    let telegramId = numericId && Number.isSafeInteger(numericId) ? numericId : undefined;
    let profile: LocalUserProfile | null;
    const userSvc = ctx.services.userService;
    if (telegramId) {
      profile =
        typeof userSvc.findExactProfileByIdentifier === 'function'
          ? await userSvc.findExactProfileByIdentifier(String(telegramId))
          : await userSvc.findProfile(String(telegramId));
    } else {
      profile =
        typeof userSvc.findExactProfileByIdentifier === 'function'
          ? await userSvc.findExactProfileByIdentifier(query)
          : await userSvc.findProfile(query);
      telegramId = profile?.telegramId;
    }
    if (!telegramId) {
      return {
        status: 'retry',
        promptText: buildAdminPromptScreen(
          '➕',
          t(ctx, 'admin_registry_title'),
          t(ctx, 'admin_add_admin_prompt'),
          {
            breadcrumb: buildBreadcrumb(t(ctx, 'admin_home_title'), t(ctx, 'admin_menu_settings')),
            error: t(ctx, 'admin_invalid_telegram_id'),
          }
        ),
      };
    }
    const token = crypto.randomBytes(6).toString('hex');
    const targetLabel = profile ? formatAdminConfirmTarget(profile) : `\`${telegramId}\``;
    ctx.session.adminTargetConfirm = {
      token,
      kind: 'adm_add',
      targetTelegramId: telegramId,
      targetLabel,
      createdAt: Date.now(),
    };
    delete ctx.session.adminInput;
    await renderMaintenanceScreen(
      ctx,
      buildAdminScreen({
        emoji: '⚠️',
        title: t(ctx, 'admin_confirm_target_title'),
        breadcrumb: buildBreadcrumb(
          t(ctx, 'admin_home_title'),
          t(ctx, 'admin_menu_settings'),
          t(ctx, 'admin_registry_title')
        ),
        subtitle: t(ctx, 'admin_confirm_target_subtitle'),
        primary: {
          label: t(ctx, 'admin_registry_id_label'),
          value: targetLabel,
          inline: true,
        },
      }),
      buildAdminConfirmKeyboard(ctx, {
        confirmCallback: callbackData('adm', 'cfmt', token),
        confirmLabel: t(ctx, 'admin_confirm_target_button'),
        cancelCallback: 'adm:cfg:adm',
      })
    );
    return { status: 'handled' };
  });
}

export function registerAdminMaintenanceRoutes(bot: Bot<MenuContext>): void {
  const adminCallback = guardAdminCallbacks(bot);
  registerMaintenanceInputHandlers();

  // Unified `adm:orp:*` routes
  registerAdminRoute(/^adm:orp:p:(\d+)$/u, async (ctx, match, notice) => {
    await renderOrphanIssues(ctx, Number(match?.[1]) || 1, { notice });
  });
  registerAdminRoute('adm:orp:open', async (ctx) => {
    delete ctx.session.adminOrphanView;
    await renderOrphanIssues(ctx, 1, { filter: 'all', search: undefined });
  });
  registerAdminRoute('adm:orp:back', async (ctx, _m, notice) => {
    await renderOrphanIssues(ctx, undefined, { notice });
  });
  registerAdminRoute(new RegExp(`^adm:orp:v:${UUID_CAPTURE}$`, 'u'), async (ctx, match) => {
    if (!ctx.services) return;
    const issue = (await ctx.services.configReconciliationService.getIssue(match![1]!)) as
      OrphanIssue | undefined;
    if (!issue || issue.status === 'resolved') {
      await renderOrphanIssues(ctx, undefined, {
        notice: { tone: 'warning', text: t(ctx, 'admin_orphan_issue_missing') },
      });
      return;
    }
    await renderOrphanIssueDetail(ctx, issue);
  });

  // Admin Registry callbacks
  registerAdminRoute('adm:adm:open', async (ctx, _m, notice) => {
    await renderAdminRegistry(ctx, notice);
  });

  // Cleanup & Maintenance Center (`adm:cln*`)
  const getCleanupPreviewOptions = (ctx: MenuContext, limit = 50) => {
    const ts = ctx.services?.translationService;
    const minDaysExpired = ts ? expiredCleanupGraceDays(ts, 14) : 14;
    const includeLimited = ts ? expiredCleanupIncludeLimited(ts) : false;
    const excludeVipGroups = ts ? expiredCleanupExcludeVip(ts) : true;
    const statuses = includeLimited ? ['expired', 'limited'] : ['expired'];
    return { statuses, minDaysExpired, excludeVipGroups, limit };
  };

  const localizeConfigStatus = (status: string | null | undefined, isFa: boolean) => {
    if (!isFa) return status ?? 'expired';
    if (status === 'expired') return 'منقضی';
    if (status === 'limited') return 'اتمام حجم';
    if (status === 'disabled') return 'غیرفعال';
    if (status === 'on_hold') return 'در انتظار اتصال';
    return status ?? 'نامشخص';
  };

  const renderCleanupHub = async (ctx: MenuContext, notice?: AdminScreenNotice) => {
    const isFa = resolveContextLocale(ctx) === 'fa';
    if (!ctx.services?.cleanupService) {
      await renderMaintenanceScreen(
        ctx,
        buildAdminEmptyState(
          '⚠️',
          isFa ? 'مرکز پاکسازی و نگهداری' : 'Cleanup & Maintenance Center',
          isFa ? 'سرویس پاکسازی در دسترس نیست.' : 'Cleanup service unavailable.'
        ),
        appendAdminFooterNav(new InlineKeyboard(), ctx, {
          backCallback: 'adm:cfg',
          backLabel: t(ctx, 'admin_menu_settings'),
          showHome: true,
        })
      );
      return;
    }
    markAdminContext(ctx);
    const previewOpts = getCleanupPreviewOptions(ctx, 50);
    const [expiredPreview, openOrphans, manualReview] = await Promise.all([
      ctx.services.cleanupService
        .previewExpiredConfigs(previewOpts)
        .catch(() => ({ candidates: [], totalBytesFreed: 0, settings: {} })),
      ctx.services.cleanupService.listOrphans('open').catch(() => []),
      ctx.services.cleanupService.listManualReview().catch(() => []),
    ]);

    const title = isFa ? 'مرکز پاکسازی و نگهداری' : 'Cleanup & Maintenance Center';
    const graceLbl = localizedNumber(previewOpts.minDaysExpired, ctx);
    const text = buildAdminScreen({
      emoji: '🧹',
      title,
      breadcrumb: buildBreadcrumb(t(ctx, 'admin_home_title'), t(ctx, 'admin_menu_settings'), title),
      notice,
      sections: [
        {
          fields: [
            {
              label: isFa
                ? `سرویس‌های منقضی (+${graceLbl} روز)`
                : `Expired Configs (+${graceLbl}d)`,
              value: localizedNumber(expiredPreview.candidates.length, ctx),
            },
            {
              label: isFa ? 'کانفیگ‌های Orphan باز' : 'Open Orphans',
              value: localizedNumber(openOrphans.length, ctx),
            },
            {
              label: isFa ? 'سفارش‌های بررسی دستی' : 'Manual Review Orders',
              value: localizedNumber(manualReview.length, ctx),
            },
          ],
        },
      ],
    });

    const kb = new InlineKeyboard()
      .text(
        isFa
          ? `🗑 پاکسازی منقضی‌ها (${localizedNumber(expiredPreview.candidates.length, ctx)})`
          : `🗑 Expired Cleanup (${localizedNumber(expiredPreview.candidates.length, ctx)})`,
        'adm:cln:exp'
      )
      .row()
      .text(
        isFa
          ? `🧩 مدیریت Orphan (${localizedNumber(openOrphans.length, ctx)})`
          : `🧩 Orphans (${localizedNumber(openOrphans.length, ctx)})`,
        'adm:orp:open'
      )
      .text(
        isFa
          ? `⚠️ بررسی دستی (${localizedNumber(manualReview.length, ctx)})`
          : `⚠️ Manual Review (${localizedNumber(manualReview.length, ctx)})`,
        'adm:cln:mr'
      )
      .row()
      .text(isFa ? '🗄 پاکسازی دستی دیتابیس' : '🗄 Run DB Pruning', 'adm:cln:prune')
      .row();
    appendAdminFooterNav(kb, ctx, {
      backCallback: 'adm:cfg',
      backLabel: t(ctx, 'admin_menu_settings'),
      showHome: true,
    });
    await renderMaintenanceScreen(ctx, text, kb);
  };

  registerAdminRoute('adm:cln', async (ctx, _m, notice) => {
    await renderCleanupHub(ctx, notice);
  });

  registerAdminRoute('adm:cln:exp', async (ctx) => {
    if (!ctx.services?.cleanupService) {
      await renderCleanupHub(ctx);
      return;
    }
    markAdminContext(ctx);
    const isFa = resolveContextLocale(ctx) === 'fa';
    const previewOpts = getCleanupPreviewOptions(ctx, 50);
    const preview = await ctx.services.cleanupService.previewExpiredConfigs(previewOpts);
    if (ctx.session) {
      ctx.session.pendingCleanupConfigIds = preview.candidates.map((c) => c.id);
    }
    const kb = new InlineKeyboard();
    if (preview.candidates.length > 0) {
      kb.text(
        isFa
          ? `🗑 ادامه برای حذف (${localizedNumber(preview.candidates.length, ctx)} مورد)`
          : `🗑 Review Delete (${localizedNumber(preview.candidates.length, ctx)})`,
        'adm:cln:exp:confirm'
      ).row();
    }
    appendAdminFooterNav(kb, ctx, {
      backCallback: 'adm:cln',
      backLabel: isFa ? 'مرکز پاکسازی' : 'Cleanup Center',
      showHome: true,
    });
    const shown = preview.candidates.slice(0, 10);
    const hidden = preview.candidates.length - shown.length;
    const text = buildAdminScreen({
      emoji: '🗑',
      title: isFa ? 'پیش‌نمایش پاکسازی منقضی‌ها' : 'Expired Cleanup Preview',
      sections: [
        {
          fields:
            preview.candidates.length === 0
              ? [{ label: '—', value: isFa ? 'مورد واجد شرایط یافت نشد.' : 'No eligible configs.' }]
              : [
                  ...shown.map((c) => ({
                    label: escapeTelegramMarkdown(c.configUsername),
                    value: `${localizeConfigStatus(c.panelStatus, isFa)} · \`${c.telegramId}\``,
                  })),
                  ...(hidden > 0
                    ? [
                        {
                          label: '—',
                          value: isFa
                            ? `+ ${localizedNumber(hidden, ctx)} مورد دیگر`
                            : `+ ${localizedNumber(hidden, ctx)} more items`,
                        },
                      ]
                    : []),
                ],
        },
      ],
      footer: isFa
        ? 'پیش از حذف، وضعیت زنده هر سرویس روی پنل Rebecca بررسی می‌شود.'
        : 'Every service is live-verified on Rebecca before deletion.',
    });
    await renderMaintenanceScreen(ctx, text, kb);
  });

  registerAdminRoute('adm:cln:exp:confirm', async (ctx) => {
    if (!ctx.services?.cleanupService) {
      await renderCleanupHub(ctx);
      return;
    }
    const isFa = resolveContextLocale(ctx) === 'fa';
    const ids = ctx.session?.pendingCleanupConfigIds ?? [];
    if (ids.length === 0) {
      await renderCleanupHub(ctx, {
        tone: 'warning',
        text: isFa
          ? 'لیست پیش‌نمایش منقضی شده؛ دوباره بررسی کنید.'
          : 'Preview expired; please reopen.',
      });
      return;
    }
    await renderMaintenanceScreen(
      ctx,
      buildAdminScreen({
        emoji: '⚠️',
        title: isFa ? 'تایید نهایی پاکسازی سرویس‌ها' : 'Confirm Batch Deletion',
        primary: {
          label: isFa ? 'تعداد سرویس‌های انتخاب‌شده' : 'Selected Services',
          value: localizedNumber(ids.length, ctx),
          inline: true,
        },
        footer: isFa
          ? 'این عملیات غیرقابل بازگشت است. سرویس‌های فعال یا تمدیدشده به‌صورت خودکار رد می‌شوند.'
          : 'This action is irreversible. Active or renewed services are skipped automatically.',
      }),
      buildAdminConfirmKeyboard(ctx, {
        confirmLabel: isFa ? '✅ تایید و اجرای پاکسازی زنده' : '✅ Confirm Live-Verified Delete',
        confirmCallback: 'adm:cln:exp:run',
        cancelCallback: 'adm:cln:exp',
      })
    );
  });

  registerAdminRoute('adm:cln:exp:run', async (ctx) => {
    if (!ctx.services?.cleanupService || !ctx.from) {
      await renderCleanupHub(ctx);
      return;
    }
    const isFa = resolveContextLocale(ctx) === 'fa';
    const ids = ctx.session?.pendingCleanupConfigIds ?? [];
    if (ids.length === 0) {
      await renderCleanupHub(ctx, {
        tone: 'warning',
        text: isFa
          ? 'لیست پیش‌نمایش منقضی شده؛ دوباره بررسی کنید.'
          : 'Preview expired; please reopen.',
      });
      return;
    }
    if (!acquireUserActionCooldown(ctx.from.id, 'adm:cln:exp:run', 15_000)) {
      await renderCleanupHub(ctx, {
        tone: 'warning',
        text: t(ctx, 'operation_in_progress'),
      });
      return;
    }
    if (ctx.session) {
      delete ctx.session.pendingCleanupConfigIds;
    }

    await renderMaintenanceScreen(
      ctx,
      buildAdminScreen({
        emoji: '⏳',
        title: isFa ? 'پاکسازی زنده در حال اجراست...' : 'Live-Verified Cleanup Running...',
        footer: isFa
          ? `در حال بررسی زنده و پاکسازی ${localizedNumber(ids.length, ctx)} سرویس روی پنل Rebecca؛ نتیجه به‌زودی نمایش داده می‌شود.`
          : `Verifying and cleaning ${localizedNumber(ids.length, ctx)} services on Rebecca; result will appear shortly.`,
      }),
      new InlineKeyboard().text(isFa ? 'مرکز پاکسازی' : 'Cleanup Center', 'adm:cln')
    );

    const snapshot = createDetachedTaskSnapshot(ctx);
    const { chatId, messageId, expectedRevision, renderCtx } = snapshot;
    const api = ctx.api;
    const cleanupService = ctx.services.cleanupService;
    const actorId = ctx.from.id;
    launchDetachedTelegramTask('admin-expired-cleanup', async () => {
      try {
        const res = await cleanupService.executeExpiredCleanup({
          configIds: ids,
          verifyLivePanel: true,
          actorTelegramId: actorId,
        });
        const doneText = buildAdminScreen({
          emoji: res.failed > 0 ? '⚠️' : '✅',
          title: isFa ? 'نتیجه پاکسازی سرویس‌های منقضی' : 'Expired Cleanup Complete',
          sections: [
            {
              fields: [
                {
                  label: isFa ? 'حذف‌شده' : 'Deleted',
                  value: localizedNumber(res.deleted, renderCtx),
                },
                {
                  label: isFa ? 'رد شده (فعال/محافظت‌شده)' : 'Skipped',
                  value: localizedNumber(res.skipped, renderCtx),
                },
                {
                  label: isFa ? 'خطا' : 'Failed',
                  value: localizedNumber(res.failed, renderCtx),
                },
              ],
            },
          ],
        });
        const backKb = new InlineKeyboard().text(
          isFa ? '↩️ مرکز پاکسازی' : '↩️ Cleanup Center',
          'adm:cln'
        );
        await deliverDetachedScreen(api, chatId, messageId, doneText, backKb, {
          expectedRevision,
        });
      } catch {
        await deliverDetachedScreen(
          api,
          chatId,
          messageId,
          buildAdminEmptyState(
            '⚠️',
            isFa ? 'خطا در پاکسازی' : 'Cleanup Failed',
            isFa ? 'اجرای پاکسازی با خطا مواجه شد.' : 'Expired cleanup failed.'
          ),
          new InlineKeyboard().text(isFa ? '↩️ مرکز پاکسازی' : '↩️ Cleanup Center', 'adm:cln'),
          { expectedRevision }
        );
      }
    });
  });

  registerAdminRoute('adm:cln:mr', async (ctx, _m, notice) => {
    if (!ctx.services?.cleanupService) {
      await renderCleanupHub(ctx);
      return;
    }
    markAdminContext(ctx);
    const isFa = resolveContextLocale(ctx) === 'fa';
    const intents = await ctx.services.cleanupService.listManualReview();
    const shown = intents.slice(0, 6);
    const hidden = intents.length - shown.length;
    const kb = new InlineKeyboard();
    for (const intent of shown) {
      kb.text(
        isFa ? `✅ تکمیل #${intent.id.slice(0, 6)}` : `✅ Complete #${intent.id.slice(0, 6)}`,
        `adm:cln:mrc:${intent.id}`
      )
        .text(isFa ? `↩️ بازگشت وجه` : `↩️ Refund`, `adm:cln:mrr:${intent.id}`)
        .row();
    }
    appendAdminFooterNav(kb, ctx, {
      backCallback: 'adm:cln',
      backLabel: isFa ? 'مرکز پاکسازی' : 'Cleanup Center',
      showHome: true,
    });
    const text = buildAdminScreen({
      emoji: '⚠️',
      title: isFa ? 'سفارش‌های نیازمند بررسی دستی' : 'Manual Review Orders',
      notice,
      sections: [
        {
          fields:
            intents.length === 0
              ? [{ label: '—', value: isFa ? 'مورد معلقی وجود ندارد.' : 'No stuck intents.' }]
              : [
                  ...shown.map((i) => ({
                    label: `${i.telegramId} · ${localizedNumber(i.amount, ctx)} ${t(ctx, 'currency_toman')}`,
                    value: `\`${sanitizeTelegramInlineCode(i.configUsername ?? i.id)}\` (${
                      i.type === 'renew_config'
                        ? isFa
                          ? 'تمدید'
                          : 'Renewal'
                        : isFa
                          ? 'خرید جدید'
                          : 'New Config'
                    })`,
                  })),
                  ...(hidden > 0
                    ? [
                        {
                          label: '—',
                          value: isFa
                            ? `+ ${localizedNumber(hidden, ctx)} مورد دیگر (در وب‌اپ قابل مشاهده است)`
                            : `+ ${localizedNumber(hidden, ctx)} more (view all in WebApp)`,
                        },
                      ]
                    : []),
                ],
        },
      ],
    });
    await renderMaintenanceScreen(ctx, text, kb);
  });

  // Two-step confirmation for manual review resolution
  registerAdminRoute(/^adm:cln:mr(c|r):([a-zA-Z0-9_-]+)$/u, async (ctx, match) => {
    if (!ctx.services?.cleanupService) {
      await renderCleanupHub(ctx);
      return;
    }
    const isFa = resolveContextLocale(ctx) === 'fa';
    const mode = match![1] as 'c' | 'r';
    const intentId = match![2]!;
    await renderMaintenanceScreen(
      ctx,
      buildAdminScreen({
        emoji: '⚠️',
        title:
          mode === 'c'
            ? isFa
              ? 'تایید تکمیل سفارش و کسر وجه'
              : 'Confirm Complete & Charge'
            : isFa
              ? 'تایید لغو و آزادسازی موجودی رزرو'
              : 'Confirm Release & Refund',
        primary: {
          label: isFa ? 'شناسه سفارش' : 'Intent ID',
          value: `\`${sanitizeTelegramInlineCode(intentId)}\``,
          inline: true,
        },
        footer:
          mode === 'c'
            ? isFa
              ? 'موجودی رزرو نهایی کسر و سرویس به کاربر متصل می‌شود (وضعیت روی پنل بررسی می‌شود).'
              : 'Reserved balance will be charged and service bound after panel verification.'
            : isFa
              ? 'موجودی رزرو کاربر آزاد و کد تخفیف/موجودی بسته بازگردانده می‌شود.'
              : 'Reserved wallet balance, promo, and package inventory will be released.',
      }),
      buildAdminConfirmKeyboard(ctx, {
        confirmLabel:
          mode === 'c'
            ? isFa
              ? '✅ تایید تکمیل'
              : '✅ Confirm Complete'
            : isFa
              ? '↩️ تایید آزادسازی وجه'
              : '↩️ Confirm Release',
        confirmCallback: `adm:cln:mr${mode}x:${intentId}`,
        cancelCallback: 'adm:cln:mr',
      })
    );
  });

  registerAdminRoute(/^adm:cln:mr(c|r)x:([a-zA-Z0-9_-]+)$/u, async (ctx, match) => {
    if (!ctx.services?.cleanupService || !ctx.from) {
      await renderCleanupHub(ctx);
      return;
    }
    const isFa = resolveContextLocale(ctx) === 'fa';
    if (!acquireUserActionCooldown(ctx.from.id, `adm:cln:mr:${match![2]}`, 5_000)) {
      await renderCleanupHub(ctx, { tone: 'warning', text: t(ctx, 'operation_in_progress') });
      return;
    }
    const resolution = match![1] === 'c' ? 'complete' : 'refund_release';
    try {
      await ctx.services.cleanupService.resolveManualReview({
        intentId: match![2]!,
        resolution,
        actorTelegramId: ctx.from.id,
      });
      await renderCleanupHub(ctx, {
        tone: 'success',
        text: isFa ? 'سفارش با موفقیت حل‌وفصل شد.' : 'Manual review intent resolved.',
      });
    } catch (err: unknown) {
      await renderCleanupHub(ctx, {
        tone: 'error',
        text: escapeTelegramMarkdown(
          err instanceof Error ? err.message : isFa ? 'عملیات ناموفق بود.' : 'Resolution failed'
        ),
      });
    }
  });

  registerAdminRoute('adm:cln:prune', async (ctx) => {
    if (!ctx.services?.cleanupService) {
      await renderCleanupHub(ctx);
      return;
    }
    const isFa = resolveContextLocale(ctx) === 'fa';
    await renderMaintenanceScreen(
      ctx,
      buildAdminScreen({
        emoji: '🗄',
        title: isFa ? 'تایید پاکسازی دستی دیتابیس' : 'Confirm Manual DB Pruning',
        footer: isFa
          ? 'لاگ‌ها و داده‌های عملیاتی قدیمی‌تر از بازه نگهداری پاک می‌شوند. سوابق مالی و کیف پول کاملاً حفظ می‌مانند.'
          : 'Old operational logs and expired sessions past retention will be pruned. Financial ledgers remain untouched.',
      }),
      buildAdminConfirmKeyboard(ctx, {
        confirmLabel: isFa ? '✅ اجرای پاکسازی دیتابیس' : '✅ Run DB Pruning',
        confirmCallback: 'adm:cln:prunec',
        cancelCallback: 'adm:cln',
      })
    );
  });

  registerAdminRoute('adm:cln:prunec', async (ctx) => {
    if (!ctx.services?.cleanupService || !ctx.from) {
      await renderCleanupHub(ctx);
      return;
    }
    const isFa = resolveContextLocale(ctx) === 'fa';
    if (!acquireUserActionCooldown(ctx.from.id, 'adm:cln:prune', 10_000)) {
      await renderCleanupHub(ctx, { tone: 'warning', text: t(ctx, 'operation_in_progress') });
      return;
    }
    try {
      const res = await ctx.services.cleanupService.runManualDataPrune(ctx.from.id);
      await renderCleanupHub(ctx, {
        tone: 'success',
        text: isFa
          ? `پاکسازی دیتابیس انجام شد (${localizedNumber(res.totalDeleted, ctx)} ردیف حذف شد).`
          : `DB pruning complete (${localizedNumber(res.totalDeleted, ctx)} rows removed).`,
      });
    } catch (err: unknown) {
      await renderCleanupHub(ctx, {
        tone: 'error',
        text: escapeTelegramMarkdown(
          err instanceof Error
            ? err.message
            : isFa
              ? 'پاکسازی دیتابیس ناموفق بود.'
              : 'Pruning failed'
        ),
      });
    }
  });
  adminCallback('admin:admins:open', async (ctx) => {
    await ctx.answerCallbackQuery();
    await renderAdminRegistry(ctx);
  });
  adminCallback('admin:admins:list', async (ctx) => {
    await ctx.answerCallbackQuery();
    await renderAdminRegistry(ctx);
  });
  adminCallback(/^admin:admins:noop:\d+$/u, async (ctx) => {
    await ctx.answerCallbackQuery();
  });
  adminCallback(/^admin:admins:view:(\d+)$/u, async (ctx) => {
    if (!ctx.services) return;
    const target = Number(ctx.match[1]);
    const admins = await ctx.services.adminService.listAdmins();
    const adminRecord = admins.find((a) => a.telegramId === target);
    if (!adminRecord) {
      await ctx.answerCallbackQuery({
        text: t(ctx, 'admin_admin_not_found', { telegram_id: target }),
        show_alert: true,
      });
      await renderAdminRegistry(ctx);
      return;
    }
    await ctx.answerCallbackQuery();
    const profile = await ctx.services.userService.findProfile(String(target));
    const isCurrentAdmin = target === ctx.from?.id;

    const profileFields: UserScreenField[] = [];
    if (profile?.username) {
      profileFields.push({
        label: t(ctx, 'admin_detail_username_label'),
        value: `@${escapeTelegramMarkdown(profile.username)}`,
      });
    }
    if (profile?.firstName) {
      const fullName = [profile.firstName, profile.lastName].filter(Boolean).join(' ');
      profileFields.push({
        label: t(ctx, 'admin_detail_name_label'),
        value: escapeTelegramMarkdown(fullName),
      });
    }
    profileFields.push({
      label: t(ctx, 'admin_detail_created_at_label'),
      value: localizedDate(adminRecord.createdAt, ctx),
    });
    profileFields.push({
      label: t(ctx, 'admin_detail_added_by_label'),
      value: adminRecord.addedBy
        ? `\`${adminRecord.addedBy}\``
        : t(ctx, 'admin_detail_added_by_system'),
    });

    pushAdminNav(ctx.session, 'adm:cfg:adm');
    const keyboard = new InlineKeyboard();
    keyboard.text(t(ctx, 'admin_receipt_view_user_button'), `adm:usr:v:${target}`);
    if (!isCurrentAdmin) {
      keyboard.text(
        t(ctx, 'admin_remove_admin_button'),
        callbackData('admin', 'admins', 'remove', target)
      );
    }
    keyboard.row();
    appendAdminFooterNav(keyboard, ctx, {
      backCallback: 'admin:admins:open',
      backLabel: t(ctx, 'admin_menu_back_to_admins'),
      showHome: true,
    });

    await renderMaintenanceScreen(
      ctx,
      buildAdminScreen({
        emoji: '🛡️',
        title: t(ctx, 'admin_detail_title'),
        breadcrumb: buildBreadcrumb(
          t(ctx, 'admin_home_title'),
          t(ctx, 'admin_menu_settings'),
          t(ctx, 'admin_registry_title')
        ),
        primary: {
          label: t(ctx, 'admin_registry_id_label'),
          value: `\`${target}\``,
          inline: true,
        },
        sections: [
          {
            title: t(ctx, 'admin_detail_section_info'),
            fields: profileFields,
          },
        ],
      }),
      keyboard
    );
  });

  adminCallback('admin:admins:add', async (ctx) => {
    await ctx.answerCallbackQuery();
    await startAdminInput(ctx, {
      kind: 'adm:add',
      returnRoute: 'adm:cfg:adm',
      promptText: buildAdminPromptScreen(
        '➕',
        t(ctx, 'admin_registry_title'),
        t(ctx, 'admin_add_admin_prompt'),
        {
          breadcrumb: buildBreadcrumb(t(ctx, 'admin_home_title'), t(ctx, 'admin_menu_settings')),
        }
      ),
    });
  });

  adminCallback(/^admin:admins:remove:(\d+)$/u, async (ctx) => {
    const target = Number(ctx.match[1]);
    if (target === ctx.from?.id) {
      await ctx.answerCallbackQuery({ text: t(ctx, 'operation_failed'), show_alert: true });
      return;
    }
    const admins = (await ctx.services?.adminService.listAdmins()) ?? [];
    if (admins.length <= 1) {
      await ctx.answerCallbackQuery({
        text: t(ctx, 'admin_last_admin_cannot_remove'),
        show_alert: true,
      });
      return;
    }
    await ctx.answerCallbackQuery();
    const profile = await ctx.services?.userService.findProfile(String(target));
    const targetDisplay = profile?.username
      ? `@${escapeTelegramMarkdown(profile.username)} (\`${target}\`)`
      : `\`${target}\``;

    await renderMaintenanceScreen(
      ctx,
      buildAdminScreen({
        emoji: '⚠️',
        title: t(ctx, 'admin_remove_admin_title'),
        breadcrumb: buildBreadcrumb(
          t(ctx, 'admin_home_title'),
          t(ctx, 'admin_menu_settings'),
          t(ctx, 'admin_registry_title')
        ),
        subtitle: t(ctx, 'admin_remove_admin_subtitle'),
        primary: {
          label: t(ctx, 'admin_registry_id_label'),
          value: targetDisplay,
          inline: true,
        },
        footer: t(ctx, 'admin_remove_admin_consequence'),
      }),
      buildAdminConfirmKeyboard(ctx, {
        confirmCallback: callbackData('admin', 'admins', 'remove_confirm', target),
        cancelCallback: callbackData('admin', 'admins', 'view', target),
      })
    );
  });

  adminCallback(/^admin:admins:remove_confirm:(\d+)$/u, async (ctx) => {
    if (!ctx.services) return;
    const target = Number(ctx.match[1]);
    if (target === ctx.from?.id) {
      await ctx
        .answerCallbackQuery({ text: t(ctx, 'admin_self_cannot_remove'), show_alert: true })
        .catch(() => undefined);
      return;
    }
    await ctx.answerCallbackQuery({ text: t(ctx, 'operation_in_progress') }).catch(() => undefined);
    try {
      const removed = await ctx.services.adminService.removeAdmin(target, ctx.from.id);
      await renderAdminRegistry(ctx, {
        tone: removed ? 'success' : 'warning',
        text: removed
          ? t(ctx, 'admin_admin_removed_title')
          : t(ctx, 'admin_admin_not_found', { telegram_id: target }),
      });
    } catch (err) {
      const errKey =
        err instanceof LastAdminRemovalError
          ? 'admin_last_admin_cannot_remove'
          : err instanceof BootstrapOwnerRemovalError
            ? 'admin_bootstrap_owner_cannot_remove'
            : err instanceof SelfAdminRemovalError
              ? 'admin_self_cannot_remove'
              : 'operation_failed';
      await renderAdminRegistry(ctx, {
        tone: 'error',
        text: t(ctx, errKey),
      });
    }
  });

  // Confirmed target-user execution for `adm:add` and `orp:assign`
  registerAdminRoute(/^adm:cfmt:([a-f0-9]{12})$/u, async (ctx, match) => {
    if (!ctx.services || !ctx.from) return;
    const token = match?.[1];
    if (!token) return;
    const pending = ctx.session.adminTargetConfirm;
    if (!pending || pending.token !== token || Date.now() - pending.createdAt > 5 * 60_000) {
      delete ctx.session.adminTargetConfirm;
      await ctx
        .answerCallbackQuery({ text: t(ctx, 'purchase_confirmation_expired'), show_alert: true })
        .catch(() => undefined);
      return;
    }
    delete ctx.session.adminTargetConfirm;
    await ctx.answerCallbackQuery({ text: t(ctx, 'operation_in_progress') }).catch(() => undefined);

    if (pending.kind === 'adm_add') {
      const added = await ctx.services.adminService.addAdmin(pending.targetTelegramId, ctx.from.id);
      await renderAdminRegistry(ctx, {
        tone: added ? 'success' : 'info',
        text: t(ctx, added ? 'admin_admin_added' : 'admin_admin_already_exists', {
          telegram_id: pending.targetTelegramId,
        }),
      });
      return;
    }

    if (pending.kind === 'orp_assign' && pending.issueId) {
      try {
        const assigned = await ctx.services.configReconciliationService.assignRemoteUnbound(
          pending.issueId,
          pending.targetTelegramId,
          ctx.from.id
        );
        if (!assigned) {
          await renderOrphanIssues(ctx, 1, {
            notice: {
              tone: 'warning',
              text: t(ctx, 'admin_orphan_issue_missing'),
            },
          });
          return;
        }
        const targetProfile =
          typeof ctx.services.userService.findExactProfileByIdentifier === 'function'
            ? await ctx.services.userService.findExactProfileByIdentifier(
                String(pending.targetTelegramId)
              )
            : await ctx.services.userService.findProfile(String(pending.targetTelegramId));
        pushAdminNav(ctx.session, 'adm:orp:back');
        await renderMaintenanceScreen(
          ctx,
          buildOrphanAssignedScreen(
            ctx,
            assigned.configUsername,
            targetProfile ?? ({ telegramId: pending.targetTelegramId } as LocalUserProfile)
          ),
          buildOrphanAssignedKeyboard(ctx, pending.targetTelegramId)
        );
      } catch (err) {
        await renderOrphanIssues(ctx, 1, {
          notice: {
            tone: 'error',
            text: t(ctx, resolveOrphanAssignErrorKey(err)),
          },
        });
      }
    }
  });

  // Orphan Reconciliation routes
  adminCallback(/^admin:orphans:page:(\d+)$/u, async (ctx) => {
    await ctx.answerCallbackQuery();
    await renderOrphanIssues(ctx, Number(ctx.match[1]) || 1);
  });
  adminCallback('admin:orphans:open', async (ctx) => {
    delete ctx.session.adminOrphanView;
    await ctx.answerCallbackQuery();
    await renderOrphanIssues(ctx, 1, { filter: 'all', search: undefined });
  });
  adminCallback('admin:orphans:back', async (ctx) => {
    await ctx.answerCallbackQuery();
    await renderOrphanIssues(ctx);
  });
  adminCallback(/^admin:orphans:tab:(all|remote|local|ignored)$/u, async (ctx) => {
    const filter = ctx.match[1] as OrphanIssueFilter;
    await ctx.answerCallbackQuery();
    await renderOrphanIssues(ctx, 1, { filter });
  });
  adminCallback('admin:orphans:search', async (ctx) => {
    await ctx.answerCallbackQuery();
    await startAdminInput(ctx, {
      kind: 'orp:search',
      returnRoute: 'adm:orp:back',
      promptText: buildAdminPromptScreen(
        '🔍',
        t(ctx, 'admin_orphan_search_title'),
        t(ctx, 'admin_orphan_search_prompt'),
        {
          breadcrumb: buildBreadcrumb(
            t(ctx, 'admin_home_title'),
            t(ctx, 'admin_nav_panels'),
            t(ctx, 'admin_orphan_queue_title')
          ),
        }
      ),
    });
  });
  adminCallback('admin:orphans:clear_search', async (ctx) => {
    await ctx.answerCallbackQuery();
    await renderOrphanIssues(ctx, 1, { search: undefined });
  });
  adminCallback(new RegExp(`^admin:orphan:view:${UUID_CAPTURE}$`, 'u'), async (ctx) => {
    if (!ctx.services) return;
    const issue = (await ctx.services.configReconciliationService.getIssue(ctx.match[1]!)) as
      OrphanIssue | undefined;
    await ctx.answerCallbackQuery();
    if (!issue || issue.status === 'resolved') {
      await renderOrphanIssues(ctx, undefined, {
        notice: { tone: 'warning', text: t(ctx, 'admin_orphan_issue_missing') },
      });
      return;
    }
    await renderOrphanIssueDetail(ctx, issue);
  });
  adminCallback('admin:orphans:scan', async (ctx) => {
    if (!ctx.services) return;
    const snapshot = createDetachedTaskSnapshot(ctx);
    const { chatId, messageId, expectedRevision, renderCtx } = snapshot;
    const services = ctx.services;
    const api = ctx.api;
    const started = launchDetachedTelegramTask('admin:orphans:scan', async () => {
      try {
        const result = await services.configReconciliationService.scan();
        const healthy = result.failedPanels.length === 0;
        const banner = t(
          renderCtx,
          healthy ? 'admin_orphan_scan_done' : 'admin_orphan_scan_partial',
          {
            local: localizedNumber(result.localMissingRemote, renderCtx),
            remote: localizedNumber(result.remoteUnbound, renderCtx),
            ignored: localizedNumber(result.remoteIgnored, renderCtx),
            failed: localizedNumber(result.failedPanels.length, renderCtx),
          }
        );
        const kb = new InlineKeyboard()
          .text(t(renderCtx, 'admin_orphan_back_to_list'), 'admin:orphans:back')
          .row();
        appendAdminFooterNav(kb, renderCtx, {
          backCallback: 'admin:orphans:back',
          backLabel: t(renderCtx, 'admin_orphan_back_to_list'),
          showHome: true,
        });
        await deliverDetachedScreen(
          api,
          chatId,
          messageId,
          buildAdminScreen({
            emoji: healthy ? '✅' : '⚠️',
            title: t(renderCtx, 'admin_orphan_scan_result_title'),
            breadcrumb: buildBreadcrumb(
              t(renderCtx, 'admin_home_title'),
              t(renderCtx, 'admin_nav_panels')
            ),
            notice: { tone: healthy ? 'success' : 'warning', text: banner },
            sections: [
              {
                title: t(renderCtx, 'admin_orphan_overview_section'),
                fields: [
                  {
                    label: t(renderCtx, 'admin_orphan_local_missing_label'),
                    value: localizedNumber(result.localMissingRemote, renderCtx),
                  },
                  {
                    label: t(renderCtx, 'admin_orphan_remote_unbound_label'),
                    value: localizedNumber(result.remoteUnbound, renderCtx),
                  },
                ],
              },
            ],
          }),
          kb,
          { expectedRevision }
        );
      } catch {
        const kb = new InlineKeyboard()
          .text(t(renderCtx, 'admin_orphan_scan_button'), 'admin:orphans:scan')
          .row();
        appendAdminFooterNav(kb, renderCtx, {
          backCallback: 'admin:orphans:back',
          backLabel: t(renderCtx, 'admin_orphan_back_to_list'),
          showHome: true,
        });
        await deliverDetachedScreen(
          api,
          chatId,
          messageId,
          buildAdminEmptyState(
            '⚠️',
            t(renderCtx, 'admin_orphan_scan_result_title'),
            t(renderCtx, 'admin_orphan_scan_failed')
          ),
          kb,
          { expectedRevision }
        );
      }
    });
    await ctx.answerCallbackQuery({
      text: started ? t(ctx, 'admin_orphan_scanning') : t(ctx, 'operation_in_progress'),
    });
  });
  adminCallback('admin:orphans:baseline', async (ctx) => {
    await ctx.answerCallbackQuery();
    await renderMaintenanceScreen(
      ctx,
      buildAdminScreen({
        emoji: '🧱',
        title: t(ctx, 'admin_orphan_baseline_title'),
        breadcrumb: buildBreadcrumb(
          t(ctx, 'admin_home_title'),
          t(ctx, 'admin_nav_panels'),
          t(ctx, 'admin_orphan_queue_title')
        ),
        subtitle: t(ctx, 'admin_orphan_baseline_subtitle'),
        footer: t(ctx, 'admin_orphan_baseline_consequence'),
      }),
      buildAdminConfirmKeyboard(ctx, {
        confirmCallback: 'admin:orphans:baseline_confirm',
        cancelCallback: 'admin:orphans:back',
        confirmLabel: t(ctx, 'admin_orphan_baseline_confirm_button'),
      })
    );
  });
  adminCallback('admin:orphans:baseline_confirm', async (ctx) => {
    if (!ctx.services) return;
    const snapshot = createDetachedTaskSnapshot(ctx);
    const { chatId, messageId, expectedRevision, renderCtx } = snapshot;
    const services = ctx.services;
    const api = ctx.api;
    const actorId = ctx.from.id;
    const started = launchDetachedTelegramTask('admin:orphans:baseline', async () => {
      try {
        const result = await services.configReconciliationService.establishRemoteBaseline(actorId);
        const kb = new InlineKeyboard();
        appendAdminFooterNav(kb, renderCtx, {
          backCallback: 'admin:orphans:back',
          backLabel: t(renderCtx, 'admin_orphan_back_to_list'),
          showHome: true,
        });
        await deliverDetachedScreen(
          api,
          chatId,
          messageId,
          buildAdminScreen({
            emoji: '✅',
            title: t(renderCtx, 'admin_orphan_baseline_result_title'),
            breadcrumb: buildBreadcrumb(
              t(renderCtx, 'admin_home_title'),
              t(renderCtx, 'admin_nav_panels')
            ),
            primary: {
              label: t(renderCtx, 'admin_orphan_baseline_status_label'),
              value: buildStatusBadge(
                renderCtx,
                'healthy',
                t(renderCtx, 'admin_orphan_status_synced')
              ),
              inline: true,
            },
            sections: [
              {
                title: t(renderCtx, 'admin_orphan_overview_section'),
                fields: [
                  {
                    label: t(renderCtx, 'admin_orphan_remote_total_label'),
                    value: localizedNumber(result.remoteTotal, renderCtx),
                  },
                  {
                    label: t(renderCtx, 'admin_orphan_already_bound_label'),
                    value: localizedNumber(result.alreadyBound, renderCtx),
                  },
                  {
                    label: t(renderCtx, 'admin_orphan_manual_baseline_label'),
                    value: localizedNumber(result.ignoredUnbound, renderCtx),
                  },
                ],
              },
            ],
          }),
          kb,
          { expectedRevision }
        );
      } catch {
        await deliverDetachedScreen(
          api,
          chatId,
          messageId,
          buildAdminEmptyState(
            '⚠️',
            t(renderCtx, 'admin_orphan_baseline_title'),
            t(renderCtx, 'admin_orphan_baseline_failed')
          ),
          new InlineKeyboard().text(
            t(renderCtx, 'admin_orphan_back_to_list'),
            'admin:orphans:back'
          ),
          { expectedRevision }
        );
      }
    });
    await ctx.answerCallbackQuery({
      text: started ? t(ctx, 'admin_orphan_baseline_running') : t(ctx, 'operation_in_progress'),
    });
  });
  adminCallback('admin:orphans:clean_local', async (ctx) => {
    const summary = await ctx.services?.configReconciliationService
      ?.getQueueSummary?.()
      .catch(() => null);
    const localCount = summary?.localMissingRemote ?? 0;
    if (localCount === 0) {
      await ctx.answerCallbackQuery({
        text: t(ctx, 'admin_orphan_clean_local_empty'),
        show_alert: true,
      });
      return;
    }
    await ctx.answerCallbackQuery();
    await renderMaintenanceScreen(
      ctx,
      buildAdminScreen({
        emoji: '🧹',
        title: t(ctx, 'admin_orphan_clean_local_title'),
        breadcrumb: buildBreadcrumb(
          t(ctx, 'admin_home_title'),
          t(ctx, 'admin_nav_panels'),
          t(ctx, 'admin_orphan_queue_title')
        ),
        subtitle: t(ctx, 'admin_orphan_clean_local_subtitle'),
        primary: {
          label: t(ctx, 'admin_orphan_local_missing_label'),
          value: localizedNumber(localCount, ctx),
          inline: true,
          emphasizeValue: true,
        },
        footer: t(ctx, 'admin_orphan_remove_consequence'),
      }),
      buildAdminConfirmKeyboard(ctx, {
        confirmCallback: 'admin:orphans:clean_local_ok',
        cancelCallback: 'admin:orphans:back',
        confirmLabel: t(ctx, 'admin_orphan_clean_local_confirm_button'),
      })
    );
  });
  adminCallback('admin:orphans:clean_local_ok', async (ctx) => {
    if (!ctx.services) return;
    const snapshot = createDetachedTaskSnapshot(ctx);
    const { chatId, messageId, expectedRevision, renderCtx } = snapshot;
    const services = ctx.services;
    const api = ctx.api;
    const actorId = ctx.from.id;
    const started = launchDetachedTelegramTask('admin:orphans:clean_local', async () => {
      try {
        const result = await services.configReconciliationService.removeAllLocalMissing(actorId);
        const banner = t(renderCtx, 'admin_orphan_clean_local_done', {
          count: localizedNumber(result.removed, renderCtx),
        });
        const kb = new InlineKeyboard();
        appendAdminFooterNav(kb, renderCtx, {
          backCallback: 'admin:orphans:back',
          backLabel: t(renderCtx, 'admin_orphan_back_to_list'),
          showHome: true,
        });
        await deliverDetachedScreen(
          api,
          chatId,
          messageId,
          buildAdminScreen({
            emoji: '✅',
            title: t(renderCtx, 'admin_orphan_clean_local_title'),
            breadcrumb: buildBreadcrumb(
              t(renderCtx, 'admin_home_title'),
              t(renderCtx, 'admin_nav_panels')
            ),
            notice: { tone: 'success', text: banner },
            primary: {
              label: t(renderCtx, 'admin_orphan_local_missing_label'),
              value: localizedNumber(result.removed, renderCtx),
              inline: true,
            },
          }),
          kb,
          { expectedRevision }
        );
      } catch {
        const kb = new InlineKeyboard();
        appendAdminFooterNav(kb, renderCtx, {
          backCallback: 'admin:orphans:back',
          backLabel: t(renderCtx, 'admin_orphan_back_to_list'),
          showHome: true,
        });
        await deliverDetachedScreen(
          api,
          chatId,
          messageId,
          buildAdminEmptyState(
            '⚠️',
            t(renderCtx, 'admin_orphan_clean_local_title'),
            t(renderCtx, 'operation_failed')
          ),
          kb,
          { expectedRevision }
        );
      }
    });
    await ctx.answerCallbackQuery({
      text: started ? t(ctx, 'operation_in_progress') : t(ctx, 'operation_in_progress'),
    });
  });
  adminCallback(new RegExp(`^admin:orphan:assign:${UUID_CAPTURE}$`, 'u'), async (ctx) => {
    const issueId = ctx.match[1]!;
    const issue = (await ctx.services?.configReconciliationService.getIssue(issueId)) as
      OrphanIssue | undefined;
    await ctx.answerCallbackQuery();
    if (!issue || issue.status === 'resolved') {
      await renderOrphanIssues(ctx, undefined, {
        notice: { tone: 'warning', text: t(ctx, 'admin_orphan_issue_missing') },
      });
      return;
    }
    await startAdminInput(ctx, {
      kind: 'orp:assign',
      payload: { issueId, configUsername: issue.configUsername },
      returnRoute: `adm:orp:v:${issueId}`,
      promptText: buildAdminPromptScreen(
        '👤',
        t(ctx, 'admin_orphan_detail_title'),
        t(ctx, 'admin_orphan_assign_prompt'),
        {
          breadcrumb: buildBreadcrumb(
            t(ctx, 'admin_home_title'),
            t(ctx, 'admin_nav_panels'),
            t(ctx, 'admin_orphan_queue_title')
          ),
          currentLabel: t(ctx, 'admin_orphan_service_label'),
          currentValue: `\`${sanitizeTelegramInlineCode(issue.configUsername)}\``,
        }
      ),
    });
  });
  adminCallback(new RegExp(`^admin:orphan:qa:${UUID_CAPTURE}$`, 'u'), async (ctx) => {
    if (!ctx.services) return;
    const issueId = ctx.match[1]!;
    const issue = (await ctx.services.configReconciliationService.getIssue(issueId)) as
      OrphanIssue | undefined;
    if (!issue) {
      await ctx.answerCallbackQuery({
        text: t(ctx, 'admin_orphan_issue_missing'),
        show_alert: true,
      });
      await renderOrphanIssues(ctx);
      return;
    }
    // Resolve candidate ID from BOTH configUsername and remote panel note (fixes note-matched Quick Assign bug!).
    let candidateId = extractCandidateTelegramId(issue.configUsername);
    if (!candidateId) {
      const remoteSnapshot = await ctx.services.configReconciliationService
        ?.getRemoteServiceSnapshot?.(issue.panelId ?? 'legacy', issue.configUsername)
        .catch(() => null);
      candidateId = extractCandidateTelegramId(issue.configUsername, remoteSnapshot?.note);
    }
    const target = candidateId
      ? await ctx.services.userService.findProfile(String(candidateId))
      : null;
    if (!target) {
      await ctx.answerCallbackQuery({
        text: t(ctx, 'admin_user_not_found'),
        show_alert: true,
      });
      await renderOrphanIssueDetail(ctx, issue);
      return;
    }
    try {
      const assigned = await ctx.services.configReconciliationService.assignRemoteUnbound(
        issueId,
        target.telegramId,
        ctx.from.id
      );
      if (!assigned) {
        await ctx.answerCallbackQuery({
          text: t(ctx, 'admin_orphan_issue_missing'),
          show_alert: true,
        });
        await renderOrphanIssues(ctx);
        return;
      }
      const plainToast = t(ctx, 'admin_orphan_assigned', {
        username: assigned.configUsername,
        telegram_id: target.telegramId,
      }).replace(/`/gu, '');
      await ctx.answerCallbackQuery({ text: plainToast });
      pushAdminNav(ctx.session, 'adm:orp:back');
      await renderMaintenanceScreen(
        ctx,
        buildOrphanAssignedScreen(ctx, assigned.configUsername, target),
        buildOrphanAssignedKeyboard(ctx, target.telegramId)
      );
    } catch (err) {
      await ctx.answerCallbackQuery({
        text: t(ctx, resolveOrphanAssignErrorKey(err)),
        show_alert: true,
      });
      await renderOrphanIssueDetail(ctx, issue);
    }
  });
  adminCallback(new RegExp(`^admin:orphan:remove:${UUID_CAPTURE}$`, 'u'), async (ctx) => {
    if (!ctx.services) return;
    const issue = (await ctx.services.configReconciliationService.getIssue(ctx.match[1]!)) as
      OrphanIssue | undefined;
    if (!issue) {
      await ctx.answerCallbackQuery({
        text: t(ctx, 'admin_orphan_issue_missing'),
        show_alert: true,
      });
      return;
    }
    const ownerProfile = issue.localOwnerTelegramId
      ? await ctx.services.userService
          .findProfile(String(issue.localOwnerTelegramId))
          .catch(() => null)
      : null;
    await ctx.answerCallbackQuery();
    await renderMaintenanceScreen(
      ctx,
      buildAdminScreen({
        emoji: '⚠️',
        title: t(ctx, 'admin_orphan_remove_title'),
        breadcrumb: buildBreadcrumb(
          t(ctx, 'admin_home_title'),
          t(ctx, 'admin_nav_panels'),
          t(ctx, 'admin_orphan_queue_title')
        ),
        subtitle: t(ctx, 'admin_orphan_remove_subtitle'),
        primary: {
          label: t(ctx, 'admin_orphan_service_label'),
          value: `\`${sanitizeTelegramInlineCode(issue.configUsername)}\``,
          inline: true,
        },
        sections: issue.localOwnerTelegramId
          ? [
              {
                fields: [
                  {
                    label: t(ctx, 'admin_orphan_owner_label'),
                    value: formatUserDisplay(ownerProfile, issue.localOwnerTelegramId),
                  },
                ],
              },
            ]
          : undefined,
        footer: t(ctx, 'admin_orphan_remove_consequence'),
      }),
      buildAdminConfirmKeyboard(ctx, {
        confirmCallback: callbackData('admin', 'orphan', 'remove_confirm', issue.id),
        cancelCallback: callbackData('admin', 'orphan', 'view', issue.id),
      })
    );
  });
  adminCallback(new RegExp(`^admin:orphan:remove_confirm:${UUID_CAPTURE}$`, 'u'), async (ctx) => {
    if (!ctx.services) return;
    try {
      const removed = await ctx.services.configReconciliationService.removeLocalMissing(
        ctx.match[1]!,
        ctx.from.id
      );
      const bannerKey = removed ? 'admin_orphan_removed' : 'admin_orphan_issue_missing';
      await ctx.answerCallbackQuery({ text: t(ctx, bannerKey) });
      await renderOrphanIssues(ctx, undefined, {
        notice: { tone: removed ? 'success' : 'warning', text: t(ctx, bannerKey) },
      });
    } catch (err) {
      const errKey =
        err instanceof Error && err.message === 'ORPHAN_REMOTE_REAPPEARED'
          ? 'admin_orphan_remote_reappeared'
          : 'admin_orphan_remove_failed';
      await ctx.answerCallbackQuery({ text: t(ctx, errKey), show_alert: true });
      await renderOrphanIssues(ctx, undefined, {
        notice: { tone: 'error', text: t(ctx, errKey) },
      });
    }
  });
  adminCallback(new RegExp(`^admin:orphan:ignore:${UUID_CAPTURE}$`, 'u'), async (ctx) => {
    if (!ctx.services) return;
    const ignored = await ctx.services.configReconciliationService.ignoreIssue(
      ctx.match[1]!,
      ctx.from.id
    );
    const msgKey = ignored ? 'admin_orphan_ignored' : 'admin_orphan_issue_missing';
    await ctx.answerCallbackQuery({ text: t(ctx, msgKey) });
    await renderOrphanIssues(ctx, undefined, {
      notice: { tone: ignored ? 'success' : 'warning', text: t(ctx, msgKey) },
    });
  });
  adminCallback(new RegExp(`^admin:orphan:reopen:${UUID_CAPTURE}$`, 'u'), async (ctx) => {
    if (!ctx.services) return;
    const reopened = await ctx.services.configReconciliationService.unignoreIssue(
      ctx.match[1]!,
      ctx.from.id
    );
    const msgKey = reopened ? 'admin_orphan_reopened' : 'admin_orphan_issue_missing';
    await ctx.answerCallbackQuery({ text: t(ctx, msgKey) });
    await renderOrphanIssues(ctx, undefined, {
      notice: { tone: reopened ? 'success' : 'warning', text: t(ctx, msgKey) },
    });
  });
}

export function buildOrphanAssignedScreen(
  ctx: ConversationContext,
  configUsername: string,
  target: LocalUserProfile
): string {
  return buildAdminScreen({
    emoji: '✅',
    title: t(ctx, 'admin_orphan_detail_title'),
    breadcrumb: buildBreadcrumb(t(ctx, 'admin_home_title'), t(ctx, 'admin_nav_panels')),
    primary: {
      label: t(ctx, 'admin_orphan_service_label'),
      value: `\`${sanitizeTelegramInlineCode(configUsername)}\``,
      inline: true,
    },
    sections: [
      {
        fields: [
          {
            label: t(ctx, 'admin_orphan_owner_label'),
            value: formatUserDisplay(target, target.telegramId),
          },
        ],
      },
    ],
    footer: t(ctx, 'admin_orphan_assigned', {
      username: sanitizeTelegramInlineCode(configUsername),
      telegram_id: target.telegramId,
    }),
  });
}

export function buildOrphanAssignedKeyboard(
  ctx: ConversationContext,
  targetTelegramId: number
): InlineKeyboard {
  const kb = new InlineKeyboard()
    .text(t(ctx, 'admin_orphan_view_owner_button'), `admin:user:view:${targetTelegramId}`)
    .row();
  return appendAdminFooterNav(kb, ctx, {
    backCallback: 'admin:orphans:back',
    backLabel: t(ctx, 'admin_orphan_back_to_list'),
    showHome: true,
  });
}

function buildOrphanQueueScreen(
  ctx: MenuContext,
  result: OrphanIssuePage,
  enrichedIssues: EnrichedOrphanIssue[],
  summary: OrphanQueueSummary,
  options: { filter: OrphanIssueFilter; search?: string; notice?: AdminScreenNotice }
): string {
  const hasOpen = summary.openTotal > 0;
  const overviewFields: UserScreenField[] = [
    {
      label: t(ctx, 'admin_orphan_remote_unbound_label'),
      value: localizedNumber(summary.remoteUnbound, ctx),
    },
    {
      label: t(ctx, 'admin_orphan_local_missing_label'),
      value: localizedNumber(summary.localMissingRemote, ctx),
    },
    {
      label: t(ctx, 'admin_orphan_ignored_label'),
      value: localizedNumber(summary.ignored, ctx),
    },
  ];
  if (options.search) {
    overviewFields.push({
      label: t(ctx, 'admin_orphan_search_active_label'),
      value: `\`${sanitizeTelegramInlineCode(options.search)}\` (${localizedNumber(result.total, ctx)})`,
    });
  }

  const sections: UserScreenSection[] = [
    {
      title: t(ctx, 'admin_orphan_overview_section'),
      fields: overviewFields,
    },
  ];

  if (enrichedIssues.length > 0) {
    sections.push({
      title: t(ctx, 'admin_orphan_queue_section'),
      fields: enrichedIssues.map(({ issue, ownerProfile, suggestedOwner }) => {
        const isLocal = issue.kind === 'local_missing_remote';
        const isIgnored = issue.status === 'ignored';
        const emoji = isIgnored ? '🙈' : isLocal ? '📉' : '🔗';
        let detail = t(ctx, isLocal ? 'admin_orphan_kind_local' : 'admin_orphan_kind_remote');
        if (isLocal && (ownerProfile || issue.localOwnerTelegramId)) {
          const shortOwner = formatUserShortBadge(ownerProfile, issue.localOwnerTelegramId);
          if (shortOwner) detail += ` · 👤 ${escapeTelegramMarkdown(shortOwner)}`;
        } else if (!isLocal && suggestedOwner) {
          const shortSuggested = formatUserShortBadge(suggestedOwner, suggestedOwner.telegramId);
          if (shortSuggested) detail += ` · 💡 ${escapeTelegramMarkdown(shortSuggested)}`;
        }
        return {
          emoji,
          value: `\`${sanitizeTelegramInlineCode(issue.configUsername)}\` · ${detail}`,
        };
      }),
    });
  }

  const footerParts: string[] = [];
  if (enrichedIssues.length === 0) {
    const emptyMsg = options.search
      ? t(ctx, 'admin_orphan_search_empty_body', {
          search: escapeTelegramMarkdown(options.search),
        })
      : `${t(ctx, 'admin_orphan_queue_empty_title')} — ${t(ctx, 'admin_orphan_queue_empty_body')}`;
    footerParts.push(`✨ ${emptyMsg}`);
  } else if (result.totalPages > 1) {
    footerParts.push(
      `${localizedNumber(result.page, ctx)} / ${localizedNumber(result.totalPages, ctx)}`
    );
  }

  return buildAdminScreen({
    emoji: '🧩',
    title: t(ctx, 'admin_orphan_queue_title'),
    breadcrumb: buildBreadcrumb(
      t(ctx, 'admin_home_title'),
      t(ctx, 'admin_nav_panels'),
      t(ctx, 'admin_orphan_queue_title')
    ),
    notice: options.notice,
    primary: {
      label: t(ctx, 'admin_orphan_queue_pending_label'),
      value: hasOpen
        ? `${buildStatusBadge(ctx, 'warning')} · ${localizedNumber(summary.openTotal, ctx)}`
        : buildStatusBadge(ctx, 'healthy', t(ctx, 'admin_orphan_status_synced')),
      inline: true,
    },
    sections,
    footer: footerParts.length > 0 ? footerParts.join('\n\n') : undefined,
  });
}

function buildOrphanQueueKeyboard(
  ctx: MenuContext,
  result: OrphanIssuePage,
  enrichedIssues: EnrichedOrphanIssue[],
  summary: OrphanQueueSummary,
  options: { filter: OrphanIssueFilter; search?: string }
): InlineKeyboard {
  const keyboard = new InlineKeyboard();
  const { filter, search } = options;

  const tabLabel = (
    tab: OrphanIssueFilter,
    icon: string,
    key: string,
    countVal: number
  ): string => {
    const activePrefix = filter === tab ? '• ' : '';
    return `${activePrefix}${icon} ${t(ctx, key)} (${localizedNumber(countVal, ctx)})`;
  };

  keyboard
    .text(
      tabLabel('remote', '🔗', 'admin_orphan_tab_remote', summary.remoteUnbound),
      'admin:orphans:tab:remote'
    )
    .text(
      tabLabel('local', '📉', 'admin_orphan_tab_local', summary.localMissingRemote),
      'admin:orphans:tab:local'
    )
    .row()
    .text(tabLabel('all', '📋', 'admin_orphan_tab_all', summary.openTotal), 'admin:orphans:tab:all')
    .text(
      tabLabel('ignored', '🙈', 'admin_orphan_tab_ignored', summary.ignored),
      'admin:orphans:tab:ignored'
    )
    .row();

  const itemButtons = enrichedIssues.map(({ issue, ownerProfile }) => {
    const isLocal = issue.kind === 'local_missing_remote';
    const isIgnored = issue.status === 'ignored';
    const icon = isIgnored ? '🙈' : isLocal ? '📉' : '🔗';
    const ownerShort = isLocal
      ? formatUserShortBadge(ownerProfile, issue.localOwnerTelegramId)
      : '';
    const text = ownerShort
      ? `${icon} ${issue.configUsername} · ${ownerShort}`
      : `${icon} ${issue.configUsername}`;
    return {
      text,
      data: callbackData('admin', 'orphan', 'view', issue.id),
      compact: !ownerShort && issue.configUsername.length <= 18,
    };
  });

  for (let i = 0; i < itemButtons.length; i += 1) {
    const current = itemButtons[i]!;
    const next = itemButtons[i + 1];
    if (current.compact && next?.compact) {
      keyboard.text(current.text, current.data).text(next.text, next.data).row();
      i += 1;
    } else {
      keyboard.text(current.text, current.data).row();
    }
  }

  appendAdminPagination(keyboard, ctx, {
    page: result.page,
    totalPages: result.totalPages,
    pageCallback: (p) => callbackData('admin', 'orphans', 'page', p),
  });

  return appendOrphanQueueActions(ctx, keyboard, summary, filter, search);
}

function appendOrphanQueueActions(
  ctx: MenuContext,
  keyboard: InlineKeyboard,
  summary: OrphanQueueSummary,
  filter: OrphanIssueFilter,
  search?: string
): InlineKeyboard {
  const showCleanLocal = (filter === 'all' || filter === 'local') && summary.localMissingRemote > 0;
  const showBaseline = (filter === 'all' || filter === 'remote') && summary.remoteUnbound > 0;

  if (showCleanLocal && showBaseline) {
    keyboard
      .text(
        t(ctx, 'admin_orphan_clean_local_button', {
          count: localizedNumber(summary.localMissingRemote, ctx),
        }),
        'admin:orphans:clean_local'
      )
      .text(t(ctx, 'admin_orphan_baseline_button'), 'admin:orphans:baseline')
      .row();
  } else if (showCleanLocal) {
    keyboard
      .text(
        t(ctx, 'admin_orphan_clean_local_button', {
          count: localizedNumber(summary.localMissingRemote, ctx),
        }),
        'admin:orphans:clean_local'
      )
      .row();
  } else if (showBaseline) {
    keyboard.text(t(ctx, 'admin_orphan_baseline_button'), 'admin:orphans:baseline').row();
  }

  keyboard
    .text(t(ctx, 'admin_orphan_scan_button'), 'admin:orphans:scan')
    .text(t(ctx, 'admin_orphan_search_button'), 'admin:orphans:search')
    .row();

  if (search) {
    keyboard.text(t(ctx, 'admin_orphan_clear_search_button'), 'admin:orphans:clear_search').row();
  }

  return appendAdminFooterNav(keyboard, ctx, {
    backCallback: 'adm:pnl:p:1',
    backLabel: t(ctx, 'admin_panel_back_list'),
    showHome: true,
  });
}

function formatRemoteSnapshotFields(
  ctx: MenuContext,
  snapshot: RemoteOrphanSnapshot | null
): UserScreenField[] {
  if (!snapshot) return [];
  const fields: UserScreenField[] = [];

  const statusType =
    snapshot.status === 'active'
      ? 'active'
      : snapshot.status === 'disabled' || snapshot.status === 'on_hold'
        ? 'inactive'
        : snapshot.status === 'expired'
          ? 'expired'
          : 'warning';
  const isRecentlyOnline =
    snapshot.onlineAt !== null &&
    Number.isFinite(Date.parse(snapshot.onlineAt)) &&
    Date.now() - Date.parse(snapshot.onlineAt) <= 5 * 60 * 1000;
  const onlineSuffix = isRecentlyOnline ? ` · ${t(ctx, 'admin_orphan_online_badge')}` : '';

  fields.push({
    label: t(ctx, 'admin_orphan_remote_status_label'),
    value: `${buildStatusBadge(ctx, statusType)}${onlineSuffix}`,
  });

  const gbUnit = t(ctx, 'traffic_unit_gb');
  const usedGb = Number((Math.max(0, snapshot.usedTraffic) / BYTES_PER_GB).toFixed(2));
  const trafficDisplay =
    snapshot.dataLimit && snapshot.dataLimit > 0
      ? `${localizedNumber(usedGb, ctx)} / ${localizedNumber(Number((snapshot.dataLimit / BYTES_PER_GB).toFixed(1)), ctx)} ${gbUnit}`
      : `${localizedNumber(usedGb, ctx)} ${gbUnit} (${t(ctx, 'admin_orphan_unlimited_value')})`;

  fields.push({
    label: t(ctx, 'admin_orphan_traffic_label'),
    value: trafficDisplay,
  });

  const expiryDisplay =
    snapshot.expire && snapshot.expire > 0
      ? localizedDate(new Date(snapshot.expire * 1000), ctx)
      : t(ctx, 'admin_orphan_unlimited_value');

  fields.push({
    label: t(ctx, 'admin_orphan_expiry_label'),
    value: expiryDisplay,
  });

  if (snapshot.note) {
    fields.push({
      label: t(ctx, 'admin_orphan_note_label'),
      value: escapeTelegramMarkdown(snapshot.note.slice(0, 120)),
    });
  }

  return fields;
}

async function renderOrphanIssueDetail(ctx: MenuContext, issue: OrphanIssue): Promise<void> {
  const localMissing = issue.kind === 'local_missing_remote';
  const isIgnored = issue.status === 'ignored';
  const panelId = issue.panelId ?? 'legacy';
  const panelSummary = ctx.services?.panelRegistry?.getPanel?.(panelId);
  const panelName = panelSummary?.name ?? panelId;

  const [ownerProfile, remoteSnapshot] = await Promise.all([
    localMissing && issue.localOwnerTelegramId
      ? (ctx.services?.userService
          ?.findProfile?.(String(issue.localOwnerTelegramId))
          .catch(() => null) ?? null)
      : Promise.resolve(null),
    !localMissing
      ? (ctx.services?.configReconciliationService
          ?.getRemoteServiceSnapshot?.(panelId, issue.configUsername)
          .catch(() => null) ?? null)
      : Promise.resolve(null),
  ]);

  const candidateId = !localMissing
    ? extractCandidateTelegramId(issue.configUsername, remoteSnapshot?.note)
    : null;
  const rawSuggestedOwner = candidateId
    ? await ctx.services?.userService?.findProfile?.(String(candidateId)).catch(() => null)
    : null;
  const suggestedOwner =
    rawSuggestedOwner && !rawSuggestedOwner.isBanned ? rawSuggestedOwner : null;

  pushAdminNav(ctx.session, `adm:orp:v:${issue.id}`);

  const keyboard = new InlineKeyboard();
  if (!localMissing && suggestedOwner) {
    const shortName =
      formatUserShortBadge(suggestedOwner, suggestedOwner.telegramId) ||
      String(suggestedOwner.telegramId);
    keyboard
      .text(
        t(ctx, 'admin_orphan_quick_assign_button', { name: shortName }),
        callbackData('admin', 'orphan', 'qa', issue.id)
      )
      .row()
      .text(t(ctx, 'admin_orphan_view_candidate_button'), `adm:usr:v:${suggestedOwner.telegramId}`)
      .row();
  }

  if (localMissing) {
    keyboard.text(
      t(ctx, 'admin_orphan_remove_local_button'),
      callbackData('admin', 'orphan', 'remove', issue.id)
    );
  } else {
    keyboard.text(
      t(ctx, 'admin_orphan_assign_button'),
      callbackData('admin', 'orphan', 'assign', issue.id)
    );
  }

  if (isIgnored) {
    keyboard.text(
      t(ctx, 'admin_orphan_reopen_button'),
      callbackData('admin', 'orphan', 'reopen', issue.id)
    );
  } else {
    keyboard.text(
      t(ctx, 'admin_orphan_ignore_button'),
      callbackData('admin', 'orphan', 'ignore', issue.id)
    );
  }
  keyboard.row();

  if (localMissing && issue.localOwnerTelegramId) {
    keyboard
      .text(
        t(ctx, 'admin_orphan_view_owner_button'),
        `admin:user:view:${issue.localOwnerTelegramId}`
      )
      .row();
  }

  appendAdminFooterNav(keyboard, ctx, {
    backCallback: 'admin:orphans:back',
    backLabel: t(ctx, 'admin_orphan_back_to_list'),
    showHome: true,
  });

  const detailFields: UserScreenField[] = [
    {
      label: t(ctx, 'admin_orphan_kind_label'),
      value: buildStatusBadge(
        ctx,
        isIgnored ? 'inactive' : 'warning',
        t(ctx, localMissing ? 'admin_orphan_kind_local' : 'admin_orphan_kind_remote')
      ),
    },
    {
      label: t(ctx, 'admin_orphan_panel_label'),
      value: escapeTelegramMarkdown(panelName),
    },
  ];

  if (localMissing) {
    detailFields.push({
      label: t(ctx, 'admin_orphan_owner_label'),
      value: formatUserDisplay(ownerProfile, issue.localOwnerTelegramId),
    });
  } else {
    detailFields.push(...formatRemoteSnapshotFields(ctx, remoteSnapshot));
    if (suggestedOwner) {
      detailFields.push({
        label: t(ctx, 'admin_orphan_suggested_owner_label'),
        value: formatUserDisplay(suggestedOwner, suggestedOwner.telegramId),
      });
    }
  }

  detailFields.push({
    label: t(ctx, 'admin_orphan_first_seen_label'),
    value: localizedDate(issue.firstSeenAt, ctx),
  });

  await renderMaintenanceScreen(
    ctx,
    buildAdminScreen({
      emoji: '🧩',
      title: t(ctx, 'admin_orphan_detail_title'),
      breadcrumb: buildBreadcrumb(
        t(ctx, 'admin_home_title'),
        t(ctx, 'admin_nav_panels'),
        t(ctx, 'admin_orphan_queue_title')
      ),
      primary: {
        label: t(ctx, 'admin_orphan_service_label'),
        value: `\`${sanitizeTelegramInlineCode(issue.configUsername)}\``,
        inline: true,
      },
      sections: [
        {
          title: t(ctx, 'admin_orphan_overview_section'),
          fields: detailFields,
        },
      ],
    }),
    keyboard
  );
}

async function renderMaintenanceScreen(
  ctx: MenuContext,
  text: string,
  keyboard: InlineKeyboard
): Promise<void> {
  await renderScreen(ctx, text, { parse_mode: 'Markdown', reply_markup: keyboard });
}
