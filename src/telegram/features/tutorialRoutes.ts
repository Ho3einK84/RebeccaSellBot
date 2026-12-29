import { InlineKeyboard, type Bot } from 'grammy';
import type { MenuContext } from '../types.js';
import {
  TUTORIAL_OS_LIST,
  TutorialService,
  type TutorialOs,
} from '../../domain/services/TutorialService.js';
import { formatWebAppLaunchUrl } from '../../infra/appBasePath.js';
import { localizedNumber, resolveContextLocale, t } from '../locale.js';
import { buildUserEmptyState, buildUserScreen, renderScreen } from '../ui.js';
import { escapeTelegramMarkdown } from '../rendering.js';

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
  if (activeOsList.length === 0) {
    await renderScreen(
      ctx,
      buildUserEmptyState('📘', t(ctx, 'tutorial_menu_title'), t(ctx, 'tutorial_empty')),
      {
        parse_mode: 'Markdown',
        reply_markup: new InlineKeyboard().text(t(ctx, 'menu_back_main'), 'nav:main'),
      }
    );
    return;
  }

  const kb = new InlineKeyboard();
  activeOsList.forEach((os, idx) => {
    kb.text(t(ctx, OS_LABEL_KEYS[os]), `tut:os:${os}`);
    if (idx % 2 === 1 || idx === activeOsList.length - 1) kb.row();
  });
  kb.text(t(ctx, 'menu_back_main'), 'nav:main');

  await renderScreen(
    ctx,
    buildUserScreen({
      emoji: '📘',
      title: t(ctx, 'tutorial_menu_title'),
      subtitle: t(ctx, 'tutorial_menu_subtitle'),
    }),
    { parse_mode: 'Markdown', reply_markup: kb }
  );
}

async function renderOsTutorials(ctx: MenuContext, os: TutorialOs): Promise<void> {
  const svc = resolveTutorialService(ctx);
  if (!svc || !svc.isEnabled()) {
    await renderTutorialsMenu(ctx);
    return;
  }
  const items = svc.listTutorials({ os, includeDisabled: false });
  const osLabel = t(ctx, OS_LABEL_KEYS[os]);

  if (items.length === 0) {
    const kb = new InlineKeyboard()
      .text(t(ctx, 'tutorial_back_menu'), 'tut:menu')
      .row()
      .text(t(ctx, 'menu_back_main'), 'nav:main');
    await renderScreen(ctx, buildUserEmptyState(OS_EMOJIS[os], osLabel, t(ctx, 'tutorial_empty')), {
      parse_mode: 'Markdown',
      reply_markup: kb,
    });
    return;
  }

  const kb = new InlineKeyboard();
  for (const app of items) {
    const badge = app.recommended ? ` ⭐` : '';
    kb.text(`${app.appName}${badge}`, `tut:app:${app.id}`).row();
  }
  kb.text(t(ctx, 'tutorial_back_menu'), 'tut:menu').text(t(ctx, 'menu_back_main'), 'nav:main');

  await renderScreen(
    ctx,
    buildUserScreen({
      emoji: OS_EMOJIS[os],
      title: osLabel,
      subtitle: t(ctx, 'tutorial_os_subtitle'),
    }),
    { parse_mode: 'Markdown', reply_markup: kb }
  );
}

async function renderAppTutorialDetail(ctx: MenuContext, appId: string): Promise<void> {
  const svc = resolveTutorialService(ctx);
  const app = svc?.getTutorialById(appId);
  if (
    !svc ||
    !svc.isEnabled() ||
    !app ||
    !app.enabled ||
    svc.getDisabledOs().includes(app.os)
  ) {
    await renderTutorialsMenu(ctx);
    return;
  }

  const locale = resolveContextLocale(ctx);
  const steps = locale === 'en' ? app.stepsEn : app.stepsFa;
  const formattedSteps = steps
    .map((step, idx) => `${localizedNumber(idx + 1, ctx)}. ${escapeTelegramMarkdown(step)}`)
    .join('\n');

  const kb = new InlineKeyboard();
  if (app.installUrl) {
    kb.url(t(ctx, 'tutorial_install_button'), app.installUrl).row();
  }
  if (app.smartConnectAppId && ctx.services?.webAppUrl) {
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

  await renderScreen(
    ctx,
    buildUserScreen({
      emoji: OS_EMOJIS[app.os],
      title: `${escapeTelegramMarkdown(app.appName)}${app.recommended ? ` · ${t(ctx, 'tutorial_recommended_badge')}` : ''}`,
      subtitle: t(ctx, OS_LABEL_KEYS[app.os]),
      sections: [
        {
          bullet: '',
          fields: [{ value: formattedSteps }],
        },
      ],
    }),
    { parse_mode: 'Markdown', reply_markup: kb }
  );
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
