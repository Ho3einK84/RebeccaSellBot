import { InlineKeyboard } from 'grammy';
import {
  REPORT_TOPIC_KEYS,
  ReportGroupService,
  normalizeUnifiedGroupChatId,
  type OpsGroupMode,
  type ReportTopicKey,
} from '../../../domain/services/ReportGroupService.js';
import {
  bidiLtr,
  localizedDateTime,
  localizedNumber,
  normalizeInputDigits,
  resolveContextLocale,
  t,
} from '../../locale.js';
import { escapeTelegramMarkdown, sanitizeTelegramInlineCode } from '../../rendering.js';
import {
  buildAdminPromptScreen,
  buildAdminScreen,
  buildBreadcrumb,
  buildStatusBadge,
  renderScreen,
  type AdminScreenNotice,
} from '../../ui.js';
import type { ConversationContext, MenuContext } from '../../types.js';
import {
  createDetachedTaskSnapshot,
  deliverDetachedScreen,
  launchDetachedTelegramTask,
} from '../../detachedTasks.js';
import { appendAdminFooterNav, markAdminContext } from '../adminNav.js';
import { registerAdminRoute } from '../adminRouter.js';
import {
  adminInputCancelKeyboard,
  registerAdminInputHandler,
  startAdminInput,
} from '../adminInput.js';

function resolveReportGroupService(ctx: ConversationContext): ReportGroupService | null {
  if (!ctx.services) return null;
  if (ctx.services.reportGroupService) return ctx.services.reportGroupService;
  return new ReportGroupService(ctx.services.translationService);
}

function topicLabel(topic: ReportTopicKey, isFa: boolean): string {
  switch (topic) {
    case 'purchases':
      return isFa ? '🛍️ خریدها' : '🛍️ Purchases';
    case 'renewals':
      return isFa ? '🔄 تمدید و افزونه‌ها' : '🔄 Renewals & Add-ons';
    case 'receipts':
      return isFa ? '🧾 فیش‌های واریزی' : '🧾 Receipts';
    case 'errors':
      return isFa ? '🚨 خطاها و بررسی دستی' : '🚨 Errors & Alerts';
    case 'backups':
      return isFa ? '💾 بکاپ دیتابیس' : '💾 Backups';
    case 'daily_report':
      return isFa ? '📊 گزارش روزانه' : '📊 Daily Report';
  }
}

function formatModeBadge(ctx: ConversationContext, mode: OpsGroupMode, isFa: boolean): string {
  switch (mode) {
    case 'full':
      return buildStatusBadge(
        ctx,
        'active',
        isFa ? 'کامل (گزارش + بکاپ)' : 'Full (Reports + Backup)'
      );
    case 'backup_only':
      return buildStatusBadge(ctx, 'active', isFa ? 'فقط بکاپ' : 'Backup Only');
    case 'reports_only':
      return buildStatusBadge(ctx, 'active', isFa ? 'فقط گزارش' : 'Reports Only');
    case 'daily_only':
      return buildStatusBadge(ctx, 'active', isFa ? 'فقط گزارش روزانه' : 'Daily Digest Only');
    case 'paused':
      return buildStatusBadge(ctx, 'warning', isFa ? 'متصل (همه بخش‌ها متوقف)' : 'Linked (Paused)');
    case 'unconfigured':
      return buildStatusBadge(ctx, 'inactive', isFa ? 'تنظیم‌نشده' : 'Not Configured');
  }
}

function mapAutoCreateErrorText(code: string | undefined, isFa: boolean): string {
  switch (code) {
    case 'REPORT_GROUP_NOT_CONFIGURED':
      return isFa
        ? 'ابتدا شناسه عددی سوپرگروه (Chat ID) را ثبت کنید.'
        : 'Configure a supergroup Chat ID first.';
    case 'REPORT_GROUP_NOT_FORUM':
      return isFa
        ? 'قابلیت تاپیک (Topics / Forum) در این گروه فعال نیست.'
        : 'Forum Topics are not enabled on this chat.';
    case 'MISSING_MANAGE_TOPICS_PERMISSION':
      return isFa
        ? 'ربات دسترسی ادمین «مدیریت تاپیک‌ها» (Manage Topics) را در سوپرگروه ندارد.'
        : 'The bot needs Manage Topics admin permission in the supergroup.';
    case 'REPORT_GROUP_UNREACHABLE':
      return isFa
        ? 'ربات عضو این گروه/کانال نیست یا دسترسی ارسال پیام ندارد.'
        : 'The bot is not in this group/channel or cannot post messages.';
    case 'TRANSPORT_UNAVAILABLE':
      return isFa ? 'ارتباط تلگرام برای ساخت تاپیک در دسترس نیست.' : 'Telegram API unavailable.';
    default: {
      const safeCode = escapeTelegramMarkdown(code ?? (isFa ? 'خطای ناشناخته' : 'unknown error'));
      return isFa
        ? `ساخت خودکار تاپیک ناموفق بود (${safeCode}).`
        : `Auto-create failed (${safeCode}).`;
    }
  }
}

export function buildReportGroupScreenPayload(
  ctx: ConversationContext,
  notice?: AdminScreenNotice
): { text: string; kb: InlineKeyboard } {
  const svc = resolveReportGroupService(ctx);
  if (!svc || !ctx.services) {
    return { text: '', kb: new InlineKeyboard() };
  }
  const isFa = resolveContextLocale(ctx) === 'fa';
  const cfg = svc.getConfig();
  const configuredTopicsCount = REPORT_TOPIC_KEYS.filter((k) => cfg.topics[k] !== null).length;

  const parsedLastRun = cfg.backup.lastRunAt ? new Date(cfg.backup.lastRunAt) : undefined;
  const formattedLastRun =
    parsedLastRun && !Number.isNaN(parsedLastRun.getTime())
      ? localizedDateTime(parsedLastRun, ctx)
      : '—';

  const lastBackupStatus = cfg.backup.lastStatus ?? '';
  const statusDisplay =
    lastBackupStatus === 'success'
      ? isFa
        ? '✅ موفق'
        : '✅ Success'
      : lastBackupStatus.startsWith('error:')
        ? `⚠️ ${escapeTelegramMarkdown(lastBackupStatus.slice(6).trim())}`
        : lastBackupStatus
          ? escapeTelegramMarkdown(lastBackupStatus)
          : '—';

  const showTopicDetails = cfg.enabled || configuredTopicsCount > 0;
  const primaryEmoji = cfg.mode === 'unconfigured' ? '⚪' : cfg.mode === 'paused' ? '🟡' : '🟢';

  const text = buildAdminScreen({
    emoji: '📣',
    title: isFa ? 'گروه گزارش و بکاپ خودکار' : 'Report Group & Auto Backup',
    breadcrumb: buildBreadcrumb(
      t(ctx, 'admin_home_title'),
      t(ctx, 'admin_menu_settings'),
      isFa ? 'گروه گزارش و بکاپ' : 'Report Group & Backup'
    ),
    notice,
    primary: {
      emoji: primaryEmoji,
      label: isFa ? 'حالت فعلی' : 'Active Mode',
      value: formatModeBadge(ctx, cfg.mode, isFa),
      inline: true,
    },
    sections: [
      {
        emoji: '🏛️',
        title: isFa ? 'گروه مقصد مشترک و گزارش لحظه‌ای' : 'Shared Destination & Live Reports',
        fields: [
          {
            label: isFa ? 'شناسه گروه / کانال' : 'Destination Chat / Channel',
            value: cfg.chatId
              ? isFa
                ? bidiLtr(`\`${sanitizeTelegramInlineCode(cfg.chatId)}\``)
                : `\`${sanitizeTelegramInlineCode(cfg.chatId)}\``
              : isFa
                ? 'ثبت نشده'
                : 'Not set',
          },
          {
            label: isFa ? 'گزارش لحظه‌ای رویدادها' : 'Live Event Reports',
            value: buildStatusBadge(
              ctx,
              cfg.enabled && Boolean(cfg.chatId) ? 'active' : 'inactive'
            ),
          },
          {
            label: isFa ? 'تاپیک‌های انجمن' : 'Forum Topics',
            value: `${localizedNumber(configuredTopicsCount, ctx)} / ${localizedNumber(REPORT_TOPIC_KEYS.length, ctx)}`,
          },
          ...(showTopicDetails
            ? REPORT_TOPIC_KEYS.map((key) => ({
                label: topicLabel(key, isFa),
                value:
                  cfg.topics[key] !== null
                    ? isFa
                      ? bidiLtr(`\`#${cfg.topics[key]}\``)
                      : `\`#${cfg.topics[key]}\``
                    : isFa
                      ? 'General (پیش‌فرض)'
                      : 'General (fallback)',
              }))
            : []),
        ],
      },
      {
        emoji: '💾',
        title: isFa ? 'بکاپ خودکار دیتابیس' : 'Automated Database Backup',
        fields: [
          {
            label: t(ctx, 'admin_setting_backup_enabled'),
            value: buildStatusBadge(ctx, cfg.backup.enabled ? 'active' : 'inactive'),
          },
          {
            label: t(ctx, 'admin_setting_backup_interval_hours'),
            value: `${localizedNumber(cfg.backup.intervalHours, ctx)} ${t(ctx, 'hours_unit')}`,
          },
          {
            label: t(ctx, 'admin_setting_backup_include_env'),
            value: buildStatusBadge(ctx, cfg.backup.includeEnv ? 'active' : 'inactive'),
          },
          {
            label: isFa ? 'مقصد فایل بکاپ' : 'Backup Target',
            value: !cfg.chatId
              ? isFa
                ? 'تنظیم‌نشده'
                : 'Not set'
              : cfg.topics.backups !== null
                ? isFa
                  ? `تاپیک بکاپ (${bidiLtr(`\`#${cfg.topics.backups}\``)})`
                  : `Backups topic (\`#${cfg.topics.backups}\`)`
                : isFa
                  ? 'مستقیم در گروه / General'
                  : 'Group root / General',
          },
          ...(cfg.backup.encrypted
            ? [
                {
                  label: isFa ? 'رمزنگاری آرشیو' : 'Archive Encryption',
                  value: '🔐 AES-256-GCM',
                },
              ]
            : []),
          { label: t(ctx, 'admin_setting_backup_last_run'), value: formattedLastRun },
          { label: t(ctx, 'admin_setting_backup_last_status'), value: statusDisplay },
        ],
      },
      {
        emoji: '📊',
        title: isFa ? 'گزارش روزانهٔ خودکار' : 'Automated Daily Report',
        fields: [
          {
            label: isFa ? 'وضعیت ارسال خودکار' : 'Scheduled Delivery',
            value: buildStatusBadge(ctx, cfg.dailyReportEnabled ? 'active' : 'inactive'),
          },
          {
            label: isFa ? 'ساعت ارسال (HH:MM)' : 'Send Time (HH:MM)',
            value: `\`${cfg.dailyReportTime}\``,
          },
          ...(cfg.dailyReportLastSentDate
            ? [
                {
                  label: isFa ? 'آخرین ارسال خودکار' : 'Last Scheduled Send',
                  value: `\`${cfg.dailyReportLastSentDate}\``,
                },
              ]
            : []),
        ],
      },
    ],
    footer: isFa
      ? 'یک بار گروه مقصد را تنظیم کنید؛ برای حالت «فقط بکاپ»، فقط بکاپ خودکار را روشن و گزارش لحظه‌ای را خاموش بگذارید (بدون نیاز به Topics).'
      : 'Set one shared destination group. For Backup-Only mode, keep Auto Backup ON and Live Reports OFF (no Forum Topics required).',
  });

  const kb = new InlineKeyboard();
  if (cfg.chatId) {
    kb.text(isFa ? '🆔 تغییر گروه مقصد' : '🆔 Change Group', 'adm:rg:chat')
      .text(isFa ? '🧪 تست اتصال' : '🧪 Test Link', 'adm:rg:ping')
      .row();
  } else {
    kb.text(
      isFa ? '🆔 تنظیم گروه مقصد (Chat ID)' : '🆔 Set Destination Group',
      'adm:rg:chat'
    ).row();
  }

  kb.text(
    isFa
      ? `📣 گزارش لحظه‌ای: ${cfg.enabled ? '🟢' : '⚪'}`
      : `📣 Live Reports: ${cfg.enabled ? '🟢' : '⚪'}`,
    'adm:rg:tg'
  )
    .text(
      isFa
        ? `💾 بکاپ خودکار: ${cfg.backup.enabled ? '🟢' : '⚪'}`
        : `💾 Auto Backup: ${cfg.backup.enabled ? '🟢' : '⚪'}`,
      'adm:rg:btg'
    )
    .row()
    .text(
      isFa
        ? `⏱️ بازه بکاپ (${localizedNumber(cfg.backup.intervalHours, ctx)} ساعت)`
        : `⏱️ Interval (${cfg.backup.intervalHours}h)`,
      'adm:rg:bint'
    )
    .text(
      isFa
        ? `📄 فایل .env: ${cfg.backup.includeEnv ? '🟢' : '⚪'}`
        : `📄 Include .env: ${cfg.backup.includeEnv ? '🟢' : '⚪'}`,
      'adm:rg:benv'
    )
    .row()
    .text(t(ctx, 'admin_backup_send_now_button'), 'adm:rg:bnow')
    .row()
    .text(
      isFa
        ? `📊 گزارش روزانه: ${cfg.dailyReportEnabled ? '🟢' : '⚪'}`
        : `📊 Daily Report: ${cfg.dailyReportEnabled ? '🟢' : '⚪'}`,
      'adm:rg:dtg'
    )
    .text(
      isFa ? `🕒 ساعت (${cfg.dailyReportTime})` : `🕒 Time (${cfg.dailyReportTime})`,
      'adm:rg:dtm'
    )
    .row()
    .text(isFa ? '📤 ارسال فوری گزارش ۲۴ ساعته' : '📤 Send Daily Report Now', 'adm:rg:now')
    .row()
    .text(isFa ? '✨ ساخت خودکار ۶ تاپیک' : '✨ Auto-Create 6 Topics', 'adm:rg:auto')
    .text(
      isFa
        ? `🗂️ تاپیک‌ها (${localizedNumber(configuredTopicsCount, ctx)}/۶)`
        : `🗂️ Topics (${configuredTopicsCount}/6)`,
      'adm:rg:tp'
    );

  if (cfg.chatId) {
    kb.row().text(isFa ? '🗑️ قطع اتصال گروه مقصد' : '🗑️ Disconnect Group', 'adm:rg:clr');
  }
  kb.row();

  appendAdminFooterNav(kb, ctx, {
    backCallback: 'adm:cfg',
    backLabel: t(ctx, 'admin_cfg_back_settings'),
    showHome: true,
  });

  return { text, kb };
}

export async function renderReportGroupScreen(
  ctx: MenuContext,
  notice?: AdminScreenNotice
): Promise<void> {
  if (!ctx.services) return;
  markAdminContext(ctx);
  const { text, kb } = buildReportGroupScreenPayload(ctx, notice);
  if (!text) return;
  await renderScreen(ctx, text, { parse_mode: 'Markdown', reply_markup: kb });
}

export async function renderReportGroupTopicsScreen(
  ctx: MenuContext,
  notice?: AdminScreenNotice
): Promise<void> {
  const svc = resolveReportGroupService(ctx);
  if (!svc) return;
  markAdminContext(ctx);
  const isFa = resolveContextLocale(ctx) === 'fa';
  const cfg = svc.getConfig();

  const text = buildAdminScreen({
    emoji: '🗂️',
    title: isFa ? 'مدیریت و تست ۶ تاپیک گروه گزارش' : 'Manage & Test 6 Report Topics',
    breadcrumb: buildBreadcrumb(
      t(ctx, 'admin_menu_settings'),
      isFa ? 'گروه گزارش و بکاپ' : 'Report Group & Backup',
      isFa ? 'تاپیک‌ها' : 'Topics'
    ),
    notice,
    sections: [
      {
        fields: REPORT_TOPIC_KEYS.map((key) => ({
          label: topicLabel(key, isFa),
          value:
            cfg.topics[key] !== null
              ? isFa
                ? bidiLtr(`Thread \`#${cfg.topics[key]}\``)
                : `Thread \`#${cfg.topics[key]}\``
              : isFa
                ? 'General (خالی)'
                : 'General (blank)',
        })),
      },
    ],
    footer: isFa
      ? 'برای ساخت خودکار تاپیک‌های خالی دکمهٔ «ساخت خودکار» را بزنید، یا هر تاپیک را دستی ویرایش/تست کنید.'
      : 'Use Auto-Create to create any missing topics automatically, or edit/test each topic below.',
  });

  const kb = new InlineKeyboard()
    .text(isFa ? '✨ ساخت خودکار تاپیک‌های خالی' : '✨ Auto-Create Missing Topics', 'adm:rg:auto')
    .row();

  REPORT_TOPIC_KEYS.forEach((key, idx) => {
    const threadText = cfg.topics[key] !== null ? `#${cfg.topics[key]}` : 'General';
    kb.text(`${topicLabel(key, isFa)} (${threadText})`, `adm:rg:t:${idx}`)
      .text(isFa ? '🧪 تست' : '🧪 Test', `adm:rg:tst:${idx}`)
      .row();
  });

  appendAdminFooterNav(kb, ctx, {
    backCallback: 'adm:rg:m',
    backLabel: isFa ? 'بازگشت به گروه گزارش و بکاپ' : 'Back to Report Group & Backup',
    showHome: true,
  });

  await renderScreen(ctx, text, { parse_mode: 'Markdown', reply_markup: kb });
}

export async function triggerUnifiedManualBackup(
  ctx: MenuContext,
  taskId = 'adm:rg:bnow'
): Promise<void> {
  const svc = resolveReportGroupService(ctx);
  if (!svc || !ctx.services) return;
  const target = svc.getBackupTarget();
  const isFa = resolveContextLocale(ctx) === 'fa';
  if (!target?.chatId) {
    await renderReportGroupScreen(ctx, {
      tone: 'warning',
      text: isFa
        ? 'ابتدا شناسه گروه مقصد را تنظیم کنید.'
        : 'Configure a destination group Chat ID first.',
    });
    return;
  }
  const services = ctx.services;
  const api = ctx.api;
  const actorTelegramId = ctx.from?.id;
  const snapshot = createDetachedTaskSnapshot(ctx);
  const { chatId, messageId, locale, expectedRevision, renderCtx } = snapshot;
  const started = launchDetachedTelegramTask(taskId, async () => {
    const result = await services.backupService.sendBackupToChat(api, target.chatId, {
      label: 'manual_backup',
      locale,
      ...(target.messageThreadId ? { messageThreadId: target.messageThreadId } : {}),
    });
    if (actorTelegramId) {
      await services.userService
        .recordAdminAction({
          actorTelegramId,
          action: 'admin_send_backup_now',
          entityType: 'report_group',
          entityId: target.chatId,
          metadata: {
            success: result.success,
            ...(result.fileName ? { fileName: result.fileName } : {}),
            ...(result.sizeBytes !== undefined ? { sizeBytes: result.sizeBytes } : {}),
            ...(result.encrypted ? { encrypted: true } : {}),
            ...(result.error ? { error: result.error.slice(0, 180) } : {}),
            source: 'telegram',
          },
        })
        .catch(() => {});
    }
    const isAlreadyInProgress =
      !result.success && Boolean(result.error?.includes('BACKUP_ALREADY_IN_PROGRESS'));
    const rgTopics = services.reportGroupService?.getConfig?.().topics;
    const sharesErrorsThread = rgTopics !== undefined && rgTopics.backups === rgTopics.errors;
    if (
      !result.success &&
      !isAlreadyInProgress &&
      !sharesErrorsThread &&
      services.reportGroupService?.notifyBackupSummary
    ) {
      void services.reportGroupService
        .notifyBackupSummary({
          success: false,
          ...(result.fileName ? { fileName: result.fileName } : {}),
          ...(result.sizeBytes ? { sizeBytes: result.sizeBytes } : {}),
          ...(result.error ? { error: result.error } : {}),
        })
        .catch(() => {});
    }
    const screen = buildReportGroupScreenPayload(renderCtx, {
      tone: result.success ? 'success' : isAlreadyInProgress ? 'warning' : 'error',
      text: result.success
        ? t(renderCtx, 'admin_backup_send_success')
        : isAlreadyInProgress
          ? t(renderCtx, 'operation_in_progress')
          : t(renderCtx, 'admin_backup_send_failed', {
              error: escapeTelegramMarkdown(result.error ?? 'Unknown error'),
            }),
    });
    await deliverDetachedScreen(api, chatId, messageId, screen.text, screen.kb, {
      expectedRevision,
    });
  });
  await ctx
    .answerCallbackQuery({
      text: started ? t(ctx, 'admin_backup_sending_notice') : t(ctx, 'operation_in_progress'),
    })
    .catch(() => {});
}

export function registerReportGroupRoutes(): void {
  registerAdminRoute('adm:rg:m', async (ctx, _match, notice) => {
    await renderReportGroupScreen(ctx, notice);
  });

  registerAdminRoute('adm:rg:tp', async (ctx, _match, notice) => {
    await renderReportGroupTopicsScreen(ctx, notice);
  });

  registerAdminRoute('adm:rg:ping', async (ctx) => {
    const svc = resolveReportGroupService(ctx);
    if (!svc) return;
    const locale = resolveContextLocale(ctx);
    const isFa = locale === 'fa';
    const res = await svc.testConnection(locale);
    await renderReportGroupScreen(ctx, {
      tone: res.ok ? 'success' : 'error',
      text: res.ok
        ? isFa
          ? 'پیام تست اتصال با موفقیت به گروه مقصد ارسال شد.'
          : 'Connection test message delivered to the destination group.'
        : isFa
          ? `تست اتصال ناموفق بود: ${escapeTelegramMarkdown(res.error ?? 'خطا')}`
          : `Connection test failed: ${escapeTelegramMarkdown(res.error ?? 'Error')}`,
    });
  });

  registerAdminRoute('adm:rg:tg', async (ctx) => {
    const svc = resolveReportGroupService(ctx);
    if (!svc || !ctx.services) return;
    const isFa = resolveContextLocale(ctx) === 'fa';
    const current = svc.getConfig();
    if (!current.enabled && !current.chatId) {
      await renderReportGroupScreen(ctx, {
        tone: 'warning',
        text: isFa
          ? 'ابتدا شناسه گروه/کانال مقصد را تنظیم کنید.'
          : 'Configure a destination group/channel Chat ID first.',
      });
      return;
    }
    const updated = await svc.updateConfig({ enabled: !current.enabled });
    await ctx.services.userService
      .recordAdminAction({
        actorTelegramId: ctx.from!.id,
        action: 'admin_update_report_group',
        entityType: 'report_group',
        entityId: updated.chatId || 'disabled',
        metadata: {
          mode: updated.mode,
          enabled: updated.enabled,
          backupEnabled: updated.backup.enabled,
          source: 'telegram',
        },
      })
      .catch(() => {});
    await renderReportGroupScreen(ctx, {
      tone: 'success',
      text: updated.enabled
        ? isFa
          ? 'ارسال گزارش لحظه‌ای رویدادها به گروه مقصد فعال شد.'
          : 'Live event reporting to the destination group enabled.'
        : updated.backup.enabled
          ? isFa
            ? 'گزارش لحظه‌ای متوقف شد؛ گروه اکنون در حالت «فقط بکاپ» کار می‌کند.'
            : 'Live event reporting paused; group now runs in Backup-Only mode.'
          : isFa
            ? 'گزارش لحظه‌ای متوقف شد (شناسه و تاپیک‌ها حفظ شدند).'
            : 'Live event reporting paused (Chat ID and topics preserved).',
    });
  });

  registerAdminRoute('adm:rg:btg', async (ctx) => {
    const svc = resolveReportGroupService(ctx);
    if (!svc || !ctx.services) return;
    const isFa = resolveContextLocale(ctx) === 'fa';
    const current = svc.getConfig();
    if (!current.backup.enabled && !current.chatId) {
      await renderReportGroupScreen(ctx, {
        tone: 'warning',
        text: isFa
          ? 'ابتدا شناسه گروه/کانال مقصد را تنظیم کنید.'
          : 'Configure a destination group/channel Chat ID first.',
      });
      return;
    }
    const updated = await svc.updateConfig({ backup: { enabled: !current.backup.enabled } });
    await ctx.services.userService
      .recordAdminAction({
        actorTelegramId: ctx.from!.id,
        action: 'admin_update_report_group',
        entityType: 'report_group',
        entityId: updated.chatId || 'disabled',
        metadata: {
          mode: updated.mode,
          backupEnabled: updated.backup.enabled,
          source: 'telegram',
        },
      })
      .catch(() => {});
    await renderReportGroupScreen(ctx, {
      tone: 'success',
      text: updated.backup.enabled
        ? isFa
          ? `بکاپ خودکار فعال شد (هر ${localizedNumber(updated.backup.intervalHours, ctx)} ساعت).`
          : `Auto Backup enabled (every ${updated.backup.intervalHours}h).`
        : isFa
          ? 'بکاپ خودکار غیرفعال شد.'
          : 'Auto Backup disabled.',
    });
  });

  registerAdminRoute('adm:rg:benv', async (ctx) => {
    const svc = resolveReportGroupService(ctx);
    if (!svc || !ctx.services) return;
    const isFa = resolveContextLocale(ctx) === 'fa';
    const current = svc.getConfig();
    const updated = await svc.updateConfig({
      backup: { includeEnv: !current.backup.includeEnv },
    });
    await ctx.services.userService
      .recordAdminAction({
        actorTelegramId: ctx.from!.id,
        action: 'admin_update_report_group',
        entityType: 'report_group',
        entityId: updated.chatId || 'disabled',
        metadata: { backupIncludeEnv: updated.backup.includeEnv, source: 'telegram' },
      })
      .catch(() => {});
    await renderReportGroupScreen(ctx, {
      tone: 'success',
      text: updated.backup.includeEnv
        ? isFa
          ? 'فایل .env در آرشیو بکاپ گنجانده می‌شود.'
          : '.env file will be included in backup archives.'
        : isFa
          ? 'فایل .env از آرشیو بکاپ حذف شد.'
          : '.env file excluded from backup archives.',
    });
  });

  registerAdminRoute('adm:rg:bint', async (ctx) => {
    const svc = resolveReportGroupService(ctx);
    if (!svc) return;
    const isFa = resolveContextLocale(ctx) === 'fa';
    const current = svc.getConfig().backup.intervalHours;
    await startAdminInput(ctx, {
      kind: 'rg_bint',
      returnRoute: 'adm:rg:m',
      promptText: buildAdminPromptScreen({
        emoji: '⏱️',
        title: isFa ? 'بازه ارسال بکاپ خودکار (ساعت)' : 'Auto Backup Interval (Hours)',
        currentValue: `${localizedNumber(current, ctx)} ${t(ctx, 'hours_unit')}`,
        body: isFa
          ? 'بازه زمانی بین بکاپ‌های خودکار را به ساعت (عدد صحیح بین `1` تا `720` — مثلاً `6`، `12` یا `24`) ارسال کنید.'
          : 'Send the automated backup interval in hours (integer between `1` and `720`, e.g. `6`, `12`, or `24`).',
      }),
    });
  });

  registerAdminRoute('adm:rg:bnow', async (ctx) => {
    await triggerUnifiedManualBackup(ctx, 'adm:rg:bnow');
  });

  registerAdminRoute('adm:rg:clr', async (ctx) => {
    const svc = resolveReportGroupService(ctx);
    if (!svc || !ctx.services) return;
    const isFa = resolveContextLocale(ctx) === 'fa';
    await svc.updateConfig({
      enabled: false,
      chatId: '',
      backup: { enabled: false },
      topics: {
        purchases: null,
        renewals: null,
        receipts: null,
        errors: null,
        backups: null,
        daily_report: null,
      },
    });
    await ctx.services.userService
      .recordAdminAction({
        actorTelegramId: ctx.from!.id,
        action: 'admin_update_report_group',
        entityType: 'report_group',
        entityId: 'disabled',
        metadata: { cleared: true, source: 'telegram' },
      })
      .catch(() => {});
    await renderReportGroupScreen(ctx, {
      tone: 'info',
      text: isFa
        ? 'اتصال گروه مقصد قطع شد؛ گزارش‌های لحظه‌ای و بکاپ خودکار متوقف شدند.'
        : 'Destination group disconnected; live reports and automated backups paused.',
    });
  });

  registerAdminRoute('adm:rg:auto', async (ctx) => {
    const svc = resolveReportGroupService(ctx);
    if (!svc || !ctx.services) return;
    const locale = resolveContextLocale(ctx);
    const isFa = locale === 'fa';
    const res = await svc.autoCreateTopics({ locale });
    const createdCount = Object.keys(res.created).length;
    const failedCount = res.failed.length;
    await ctx.services.userService
      .recordAdminAction({
        actorTelegramId: ctx.from!.id,
        action: 'admin_auto_create_report_topics',
        entityType: 'report_group',
        entityId: res.config.chatId || 'unconfigured',
        metadata: {
          ok: res.ok,
          createdCount,
          skippedCount: res.skipped.length,
          failedCount,
          ...(res.error ? { error: res.error } : {}),
          source: 'telegram',
        },
      })
      .catch(() => {});

    let notice: AdminScreenNotice;
    if (res.ok && createdCount > 0) {
      notice = {
        tone: 'success',
        text: isFa
          ? `${localizedNumber(createdCount, ctx)} تاپیک جدید خودکار ساخته و ذخیره شد.`
          : `Auto-created and saved ${createdCount} forum topic(s).`,
      };
    } else if (res.ok && createdCount === 0) {
      notice = {
        tone: 'info',
        text: isFa
          ? 'همهٔ ۶ تاپیک از قبل تنظیم شده‌اند.'
          : 'All 6 forum topics are already configured.',
      };
    } else if (createdCount > 0 && failedCount > 0) {
      notice = {
        tone: 'warning',
        text: isFa
          ? `${localizedNumber(createdCount, ctx)} تاپیک ساخته شد، اما ${localizedNumber(failedCount, ctx)} تاپیک با خطا مواجه شد.`
          : `Created ${createdCount} topic(s), but ${failedCount} failed.`,
      };
    } else {
      notice = {
        tone: 'error',
        text: mapAutoCreateErrorText(res.error, isFa),
      };
    }

    await renderReportGroupScreen(ctx, notice);
  });

  registerAdminRoute('adm:rg:chat', async (ctx) => {
    const svc = resolveReportGroupService(ctx);
    if (!svc) return;
    const isFa = resolveContextLocale(ctx) === 'fa';
    const current = svc.getConfig().chatId;
    await startAdminInput(ctx, {
      kind: 'rg_chat',
      returnRoute: 'adm:rg:m',
      promptText: buildAdminPromptScreen({
        emoji: '🆔',
        title: isFa ? 'تنظیم گروه مقصد مشترک (گزارش و بکاپ)' : 'Set Shared Destination Group',
        currentValue: current
          ? isFa
            ? bidiLtr(`\`${sanitizeTelegramInlineCode(current)}\``)
            : `\`${sanitizeTelegramInlineCode(current)}\``
          : isFa
            ? 'تنظیم‌نشده'
            : 'Not set',
        body: isFa
          ? 'شناسه عددی سوپرگروه/گروه (مثلاً `-1001234567890`) یا آیدی کانال (`@channel`) را ارسال کنید.\nاین مقصد برای هر دو بخش *گزارش* و *بکاپ خودکار* استفاده می‌شود.\n• اگر سوپرگروه با قابلیت Topics باشد، تاپیک‌ها خودکار ساخته می‌شوند.\n• برای حالت «فقط بکاپ»، هر گروه یا کانال معمولی کافی است.'
          : 'Send the numeric supergroup/group Chat ID (e.g. `-1001234567890`) or channel `@username`.\nThis single destination powers both *Reports* and *Auto Backup*.\n• Forum supergroups auto-create all 6 topics.\n• Regular groups/channels work out-of-the-box for Backup-Only mode.',
      }),
    });
  });

  registerAdminRoute(/^adm:rg:t:([0-5])$/u, async (ctx, match) => {
    const svc = resolveReportGroupService(ctx);
    if (!svc) return;
    const idx = Number(match?.[1] ?? -1);
    const topicKey = REPORT_TOPIC_KEYS[idx];
    if (!topicKey) return;
    const isFa = resolveContextLocale(ctx) === 'fa';
    const current = svc.getConfig().topics[topicKey];
    await startAdminInput(ctx, {
      kind: 'rg_topic',
      payload: { topicKey },
      returnRoute: 'adm:rg:tp',
      promptText: buildAdminPromptScreen({
        emoji: '🗂️',
        title: `${isFa ? 'ویرایش Thread ID' : 'Edit Thread ID'} — ${topicLabel(topicKey, isFa)}`,
        currentValue:
          current !== null ? (isFa ? bidiLtr(`\`#${current}\``) : `\`#${current}\``) : 'General',
        body: isFa
          ? 'عدد صحیح مثبت شناسهٔ تاپیک (Message Thread ID) را ارسال کنید، یا `0` بفرستید تا به General برگردد.'
          : 'Send a positive integer Message Thread ID, or send `0` to fall back to General.',
      }),
    });
  });

  registerAdminRoute(/^adm:rg:tst:([0-5])$/u, async (ctx, match) => {
    const svc = resolveReportGroupService(ctx);
    if (!svc) return;
    const idx = Number(match?.[1] ?? -1);
    const topicKey = REPORT_TOPIC_KEYS[idx];
    if (!topicKey) return;
    const isFa = resolveContextLocale(ctx) === 'fa';
    const res = await svc.testTopic(topicKey);
    await renderReportGroupTopicsScreen(ctx, {
      tone: res.ok ? 'success' : 'error',
      text: res.ok
        ? isFa
          ? `پیام تست در تاپیک «${topicLabel(topicKey, isFa)}» ارسال شد.`
          : `Test message sent to ${topicLabel(topicKey, isFa)}.`
        : isFa
          ? `ارسال تست ناموفق بود: ${escapeTelegramMarkdown(res.error ?? 'خطا')}`
          : `Test failed: ${escapeTelegramMarkdown(res.error ?? 'Error')}`,
    });
  });

  registerAdminRoute('adm:rg:dtg', async (ctx) => {
    const svc = resolveReportGroupService(ctx);
    if (!svc || !ctx.services) return;
    const isFa = resolveContextLocale(ctx) === 'fa';
    const current = svc.getConfig();
    const updated = await svc.updateConfig({ dailyReportEnabled: !current.dailyReportEnabled });
    await ctx.services.userService
      .recordAdminAction({
        actorTelegramId: ctx.from!.id,
        action: 'admin_update_report_group',
        entityType: 'report_group',
        entityId: updated.chatId || 'disabled',
        metadata: { dailyReportEnabled: updated.dailyReportEnabled, source: 'telegram' },
      })
      .catch(() => {});
    await renderReportGroupScreen(ctx, {
      tone: 'success',
      text: updated.dailyReportEnabled
        ? isFa
          ? `گزارش روزانه خودکار فعال شد (ساعت ${updated.dailyReportTime}).`
          : `Automated daily report enabled (${updated.dailyReportTime}).`
        : isFa
          ? 'گزارش روزانه خودکار غیرفعال شد.'
          : 'Automated daily report disabled.',
    });
  });

  registerAdminRoute('adm:rg:dtm', async (ctx) => {
    const svc = resolveReportGroupService(ctx);
    if (!svc) return;
    const isFa = resolveContextLocale(ctx) === 'fa';
    const current = svc.getConfig().dailyReportTime;
    await startAdminInput(ctx, {
      kind: 'rg_dtime',
      returnRoute: 'adm:rg:m',
      promptText: buildAdminPromptScreen({
        emoji: '🕒',
        title: isFa ? 'ساعت ارسال گزارش روزانه' : 'Daily Report Send Time',
        currentValue: `\`${current}\``,
        body: isFa
          ? 'ساعت ارسال را در قالب ۲۴ ساعته `HH:MM` (مثلاً `00:00` یا `08:30`) ارسال کنید.'
          : 'Send the daily schedule time in 24-hour `HH:MM` format (e.g. `00:00` or `08:30`).',
      }),
    });
  });

  registerAdminRoute('adm:rg:now', async (ctx) => {
    const svc = resolveReportGroupService(ctx);
    if (!svc || !ctx.services) return;
    const isFa = resolveContextLocale(ctx) === 'fa';
    const res = await svc.sendDailyReport({
      force: true,
      windowMode: 'rolling_24h',
      timezone: process.env.TIMEZONE?.trim() || 'Asia/Tehran',
      fallbackAdminIds: ctx.services.adminIds,
    });
    await ctx.services.userService
      .recordAdminAction({
        actorTelegramId: ctx.from!.id,
        action: 'admin_send_daily_report_now',
        entityType: 'report_group',
        entityId: res.metrics?.dateLabel ?? 'skipped',
        metadata: { sent: res.sent, source: 'telegram' },
      })
      .catch(() => {});
    await renderReportGroupScreen(ctx, {
      tone: res.sent ? 'success' : 'warning',
      text: res.sent
        ? isFa
          ? 'گزارش ۲۴ ساعت اخیر با موفقیت ارسال شد.'
          : 'Daily report (last 24h) delivered successfully.'
        : isFa
          ? 'گزارش محاسبه شد اما ارسال نشد (تنظیمات گروه یا دسترسی ربات را بررسی کنید).'
          : 'Report computed but could not be delivered.',
    });
  });

  registerAdminInputHandler('rg_chat', async (ctx, rawText) => {
    const svc = resolveReportGroupService(ctx);
    if (!svc || !ctx.services) return { status: 'done', redirectRoute: 'adm:rg:m' };
    const locale = resolveContextLocale(ctx);
    const isFa = locale === 'fa';
    const cleaned = normalizeUnifiedGroupChatId(rawText);
    if (cleaned === null || cleaned === '') {
      return {
        status: 'retry',
        promptText: buildAdminPromptScreen({
          emoji: '⚠️',
          title: isFa ? 'شناسه گروه/کانال نامعتبر است' : 'Invalid Destination Chat ID',
          body: isFa
            ? 'یک شناسه عددی معتبر مانند `-1001234567890` یا نام کاربری کانال مانند `@my_backups` ارسال کنید.'
            : 'Send a valid numeric chat ID such as `-1001234567890` or a `@channel_username`.',
        }),
        keyboard: adminInputCancelKeyboard(ctx),
      };
    }

    const before = svc.getConfig();
    const isFreshSetup = !before.chatId && !before.enabled && !before.backup.enabled;
    const preserveBackupOnly = !isFreshSetup && !before.enabled && before.backup.enabled;

    // Save the destination first with live events paused on fresh setup so no
    // live event leaks into a Backup-Only channel during `getChat()`.
    await svc.updateConfig({
      chatId: cleaned,
      ...(isFreshSetup || preserveBackupOnly ? { enabled: false } : {}),
    });

    const chatInfo = await svc.inspectDestinationChat();
    let autoRes = null;
    let finalEnabled = svc.getConfig().enabled;
    let finalBackupEnabled = svc.getConfig().backup.enabled;

    if (isFreshSetup) {
      if (chatInfo.ok && chatInfo.isForum === false) {
        // Non-forum group or channel on fresh setup: default gracefully into Backup-Only mode.
        const updated = await svc.updateConfig({
          enabled: false,
          backup: { enabled: true },
        });
        finalEnabled = updated.enabled;
        finalBackupEnabled = updated.backup.enabled;
      } else if (chatInfo.ok && chatInfo.isForum === true) {
        const updated = await svc.updateConfig({ enabled: true });
        finalEnabled = updated.enabled;
        finalBackupEnabled = updated.backup.enabled;
        if (svc.canAutoCreateTopics()) {
          autoRes = await svc.autoCreateTopics({ locale });
        }
      } else {
        // Destination unreachable during fresh setup (e.g. bot not yet added); keep paused
        // and surface diagnostic feedback instead of activating live spam on a broken chat.
        const updated = await svc.updateConfig({ enabled: false });
        finalEnabled = updated.enabled;
        finalBackupEnabled = updated.backup.enabled;
      }
    } else if (before.enabled && svc.canAutoCreateTopics()) {
      autoRes = await svc.autoCreateTopics({ locale });
    }

    await ctx.services.userService
      .recordAdminAction({
        actorTelegramId: ctx.from!.id,
        action: 'admin_update_report_group',
        entityType: 'report_group',
        entityId: cleaned,
        metadata: {
          mode: svc.getConfig().mode,
          enabled: finalEnabled,
          backupEnabled: finalBackupEnabled,
          autoCreatedCount: autoRes ? Object.keys(autoRes.created).length : 0,
          source: 'telegram',
        },
      })
      .catch(() => {});

    if (isFreshSetup && chatInfo.ok && chatInfo.isForum === false) {
      return {
        status: 'done',
        redirectRoute: 'adm:rg:m',
        notice: {
          tone: 'success',
          text: isFa
            ? 'گروه مقصد ثبت شد و در حالت «فقط بکاپ» فعال گردید (بدون Topics). گزارش لحظه‌ای را هر زمان می‌توانید روشن کنید.'
            : 'Destination saved in Backup-Only mode (non-forum chat). You can enable Live Reports anytime.',
        },
      };
    }

    if (autoRes) {
      const createdCount = Object.keys(autoRes.created).length;
      if (autoRes.ok && createdCount > 0) {
        return {
          status: 'done',
          redirectRoute: 'adm:rg:m',
          notice: {
            tone: 'success',
            text: isFa
              ? `گروه مقصد ثبت شد و ${localizedNumber(createdCount, ctx)} تاپیک خودکار ساخته شد.`
              : `Destination group saved and ${createdCount} forum topic(s) auto-created.`,
          },
        };
      }
      if (!autoRes.ok) {
        return {
          status: 'done',
          redirectRoute: 'adm:rg:m',
          notice: {
            tone: 'warning',
            text: isFa
              ? `شناسه گروه ذخیره شد، اما ساخت خودکار تاپیک انجام نشد: ${mapAutoCreateErrorText(autoRes.error, true)}`
              : `Group ID saved, but auto-creating topics failed: ${mapAutoCreateErrorText(autoRes.error, false)}`,
          },
        };
      }
    }

    return {
      status: 'done',
      redirectRoute: 'adm:rg:m',
      notice: {
        tone: 'success',
        text: isFa
          ? 'شناسه گروه مقصد (مشترک گزارش و بکاپ) ذخیره شد.'
          : 'Shared destination Chat ID saved.',
      },
    };
  });

  registerAdminInputHandler('rg_bint', async (ctx, rawText) => {
    const svc = resolveReportGroupService(ctx);
    if (!svc) return { status: 'done', redirectRoute: 'adm:rg:m' };
    const isFa = resolveContextLocale(ctx) === 'fa';
    const cleaned = normalizeInputDigits(rawText).trim();
    const parsed = Number(cleaned);
    if (!/^\d+$/u.test(cleaned) || !Number.isSafeInteger(parsed) || parsed < 1 || parsed > 720) {
      return {
        status: 'retry',
        promptText: buildAdminPromptScreen({
          emoji: '⚠️',
          title: isFa ? 'بازه بکاپ نامعتبر است' : 'Invalid Backup Interval',
          body: isFa
            ? 'یک عدد صحیح بین `1` تا `720` ساعت ارسال کنید.'
            : 'Send an integer between `1` and `720` hours.',
        }),
        keyboard: adminInputCancelKeyboard(ctx),
      };
    }
    const updated = await svc.updateConfig({ backup: { intervalHours: parsed } });
    await ctx.services?.userService
      ?.recordAdminAction({
        actorTelegramId: ctx.from!.id,
        action: 'admin_update_report_group',
        entityType: 'report_group',
        entityId: updated.chatId || 'disabled',
        metadata: { backupIntervalHours: parsed, source: 'telegram' },
      })
      .catch(() => {});
    return {
      status: 'done',
      redirectRoute: 'adm:rg:m',
      notice: {
        tone: 'success',
        text: isFa
          ? `بازه ارسال بکاپ خودکار روی ${localizedNumber(parsed, ctx)} ساعت ذخیره شد.`
          : `Auto Backup interval saved (${parsed}h).`,
      },
    };
  });

  registerAdminInputHandler('rg_topic', async (ctx, rawText, state) => {
    const svc = resolveReportGroupService(ctx);
    const topicKey = state.payload?.topicKey as ReportTopicKey | undefined;
    if (!svc || !topicKey || !REPORT_TOPIC_KEYS.includes(topicKey)) {
      return { status: 'done', redirectRoute: 'adm:rg:tp' };
    }
    const isFa = resolveContextLocale(ctx) === 'fa';
    const cleaned = normalizeInputDigits(rawText).trim();
    if (cleaned === '0' || cleaned === '-') {
      const updated = await svc.updateConfig({ topics: { [topicKey]: null } });
      await ctx.services?.userService
        ?.recordAdminAction({
          actorTelegramId: ctx.from!.id,
          action: 'admin_update_report_group',
          entityType: 'report_group',
          entityId: updated.chatId || 'disabled',
          metadata: { topicKey, threadId: null, source: 'telegram' },
        })
        .catch(() => {});
      return {
        status: 'done',
        redirectRoute: 'adm:rg:tp',
        notice: {
          tone: 'success',
          text: isFa
            ? `تاپیک «${topicLabel(topicKey, true)}» روی General تنظیم شد.`
            : `${topicLabel(topicKey, false)} reset to General.`,
        },
      };
    }
    const parsed = Number(cleaned);
    if (!Number.isSafeInteger(parsed) || parsed < 1 || parsed > 2_147_483_647) {
      return {
        status: 'retry',
        promptText: buildAdminPromptScreen({
          emoji: '⚠️',
          title: isFa ? 'شناسه تاپیک نامعتبر است' : 'Invalid Topic Thread ID',
          body: isFa
            ? 'یک عدد صحیح مثبت (یا `0` برای General) ارسال کنید.'
            : 'Send a positive integer (or `0` for General).',
        }),
        keyboard: adminInputCancelKeyboard(ctx),
      };
    }
    const updated = await svc.updateConfig({ topics: { [topicKey]: parsed } });
    await ctx.services?.userService
      ?.recordAdminAction({
        actorTelegramId: ctx.from!.id,
        action: 'admin_update_report_group',
        entityType: 'report_group',
        entityId: updated.chatId || 'disabled',
        metadata: { topicKey, threadId: parsed, source: 'telegram' },
      })
      .catch(() => {});
    return {
      status: 'done',
      redirectRoute: 'adm:rg:tp',
      notice: {
        tone: 'success',
        text: isFa
          ? `تاپیک «${topicLabel(topicKey, true)}» روی ${bidiLtr(`#${parsed}`)} ذخیره شد.`
          : `${topicLabel(topicKey, false)} set to #${parsed}.`,
      },
    };
  });

  registerAdminInputHandler('rg_dtime', async (ctx, rawText) => {
    const svc = resolveReportGroupService(ctx);
    if (!svc) return { status: 'done', redirectRoute: 'adm:rg:m' };
    const isFa = resolveContextLocale(ctx) === 'fa';
    const cleaned = normalizeInputDigits(rawText).trim();
    if (!/^([01]\d|2[0-3]):([0-5]\d)$/u.test(cleaned)) {
      return {
        status: 'retry',
        promptText: buildAdminPromptScreen({
          emoji: '⚠️',
          title: isFa ? 'فرمت ساعت نامعتبر است' : 'Invalid Time Format',
          body: isFa
            ? 'ساعت را به شکل ۲۴ ساعته `HH:MM` (بین `00:00` تا `23:59`) ارسال کنید.'
            : 'Send a 24-hour time in `HH:MM` format (`00:00`–`23:59`).',
        }),
        keyboard: adminInputCancelKeyboard(ctx),
      };
    }
    const updated = await svc.updateConfig({ dailyReportTime: cleaned });
    await ctx.services?.userService
      ?.recordAdminAction({
        actorTelegramId: ctx.from!.id,
        action: 'admin_update_report_group',
        entityType: 'report_group',
        entityId: updated.chatId || 'disabled',
        metadata: { dailyReportTime: cleaned, source: 'telegram' },
      })
      .catch(() => {});
    return {
      status: 'done',
      redirectRoute: 'adm:rg:m',
      notice: {
        tone: 'success',
        text: isFa
          ? `ساعت ارسال گزارش روزانه روی ${cleaned} ذخیره شد.`
          : `Daily report schedule set to ${cleaned}.`,
      },
    };
  });
}
