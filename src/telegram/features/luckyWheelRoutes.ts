/**
 * Lucky Wheel routes and Telegram animation flows.
 */

import { InlineKeyboard } from 'grammy';
import type { Bot } from 'grammy';
import type { BotServices, MenuContext } from '../types.js';
import { localizedNumber, t } from '../locale.js';
import {
  buildUserScreen,
  isChatScreenRevisionCurrent,
  renderScreen,
  safeAnswerCallbackQuery,
} from '../ui.js';
import { acquireUserActionCooldown } from '../middleware/actionCooldown.js';
import {
  createDetachedTaskSnapshot,
  deliverDetachedScreen,
  launchDetachedTelegramTask,
} from '../detachedTasks.js';
import { logger } from '../../infra/logger.js';

export function formatRemainingTime(seconds: number, ctx: MenuContext): string {
  if (seconds <= 0) return `${localizedNumber(0, ctx)} ${t(ctx, 'minutes_unit')}`;
  const totalMinutes = Math.ceil(seconds / 60);
  const hours = Math.floor(totalMinutes / 60);
  const minutes = totalMinutes % 60;

  if (hours > 0 && minutes > 0) {
    return t(ctx, 'wheel_time_hours_and_minutes', {
      hours: localizedNumber(hours, ctx),
      hours_unit: t(ctx, 'hours_unit'),
      minutes: localizedNumber(minutes, ctx),
      minutes_unit: t(ctx, 'minutes_unit'),
    });
  }
  if (hours > 0) {
    return `${localizedNumber(hours, ctx)} ${t(ctx, 'hours_unit')}`;
  }
  return `${localizedNumber(minutes, ctx)} ${t(ctx, 'minutes_unit')}`;
}

export async function renderLuckyWheelScreen(ctx: MenuContext): Promise<void> {
  const telegramId = ctx.from?.id;
  if (!telegramId || !ctx.services) return;

  const status = await ctx.services.luckyWheelService.getStatus(telegramId);
  const spinsLeft = Math.max(0, status.maxSpins - status.totalSpins);

  const prizeValue =
    status.minPrize === status.maxPrize
      ? `${localizedNumber(status.minPrize, ctx)} ${t(ctx, 'currency_toman')}`
      : t(ctx, 'wheel_prize_range', {
          min: localizedNumber(status.minPrize, ctx),
          max: localizedNumber(status.maxPrize, ctx),
          currency: t(ctx, 'currency_toman'),
        });

  const fields = [
    {
      emoji: '🎯',
      label: t(ctx, 'wheel_spins_left_label'),
      value: `${localizedNumber(spinsLeft, ctx)} / ${localizedNumber(status.maxSpins, ctx)}`,
    },
    {
      emoji: '🎁',
      label: t(ctx, 'wheel_prize_label'),
      value: prizeValue,
    },
  ];

  if (status.reason === 'cooldown_active' && status.secondsRemaining) {
    fields.push({
      emoji: '⏳',
      label: t(ctx, 'wheel_next_spin_label'),
      value: formatRemainingTime(status.secondsRemaining, ctx),
    });
  }

  let footer: string | undefined;
  if (!status.enabled) {
    footer = t(ctx, 'wheel_disabled');
  } else if (status.reason === 'max_spins_reached') {
    footer = t(ctx, 'wheel_max_spins_reached');
  } else if (status.reason === 'user_banned') {
    footer = `🚫 ${t(ctx, 'access_denied')}`;
  }

  const screenText = buildUserScreen({
    emoji: '🎡',
    title: t(ctx, 'wheel_title'),
    subtitle: t(ctx, 'wheel_subtitle'),
    sections: [
      {
        title: t(ctx, 'wheel_status_section'),
        fields,
      },
    ],
    footer,
  });

  const keyboard = new InlineKeyboard();
  if (status.canSpin) {
    keyboard.text(t(ctx, 'wheel_spin_button'), 'wheel:spin').row();
  }
  keyboard.text(t(ctx, 'menu_back_main'), 'nav:main');

  await renderScreen(ctx, screenText, {
    parse_mode: 'Markdown',
    reply_markup: keyboard,
  });
}

export function registerLuckyWheelRoutes(bot: Bot<MenuContext>, services: BotServices): void {
  bot.callbackQuery('wheel:open', async (ctx) => {
    await ctx.answerCallbackQuery();
    await renderLuckyWheelScreen(ctx);
  });

  bot.callbackQuery('wheel:spin', async (ctx) => {
    const telegramId = ctx.from?.id;
    if (!telegramId) return;

    if (!acquireUserActionCooldown(telegramId, 'wheel_spin', 3000)) {
      await ctx.answerCallbackQuery({ text: '⏳', show_alert: false });
      return;
    }

    // Step 1: Execute spin transactionally in domain service
    let result;
    try {
      result = await services.luckyWheelService.spin(telegramId);
    } catch (error: unknown) {
      logger.error({ error, telegramId }, 'Failed to spin lucky wheel');
      const errCode = error instanceof Error ? error.message : undefined;
      if (
        errCode === 'COOLDOWN_ACTIVE' ||
        errCode === 'MAX_SPINS_REACHED' ||
        errCode === 'LUCKY_WHEEL_DISABLED' ||
        errCode === 'USER_BANNED'
      ) {
        await safeAnswerCallbackQuery(ctx);
        await renderLuckyWheelScreen(ctx);
      } else {
        await safeAnswerCallbackQuery(ctx, {
          text: t(ctx, 'wheel_error'),
          show_alert: true,
        });
      }
      return;
    }
    await safeAnswerCallbackQuery(ctx);

    // Step 2: Build frames & final win screen upfront, then run the slot
    // animation detached so the per-chat update loop returns immediately.
    const snapshot = createDetachedTaskSnapshot(ctx);
    const { chatId, messageId, expectedRevision } = snapshot;
    const api = ctx.api;
    const wheelTitle = t(ctx, 'wheel_title');

    const slotFrames = [
      { reel: '[ 💎 | ✨ | 🌟 ]', delay: 500 },
      { reel: '[ 🌟 | 👑 | 💎 ]', delay: 500 },
      { reel: '[ ✨ | 🎁 | 🌟 ]', delay: 500 },
      { reel: '[ 💎 | 🎁 | 💎 ]', delay: 550 },
      { reel: '[ 🎁 | 🎁 | 🎁 ]', delay: 600 },
    ].map((frame) => ({
      delay: frame.delay,
      screen: buildUserScreen({
        emoji: '🎰',
        title: wheelTitle,
        footer: `🎰  *${frame.reel}*`,
      }),
    }));

    // Final Prize Screen
    const winScreen = buildUserScreen({
      emoji: '🎁',
      title: t(ctx, 'wheel_win_title'),
      subtitle: t(ctx, 'wheel_win_subtitle'),
      primary: {
        emoji: '🎁',
        label: t(ctx, 'wheel_prize_label'),
        value: `+${localizedNumber(result.amount, ctx)} ${t(ctx, 'currency_toman')}`,
        emphasizeValue: true,
      },
      sections: [
        {
          title: t(ctx, 'wallet_dashboard_title'),
          fields: [
            {
              label: t(ctx, 'wallet_available_balance'),
              value: `${localizedNumber(result.balanceAfter, ctx)} ${t(ctx, 'currency_toman')}`,
            },
            {
              label: t(ctx, 'wheel_spins_left_label'),
              value: `${localizedNumber(result.spinsRemaining, ctx)}`,
            },
          ],
        },
      ],
    });

    const keyboard = new InlineKeyboard().text(t(ctx, 'menu_back_main'), 'nav:main');

    if (!chatId || !messageId) {
      await renderScreen(ctx, winScreen, {
        parse_mode: 'Markdown',
        reply_markup: keyboard,
      }).catch(() => undefined);
      return;
    }

    launchDetachedTelegramTask(`wheel_anim:${telegramId}:${messageId}`, async () => {
      for (const frame of slotFrames) {
        if (!isChatScreenRevisionCurrent(chatId, expectedRevision)) {
          break;
        }
        try {
          await api.editMessageText(chatId, messageId, frame.screen, {
            parse_mode: 'Markdown',
          });
          await new Promise((r) => setTimeout(r, frame.delay));
        } catch {
          // If an intermediate frame edit fails (e.g. rate limit), proceed to next/final frame
        }
      }
      await deliverDetachedScreen(api, chatId, messageId, winScreen, keyboard, {
        expectedRevision,
      });
    });
  });
}
