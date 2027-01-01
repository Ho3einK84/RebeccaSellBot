import { InlineKeyboard } from 'grammy';
import {
  TUTORIAL_OS_LIST,
  TutorialService,
  type TutorialOs,
} from '../../../domain/services/TutorialService.js';
import { localizedNumber, resolveContextLocale, t } from '../../locale.js';
import { escapeTelegramMarkdown } from '../../rendering.js';
import {
  buildAdminScreen,
  buildBreadcrumb,
  buildStatusBadge,
  renderScreen,
  type AdminScreenNotice,
} from '../../ui.js';
import type { MenuContext } from '../../types.js';
import { appendAdminFooterNav, markAdminContext } from '../adminNav.js';
import { registerAdminRoute } from '../adminRouter.js';

function resolveTutorialService(ctx: MenuContext): TutorialService | null {
  if (!ctx.services) return null;
  if (ctx.services.tutorialService) return ctx.services.tutorialService;
  return new TutorialService(ctx.services.translationService);
}

function osDisplayLabel(os: TutorialOs, isFa: boolean): string {
  switch (os) {
    case 'android':
      return isFa ? 'اندروید (Android)' : 'Android';
    case 'ios':
      return isFa ? 'آیفون (iOS)' : 'iOS';
    case 'windows':
      return isFa ? 'ویندوز (Windows)' : 'Windows';
    case 'macos':
      return isFa ? 'مک (macOS)' : 'macOS';
  }
}

function osButtonLabel(os: TutorialOs, isFa: boolean): string {
  switch (os) {
    case 'android':
      return isFa ? 'اندروید' : 'Android';
    case 'ios':
      return isFa ? 'آیفون' : 'iOS';
    case 'windows':
      return isFa ? 'ویندوز' : 'Windows';
    case 'macos':
      return isFa ? 'مک' : 'macOS';
  }
}

export async function renderTutorialAdminScreen(
  ctx: MenuContext,
  notice?: AdminScreenNotice
): Promise<void> {
  const svc = resolveTutorialService(ctx);
  if (!svc) return;
  markAdminContext(ctx);
  const isFa = resolveContextLocale(ctx) === 'fa';
  const enabled = svc.isEnabled();
  const disabledOs = new Set(svc.getDisabledOs());
  const all = svc.listTutorials({ includeDisabled: true });

  const osFields = TUTORIAL_OS_LIST.map((os) => {
    const items = all.filter((item) => item.os === os);
    const activeItems = items.filter((item) => item.enabled).length;
    const isOsOn = !disabledOs.has(os);
    return {
      label: osDisplayLabel(os, isFa),
      value: `${buildStatusBadge(ctx, isOsOn ? 'active' : 'inactive')} — ${localizedNumber(activeItems, ctx)}/${localizedNumber(items.length, ctx)}`,
    };
  });

  const text = buildAdminScreen({
    emoji: '📖',
    title: isFa ? 'مدیریت آموزش اتصال دستگاه‌ها' : 'Device Connection Tutorials',
    breadcrumb: buildBreadcrumb(
      t(ctx, 'admin_home_title'),
      t(ctx, 'admin_menu_settings'),
      isFa ? 'آموزش اتصال' : 'Tutorials'
    ),
    notice,
    primary: {
      emoji: enabled ? '🟢' : '⚪',
      label: isFa ? 'نمایش آموزش اتصال به کاربران' : 'Show Tutorials to Users',
      value: buildStatusBadge(ctx, enabled ? 'active' : 'inactive'),
      inline: true,
    },
    sections: [
      {
        title: isFa ? 'سیستم‌عامل‌ها و اپلیکیشن‌ها' : 'Platforms & Apps',
        fields: osFields,
      },
    ],
    footer: isFa
      ? 'تغییرات بلافاصله در ربات تلگرام و مینی‌اپ همگام می‌شوند. برای ویرایش کامل مراحل و لینک‌ها، وب‌اپ نیز در دسترس است.'
      : 'Changes sync immediately across Telegram Bot and Mini App. Full step/URL editing is also available in WebApp.',
  });

  const kb = new InlineKeyboard()
    .text(
      isFa
        ? `${enabled ? '🟢 فعال' : '⚪ غیرفعال'} (کلید سراسری)`
        : `${enabled ? '🟢 Enabled' : '⚪ Disabled'} (Master Toggle)`,
      'adm:tut:tg'
    )
    .row();

  for (const os of TUTORIAL_OS_LIST) {
    const isOsOn = !disabledOs.has(os);
    kb.text(`${osButtonLabel(os, isFa)}: ${isOsOn ? '🟢' : '⚪'}`, `adm:tut:os:${os}`)
      .text(isFa ? 'اپلیکیشن‌ها' : 'Apps', `adm:tut:ls:${os}`)
      .row();
  }

  kb.text(isFa ? '🔄 بازنشانی به پیش‌فرض‌ها' : '🔄 Reset to Defaults', 'adm:tut:rst').row();

  appendAdminFooterNav(kb, ctx, {
    backCallback: 'adm:cfg',
    backLabel: t(ctx, 'admin_cfg_back_settings'),
    showHome: true,
  });

  await renderScreen(ctx, text, { parse_mode: 'Markdown', reply_markup: kb });
}

export async function renderTutorialOsAppsScreen(
  ctx: MenuContext,
  os: TutorialOs,
  notice?: AdminScreenNotice
): Promise<void> {
  const svc = resolveTutorialService(ctx);
  if (!svc) return;
  markAdminContext(ctx);
  const isFa = resolveContextLocale(ctx) === 'fa';
  const items = svc.listTutorials({ os, includeDisabled: true });

  const text = buildAdminScreen({
    emoji: '📋',
    title: `${isFa ? 'اپلیکیشن‌های' : 'Apps for'} ${osDisplayLabel(os, isFa)}`,
    breadcrumb: buildBreadcrumb(
      t(ctx, 'admin_menu_settings'),
      isFa ? 'آموزش اتصال' : 'Tutorials',
      osDisplayLabel(os, isFa)
    ),
    notice,
    sections: [
      {
        fields:
          items.length > 0
            ? items.map((item) => ({
                label: `${item.enabled ? '🟢' : '⚪'} ${escapeTelegramMarkdown(item.appName)}${
                  item.recommended ? (isFa ? ' — پیشنهادی' : ' — Recommended') : ''
                }`,
                value: item.installUrl
                  ? isFa
                    ? 'لینک دانلود فعال'
                    : 'Download URL set'
                  : isFa
                    ? 'بدون لینک دانلود'
                    : 'No download URL',
              }))
            : [
                {
                  label: isFa ? 'وضعیت' : 'Status',
                  value: isFa ? 'هیچ راهنمایی ثبت نشده است.' : 'No tutorials configured.',
                },
              ],
      },
    ],
    footer: isFa
      ? 'برای روشن یا خاموش کردن هر اپلیکیشن روی دکمهٔ آن بزنید.'
      : 'Tap any app below to toggle its visibility for users.',
  });

  const kb = new InlineKeyboard();
  items.forEach((item, idx) => {
    kb.text(`${item.enabled ? '🟢' : '⚪'} ${item.appName}`, `adm:tut:at:${os}:${idx}`);
    if (idx % 2 === 1 || idx === items.length - 1) kb.row();
  });

  appendAdminFooterNav(kb, ctx, {
    backCallback: 'adm:tut:m',
    backLabel: isFa ? 'بازگشت به آموزش‌ها' : 'Back to Tutorials',
    showHome: true,
  });

  await renderScreen(ctx, text, { parse_mode: 'Markdown', reply_markup: kb });
}

export function registerTutorialAdminRoutes(): void {
  registerAdminRoute('adm:tut:m', async (ctx, _match, notice) => {
    await renderTutorialAdminScreen(ctx, notice);
  });

  registerAdminRoute('adm:tut:tg', async (ctx) => {
    const svc = resolveTutorialService(ctx);
    if (!svc || !ctx.services) return;
    const isFa = resolveContextLocale(ctx) === 'fa';
    const next = !svc.isEnabled();
    await svc.updateSettings({ enabled: next });
    await ctx.services.userService
      .recordAdminAction({
        actorTelegramId: ctx.from!.id,
        action: 'admin_update_tutorials',
        entityType: 'device_tutorials',
        entityId: 'toggle',
        metadata: { enabled: next, source: 'telegram' },
      })
      .catch(() => {});
    await renderTutorialAdminScreen(ctx, {
      tone: 'success',
      text: next
        ? isFa
          ? 'بخش آموزش اتصال برای کاربران فعال شد.'
          : 'Device tutorials enabled for users.'
        : isFa
          ? 'بخش آموزش اتصال در ربات و مینی‌اپ مخفی شد.'
          : 'Device tutorials hidden across bot and Mini App.',
    });
  });

  registerAdminRoute(/^adm:tut:os:(android|ios|windows|macos)$/u, async (ctx, match) => {
    const svc = resolveTutorialService(ctx);
    const os = match?.[1] as TutorialOs | undefined;
    if (!svc || !os || !ctx.services) return;
    const isFa = resolveContextLocale(ctx) === 'fa';
    const disabled = new Set(svc.getDisabledOs());
    const willEnable = disabled.has(os);
    if (willEnable) {
      disabled.delete(os);
    } else {
      disabled.add(os);
    }
    await svc.updateSettings({ disabledOs: Array.from(disabled) });
    await ctx.services.userService
      .recordAdminAction({
        actorTelegramId: ctx.from!.id,
        action: 'admin_update_tutorials',
        entityType: 'device_tutorials',
        entityId: os,
        metadata: { os, enabled: willEnable, source: 'telegram' },
      })
      .catch(() => {});
    await renderTutorialAdminScreen(ctx, {
      tone: 'success',
      text: willEnable
        ? isFa
          ? `راهنمای ${osDisplayLabel(os, true)} فعال شد.`
          : `${osDisplayLabel(os, false)} tutorials enabled.`
        : isFa
          ? `راهنمای ${osDisplayLabel(os, true)} غیرفعال شد.`
          : `${osDisplayLabel(os, false)} tutorials disabled.`,
    });
  });

  registerAdminRoute(/^adm:tut:ls:(android|ios|windows|macos)$/u, async (ctx, match, notice) => {
    const os = match?.[1] as TutorialOs | undefined;
    if (!os) return;
    await renderTutorialOsAppsScreen(ctx, os, notice);
  });

  registerAdminRoute(/^adm:tut:at:(android|ios|windows|macos):(\d+)$/u, async (ctx, match) => {
    const svc = resolveTutorialService(ctx);
    const os = match?.[1] as TutorialOs | undefined;
    const idx = Number(match?.[2] ?? -1);
    if (!svc || !os || !ctx.services) return;
    const isFa = resolveContextLocale(ctx) === 'fa';
    const all = svc.listTutorials({ includeDisabled: true });
    const osItems = all.filter((item) => item.os === os);
    const target = osItems[idx];
    if (!target) {
      await renderTutorialOsAppsScreen(ctx, os);
      return;
    }
    const updated = all.map((item) =>
      item.id === target.id ? { ...item, enabled: !item.enabled } : item
    );
    await svc.saveTutorials(updated);
    await ctx.services.userService
      .recordAdminAction({
        actorTelegramId: ctx.from!.id,
        action: 'admin_update_tutorials',
        entityType: 'device_tutorials',
        entityId: target.id,
        metadata: { enabled: !target.enabled, source: 'telegram' },
      })
      .catch(() => {});
    await renderTutorialOsAppsScreen(ctx, os, {
      tone: 'success',
      text: !target.enabled
        ? isFa
          ? `«${target.appName}» فعال شد.`
          : `${target.appName} enabled.`
        : isFa
          ? `«${target.appName}» غیرفعال شد.`
          : `${target.appName} disabled.`,
    });
  });

  registerAdminRoute('adm:tut:rst', async (ctx) => {
    const isFa = resolveContextLocale(ctx) === 'fa';
    const text = buildAdminScreen({
      emoji: '🔄',
      title: isFa ? 'بازنشانی آموزش‌ها به پیش‌فرض' : 'Reset Tutorials to Defaults',
      sections: [
        {
          fields: [
            {
              label: isFa ? 'توضیح' : 'Confirm',
              value: isFa
                ? 'همهٔ راهنماها به لیست استاندارد و تأییدشده (Happ، Hiddify، v2rayNG، Karing، Streisand، V2Box، v2rayN) بازنشانی و فعال شوند؟'
                : 'Reset all tutorials to the verified default catalog (Happ, Hiddify, v2rayNG, Karing, Streisand, V2Box, v2rayN)?',
            },
          ],
        },
      ],
    });
    const kb = new InlineKeyboard()
      .text(isFa ? '✅ بله، بازنشانی شود' : '✅ Yes, Reset', 'adm:tut:rst:ok')
      .text(t(ctx, 'menu_cancel'), 'adm:tut:m');
    await renderScreen(ctx, text, { parse_mode: 'Markdown', reply_markup: kb });
  });

  registerAdminRoute('adm:tut:rst:ok', async (ctx) => {
    const svc = resolveTutorialService(ctx);
    if (!svc || !ctx.services) return;
    const isFa = resolveContextLocale(ctx) === 'fa';
    await svc.updateSettings({ enabled: true, disabledOs: [] });
    await svc.resetToDefaults();
    await ctx.services.userService
      .recordAdminAction({
        actorTelegramId: ctx.from!.id,
        action: 'admin_reset_tutorials',
        entityType: 'device_tutorials',
        entityId: 'defaults',
        metadata: { source: 'telegram' },
      })
      .catch(() => {});
    await renderTutorialAdminScreen(ctx, {
      tone: 'success',
      text: isFa
        ? 'آموزش‌های اتصال با موفقیت به پیش‌فرض استاندارد بازنشانی شدند.'
        : 'Device tutorials reset to verified defaults.',
    });
  });
}
