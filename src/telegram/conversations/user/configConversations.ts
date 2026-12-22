import { InlineKeyboard } from 'grammy';
import type { ConversationContext, MyConversation } from '../../types.js';
import { localizedNumber, resolveContextLocale, t, tForLocale } from '../../locale.js';
import { escapeTelegramMarkdown, sanitizeTelegramInlineCode } from '../../rendering.js';
import {
  buildUserEmptyState,
  buildUserPromptScreen,
  buildUserScreen,
  promptInConversation,
  registerDurablePushMessage,
  replyInConversation,
  waitForCallbackInput,
  waitForTextInput,
  waitForTextOrCallbackInput,
  withUiMessageRole,
} from '../../ui.js';
import {
  MAX_CONFIG_USER_LABEL_LENGTH,
  sanitizeConfigUserLabel,
} from '../../../domain/services/ConfigService.js';
import { formatTelegramConfigRef } from '../../../domain/services/TelegramFormatting.js';
import { callbackData } from '../../callbackData.js';

export async function transferConfigConversation(
  conversation: MyConversation,
  ctx: ConversationContext
) {
  const actorTelegramId = ctx.from?.id;
  if (!actorTelegramId || !ctx.services) return;

  const sessionState = await conversation.external((outsideCtx) => {
    const state = {
      configId: outsideCtx.session.transferConfigId as string | undefined,
      ownerTelegramId: outsideCtx.session.transferConfigOwnerTelegramId as number | undefined,
    };
    outsideCtx.session.transferConfigId = undefined;
    outsideCtx.session.transferConfigOwnerTelegramId = undefined;
    return state;
  });
  if (!sessionState.configId) {
    await replyInConversation(
      conversation,
      ctx,
      buildUserEmptyState('⚠️', t(ctx, 'transfer_title'), t(ctx, 'transfer_config_missing')),
      { parse_mode: 'Markdown' }
    );
    return;
  }
  const ownerTelegramId = sessionState.ownerTelegramId ?? actorTelegramId;
  if (ownerTelegramId !== actorTelegramId && !ctx.services.isAdmin(actorTelegramId)) {
    await replyInConversation(
      conversation,
      ctx,
      buildUserEmptyState('⚠️', t(ctx, 'transfer_title'), t(ctx, 'admin_access_denied')),
      { parse_mode: 'Markdown' }
    );
    return;
  }

  let target;
  let targetError: string | undefined;
  let lookupAttempts = 0;
  while (!target) {
    const promptBody = targetError
      ? `⚠️ ${targetError}\n\n${t(ctx, 'transfer_target_hint')}`
      : t(ctx, 'transfer_target_hint');
    await promptInConversation(
      conversation,
      ctx,
      buildUserPromptScreen(
        '🔀',
        t(ctx, 'transfer_title'),
        promptBody,
        t(ctx, 'transfer_subtitle')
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
      targetError = t(ctx, 'transfer_target_not_found');
      continue;
    }
    if (found.telegramId === ownerTelegramId) {
      targetError = t(ctx, 'transfer_target_same_user');
      continue;
    }
    target = found;
  }

  const confirmKeyboard = new InlineKeyboard()
    .text(t(ctx, 'transfer_confirm_button'), 'transfer_confirm')
    .row()
    .text(t(ctx, 'menu_cancel'), 'conversation:cancel');
  await promptInConversation(
    conversation,
    ctx,
    buildUserScreen({
      emoji: '🔀',
      title: t(ctx, 'transfer_review_title'),
      subtitle: t(ctx, 'transfer_review_subtitle'),
      sections: [
        {
          fields: [
            {
              label: t(ctx, 'transfer_recipient_label'),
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
      footer: `⚠️ ${t(ctx, 'transfer_consequence')}`,
    }),
    { parse_mode: 'Markdown', reply_markup: confirmKeyboard }
  );
  const choice = await waitForCallbackInput(conversation, ['transfer_confirm']);
  if (choice === undefined) return;

  try {
    const result = await conversation.external((outsideCtx) =>
      outsideCtx.services!.configTransferService.transfer({
        configId: sessionState.configId!,
        fromTelegramId: ownerTelegramId,
        toTelegramId: target.telegramId,
        actorTelegramId,
        allowAdminOverride: ownerTelegramId !== actorTelegramId,
      })
    );
    await replyInConversation(
      conversation,
      ctx,
      buildUserScreen({
        emoji: '✅',
        title: t(ctx, 'transfer_success_title'),
        subtitle: t(ctx, 'transfer_success_subtitle'),
        primary: {
          label: t(ctx, 'transfer_service_label'),
          value: `\`${sanitizeTelegramInlineCode(result.configUsername)}\``,
          inline: true,
        },
        sections: [
          {
            fields: [
              {
                label: t(ctx, 'transfer_recipient_label'),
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
      }),
      { parse_mode: 'Markdown' }
    );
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
                'transfer_recipient_notice_title'
              ),
              subtitle: tForLocale(
                ctx.services!.translationService,
                recipientLocale,
                'transfer_recipient_notice_subtitle'
              ),
              primary: {
                label: tForLocale(
                  ctx.services!.translationService,
                  recipientLocale,
                  'transfer_service_label'
                ),
                value: `\`${sanitizeTelegramInlineCode(result.configUsername)}\``,
                inline: true,
              },
              sections: [
                {
                  fields: [
                    {
                      label: tForLocale(
                        ctx.services!.translationService,
                        recipientLocale,
                        'transfer_sender_label'
                      ),
                      value: `\`${result.fromTelegramId}\``,
                    },
                  ],
                },
              ],
            }),
            {
              parse_mode: 'Markdown',
              reply_markup: new InlineKeyboard().text(
                tForLocale(
                  ctx.services!.translationService,
                  recipientLocale,
                  'menu_my_subscriptions'
                ),
                'subs:page:1'
              ),
            }
          )
        );
        registerDurablePushMessage(target.telegramId, sent?.message_id);
      });
    } catch {
      // Transfer ownership is authoritative even if Telegram delivery is blocked.
    }
  } catch (err) {
    await replyInConversation(
      conversation,
      ctx,
      buildUserEmptyState(
        '⚠️',
        t(ctx, 'transfer_title'),
        t(
          ctx,
          err instanceof Error && err.message === 'TRANSFER_TARGET_BANNED'
            ? 'transfer_target_banned'
            : 'transfer_failed'
        )
      ),
      { parse_mode: 'Markdown' }
    );
  }
}

/** Add, edit, or remove a private personal label (`user_label`) on an owned service. */
export async function editConfigLabelConversation(
  conversation: MyConversation,
  ctx: ConversationContext
): Promise<void> {
  const actorTelegramId = ctx.from?.id;
  if (!actorTelegramId || !ctx.services) return;

  const initial = await conversation.external(async (outsideCtx) => {
    const targetCtx = outsideCtx ?? ctx;
    const services = targetCtx.services!;
    const configId = targetCtx.session.labelConfigId;
    targetCtx.session.labelConfigId = undefined;
    if (!configId) return { config: null as null, isAdmin: false };
    const isAdmin = typeof services.isAdmin === 'function' && services.isAdmin(actorTelegramId);
    const config = isAdmin
      ? await services.configService.getConfigById(configId)
      : await services.configService.getOwnedConfigById(actorTelegramId, configId);
    return { config: config ?? null, isAdmin };
  });

  if (!initial.config) {
    await replyInConversation(
      conversation,
      ctx,
      buildUserEmptyState(
        '⚠️',
        t(ctx, 'subscription_label_prompt_title'),
        t(ctx, 'config_not_owned')
      ),
      { parse_mode: 'Markdown' }
    );
    return;
  }

  const config = initial.config;
  const promptKeyboard = new InlineKeyboard();
  if (config.userLabel) {
    promptKeyboard.text(t(ctx, 'subscription_label_clear_button'), 'label:clear').row();
  }
  promptKeyboard.text(t(ctx, 'menu_back'), 'conversation:cancel');

  const buildLabelPromptScreen = (errorText?: string) =>
    buildUserScreen({
      emoji: '🏷️',
      title: t(ctx, 'subscription_label_prompt_title'),
      subtitle: t(ctx, 'subscription_label_prompt_subtitle'),
      primary: {
        label: t(ctx, 'checkout_service_label'),
        value: formatTelegramConfigRef(config.configUsername, config.userLabel),
        inline: true,
      },
      sections: [
        {
          bullet: '',
          fields: [
            {
              label: t(ctx, 'subscription_label_current_field'),
              value: config.userLabel
                ? escapeTelegramMarkdown(config.userLabel)
                : t(ctx, 'subscription_label_none'),
            },
          ],
        },
      ],
      footer: errorText
        ? `⚠️ ${errorText}\n\n${t(ctx, 'subscription_label_prompt_hint')}`
        : t(ctx, 'subscription_label_prompt_hint'),
    });

  await promptInConversation(conversation, ctx, buildLabelPromptScreen(), {
    parse_mode: 'Markdown',
    reply_markup: promptKeyboard,
  });

  for (;;) {
    const input = await waitForTextOrCallbackInput(conversation, ['label:clear'], 'main');
    if (!input) return;

    if (input.type === 'callback' && input.data === 'label:clear') {
      const cleared = await conversation.external(async (outsideCtx) => {
        const services = (outsideCtx ?? ctx).services!;
        const liveIsAdmin =
          typeof services.isAdmin === 'function' && services.isAdmin(actorTelegramId);
        if (config.telegramId !== actorTelegramId && !liveIsAdmin) {
          return null;
        }
        return services.configService.setUserLabel(config.telegramId, config.id, null, {
          allowAdminOverride: liveIsAdmin,
        });
      });
      if (!cleared) {
        await replyInConversation(
          conversation,
          ctx,
          buildUserEmptyState(
            '⚠️',
            t(ctx, 'subscription_label_prompt_title'),
            t(ctx, 'config_not_owned')
          ),
          { parse_mode: 'Markdown' }
        );
        return;
      }
      const listBackCallback =
        initial.isAdmin && config.telegramId !== actorTelegramId
          ? `admin:user:subscriptions:${config.telegramId}:1`
          : 'subs:page:1';
      await replyInConversation(
        conversation,
        ctx,
        buildUserScreen({
          emoji: '🗑',
          title: t(ctx, 'subscription_label_prompt_title'),
          subtitle: t(ctx, 'subscription_label_cleared'),
          primary: {
            label: t(ctx, 'checkout_service_label'),
            value: formatTelegramConfigRef(cleared.configUsername, null),
            inline: true,
          },
        }),
        {
          parse_mode: 'Markdown',
          reply_markup: new InlineKeyboard()
            .text(t(ctx, 'subscription_view_detail'), callbackData('config', 'view', config.id))
            .row()
            .text(t(ctx, 'menu_back'), listBackCallback),
        }
      );
      return;
    }

    if (input.type !== 'text') continue;

    const sanitized = sanitizeConfigUserLabel(input.text);
    if (!sanitized.valid) {
      const errorMsg =
        sanitized.reason === 'too_long'
          ? t(ctx, 'subscription_label_too_long', {
              max: localizedNumber(MAX_CONFIG_USER_LABEL_LENGTH, ctx),
            })
          : t(ctx, 'subscription_label_invalid');
      await promptInConversation(conversation, ctx, buildLabelPromptScreen(errorMsg), {
        parse_mode: 'Markdown',
        reply_markup: promptKeyboard,
      });
      continue;
    }

    const saved = await conversation.external(async (outsideCtx) => {
      const services = (outsideCtx ?? ctx).services!;
      const liveIsAdmin =
        typeof services.isAdmin === 'function' && services.isAdmin(actorTelegramId);
      if (config.telegramId !== actorTelegramId && !liveIsAdmin) {
        return null;
      }
      return services.configService.setUserLabel(config.telegramId, config.id, sanitized.value, {
        allowAdminOverride: liveIsAdmin,
      });
    });

    if (!saved) {
      await replyInConversation(
        conversation,
        ctx,
        buildUserEmptyState(
          '⚠️',
          t(ctx, 'subscription_label_prompt_title'),
          t(ctx, 'config_not_owned')
        ),
        { parse_mode: 'Markdown' }
      );
      return;
    }

    const listBackCallback =
      initial.isAdmin && config.telegramId !== actorTelegramId
        ? `admin:user:subscriptions:${config.telegramId}:1`
        : 'subs:page:1';
    await replyInConversation(
      conversation,
      ctx,
      buildUserScreen({
        emoji: saved.userLabel ? '✅' : '🗑',
        title: t(ctx, 'subscription_label_prompt_title'),
        subtitle: saved.userLabel
          ? t(ctx, 'subscription_label_saved', {
              label: escapeTelegramMarkdown(saved.userLabel),
            })
          : t(ctx, 'subscription_label_cleared'),
        primary: {
          label: t(ctx, 'checkout_service_label'),
          value: formatTelegramConfigRef(saved.configUsername, saved.userLabel),
          inline: true,
        },
      }),
      {
        parse_mode: 'Markdown',
        reply_markup: new InlineKeyboard()
          .text(t(ctx, 'subscription_view_detail'), callbackData('config', 'view', config.id))
          .row()
          .text(t(ctx, 'menu_back'), listBackCallback),
      }
    );
    return;
  }
}
