import crypto from 'node:crypto';
import { InlineKeyboard } from 'grammy';
import type { ConversationContext, MyConversation } from '../../types.js';
import { logger } from '../../../infra/logger.js';
import { downloadTelegramFile } from '../../../infra/telegramFiles.js';
import { localizedNumber, resolveContextLocale, t } from '../../locale.js';
import {
  DuplicateReceiptError,
  PaymentOrderAlreadyCompletedError,
  PendingTopupReceiptError,
} from '../../../domain/services/WalletService.js';
import {
  detectIranianBankName,
  normalizeCardNumber,
  type BankCardConfig,
} from '../../../domain/services/PaymentService.js';
import {
  nowpaymentsCashbackPercent,
  nowpaymentsMaxAmountToman,
  nowpaymentsMinAmountToman,
  uniqueTopupAmountEnabled,
} from '../../../domain/services/FeatureSettings.js';
import { AutomatedPaymentError } from '../../../domain/services/AutomatedPaymentService.js';
import { NowPaymentsApiError } from '../../../infra/NowPaymentsClient.js';
import { safeGetEffectiveUserPolicy } from '../../../domain/services/UserGroupService.js';
import type { ScheduledDeletionReason } from '../../../domain/services/ScheduledMessageDeletionService.js';
import {
  buildForAppOrderInvoiceScreen,
  buildForAppOrderKeyboard,
  buildNowPaymentsOrderInvoiceScreen,
  buildNowPaymentsOrderKeyboard,
} from '../../features/paymentOrderRoutes.js';
import {
  deleteOrderTelegramMessages,
  sendAdminNewReceiptNotification,
} from '../../features/admin/adminNotifications.js';
import { formatReceiptShortId } from '../../features/admin/receiptRoutes.js';
import {
  acceptConversationOwner,
  buildUserEmptyState,
  buildUserScreen,
  conversationOwnerId,
  deleteConsumedInputMessage,
  forwardConversationNavigation,
  handleConversationCancel,
  promptInConversation,
  rememberUiMessage,
  replyInConversation,
  sendArtifactInConversation,
  waitForCallbackInput,
  type ReceiptMediaInput,
} from '../../ui.js';
import { trackFunnelEvent } from '../../../domain/services/FunnelTelemetry.js';
import { parsePositiveSafeInteger } from '../adminConversations/shared.js';
import { escapeTelegramMarkdown, sanitizeTelegramInlineCode } from '../../rendering.js';

export interface TopupReceiptMediaInput extends ReceiptMediaInput {
  fileUniqueId?: string;
  mediaGroupId?: string;
}

export async function computeReceiptFileSha256(
  botToken: string | undefined,
  fileId: string,
  downloader: typeof downloadTelegramFile = downloadTelegramFile
): Promise<string | null> {
  if (!botToken?.trim() || !fileId.trim()) return null;
  try {
    const downloaded = await downloader(botToken, fileId, { timeoutMs: 5_000 });
    if (!downloaded.ok || !downloaded.buffer || downloaded.buffer.byteLength === 0) {
      return null;
    }
    return crypto.createHash('sha256').update(downloaded.buffer).digest('hex');
  } catch (err) {
    logger.debug({ err, fileId }, 'Could not hash receipt media bytes; proceeding without SHA-256');
    return null;
  }
}

async function waitForTopupReceiptMedia(
  conversation: MyConversation
): Promise<TopupReceiptMediaInput | undefined> {
  const ownerId = await conversationOwnerId(conversation);
  for (;;) {
    const input = await conversation.wait();
    if (!(await acceptConversationOwner(input, ownerId))) continue;
    if (await handleConversationCancel(conversation, input, 'home')) return undefined;
    await forwardConversationNavigation(conversation, input);
    if (input.callbackQuery) {
      await input.answerCallbackQuery({ text: t(input, 'button_action_failed') }).catch(() => {});
      continue;
    }
    const photos = input.message && 'photo' in input.message ? input.message.photo : undefined;
    if (photos && photos.length > 0) {
      const mediaGroupId =
        input.message &&
        'media_group_id' in input.message &&
        typeof input.message.media_group_id === 'string'
          ? input.message.media_group_id
          : undefined;
      await deleteConsumedInputMessage(input);
      const largest = photos[photos.length - 1]!;
      return {
        fileId: largest.file_id,
        fileUniqueId: largest.file_unique_id,
        type: 'photo',
        ...(mediaGroupId ? { mediaGroupId } : {}),
      };
    }
    const document =
      input.message && 'document' in input.message ? input.message.document : undefined;
    if (document) {
      const mediaGroupId =
        input.message &&
        'media_group_id' in input.message &&
        typeof input.message.media_group_id === 'string'
          ? input.message.media_group_id
          : undefined;
      await deleteConsumedInputMessage(input);
      return {
        fileId: document.file_id,
        fileUniqueId: document.file_unique_id,
        type: 'document',
        mimeType: document.mime_type,
        ...(mediaGroupId ? { mediaGroupId } : {}),
      };
    }
    await deleteConsumedInputMessage(input);
    await promptInConversation(conversation, input, t(input, 'photo_input_required'));
  }
}

export function formatCardNumberGrouped(rawCard: string): string {
  const digits = normalizeCardNumber(rawCard).replace(/\D/g, '');
  if (digits.length === 16) {
    return digits;
  }
  return rawCard;
}

export function buildTopupPresets(min: number, max: number): number[] {
  const defaultPresets = [50_000, 100_000, 200_000, 500_000];
  const candidates = defaultPresets.filter((v) => v >= min && v <= max);
  if (candidates.length > 0) {
    return candidates;
  }
  const base = Math.max(10_000, min);
  const fallback = [base, base * 2, base * 5, base * 10].filter((v) => v >= min && v <= max);
  const unique = Array.from(new Set(fallback)).sort((a, b) => a - b);
  return unique.length > 0 ? unique : [min];
}

function buildPaymentInfoCard(
  ctx: ConversationContext,
  cardNumber: string,
  cardHolder: string,
  amountToman?: number,
  options: {
    title?: string;
    subtitle?: string;
    footer?: string;
    bankName?: string;
    isUniqueAmount?: boolean;
  } = {}
): string {
  const uniqueHint =
    options.isUniqueAmount && amountToman !== undefined
      ? t(ctx, 'topup_unique_amount_hint', {
          amount: localizedNumber(amountToman, ctx),
          currency: t(ctx, 'currency_toman'),
        })
      : undefined;
  const combinedFooter =
    uniqueHint && options.footer
      ? `${uniqueHint}\n${options.footer}`
      : (uniqueHint ?? options.footer);

  return buildUserScreen({
    emoji: '💳',
    title: options.title ?? t(ctx, 'topup_title'),
    subtitle: options.subtitle ?? t(ctx, 'topup_subtitle'),
    ...(amountToman !== undefined
      ? {
          primary: {
            label: t(ctx, 'topup_selected_amount_label'),
            value: `${localizedNumber(amountToman, ctx)} ${t(ctx, 'currency_toman')}`,
            emphasizeValue: true,
          },
        }
      : {}),
    sections: [
      {
        emoji: '🏦',
        title: t(ctx, 'topup_payment_section'),
        fields: [
          {
            label: t(ctx, 'topup_card_number_label'),
            value: `\`${sanitizeTelegramInlineCode(formatCardNumberGrouped(cardNumber))}\``,
          },
          {
            label: t(ctx, 'topup_card_holder_label'),
            value: escapeTelegramMarkdown(cardHolder),
          },
          ...(options.bankName
            ? [
                {
                  label: t(ctx, 'topup_card_bank_label'),
                  value: escapeTelegramMarkdown(options.bankName),
                },
              ]
            : []),
        ],
      },
    ],
    footer: combinedFooter,
  });
}

async function promptReceiptPreview(
  conversation: MyConversation,
  ctx: ConversationContext,
  media: ReceiptMediaInput,
  caption: string,
  keyboard: InlineKeyboard
): Promise<number | undefined> {
  const options = {
    caption,
    parse_mode: 'Markdown' as const,
    reply_markup: keyboard,
  };
  const message =
    media.type === 'document'
      ? await ctx.replyWithDocument(media.fileId, options)
      : await ctx.replyWithPhoto(media.fileId, options);

  await conversation.external((outsideCtx) => {
    const targetSession =
      outsideCtx?.session ?? (ctx as { session?: Parameters<typeof rememberUiMessage>[0] }).session;
    if (targetSession) {
      rememberUiMessage(targetSession, message.message_id, 'prompt');
    }
  });
  return message.message_id;
}

async function schedulePaymentMessageDeletion(
  conversation: MyConversation,
  ctx: ConversationContext,
  chatId: number | undefined,
  messageId: number | undefined,
  reason: ScheduledDeletionReason
): Promise<void> {
  if (!chatId || !messageId) return;
  await conversation.external(async (outsideCtx) => {
    const targetServices = outsideCtx?.services ?? ctx.services;
    const scheduler = targetServices?.scheduledMessageDeletionService;
    if (!scheduler || !targetServices?.translationService) return;
    await scheduler
      .scheduleIfEnabled(targetServices.translationService, {
        chatId,
        messageId,
        reason,
      })
      .catch(() => {});
  });
}

export async function topupConversation(conversation: MyConversation, ctx: ConversationContext) {
  const telegramId = ctx.from?.id;
  if (!telegramId || !ctx.services) return;

  await conversation.external(() => {
    trackFunnelEvent('topup_enter');
  });

  // Check if user already has a pending receipt
  const pendingReceipt = await conversation.external((outsideCtx) =>
    (outsideCtx?.services ?? ctx.services)!.walletService.getPendingReceiptForUser?.(telegramId)
  );
  if (pendingReceipt) {
    await replyInConversation(
      conversation,
      ctx,
      buildUserScreen({
        emoji: '⏳',
        title: t(ctx, 'topup_pending_title'),
        subtitle: t(ctx, 'topup_pending_subtitle'),
        primary: {
          label: t(ctx, 'topup_selected_amount_label'),
          value: `${localizedNumber(pendingReceipt.amount, ctx)} ${t(ctx, 'currency_toman')}`,
          emphasizeValue: true,
        },
      }),
      { parse_mode: 'Markdown' }
    );
    return;
  }

  const manualFallback = await conversation.external((outsideCtx) => {
    const fallback = outsideCtx?.session?.manualFallbackOrder;
    if (!fallback) return undefined;
    delete outsideCtx.session.manualFallbackOrder;
    const isFresh = Date.now() - fallback.createdAt <= 30 * 60 * 1000;
    return isFresh ? fallback : undefined;
  });

  const initialState = await conversation.external(async (outsideCtx) => {
    const targetServices = (outsideCtx?.services ?? ctx.services)!;
    const ts = targetServices.translationService;
    const ps = targetServices.paymentService;
    const aps = targetServices.automatedPaymentService;
    const locale = resolveContextLocale(outsideCtx?.services ? outsideCtx : ctx);
    const minimum = ts.getSettingNum('topup_min_amount', 10_000);
    const maximum = ts.getSettingNum('topup_max_amount', 10_000_000);
    const uniqueEnabled = uniqueTopupAmountEnabled(ts);

    const forappAutoEnabled = Boolean(aps?.isForAppEnabled?.());
    const nowpaymentsAutoEnabled = Boolean(aps?.isNowPaymentsEnabled?.());
    const npMin = nowpaymentsMinAmountToman(ts);
    const npMax = nowpaymentsMaxAmountToman(ts);
    const userPolicy = await safeGetEffectiveUserPolicy(
      targetServices.userGroupService,
      telegramId
    );
    const npCashback = userPolicy.allowCashback ? nowpaymentsCashbackPercent(ts) : 0;
    let npUsdRate = 0;
    if (nowpaymentsAutoEnabled && typeof aps?.resolveUsdToTomanRate === 'function') {
      const resolved = await aps.resolveUsdToTomanRate().catch(() => null);
      npUsdRate = resolved?.rateToman ?? 0;
    }

    const cardEligibility =
      typeof ps?.evaluateCardPaymentEligibility === 'function'
        ? await ps.evaluateCardPaymentEligibility(telegramId).catch(() => ({
            allowed: false as const,
            policy: null,
            reason: 'card_payment_blocked' as const,
            minAccountDays: 0,
            remainingDays: 0,
          }))
        : { allowed: true as const };

    if (!cardEligibility.allowed) {
      return {
        status: 'card_blocked' as const,
        cardBlockReason: cardEligibility.reason,
        cardBlockMinDays: cardEligibility.minAccountDays ?? 0,
        cardBlockRemainingDays: cardEligibility.remainingDays ?? 0,
        activeCardsCount: 0,
        cardId: undefined as string | undefined,
        cardNumber: '',
        cardHolder: '',
        bankName: undefined as string | undefined,
        minimum,
        maximum,
        uniqueEnabled,
        hasCardSelection: true,
        forappAutoEnabled,
        nowpaymentsAutoEnabled,
        npMin,
        npMax,
        npCashback,
        npUsdRate,
      };
    }

    const hasCardSelection =
      typeof ps?.selectCardForTopupWithDailyCaps === 'function' ||
      typeof ps?.selectCardForTopup === 'function';

    if (hasCardSelection) {
      const selectedCard: BankCardConfig | null =
        typeof ps.selectCardForTopupWithDailyCaps === 'function'
          ? await ps.selectCardForTopupWithDailyCaps({ telegramId })
          : ps.selectCardForTopup();

      const activeCards =
        typeof ps.getActiveBankCards === 'function' ? ps.getActiveBankCards() : [];
      if (!selectedCard) {
        return {
          status: activeCards.length > 0 ? ('all_capped' as const) : ('no_card' as const),
          cardBlockReason: undefined as 'blocked' | 'account_too_new' | undefined,
          cardBlockMinDays: 0,
          cardBlockRemainingDays: 0,
          activeCardsCount: activeCards.length,
          cardId: undefined as string | undefined,
          cardNumber: '',
          cardHolder: '',
          bankName: undefined as string | undefined,
          minimum,
          maximum,
          uniqueEnabled,
          hasCardSelection: true,
          forappAutoEnabled,
          nowpaymentsAutoEnabled,
          npMin,
          npMax,
          npCashback,
          npUsdRate,
        };
      }

      const resolvedBank =
        selectedCard.bankName || detectIranianBankName(selectedCard.cardNumber, locale);
      return {
        status: 'ok' as const,
        cardBlockReason: undefined as 'blocked' | 'account_too_new' | undefined,
        cardBlockMinDays: 0,
        cardBlockRemainingDays: 0,
        activeCardsCount: Math.max(1, activeCards.length),
        cardId: selectedCard.id,
        cardNumber: selectedCard.cardNumber,
        cardHolder: selectedCard.cardHolder || ts.getSetting('card_holder', '—'),
        bankName: resolvedBank,
        minimum,
        maximum,
        uniqueEnabled,
        hasCardSelection: true,
        forappAutoEnabled,
        nowpaymentsAutoEnabled,
        npMin,
        npMax,
        npCashback,
        npUsdRate,
      };
    }

    const fallbackNumber = ts.getSetting('card_number', '—');
    const resolvedBank = detectIranianBankName(fallbackNumber, locale);
    return {
      status: 'ok' as const,
      cardBlockReason: undefined as 'blocked' | 'account_too_new' | undefined,
      cardBlockMinDays: 0,
      cardBlockRemainingDays: 0,
      activeCardsCount: 1,
      cardId: undefined as string | undefined,
      cardNumber: fallbackNumber,
      cardHolder: ts.getSetting('card_holder', '—'),
      bankName: resolvedBank,
      minimum,
      maximum,
      uniqueEnabled,
      hasCardSelection: false,
      forappAutoEnabled,
      nowpaymentsAutoEnabled,
      npMin,
      npMax,
      npCashback,
      npUsdRate,
    };
  });

  const pendingTopupDeficit = await conversation.external((outsideCtx) => {
    const intent = outsideCtx?.session?.pendingTopupIntent;
    if (!intent) return undefined;
    const isFresh = Date.now() - intent.createdAt <= 30 * 60 * 1000;
    if (!isFresh) {
      delete outsideCtx.session.pendingTopupIntent;
      return undefined;
    }
    return Number.isSafeInteger(intent.deficitAmount) && intent.deficitAmount > 0
      ? intent.deficitAmount
      : undefined;
  });

  let selectedMethod: 'card' | 'nowpayments' = 'card';
  if (!manualFallback && initialState.nowpaymentsAutoEnabled) {
    if (initialState.status === 'ok') {
      const cardLabel = initialState.forappAutoEnabled
        ? t(ctx, 'payment_method_forapp_auto')
        : t(ctx, 'payment_method_card_to_card');
      const npLabel =
        initialState.npCashback > 0
          ? `${t(ctx, 'payment_method_nowpayments')} (+${localizedNumber(initialState.npCashback, ctx)}${resolveContextLocale(ctx) === 'fa' ? '٪' : '%'})`
          : t(ctx, 'payment_method_nowpayments');
      const methodKb = new InlineKeyboard()
        .text(cardLabel, 'topup:method:card')
        .row()
        .text(npLabel, 'topup:method:nowpayments')
        .row()
        .text(t(ctx, 'menu_cancel'), 'conversation:cancel');

      await promptInConversation(
        conversation,
        ctx,
        buildUserScreen({
          emoji: '💳',
          title: t(ctx, 'topup_choose_method_title'),
          subtitle: t(ctx, 'topup_choose_method_subtitle'),
          footer: t(ctx, 'topup_choose_method_footer'),
        }),
        { parse_mode: 'Markdown', reply_markup: methodKb }
      );

      const methodPick = await waitForCallbackInput(conversation, [
        'topup:method:card',
        'topup:method:nowpayments',
      ]);
      if (methodPick === undefined) return;
      selectedMethod = methodPick === 'topup:method:nowpayments' ? 'nowpayments' : 'card';
    } else {
      selectedMethod = 'nowpayments';
    }
  }

  // ── NOWPayments Crypto Invoice Path ────────────────────────────────────────
  if (!manualFallback && selectedMethod === 'nowpayments') {
    const npMin = initialState.npMin;
    const npMax = initialState.npMax;
    const npPresets = buildTopupPresets(npMin, npMax);
    const npKeyboard = new InlineKeyboard();
    if (
      pendingTopupDeficit !== undefined &&
      pendingTopupDeficit >= npMin &&
      pendingTopupDeficit <= npMax
    ) {
      npKeyboard
        .text(
          t(ctx, 'topup_exact_deficit_button', {
            amount: localizedNumber(pendingTopupDeficit, ctx),
          }),
          `amount:${pendingTopupDeficit}`
        )
        .row();
    }
    for (let i = 0; i < npPresets.length; i += 2) {
      npKeyboard.text(
        `${localizedNumber(npPresets[i]!, ctx)} ${t(ctx, 'currency_toman')}`,
        `amount:${npPresets[i]}`
      );
      if (npPresets[i + 1] !== undefined) {
        npKeyboard.text(
          `${localizedNumber(npPresets[i + 1]!, ctx)} ${t(ctx, 'currency_toman')}`,
          `amount:${npPresets[i + 1]}`
        );
      }
      npKeyboard.row();
    }
    npKeyboard.text(t(ctx, 'menu_cancel'), 'conversation:cancel');

    const baseNpFooter = [
      t(ctx, 'nowpayments_amount_prompt_hint', {
        min: localizedNumber(npMin, ctx),
        max: localizedNumber(npMax, ctx),
        rate: localizedNumber(initialState.npUsdRate, ctx),
      }),
      ...(initialState.npCashback > 0
        ? [
            t(ctx, 'nowpayments_cashback_promo_hint', {
              percent: localizedNumber(initialState.npCashback, ctx),
            }),
          ]
        : []),
    ].join('\n');

    await promptInConversation(
      conversation,
      ctx,
      buildUserScreen({
        emoji: '🪙',
        title: t(ctx, 'nowpayments_amount_prompt_title'),
        subtitle: t(ctx, 'nowpayments_amount_prompt_subtitle'),
        footer: baseNpFooter,
      }),
      { parse_mode: 'Markdown', reply_markup: npKeyboard }
    );

    const ownerId = await conversationOwnerId(conversation);
    for (;;) {
      const input = await conversation.wait();
      if (!(await acceptConversationOwner(input, ownerId))) continue;
      if (await handleConversationCancel(conversation, input)) return;
      await forwardConversationNavigation(conversation, input);

      let candidateAmount: number | undefined;
      if (input.callbackQuery) {
        const callbackData = input.callbackQuery.data ?? '';
        if (callbackData.startsWith('amount:')) {
          await input.answerCallbackQuery().catch(() => {});
          const val = Number(callbackData.slice('amount:'.length));
          if (Number.isSafeInteger(val) && val >= npMin && val <= npMax) {
            candidateAmount = val;
          }
        } else {
          await input
            .answerCallbackQuery({ text: t(input, 'button_action_failed') })
            .catch(() => {});
          continue;
        }
      } else {
        const textInput = input.message && 'text' in input.message ? input.message.text : undefined;
        await deleteConsumedInputMessage(input);
        if (textInput) {
          const parsed = parsePositiveSafeInteger(textInput);
          if (parsed !== undefined && parsed >= npMin && parsed <= npMax) {
            candidateAmount = parsed;
          }
        }
      }

      if (candidateAmount === undefined) {
        await promptInConversation(
          conversation,
          ctx,
          buildUserScreen({
            emoji: '🪙',
            title: t(ctx, 'nowpayments_amount_prompt_title'),
            subtitle: t(ctx, 'nowpayments_amount_prompt_subtitle'),
            footer: `⚠️ ${t(ctx, 'topup_amount_invalid_range', {
              min: localizedNumber(npMin, ctx),
              max: localizedNumber(npMax, ctx),
            })}`,
          }),
          { parse_mode: 'Markdown', reply_markup: npKeyboard }
        );
        continue;
      }

      const created = await conversation.external(async (outsideCtx) => {
        const aps = (outsideCtx?.services ?? ctx.services)?.automatedPaymentService;
        if (!aps) return { ok: false as const, code: 'UNAVAILABLE' };
        try {
          const order = await aps.createNowPaymentsOrder({
            telegramId,
            amountToman: candidateAmount,
          });
          return { ok: true as const, order };
        } catch (err) {
          let code = 'ORDER_CREATE_FAILED';
          if (err instanceof AutomatedPaymentError) {
            code = err.code;
          } else if (
            err instanceof NowPaymentsApiError &&
            err.status === 400 &&
            /amount|min/iu.test(err.responseMessage ?? '')
          ) {
            code = 'AMOUNT_TOO_SMALL_USD';
          }
          logger.warn(
            { err, telegramId, amount: candidateAmount },
            'NOWPayments invoice creation failed'
          );
          return { ok: false as const, code };
        }
      });

      if (!created.ok) {
        const errMsg =
          created.code === 'AMOUNT_TOO_SMALL_USD'
            ? t(ctx, 'nowpayments_amount_too_small_usd')
            : t(ctx, 'auto_pay_order_create_failed');
        await promptInConversation(
          conversation,
          ctx,
          buildUserScreen({
            emoji: '⚠️',
            title: t(ctx, 'nowpayments_amount_prompt_title'),
            footer: errMsg,
          }),
          { parse_mode: 'Markdown', reply_markup: npKeyboard }
        );
        continue;
      }

      const sentNpInvoice = await sendArtifactInConversation(
        conversation,
        ctx,
        buildNowPaymentsOrderInvoiceScreen(ctx, created.order, initialState.npCashback),
        {
          parse_mode: 'Markdown',
          reply_markup: buildNowPaymentsOrderKeyboard(
            ctx,
            created.order.id,
            created.order.paymentUrl
          ),
        }
      );
      if (sentNpInvoice?.message_id) {
        await conversation.external(async (outsideCtx) => {
          const targetServices = outsideCtx?.services ?? ctx.services;
          const aps = targetServices?.automatedPaymentService;
          await aps
            ?.attachTelegramMessageId?.(created.order.id, sentNpInvoice.message_id)
            .catch(() => {});
        });
        await schedulePaymentMessageDeletion(
          conversation,
          ctx,
          ctx.chat?.id ?? telegramId,
          sentNpInvoice.message_id,
          'nowpayments_invoice'
        );
      }
      return;
    }
  }

  // ── Card-to-Card Paths (Manual or ForApp Automated) ────────────────────────
  if (
    !manualFallback &&
    (initialState.status === 'card_blocked' ||
      initialState.status === 'no_card' ||
      initialState.status === 'all_capped')
  ) {
    const emptyTitle =
      initialState.status === 'card_blocked'
        ? t(ctx, 'topup_card_blocked_title')
        : t(
            ctx,
            initialState.status === 'all_capped'
              ? 'topup_cards_daily_cap_reached_title'
              : 'topup_no_card_title'
          );
    const emptyBody =
      initialState.status === 'card_blocked'
        ? initialState.cardBlockReason === 'account_too_new'
          ? t(ctx, 'topup_card_account_too_new_body', {
              days: localizedNumber(initialState.cardBlockMinDays, ctx),
              remaining: localizedNumber(initialState.cardBlockRemainingDays, ctx),
            })
          : t(ctx, 'topup_card_blocked_body')
        : t(
            ctx,
            initialState.status === 'all_capped'
              ? 'topup_cards_daily_cap_reached_body'
              : 'topup_no_card_body'
          );
    await replyInConversation(conversation, ctx, buildUserEmptyState('💳', emptyTitle, emptyBody), {
      parse_mode: 'Markdown',
      reply_markup: new InlineKeyboard().text(t(ctx, 'menu_back_main'), 'nav:main'),
    });
    return;
  }

  let selectedCardId = manualFallback ? manualFallback.cardId : initialState.cardId;
  let cardNumber = manualFallback ? manualFallback.cardNumber : initialState.cardNumber;
  let cardHolder = manualFallback ? manualFallback.cardHolder : initialState.cardHolder;
  let bankName = manualFallback ? manualFallback.bankName : initialState.bankName;
  const { minimum, maximum, uniqueEnabled, hasCardSelection, forappAutoEnabled } = initialState;

  let amountToman: number | undefined = manualFallback?.amount;
  let payableAmount: number | undefined = manualFallback?.amount;
  let isUniqueAmount = Boolean(manualFallback);

  if (!manualFallback) {
    const presets = buildTopupPresets(minimum, maximum);
    const presetKeyboard = new InlineKeyboard();
    if (
      pendingTopupDeficit !== undefined &&
      pendingTopupDeficit >= minimum &&
      pendingTopupDeficit <= maximum
    ) {
      presetKeyboard
        .text(
          t(ctx, 'topup_exact_deficit_button', {
            amount: localizedNumber(pendingTopupDeficit, ctx),
          }),
          `amount:${pendingTopupDeficit}`
        )
        .row();
    }
    for (let i = 0; i < presets.length; i += 2) {
      presetKeyboard.text(
        `${localizedNumber(presets[i]!, ctx)} ${t(ctx, 'currency_toman')}`,
        `amount:${presets[i]}`
      );
      if (presets[i + 1] !== undefined) {
        presetKeyboard.text(
          `${localizedNumber(presets[i + 1]!, ctx)} ${t(ctx, 'currency_toman')}`,
          `amount:${presets[i + 1]}`
        );
      }
      presetKeyboard.row();
    }
    presetKeyboard.text(t(ctx, 'menu_cancel'), 'conversation:cancel');

    const hasMultipleCards = (initialState.activeCardsCount ?? 1) > 1;
    const buildStepOneAmountPrompt = (footerText: string): string =>
      forappAutoEnabled
        ? buildUserScreen({
            emoji: '⚡',
            title: t(ctx, 'payment_method_forapp_auto'),
            subtitle: t(ctx, 'topup_subtitle'),
            footer: footerText,
          })
        : hasMultipleCards
          ? buildUserScreen({
              emoji: '💳',
              title: t(ctx, 'topup_title'),
              subtitle: t(ctx, 'topup_subtitle'),
              footer: footerText,
            })
          : buildPaymentInfoCard(ctx, cardNumber, cardHolder, undefined, {
              bankName,
              footer: footerText,
            });

    const step1Msg = await promptInConversation(
      conversation,
      ctx,
      buildStepOneAmountPrompt(
        forappAutoEnabled ? t(ctx, 'forapp_choose_amount_hint') : t(ctx, 'topup_choose_amount_hint')
      ),
      { parse_mode: 'Markdown', reply_markup: presetKeyboard }
    );
    if (!forappAutoEnabled) {
      await schedulePaymentMessageDeletion(
        conversation,
        ctx,
        ctx.chat?.id ?? telegramId,
        step1Msg?.message_id,
        'payment_card'
      );
    }

    const ownerId = await conversationOwnerId(conversation);
    while (amountToman === undefined) {
      const input = await conversation.wait();
      if (!(await acceptConversationOwner(input, ownerId))) continue;
      if (await handleConversationCancel(conversation, input)) return;
      await forwardConversationNavigation(conversation, input);

      let candidateAmount: number | undefined;
      if (input.callbackQuery) {
        const callbackData = input.callbackQuery.data ?? '';
        if (callbackData.startsWith('amount:')) {
          await input.answerCallbackQuery().catch(() => {});
          const val = Number(callbackData.slice('amount:'.length));
          if (Number.isSafeInteger(val) && val >= minimum && val <= maximum) {
            candidateAmount = val;
          }
        } else {
          await input
            .answerCallbackQuery({ text: t(input, 'button_action_failed') })
            .catch(() => {});
          continue;
        }
      } else {
        const textInput = input.message && 'text' in input.message ? input.message.text : undefined;
        if (textInput) {
          await deleteConsumedInputMessage(input);
          const parsed = parsePositiveSafeInteger(textInput);
          if (parsed !== undefined && parsed >= minimum && parsed <= maximum) {
            candidateAmount = parsed;
          }
        } else {
          await deleteConsumedInputMessage(input);
        }
      }

      if (candidateAmount !== undefined) {
        if (forappAutoEnabled) {
          const createdForApp = await conversation.external(async (outsideCtx) => {
            const targetServices = (outsideCtx?.services ?? ctx.services)!;
            const aps = targetServices.automatedPaymentService;
            const locale = resolveContextLocale(outsideCtx?.services ? outsideCtx : ctx);
            if (!aps) return { ok: false as const, code: 'UNAVAILABLE' };
            try {
              const previousPending = await aps
                .getActivePendingOrderForUser?.(telegramId)
                .catch(() => null);
              const order = await aps.createForAppOrder({
                telegramId,
                requestedAmount: candidateAmount,
                locale,
              });
              if (
                previousPending &&
                previousPending.provider === 'forapp_card' &&
                previousPending.id !== order.id
              ) {
                const botApi = targetServices.botApi ?? outsideCtx?.api;
                if (botApi) {
                  await deleteOrderTelegramMessages(
                    botApi,
                    telegramId,
                    previousPending.metadata,
                    [],
                    targetServices.scheduledMessageDeletionService
                  );
                }
              }
              return { ok: true as const, order };
            } catch (err) {
              const code = err instanceof AutomatedPaymentError ? err.code : 'ORDER_CREATE_FAILED';
              logger.warn(
                { err, telegramId, amount: candidateAmount },
                'ForApp order creation failed'
              );
              return { ok: false as const, code };
            }
          });

          if (!createdForApp.ok) {
            const retryFooter =
              createdForApp.code === 'ALL_CARDS_CAP_REACHED'
                ? t(ctx, 'topup_amount_exceeds_card_cap')
                : t(ctx, 'auto_pay_order_create_failed');
            await promptInConversation(conversation, ctx, buildStepOneAmountPrompt(retryFooter), {
              parse_mode: 'Markdown',
              reply_markup: presetKeyboard,
            });
            continue;
          }

          const sentForAppInvoice = await sendArtifactInConversation(
            conversation,
            ctx,
            buildForAppOrderInvoiceScreen(ctx, createdForApp.order),
            {
              parse_mode: 'Markdown',
              reply_markup: buildForAppOrderKeyboard(ctx, createdForApp.order.id),
            }
          );
          if (sentForAppInvoice?.message_id) {
            await conversation.external(async (outsideCtx) => {
              const aps = (outsideCtx?.services ?? ctx.services)?.automatedPaymentService;
              await aps
                ?.attachTelegramMessageId?.(createdForApp.order.id, sentForAppInvoice.message_id)
                .catch(() => {});
            });
            await schedulePaymentMessageDeletion(
              conversation,
              ctx,
              ctx.chat?.id ?? telegramId,
              sentForAppInvoice.message_id,
              'forapp_invoice'
            );
          }
          return;
        }

        const resolvedAllocation = await conversation.external(async (outsideCtx) => {
          const targetServices = (outsideCtx?.services ?? ctx.services)!;
          const ps = targetServices.paymentService;
          const ts = targetServices.translationService;
          const locale = resolveContextLocale(outsideCtx?.services ? outsideCtx : ctx);

          let nextCardId = selectedCardId;
          let nextCardNumber = cardNumber;
          let nextCardHolder = cardHolder;
          let nextBankName = bankName;

          let finalAmount = candidateAmount;
          let uniqueFlag = false;
          if (uniqueEnabled && typeof ps?.allocateUniquePayableAmount === 'function') {
            try {
              const alloc = await ps.allocateUniquePayableAmount(candidateAmount);
              if (alloc.payableAmount > 0) {
                finalAmount = alloc.payableAmount;
                uniqueFlag = alloc.offset !== 0;
              }
            } catch (err) {
              logger.warn(
                { err },
                'Unique payable amount allocation failed; using requested amount'
              );
            }
          }

          if (hasCardSelection && ps) {
            const usageMap =
              typeof ps.getTodayCardUsageMap === 'function'
                ? await ps.getTodayCardUsageMap()
                : undefined;
            const activeCards =
              typeof ps.getActiveBankCards === 'function' ? ps.getActiveBankCards() : [];
            const currentCard = nextCardId
              ? activeCards.find((card) => card.id === nextCardId)
              : undefined;
            const currentFits =
              currentCard && typeof ps.canCardAcceptAmount === 'function'
                ? ps.canCardAcceptAmount(currentCard, finalAmount, usageMap)
                : false;

            if (!currentFits) {
              const replacement =
                typeof ps.selectCardForTopupWithDailyCaps === 'function'
                  ? await ps.selectCardForTopupWithDailyCaps({
                      amountToman: finalAmount,
                      telegramId,
                    })
                  : typeof ps.selectCardForTopup === 'function'
                    ? ps.selectCardForTopup({
                        amountToman: finalAmount,
                        ...(usageMap ? { dailyUsageByCardId: usageMap } : {}),
                      })
                    : null;
              if (!replacement) {
                return { status: 'cap_exceeded' as const };
              }
              nextCardId = replacement.id;
              nextCardNumber = replacement.cardNumber;
              nextCardHolder = replacement.cardHolder || ts.getSetting('card_holder', '—');
              nextBankName =
                replacement.bankName || detectIranianBankName(replacement.cardNumber, locale);
            }
          }

          return {
            status: 'ok' as const,
            cardId: nextCardId,
            cardNumber: nextCardNumber,
            cardHolder: nextCardHolder,
            bankName: nextBankName,
            payableAmount: finalAmount,
            isUniqueAmount: uniqueFlag,
          };
        });

        if (resolvedAllocation.status === 'cap_exceeded') {
          const capRetryMsg = await promptInConversation(
            conversation,
            ctx,
            buildStepOneAmountPrompt(`⚠️ ${t(ctx, 'topup_amount_exceeds_card_cap')}`),
            { parse_mode: 'Markdown', reply_markup: presetKeyboard }
          );
          if (!forappAutoEnabled) {
            await schedulePaymentMessageDeletion(
              conversation,
              ctx,
              ctx.chat?.id ?? telegramId,
              capRetryMsg?.message_id,
              'payment_card'
            );
          }
          continue;
        }

        selectedCardId = resolvedAllocation.cardId;
        cardNumber = resolvedAllocation.cardNumber;
        cardHolder = resolvedAllocation.cardHolder;
        bankName = resolvedAllocation.bankName;
        amountToman = candidateAmount;
        payableAmount = resolvedAllocation.payableAmount;
        isUniqueAmount = resolvedAllocation.isUniqueAmount;
        break;
      }

      const rangeRetryMsg = await promptInConversation(
        conversation,
        ctx,
        buildStepOneAmountPrompt(
          `⚠️ ${t(ctx, 'topup_amount_invalid_range', {
            min: localizedNumber(minimum, ctx),
            max: localizedNumber(maximum, ctx),
          })}`
        ),
        { parse_mode: 'Markdown', reply_markup: presetKeyboard }
      );
      if (!forappAutoEnabled) {
        await schedulePaymentMessageDeletion(
          conversation,
          ctx,
          ctx.chat?.id ?? telegramId,
          rangeRetryMsg?.message_id,
          'payment_card'
        );
      }
    }
  }

  const finalAmountToman = payableAmount ?? amountToman!;

  let mediaInput: TopupReceiptMediaInput | undefined;
  while (!mediaInput) {
    const step2Msg = await promptInConversation(
      conversation,
      ctx,
      buildPaymentInfoCard(ctx, cardNumber, cardHolder, finalAmountToman, {
        bankName,
        isUniqueAmount,
        title: t(ctx, 'topup_receipt_title'),
        subtitle: t(ctx, 'topup_receipt_subtitle'),
        footer: t(ctx, 'topup_photo_prompt'),
      }),
      { parse_mode: 'Markdown' }
    );
    await schedulePaymentMessageDeletion(
      conversation,
      ctx,
      ctx.chat?.id ?? telegramId,
      step2Msg?.message_id,
      'payment_card'
    );
    mediaInput = await waitForTopupReceiptMedia(conversation);
    if (mediaInput === undefined) return;

    const previewFooter = mediaInput.mediaGroupId
      ? `${t(ctx, 'topup_album_first_photo_notice')}\n⚠️ ${t(ctx, 'topup_review_consequence')}`
      : `⚠️ ${t(ctx, 'topup_review_consequence')}`;
    const rawPreviewCaption = buildPaymentInfoCard(ctx, cardNumber, cardHolder, finalAmountToman, {
      bankName,
      isUniqueAmount,
      title: t(ctx, 'topup_review_title'),
      subtitle: t(ctx, 'topup_review_subtitle'),
      footer: previewFooter,
    });
    const previewCaption =
      [...rawPreviewCaption].length > 1_000
        ? `${[...rawPreviewCaption].slice(0, 997).join('')}...`
        : rawPreviewCaption;
    const previewMsgId = await promptReceiptPreview(
      conversation,
      ctx,
      mediaInput,
      previewCaption,
      new InlineKeyboard()
        .text(t(ctx, 'topup_confirm_button'), 'topup:confirm')
        .row()
        .text(t(ctx, 'topup_change_receipt_button'), 'topup:change_receipt')
        .row()
        .text(t(ctx, 'menu_cancel'), 'conversation:cancel')
    );
    await schedulePaymentMessageDeletion(
      conversation,
      ctx,
      ctx.chat?.id ?? telegramId,
      previewMsgId,
      'payment_card'
    );

    const allowedConfirmCallbacks = new Set(['topup:confirm', 'topup:change_receipt']);
    const ignoredMediaGroupId = mediaInput.mediaGroupId;
    const ownerIdForConfirm = await conversationOwnerId(conversation);
    let selection: string | undefined;
    for (;;) {
      const nextUpdate = await conversation.wait();
      if (!(await acceptConversationOwner(nextUpdate, ownerIdForConfirm))) continue;
      if (await handleConversationCancel(conversation, nextUpdate, 'home')) {
        selection = undefined;
        break;
      }
      await forwardConversationNavigation(conversation, nextUpdate);
      if (nextUpdate.callbackQuery) {
        const data = nextUpdate.callbackQuery.data ?? '';
        if (allowedConfirmCallbacks.has(data)) {
          await nextUpdate.answerCallbackQuery().catch(() => {});
          selection = data;
          break;
        }
        await nextUpdate
          .answerCallbackQuery({ text: t(nextUpdate, 'button_action_failed') })
          .catch(() => {});
        continue;
      }
      // Silently absorb trailing photos from the same multi-photo album without showing an error
      const msgMediaGroup =
        nextUpdate.message &&
        'media_group_id' in nextUpdate.message &&
        typeof nextUpdate.message.media_group_id === 'string'
          ? nextUpdate.message.media_group_id
          : undefined;
      if (ignoredMediaGroupId && msgMediaGroup === ignoredMediaGroupId) {
        await deleteConsumedInputMessage(nextUpdate);
        continue;
      }
      await deleteConsumedInputMessage(nextUpdate);
    }
    if (selection === undefined) return;
    if (selection === 'topup:change_receipt') {
      mediaInput = undefined;
      continue;
    }
  }

  const photoFileId = mediaInput.fileId;
  const mediaType = mediaInput.type;
  const fileUniqueId = mediaInput.fileUniqueId ?? null;
  const normalizedSubmittedCardNumber =
    cardNumber && cardNumber !== '—' ? normalizeCardNumber(cardNumber) || null : null;

  const fallbackPaymentOrderId = manualFallback?.orderId ?? null;

  try {
    const submission = await conversation.external(
      async (
        outsideCtx
      ): Promise<
        | { status: 'ok'; receiptId: string }
        | { status: 'duplicate_blocked' }
        | { status: 'pending' }
        | { status: 'already_completed'; creditedAmount?: number }
      > => {
        const targetCtx = outsideCtx?.services ? outsideCtx : ctx;
        const ws = targetCtx.services!.walletService;
        const ps = targetCtx.services!.paymentService;
        let id: string;
        let duplicateOfReceiptId: string | null = null;

        try {
          if (typeof ws.submitTopupReceiptDetailed === 'function') {
            const fileSha256 = await computeReceiptFileSha256(targetCtx.api?.token, photoFileId);
            const submitted = await ws.submitTopupReceiptDetailed({
              telegramId,
              amount: finalAmountToman,
              photoFileId,
              mediaType,
              fileUniqueId,
              fileSha256,
              cardId: selectedCardId ?? null,
              cardNumber: normalizedSubmittedCardNumber,
              ...(fallbackPaymentOrderId ? { paymentOrderId: fallbackPaymentOrderId } : {}),
            });
            id = submitted.receiptId;
            duplicateOfReceiptId = submitted.duplicateOfReceiptId;
          } else {
            id = await ws.submitTopupReceipt(telegramId, finalAmountToman, photoFileId, mediaType);
          }
        } catch (submitErr) {
          if (
            submitErr instanceof PaymentOrderAlreadyCompletedError ||
            (submitErr instanceof Error &&
              ((submitErr as { code?: string }).code === 'ORDER_ALREADY_COMPLETED' ||
                submitErr.name === 'PaymentOrderAlreadyCompletedError' ||
                submitErr.message === 'ORDER_ALREADY_COMPLETED'))
          ) {
            const creditedAmount =
              submitErr instanceof PaymentOrderAlreadyCompletedError
                ? submitErr.creditedAmount
                : (submitErr as { creditedAmount?: number }).creditedAmount;
            return {
              status: 'already_completed',
              ...(typeof creditedAmount === 'number' ? { creditedAmount } : {}),
            };
          }
          if (
            submitErr instanceof DuplicateReceiptError ||
            (submitErr instanceof Error &&
              ((submitErr as { code?: string }).code === 'DUPLICATE_RECEIPT' ||
                submitErr.name === 'DuplicateReceiptError' ||
                submitErr.message.startsWith('DUPLICATE_RECEIPT')))
          ) {
            return { status: 'duplicate_blocked' };
          }
          if (
            submitErr instanceof PendingTopupReceiptError ||
            (submitErr instanceof Error &&
              (submitErr.name === 'PendingTopupReceiptError' ||
                submitErr.message === 'PENDING_TOPUP_RECEIPT_EXISTS'))
          ) {
            return { status: 'pending' };
          }
          throw submitErr;
        }

        if (selectedCardId && typeof ps?.recordCardDailyUsage === 'function') {
          ps.recordCardDailyUsage(selectedCardId, finalAmountToman);
        }
        await targetCtx.services?.automatedPaymentService
          ?.cancelPendingForAppOrdersForUser?.(telegramId)
          .catch(() => {});

        const cardSummary =
          selectedCardId || normalizedSubmittedCardNumber
            ? (ps?.resolveCardDisplayLabel?.(
                { cardId: selectedCardId ?? null, cardNumber: normalizedSubmittedCardNumber },
                resolveContextLocale(targetCtx)
              ) ?? null)
            : null;

        trackFunnelEvent('receipt_submit');
        await notifyAdminsOfReceipt(
          targetCtx,
          id,
          telegramId,
          finalAmountToman,
          photoFileId,
          mediaType,
          duplicateOfReceiptId,
          cardSummary
        );
        return { status: 'ok', receiptId: id };
      }
    );

    if (submission.status === 'already_completed') {
      const credited = submission.creditedAmount ?? finalAmountToman;
      await replyInConversation(
        conversation,
        ctx,
        buildUserScreen({
          emoji: '✅',
          title: t(ctx, 'auto_pay_credited_title'),
          subtitle: t(ctx, 'topup_order_already_auto_credited'),
          primary: {
            label: t(ctx, 'receipt_result_amount_label'),
            value: `+${localizedNumber(credited, ctx)} ${t(ctx, 'currency_toman')}`,
            emphasizeValue: true,
          },
        }),
        {
          parse_mode: 'Markdown',
          preferEdit: false,
          reply_markup: new InlineKeyboard()
            .text(t(ctx, 'receipt_approved_shop_button'), 'nav:shop')
            .text(t(ctx, 'menu_wallet'), 'nav:wallet')
            .row()
            .text(t(ctx, 'menu_back_main'), 'nav:main')
            .text(t(ctx, 'menu_close'), 'ui:dismiss'),
        }
      );
      return;
    }

    if (submission.status === 'duplicate_blocked') {
      await replyInConversation(
        conversation,
        ctx,
        buildUserEmptyState('🚫', t(ctx, 'topup_receipt_title'), t(ctx, 'topup_duplicate_blocked')),
        { parse_mode: 'Markdown', preferEdit: false }
      );
      return;
    }

    if (submission.status === 'pending') {
      await replyInConversation(
        conversation,
        ctx,
        buildUserEmptyState('⏳', t(ctx, 'topup_pending_title'), t(ctx, 'topup_pending_subtitle')),
        { parse_mode: 'Markdown', preferEdit: false }
      );
      return;
    }

    const receiptId = submission.receiptId;

    await sendArtifactInConversation(
      conversation,
      ctx,
      buildUserScreen({
        emoji: '✅',
        title: t(ctx, 'topup_success_title'),
        subtitle: t(ctx, 'topup_success_subtitle'),
        primary: {
          label: t(ctx, 'topup_receipt_id_label'),
          value: `\`${receiptId}\``,
          inline: true,
        },
      }),
      { parse_mode: 'Markdown' }
    );
    await replyInConversation(conversation, ctx, t(ctx, 'navigation_continue_hint'), {
      reply_markup: new InlineKeyboard()
        .text(t(ctx, 'receipt_approved_shop_button'), 'nav:shop')
        .text(t(ctx, 'menu_wallet'), 'nav:wallet')
        .row()
        .text(t(ctx, 'menu_back_main'), 'nav:main'),
    });
  } catch (err) {
    logger.error({ err, telegramId }, 'Topup receipt submission failed');
    await replyInConversation(
      conversation,
      ctx,
      buildUserEmptyState('⚠️', t(ctx, 'topup_receipt_title'), t(ctx, 'topup_failed')),
      { parse_mode: 'Markdown', preferEdit: false }
    );
  }
}

async function notifyAdminsOfReceipt(
  ctx: ConversationContext,
  receiptId: string,
  telegramId: number,
  amount: number,
  photoFileId: string,
  mediaType: 'photo' | 'document' = 'photo',
  duplicateOfReceiptId: string | null = null,
  cardSummary: string | null = null
): Promise<void> {
  if (!ctx.services) return;
  await sendAdminNewReceiptNotification(ctx.api, ctx.services, {
    receiptId,
    telegramId,
    amount,
    photoFileId,
    mediaType,
    duplicateOfReceiptId,
    cardSummary,
    shortIdFormatter: formatReceiptShortId,
  });
}
