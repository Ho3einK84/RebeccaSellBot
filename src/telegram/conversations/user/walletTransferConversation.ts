import crypto from 'node:crypto';
import { InlineKeyboard } from 'grammy';
import type { ConversationContext, MyConversation } from '../../types.js';
import {
  localizedNumber,
  localizedNumberForLocale,
  normalizeInputDigits,
  resolveContextLocale,
  t,
  tForLocale,
} from '../../locale.js';
import { escapeTelegramMarkdown } from '../../rendering.js';
import {
  buildUserEmptyState,
  buildUserPromptScreen,
  buildUserScreen,
  promptInConversation,
  registerDurablePushMessage,
  replyInConversation,
  waitForCallbackInput,
  waitForTextInput,
  withUiMessageRole,
} from '../../ui.js';
import {
  walletTransferEnabled,
  walletTransferMinAmount,
} from '../../../domain/services/FeatureSettings.js';

export async function transferBalanceConversation(
  conversation: MyConversation,
  ctx: ConversationContext
) {
  const senderTelegramId = ctx.from?.id;
  if (!senderTelegramId || !ctx.services) return;

  const isEnabled = await conversation.external((outsideCtx) =>
    walletTransferEnabled((outsideCtx?.services ?? ctx.services)!.translationService)
  );
  if (!isEnabled) {
    await replyInConversation(
      conversation,
      ctx,
      buildUserEmptyState(
        '⚠️',
        t(ctx, 'wallet_transfer_title'),
        t(ctx, 'wallet_transfer_disabled')
      ),
      { parse_mode: 'Markdown' }
    );
    return;
  }

  const { senderBalance, minAmount } = await conversation.external(async (outsideCtx) => {
    const services = (outsideCtx?.services ?? ctx.services)!;
    const ws = services.walletService;
    return {
      senderBalance: ws.getAvailableBalance
        ? await ws.getAvailableBalance(senderTelegramId)
        : await ws.getBalance(senderTelegramId),
      minAmount: walletTransferMinAmount(services.translationService),
    };
  });

  if (senderBalance < minAmount) {
    await replyInConversation(
      conversation,
      ctx,
      buildUserEmptyState(
        '💳',
        t(ctx, 'wallet_transfer_title'),
        t(ctx, 'wallet_transfer_insufficient_balance')
      ),
      { parse_mode: 'Markdown' }
    );
    return;
  }

  // Step 1: Prompt for recipient in loop (exact lookup only, capped attempts)
  let target;
  let recipientError: string | undefined;
  let lookupAttempts = 0;
  while (!target) {
    const targetBody = recipientError
      ? `⚠️ ${recipientError}\n\n${t(ctx, 'wallet_transfer_target_hint')}`
      : t(ctx, 'wallet_transfer_target_hint');
    await promptInConversation(
      conversation,
      ctx,
      buildUserPromptScreen(
        '💸',
        t(ctx, 'wallet_transfer_title'),
        targetBody,
        t(ctx, 'wallet_transfer_subtitle')
      ),
      { parse_mode: 'Markdown' }
    );

    const targetInput = await waitForTextInput(conversation);
    if (targetInput === undefined) return;
    lookupAttempts += 1;

    const found = await conversation.external((outsideCtx) => {
      const userSvc = (outsideCtx?.services ?? ctx.services)!.userService;
      if (typeof userSvc.findExactProfileByIdentifier === 'function') {
        return userSvc.findExactProfileByIdentifier(targetInput);
      }
      return userSvc.findProfile(targetInput);
    });
    if (!found || found.isBanned) {
      if (lookupAttempts >= 5) {
        await replyInConversation(conversation, ctx, t(ctx, 'transfer_lookup_limit_exceeded'));
        return;
      }
      recipientError = t(ctx, 'transfer_target_not_found');
      continue;
    }

    if (found.telegramId === senderTelegramId) {
      recipientError = t(ctx, 'wallet_transfer_self_error');
      continue;
    }

    target = found;
  }

  // Step 2: Prompt for amount in loop
  let parsedAmount: number | undefined;
  let amountError: string | undefined;
  while (parsedAmount === undefined) {
    const baseFooter = t(ctx, 'wallet_transfer_min_amount_hint', {
      min: localizedNumber(minAmount, ctx),
    });
    await promptInConversation(
      conversation,
      ctx,
      buildUserScreen({
        emoji: '💳',
        title: t(ctx, 'wallet_transfer_title'),
        subtitle: t(ctx, 'wallet_transfer_amount_prompt'),
        primary: {
          label: t(ctx, 'wallet_available_balance'),
          value: `${localizedNumber(senderBalance, ctx)} ${t(ctx, 'currency_toman')}`,
          emphasizeValue: true,
        },
        sections: [
          {
            fields: [
              {
                label: t(ctx, 'wallet_transfer_recipient_label'),
                value: target.username
                  ? `@${escapeTelegramMarkdown(target.username)}`
                  : `\`${target.telegramId}\``,
              },
            ],
          },
        ],
        footer: amountError ? `⚠️ ${amountError}\n\n${baseFooter}` : baseFooter,
      }),
      { parse_mode: 'Markdown' }
    );

    const amountInput = await waitForTextInput(conversation);
    if (amountInput === undefined) return;

    const normalized = normalizeInputDigits(amountInput).replace(/[,_\s]/g, '');
    const amountVal = /^\d+$/.test(normalized) ? Number(normalized) : Number.NaN;

    if (!Number.isSafeInteger(amountVal) || amountVal <= 0) {
      amountError = t(ctx, 'wallet_transfer_invalid_amount');
      continue;
    }

    if (amountVal < minAmount) {
      amountError = t(ctx, 'wallet_transfer_below_min', { min: localizedNumber(minAmount, ctx) });
      continue;
    }

    if (amountVal > senderBalance) {
      amountError = t(ctx, 'wallet_transfer_insufficient_balance');
      continue;
    }

    parsedAmount = amountVal;
  }

  // Step 3: Review & Confirm Screen
  const balanceAfter = senderBalance - parsedAmount;
  const confirmKeyboard = new InlineKeyboard()
    .text(t(ctx, 'wallet_transfer_confirm_button'), 'wallet_transfer_confirm')
    .row()
    .text(t(ctx, 'menu_cancel'), 'conversation:cancel');

  await promptInConversation(
    conversation,
    ctx,
    buildUserScreen({
      emoji: '💸',
      title: t(ctx, 'wallet_transfer_review_title'),
      subtitle: t(ctx, 'wallet_transfer_review_subtitle'),
      primary: {
        label: t(ctx, 'wallet_transfer_amount_label'),
        value: `${localizedNumber(parsedAmount, ctx)} ${t(ctx, 'currency_toman')}`,
        emphasizeValue: true,
      },
      sections: [
        {
          fields: [
            {
              label: t(ctx, 'wallet_transfer_recipient_label'),
              value: target.username
                ? `@${escapeTelegramMarkdown(target.username)}`
                : `\`${target.telegramId}\``,
            },
            {
              label: t(ctx, 'transfer_recipient_id_label'),
              value: `\`${target.telegramId}\``,
            },
            {
              label: t(ctx, 'wallet_transfer_balance_after_label'),
              value: `${localizedNumber(balanceAfter, ctx)} ${t(ctx, 'currency_toman')}`,
            },
          ],
        },
      ],
      footer: `⚠️ ${t(ctx, 'wallet_transfer_consequence')}`,
    }),
    { parse_mode: 'Markdown', reply_markup: confirmKeyboard }
  );

  const transferReferenceId = await conversation.external(
    () => `tg_xfer_${senderTelegramId}_${Date.now()}_${crypto.randomBytes(4).toString('hex')}`
  );
  const choice = await waitForCallbackInput(conversation, ['wallet_transfer_confirm']);
  if (choice === undefined) return;

  try {
    const policyCheck = await conversation.external((outsideCtx) => {
      const ts = (outsideCtx?.services ?? ctx.services)!.translationService;
      const enabledNow = walletTransferEnabled(ts);
      const minNow = walletTransferMinAmount(ts);
      return { enabledNow, minNow };
    });
    if (!policyCheck.enabledNow) {
      await replyInConversation(
        conversation,
        ctx,
        buildUserEmptyState(
          '⚠️',
          t(ctx, 'wallet_transfer_title'),
          t(ctx, 'wallet_transfer_disabled')
        ),
        { parse_mode: 'Markdown' }
      );
      return;
    }
    if (parsedAmount < policyCheck.minNow) {
      await replyInConversation(
        conversation,
        ctx,
        buildUserEmptyState(
          '⚠️',
          t(ctx, 'wallet_transfer_title'),
          t(ctx, 'wallet_transfer_below_min', {
            min: localizedNumber(policyCheck.minNow, ctx),
          })
        ),
        { parse_mode: 'Markdown' }
      );
      return;
    }

    const result = await conversation.external((outsideCtx) =>
      (outsideCtx?.services ?? ctx.services)!.walletService.transferBalance({
        fromTelegramId: senderTelegramId,
        toTelegramId: target.telegramId,
        amount: parsedAmount,
        referenceId: transferReferenceId,
      })
    );

    // Notify sender of success
    await replyInConversation(
      conversation,
      ctx,
      buildUserScreen({
        emoji: '✅',
        title: t(ctx, 'wallet_transfer_success_title'),
        subtitle: t(ctx, 'wallet_transfer_success_subtitle'),
        primary: {
          label: t(ctx, 'wallet_transfer_amount_label'),
          value: `${localizedNumber(result.amount, ctx)} ${t(ctx, 'currency_toman')}`,
          emphasizeValue: true,
        },
        sections: [
          {
            fields: [
              {
                label: t(ctx, 'wallet_transfer_recipient_label'),
                value: target.username
                  ? `@${escapeTelegramMarkdown(target.username)}`
                  : `\`${target.telegramId}\``,
              },
              {
                label: t(ctx, 'transfer_recipient_id_label'),
                value: `\`${target.telegramId}\``,
              },
            ],
          },
        ],
        footer: t(ctx, 'wallet_transfer_sender_new_balance', {
          balance: localizedNumber(result.fromBalanceAfter, ctx),
        }),
      }),
      { parse_mode: 'Markdown' }
    );

    // Notify recipient in their configured language
    try {
      const recipientLocale = await conversation.external(
        async (outsideCtx) =>
          (await (outsideCtx?.services ?? ctx.services)!.userService.getLocale(
            target.telegramId
          )) ?? resolveContextLocale(ctx)
      );
      await conversation.external(async (outsideCtx) => {
        const api = outsideCtx?.api ?? ctx.api;
        const sent = await withUiMessageRole('notification', () =>
          api.sendMessage(
            target.telegramId,
            buildUserScreen({
              emoji: '🎁',
              title: tForLocale(
                ctx.services!.translationService,
                recipientLocale,
                'wallet_transfer_recipient_notice_title'
              ),
              subtitle: tForLocale(
                ctx.services!.translationService,
                recipientLocale,
                'wallet_transfer_recipient_notice_subtitle'
              ),
              primary: {
                label: tForLocale(
                  ctx.services!.translationService,
                  recipientLocale,
                  'wallet_transfer_amount_label'
                ),
                value: `${localizedNumberForLocale(result.amount, recipientLocale)} ${tForLocale(ctx.services!.translationService, recipientLocale, 'currency_toman')}`,
                emphasizeValue: true,
              },
              sections: [
                {
                  fields: [
                    {
                      label: tForLocale(
                        ctx.services!.translationService,
                        recipientLocale,
                        'wallet_transfer_sender_label'
                      ),
                      value: `\`${senderTelegramId}\``,
                    },
                    {
                      label: tForLocale(
                        ctx.services!.translationService,
                        recipientLocale,
                        'wallet_available_balance'
                      ),
                      value: `${localizedNumberForLocale(result.toBalanceAfter, recipientLocale)} ${tForLocale(ctx.services!.translationService, recipientLocale, 'currency_toman')}`,
                    },
                  ],
                },
              ],
            }),
            {
              parse_mode: 'Markdown',
              reply_markup: new InlineKeyboard().text(
                tForLocale(ctx.services!.translationService, recipientLocale, 'menu_wallet'),
                'nav:wallet'
              ),
            }
          )
        );
        registerDurablePushMessage(target.telegramId, sent?.message_id);
      });
    } catch {
      // Transfer is authoritative even if Telegram notification fails (e.g. user blocked bot)
    }
  } catch (err) {
    const errorKey =
      err instanceof Error && err.message === 'TRANSFER_TARGET_BANNED'
        ? 'transfer_target_banned'
        : err instanceof Error && err.message === 'INSUFFICIENT_BALANCE'
          ? 'wallet_transfer_insufficient_balance'
          : 'wallet_transfer_failed';
    await replyInConversation(
      conversation,
      ctx,
      buildUserEmptyState('⚠️', t(ctx, 'wallet_transfer_title'), t(ctx, errorKey)),
      { parse_mode: 'Markdown' }
    );
  }
}
