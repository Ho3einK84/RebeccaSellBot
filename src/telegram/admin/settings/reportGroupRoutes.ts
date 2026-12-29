import { InlineKeyboard } from 'grammy';
import {
  REPORT_TOPIC_KEYS,
  ReportGroupService,
  type ReportTopicKey,
} from '../../../domain/services/ReportGroupService.js';
import {
  bidiLtr,
  localizedNumber,
  normalizeInputDigits,
  resolveContextLocale,
  t,
} from '../../locale.js';
import { escapeTelegramMarkdown } from '../../rendering.js';
import {
  buildAdminPromptScreen,
  buildAdminScreen,
  buildBreadcrumb,
  buildStatusBadge,
  renderScreen,
  type AdminScreenNotice,
} from '../../ui.js';
import type { MenuContext } from '../../types.js';
import { appendAdminFooterNav, markAdminContext } from '../adminNav.js';
import { registerAdminRoute } from '../adminRouter.js';
import {
  adminInputCancelKeyboard,
  registerAdminInputHandler,
  startAdminInput,
} from '../adminInput.js';

function resolveReportGroupService(ctx: MenuContext): ReportGroupService | null {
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

function mapAutoCreateErrorText(code: string | undefined, isFa: boolean): string {
  switch (code) {
    case 'REPORT_GROUP_NOT_CONFIGURED':
      return isFa
        ? 'ابتدا شناسه عددی سوپرگروه (Chat ID) را ثبت کنید.'
        : 'Configure a supergroup Chat ID first.';
    case 'REPORT_GROUP_NOT_FORUM':
      return isFa
        ? 'قابلیت تاپیک (Topics / Forum) در این سوپرگروه فعال نیست.'
        : 'Forum Topics are not enabled on this supergroup.';
    case 'MISSING_MANAGE_TOPICS_PERMISSION':
      return isFa
        ? 'ربات دسترسی ادمین «مدیریت تاپیک‌ها» (Manage Topics) را در سوپرگروه ندارد.'
        : 'The bot needs Manage Topics admin permission in the supergroup.';
    case 'REPORT_GROUP_UNREACHABLE':
      return isFa
        ? 'ربات عضو این سوپرگروه نیست یا دسترسی ارسال پیام ندارد.'
        : 'The bot is not in this supergroup or cannot post messages.';
    case 'TRANSPORT_UNAVAILABLE':
      return isFa ? 'ارتباط تلگرام برای ساخت تاپیک در دسترس نیست.' : 'Telegram API unavailable.';
    default:
      return isFa
        ? `ساخت خودکار تاپیک ناموفق بود (${code ?? 'خطای ناشناخته'}).`
        : `Auto-create failed (${code ?? 'unknown error'}).`;
  }
}

export async function renderReportGroupScreen(
  ctx: MenuContext,
  notice?: AdminScreenNotice
): Promise<void> {
  const svc = resolveReportGroupService(ctx);
  if (!svc || !ctx.services) return;
  markAdminContext(ctx);
  const isFa = resolveContextLocale(ctx) === 'fa';
  const cfg = svc.getConfig();

  const statusBadge = !cfg.chatId
    ? buildStatusBadge(ctx, 'inactive', isFa ? 'تنظیم‌نشده' : 'Not Configured')
    : cfg.enabled
      ? buildStatusBadge(ctx, 'active', isFa ? 'متصل و فعال' : 'Active')
      : buildStatusBadge(ctx, 'warning', isFa ? 'موقتاً متوقف' : 'Paused');

  const configuredTopicsCount = REPORT_TOPIC_KEYS.filter((k) => cfg.topics[k] !== null).length;

  const text = buildAdminScreen({
    emoji: '📣',
    title: isFa ? 'گروه گزارش (Audit) و گزارش روزانه' : 'Telegram Report Group & Daily Digest',
    breadcrumb: buildBreadcrumb(
      t(ctx, 'admin_home_title'),
      t(ctx, 'admin_menu_settings'),
      isFa ? 'گروه گزارش' : 'Report Group'
    ),
    notice,
    primary: {
      emoji: cfg.enabled && cfg.chatId ? '🟢' : '⚪',
      label: isFa ? 'وضعیت گروه گزارش' : 'Report Group Status',
      value: statusBadge,
      inline: true,
    },
    sections: [
      {
        emoji: '🏛️',
        title: isFa ? 'سوپرگروه و تاپیک‌ها' : 'Supergroup & Forum Topics',
        fields: [
          {
            label: isFa ? 'شناسه سوپرگروه (Chat ID)' : 'Supergroup Chat ID',
            value: cfg.chatId
              ? isFa
                ? bidiLtr(`\`${cfg.chatId}\``)
                : `\`${cfg.chatId}\``
              : isFa
                ? 'ثبت نشده'
                : 'Not set',
          },
          {
            label: isFa ? 'تاپیک‌های ثبت‌شده' : 'Configured Topics',
            value: `${localizedNumber(configuredTopicsCount, ctx)} / ${localizedNumber(REPORT_TOPIC_KEYS.length, ctx)}`,
          },
          ...REPORT_TOPIC_KEYS.map((key) => ({
            label: topicLabel(key, isFa),
            value:
              cfg.topics[key] !== null
                ? isFa
                  ? bidiLtr(`\`#${cfg.topics[key]}\``)
                  : `\`#${cfg.topics[key]}\``
                : isFa
                  ? 'General (پیش‌فرض)'
                  : 'General (fallback)',
          })),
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
      ? 'ربات را در سوپرگروه با قابلیت Topics ادمین کنید (با مجوز Manage Topics) تا هر ۶ تاپیک خودکار ساخته شوند.'
      : 'Add the bot as admin with Manage Topics in your Forum supergroup to auto-create all 6 topics.',
  });

  const kb = new InlineKeyboard()
    .text(
      isFa
        ? `${cfg.enabled ? '🟢 فعال' : '⚪ متوقف'} (تغییر وضعیت)`
        : `${cfg.enabled ? '🟢 Enabled' : '⚪ Paused'} (Toggle)`,
      'adm:rg:tg'
    )
    .text(isFa ? '🆔 تنظیم Chat ID' : '🆔 Set Chat ID', 'adm:rg:chat')
    .row()
    .text(isFa ? '✨ ساخت خودکار ۶ تاپیک' : '✨ Auto-Create 6 Topics', 'adm:rg:auto')
    .text(isFa ? '🗂️ مدیریت و تست تاپیک‌ها' : '🗂️ Topics & Test', 'adm:rg:tp')
    .row()
    .text(
      isFa
        ? `📊 گزارش روزانه: ${cfg.dailyReportEnabled ? '🟢' : '⚪'}`
        : `📊 Daily Report: ${cfg.dailyReportEnabled ? '🟢' : '⚪'}`,
      'adm:rg:dtg'
    )
    .text(isFa ? '🕒 ساعت ارسال' : '🕒 Send Time', 'adm:rg:dtm')
    .row()
    .text(isFa ? '📤 ارسال فوری گزارش ۲۴ ساعت اخیر' : '📤 Send Daily Report Now', 'adm:rg:now');

  if (cfg.chatId) {
    kb.row().text(isFa ? '🗑️ قطع اتصال گروه گزارش' : '🗑️ Clear Group Chat ID', 'adm:rg:clr');
  }
  kb.row();

  appendAdminFooterNav(kb, ctx, {
    backCallback: 'adm:cfg',
    backLabel: t(ctx, 'admin_cfg_back_settings'),
    showHome: true,
  });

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
      isFa ? 'گروه گزارش' : 'Report Group',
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
    backLabel: isFa ? 'بازگشت به گروه گزارش' : 'Back to Report Group',
    showHome: true,
  });

  await renderScreen(ctx, text, { parse_mode: 'Markdown', reply_markup: kb });
}

export function registerReportGroupRoutes(): void {
  registerAdminRoute('adm:rg:m', async (ctx, _match, notice) => {
    await renderReportGroupScreen(ctx, notice);
  });

  registerAdminRoute('adm:rg:tp', async (ctx, _match, notice) => {
    await renderReportGroupTopicsScreen(ctx, notice);
  });

  registerAdminRoute('adm:rg:tg', async (ctx) => {
    const svc = resolveReportGroupService(ctx);
    if (!svc || !ctx.services) return;
    const isFa = resolveContextLocale(ctx) === 'fa';
    const current = svc.getConfig();
    const updated = await svc.updateConfig({ enabled: !current.enabled });
    await ctx.services.userService
      .recordAdminAction({
        actorTelegramId: ctx.from!.id,
        action: 'admin_update_report_group',
        entityType: 'report_group',
        entityId: updated.chatId || 'disabled',
        metadata: { enabled: updated.enabled, source: 'telegram' },
      })
      .catch(() => {});
    await renderReportGroupScreen(ctx, {
      tone: 'success',
      text: updated.enabled
        ? isFa
          ? 'ارسال رویدادها به گروه گزارش فعال شد.'
          : 'Report Group routing enabled.'
        : isFa
          ? 'ارسال به گروه گزارش موقتاً متوقف شد (شناسه و تاپیک‌ها حفظ شدند).'
          : 'Report Group routing paused (Chat ID and topics preserved).',
    });
  });

  registerAdminRoute('adm:rg:clr', async (ctx) => {
    const svc = resolveReportGroupService(ctx);
    if (!svc || !ctx.services) return;
    const isFa = resolveContextLocale(ctx) === 'fa';
    await svc.updateConfig({
      enabled: false,
      chatId: '',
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
        ? 'اتصال گروه گزارش قطع شد. اعلان‌ها دوباره فقط به پی‌وی ادمین‌ها ارسال می‌شوند.'
        : 'Report Group disconnected. Alerts fall back to admin DMs.',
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
        title: isFa ? 'تنظیم شناسه سوپرگروه گزارش' : 'Set Report Supergroup Chat ID',
        currentValue: current
          ? isFa
            ? bidiLtr(`\`${current}\``)
            : `\`${current}\``
          : isFa
            ? 'تنظیم‌نشده'
            : 'Not set',
        body: isFa
          ? 'شناسه عددی منفی سوپرگروه (مثلاً `-1001234567890`) را ارسال کنید.\nپس از ثبت شناسه جدید، ربات به‌صورت خودکار هر ۶ تاپیک انجمن (Topics) را می‌سازد و ذخیره می‌کند.'
          : 'Send the supergroup numeric Chat ID (e.g. `-1001234567890`).\nAfter saving a new group ID, the bot automatically creates and binds all 6 Forum topics.',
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
    const cleaned = normalizeInputDigits(rawText).trim();
    if (!/^-?\d{5,20}$/u.test(cleaned)) {
      return {
        status: 'retry',
        promptText: buildAdminPromptScreen({
          emoji: '⚠️',
          title: isFa ? 'شناسه سوپرگروه نامعتبر است' : 'Invalid Supergroup Chat ID',
          body: isFa
            ? 'یک شناسه عددی معتبر مانند `-1001234567890` ارسال کنید.'
            : 'Send a valid numeric supergroup ID such as `-1001234567890`.',
        }),
        keyboard: adminInputCancelKeyboard(ctx),
      };
    }

    const before = svc.getConfig();
    const switchingGroup = before.chatId !== '' && before.chatId !== cleaned;
    await svc.updateConfig({
      chatId: cleaned,
      enabled: true,
      ...(switchingGroup
        ? {
            topics: {
              purchases: null,
              renewals: null,
              receipts: null,
              errors: null,
              backups: null,
              daily_report: null,
            },
          }
        : {}),
    });

    const autoRes = svc.canAutoCreateTopics() ? await svc.autoCreateTopics({ locale }) : null;

    await ctx.services.userService
      .recordAdminAction({
        actorTelegramId: ctx.from!.id,
        action: 'admin_update_report_group',
        entityType: 'report_group',
        entityId: cleaned,
        metadata: {
          enabled: true,
          autoCreatedCount: autoRes ? Object.keys(autoRes.created).length : 0,
          source: 'telegram',
        },
      })
      .catch(() => {});

    if (autoRes) {
      const createdCount = Object.keys(autoRes.created).length;
      if (autoRes.ok && createdCount > 0) {
        return {
          status: 'done',
          redirectRoute: 'adm:rg:m',
          notice: {
            tone: 'success',
            text: isFa
              ? `سوپرگروه ثبت شد و ${localizedNumber(createdCount, ctx)} تاپیک خودکار ساخته شد.`
              : `Supergroup saved and ${createdCount} forum topic(s) auto-created.`,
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
        text: isFa ? 'شناسه سوپرگروه گزارش ذخیره شد.' : 'Report Group Chat ID saved.',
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
