import { InlineKeyboard, type Bot } from 'grammy';
import type { MenuContext } from '../types.js';
import {
  TUTORIAL_OS_LIST,
  TutorialService,
  type TutorialOs,
} from '../../domain/services/TutorialService.js';
import { formatWebAppLaunchUrl } from '../../infra/appBasePath.js';
import {
  bidiLtr,
  joinRtlSegments,
  localizedNumber,
  resolveContextLocale,
  stripLeadingEmoji,
  t,
} from '../locale.js';
import { escapeTelegramHtml } from '../richHtml.js';
import { buildRichHtmlScreen, renderScreen } from '../ui.js';

const OS_LABEL_KEYS: Record<TutorialOs, string> = {
  android: 'tutorial_os_android',
  ios: 'tutorial_os_ios',
  windows: 'tutorial_os_windows',
  macos: 'tutorial_os_macos',
};

const OS_EMOJIS: Record<TutorialOs, string> = {
  android: '🤖',
  ios: '🍎',
  windows: '🪟',
  macos: '💻',
};

function resolveTutorialService(ctx: MenuContext): TutorialService | null {
  if (ctx.services?.tutorialService) return ctx.services.tutorialService;
  if (ctx.services?.translationService) {
    return new TutorialService(ctx.services.translationService);
  }
  return null;
}

export function hasActiveDeviceTutorials(ctx: MenuContext): boolean {
  const svc = resolveTutorialService(ctx);
  return Boolean(svc?.hasActiveTutorials());
}

export async function renderTutorialsMenu(ctx: MenuContext): Promise<void> {
  const svc = resolveTutorialService(ctx);
  const activeOsList = svc ? svc.listActiveOs() : [];
  const isFa = resolveContextLocale(ctx) === 'fa';
  const menuTitle = stripLeadingEmoji(t(ctx, 'tutorial_menu_title'));

  if (activeOsList.length === 0) {
    const html = buildRichHtmlScreen({
      emoji: '📘',
      title: menuTitle,
      direction: isFa ? 'rtl' : 'ltr',
      sections: [
        {
          boxed: true,
          bodyHtml: escapeTelegramHtml(t(ctx, 'tutorial_empty')),
        },
      ],
    });
    await renderScreen(ctx, html, {
      parse_mode: 'HTML',
      reply_markup: new InlineKeyboard().text(t(ctx, 'menu_back_main'), 'nav:main'),
    });
    return;
  }

  const platformLines = activeOsList.map((os) => {
    const appsCount = svc ? svc.listTutorials({ os, includeDisabled: false }).length : 0;
    const cleanName = stripLeadingEmoji(t(ctx, OS_LABEL_KEYS[os]));
    const countText = isFa
      ? `${localizedNumber(appsCount, ctx)} اپلیکیشن`
      : `${localizedNumber(appsCount, ctx)} ${appsCount === 1 ? 'app' : 'apps'}`;
    if (isFa) {
      return joinRtlSegments([
        `${OS_EMOJIS[os]} <b>${escapeTelegramHtml(cleanName)}</b>`,
        escapeTelegramHtml(countText),
      ]);
    }
    return `${OS_EMOJIS[os]} <b>${escapeTelegramHtml(cleanName)}</b> · ${escapeTelegramHtml(countText)}`;
  });

  const html = buildRichHtmlScreen({
    emoji: '📘',
    title: menuTitle,
    subtitle: t(ctx, 'tutorial_menu_subtitle'),
    direction: isFa ? 'rtl' : 'ltr',
    sections: [
      {
        emoji: '📱',
        title: isFa ? 'سیستم‌عامل‌های پشتیبانی‌شده' : 'Supported Platforms',
        bodyHtml: platformLines.join('\n'),
      },
    ],
  });

  const kb = new InlineKeyboard();
  activeOsList.forEach((os, idx) => {
    kb.text(t(ctx, OS_LABEL_KEYS[os]), `tut:os:${os}`);
    if (idx % 2 === 1 || idx === activeOsList.length - 1) kb.row();
  });
  kb.text(t(ctx, 'menu_back_main'), 'nav:main');

  await renderScreen(ctx, html, { parse_mode: 'HTML', reply_markup: kb });
}

async function renderOsTutorials(ctx: MenuContext, os: TutorialOs): Promise<void> {
  const svc = resolveTutorialService(ctx);
  if (!svc || !svc.isEnabled()) {
    await renderTutorialsMenu(ctx);
    return;
  }
  const items = svc.listTutorials({ os, includeDisabled: false });
  const isFa = resolveContextLocale(ctx) === 'fa';
  const menuTitle = stripLeadingEmoji(t(ctx, 'tutorial_menu_title'));
  const cleanOsTitle = stripLeadingEmoji(t(ctx, OS_LABEL_KEYS[os]));
  const breadcrumb = `${menuTitle} › ${cleanOsTitle}`;

  if (items.length === 0) {
    const html = buildRichHtmlScreen({
      emoji: OS_EMOJIS[os],
      title: cleanOsTitle,
      breadcrumb,
      direction: isFa ? 'rtl' : 'ltr',
      sections: [
        {
          boxed: true,
          bodyHtml: escapeTelegramHtml(t(ctx, 'tutorial_empty')),
        },
      ],
    });
    const kb = new InlineKeyboard()
      .text(t(ctx, 'tutorial_back_menu'), 'tut:menu')
      .row()
      .text(t(ctx, 'menu_back_main'), 'nav:main');
    await renderScreen(ctx, html, {
      parse_mode: 'HTML',
      reply_markup: kb,
    });
    return;
  }

  const appLines = items.map((app) => {
    const safeName = escapeTelegramHtml(app.appName);
    const nameHtml = isFa ? bidiLtr(`<b>${safeName}</b>`) : `<b>${safeName}</b>`;
    if (!app.recommended) return `• ${nameHtml}`;
    const badge = `⭐ ${escapeTelegramHtml(t(ctx, 'tutorial_recommended_badge'))}`;
    return isFa ? `• ${joinRtlSegments([nameHtml, badge])}` : `• ${nameHtml} · ${badge}`;
  });

  const html = buildRichHtmlScreen({
    emoji: OS_EMOJIS[os],
    title: cleanOsTitle,
    breadcrumb,
    subtitle: t(ctx, 'tutorial_os_subtitle'),
    direction: isFa ? 'rtl' : 'ltr',
    sections: [
      {
        emoji: '📲',
        title: isFa
          ? `اپلیکیشن‌های آماده اتصال (${localizedNumber(items.length, ctx)})`
          : `Available Apps (${localizedNumber(items.length, ctx)})`,
        bodyHtml: appLines.join('\n'),
      },
    ],
  });

  const kb = new InlineKeyboard();
  for (const app of items) {
    const badge = app.recommended ? ' ⭐' : '';
    kb.text(`${app.appName}${badge}`, `tut:app:${app.id}`).row();
  }
  kb.text(t(ctx, 'tutorial_back_menu'), 'tut:menu').text(t(ctx, 'menu_back_main'), 'nav:main');

  await renderScreen(ctx, html, { parse_mode: 'HTML', reply_markup: kb });
}

async function renderAppTutorialDetail(ctx: MenuContext, appId: string): Promise<void> {
  const svc = resolveTutorialService(ctx);
  const app = svc?.getTutorialById(appId);
  if (!svc || !svc.isEnabled() || !app || !app.enabled || svc.getDisabledOs().includes(app.os)) {
    await renderTutorialsMenu(ctx);
    return;
  }

  const locale = resolveContextLocale(ctx);
  const isFa = locale === 'fa';
  const menuTitle = stripLeadingEmoji(t(ctx, 'tutorial_menu_title'));
  const cleanOsTitle = stripLeadingEmoji(t(ctx, OS_LABEL_KEYS[app.os]));
  const steps = locale === 'en' ? app.stepsEn : app.stepsFa;
  const formattedStepsHtml = steps
    .map(
      (step, idx) =>
        `<b>${escapeTelegramHtml(localizedNumber(idx + 1, ctx))}.</b> ${escapeTelegramHtml(step)}`
    )
    .join('\n\n');

  const hasSmartConnect = Boolean(app.smartConnectAppId && ctx.services?.webAppUrl);

  const kb = new InlineKeyboard();
  if (app.installUrl) {
    kb.url(t(ctx, 'tutorial_install_button'), app.installUrl).row();
  }
  if (hasSmartConnect && ctx.services?.webAppUrl) {
    const baseLaunchUrl = formatWebAppLaunchUrl(ctx.services.webAppUrl);
    const servicesUrl = baseLaunchUrl.includes('?')
      ? `${baseLaunchUrl}&tab=services`
      : `${baseLaunchUrl}?tab=services`;
    kb.webApp(t(ctx, 'tutorial_smart_connect_button'), servicesUrl).row();
  }
  kb.text(t(ctx, 'tutorial_back_os'), `tut:os:${app.os}`)
    .text(t(ctx, 'tutorial_back_menu'), 'tut:menu')
    .row()
    .text(t(ctx, 'menu_back_main'), 'nav:main');

  const html = buildRichHtmlScreen({
    emoji: OS_EMOJIS[app.os],
    title: app.appName,
    breadcrumb: `${menuTitle} › ${cleanOsTitle}`,
    subtitle: app.recommended ? `⭐ ${t(ctx, 'tutorial_recommended_badge')}` : undefined,
    direction: isFa ? 'rtl' : 'ltr',
    sections: [
      {
        emoji: '📋',
        title: isFa ? 'مراحل نصب و اتصال' : 'Setup Steps',
        bodyHtml: formattedStepsHtml,
      },
    ],
    footer: hasSmartConnect
      ? isFa
        ? '💡 برای افزودن خودکار اشتراک بدون کپی لینک، از «اتصال هوشمند در مینی‌اپ» زیر استفاده کنید.'
        : '💡 Tap Smart Connect below to import your subscription automatically without copying links.'
      : undefined,
  });

  await renderScreen(ctx, html, { parse_mode: 'HTML', reply_markup: kb });
}

export function registerTutorialRoutes(bot: Bot<MenuContext>): void {
  bot.callbackQuery('tut:menu', async (ctx) => {
    await ctx.answerCallbackQuery().catch(() => {});
    await renderTutorialsMenu(ctx);
  });

  bot.callbackQuery(/^tut:os:(android|ios|windows|macos)$/u, async (ctx) => {
    const os = ctx.match[1] as TutorialOs;
    if (!TUTORIAL_OS_LIST.includes(os)) {
      await ctx.answerCallbackQuery({ text: t(ctx, 'button_action_failed') }).catch(() => {});
      return;
    }
    await ctx.answerCallbackQuery().catch(() => {});
    await renderOsTutorials(ctx, os);
  });

  bot.callbackQuery(/^tut:app:([a-zA-Z0-9_-]{2,40})$/u, async (ctx) => {
    await ctx.answerCallbackQuery().catch(() => {});
    await renderAppTutorialDetail(ctx, ctx.match[1]!);
  });
}
