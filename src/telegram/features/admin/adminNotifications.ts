import { InlineKeyboard, type Api } from 'grammy';
import {
  extractOrderTelegramMessageIds,
  parseForAppDepositNote,
  type ForAppDepositCandidate,
  type ForAppUnmatchedCorrelationReason,
} from '../../../domain/services/AutomatedPaymentService.js';
import type { ScheduledMessageDeletionService } from '../../../domain/services/ScheduledMessageDeletionService.js';
import type { UserService } from '../../../domain/services/UserService.js';
import type {
  SupportedLocale,
  TranslationService,
} from '../../../domain/services/TranslationService.js';
import type { ReportGroupService } from '../../../domain/services/ReportGroupService.js';
import { logger } from '../../../infra/logger.js';
import { callbackData } from '../../callbackData.js';
import { buildAdminScreen, buildUserScreen } from '../../designSystem.js';
import { escapeTelegramMarkdown, sanitizeTelegramInlineCode } from '../../rendering.js';
import { registerDurablePushMessage, withUiMessageRole } from '../../ui.js';
import {
  localizedDateTimeForLocale,
  localizedNumberForLocale,
  resolveServiceLocale,
  tForLocale,
  tmForLocale,
} from '../../locale.js';
import {
  formatTelegramConfigRef,
  resolveBilingualLabel,
} from '../../../domain/services/TelegramFormatting.js';

export interface AdminNotificationServices {
  userService: UserService;
  translationService: TranslationService;
  adminIds?: number[];
  reportGroupService?: Pick<ReportGroupService, 'isConfigured' | 'notifyReceipt'>;
}

const VALID_REJECT_REASONS = new Set([
  'unclear',
  'not_received',
  'duplicate',
  'amount_mismatch',
  'other',
]);

function defaultShortId(receiptId: string): string {
  const match = receiptId.match(/_([a-zA-Z0-9]{4,8})$/u);
  if (match) return match[1]!;
  return receiptId.length > 8 ? receiptId.slice(-6) : receiptId;
}

export function formatDuplicateReceiptBanner(
  translationService: TranslationService,
  locale: SupportedLocale,
  duplicateOfReceiptId: string | null | undefined,
  shortIdFormatter: (receiptId: string) => string = defaultShortId
): string | null {
  if (!duplicateOfReceiptId) return null;
  return tForLocale(translationService, locale, 'admin_receipt_duplicate_warning', {
    short_id: shortIdFormatter(duplicateOfReceiptId),
  });
}

export async function sendAdminNewReceiptNotification(
  api: Api,
  services: AdminNotificationServices,
  params: {
    receiptId: string;
    telegramId: number;
    amount: number;
    photoFileId: string;
    mediaType?: 'photo' | 'document';
    duplicateOfReceiptId?: string | null;
    cardSummary?: string | null;
    shortIdFormatter?: (receiptId: string) => string;
  }
): Promise<void> {
  const ts = services.translationService;
  const notifyEnabled =
    typeof ts.getSettingBool === 'function'
      ? ts.getSettingBool('receipt_notify_enabled', true)
      : true;
  const reportGroupConfigured = Boolean(services.reportGroupService?.isConfigured?.());
  if (!notifyEnabled && !reportGroupConfigured) {
    logger.info(
      { receiptId: params.receiptId },
      'Admin receipt notification skipped (disabled in settings)'
    );
    return;
  }

  const notifyAdminsSetting =
    typeof ts.getSetting === 'function' ? ts.getSetting('receipt_notify_admins', '').trim() : '';
  const liveAdminIds = services.adminIds ?? [];
  const liveAdminSet = new Set(liveAdminIds);
  let targetAdminIds = notifyEnabled ? liveAdminIds : [];
  if (notifyEnabled && notifyAdminsSetting && notifyAdminsSetting !== 'all') {
    const configuredIds = notifyAdminsSetting
      .split(',')
      .map((id) => Number(id.trim()))
      .filter((id) => Number.isSafeInteger(id) && id > 0 && liveAdminSet.has(id));
    if (configuredIds.length > 0) {
      targetAdminIds = configuredIds;
    }
  }

  const notifyMode =
    typeof ts.getSetting === 'function'
      ? (ts.getSetting('receipt_notify_mode', 'full') as 'full' | 'simple')
      : 'full';
  const createdAt = new Date();
  const formatShortId = params.shortIdFormatter ?? defaultShortId;
  const shortId = formatShortId(params.receiptId);
  const mediaType = params.mediaType ?? 'photo';

  for (const adminId of targetAdminIds) {
    try {
      const adminLocale =
        (await services.userService.getLocale(adminId)) ?? resolveServiceLocale(ts);
      const duplicateBanner = formatDuplicateReceiptBanner(
        ts,
        adminLocale,
        params.duplicateOfReceiptId,
        formatShortId
      );

      if (notifyMode === 'simple') {
        const briefTitle = tForLocale(ts, adminLocale, 'admin_receipt_notify_simple_brief');
        const simpleText = tForLocale(ts, adminLocale, 'admin_receipt_notify_simple_message', {
          amount: localizedNumberForLocale(params.amount, adminLocale),
          currency: tForLocale(ts, adminLocale, 'currency_toman'),
          telegram_id: String(params.telegramId),
          short_id: shortId,
        });
        const screen = buildAdminScreen({
          emoji: '🔔',
          title: briefTitle || tForLocale(ts, adminLocale, 'admin_receipt_review_title'),
          notice: duplicateBanner ? { tone: 'warning', text: duplicateBanner } : undefined,
          footer: simpleText || undefined,
        });
        const simpleKb = new InlineKeyboard()
          .text(tForLocale(ts, adminLocale, 'admin_receipt_open_queue_button'), 'adm:rcpt:q:1')
          .text(
            tForLocale(ts, adminLocale, 'admin_receipt_view_user_button'),
            `adm:usr:v:${params.telegramId}`
          )
          .row()
          .text(tForLocale(ts, adminLocale, 'menu_close'), 'ui:dismiss');
        const sentSimple = await withUiMessageRole('notification', () =>
          api.sendMessage(adminId, screen, {
            parse_mode: 'Markdown',
            reply_markup: simpleKb,
          })
        );
        registerDurablePushMessage(adminId, sentSimple?.message_id);
        continue;
      }

      const subtitleBase = tForLocale(ts, adminLocale, 'admin_receipt_review_subtitle');
      let caption = buildAdminScreen({
        emoji: '🧾',
        title: tForLocale(ts, adminLocale, 'admin_receipt_review_title'),
        subtitle: subtitleBase,
        notice: duplicateBanner ? { tone: 'warning', text: duplicateBanner } : undefined,
        primary: {
          emoji: '💰',
          label: tForLocale(ts, adminLocale, 'admin_receipt_amount_label'),
          value: `${localizedNumberForLocale(params.amount, adminLocale)} ${tForLocale(ts, adminLocale, 'currency_toman')}`,
          inline: true,
          emphasizeValue: true,
        },
        sections: [
          {
            title: tForLocale(ts, adminLocale, 'admin_receipt_user_section'),
            fields: [
              {
                label: tForLocale(ts, adminLocale, 'admin_receipt_user_label'),
                value: `\`${params.telegramId}\``,
              },
              {
                label: tForLocale(ts, adminLocale, 'admin_receipt_id_label'),
                value: `\`${sanitizeTelegramInlineCode(params.receiptId)}\` (#${escapeTelegramMarkdown(shortId)})`,
              },
              ...(params.cardSummary
                ? [
                    {
                      label: tForLocale(ts, adminLocale, 'admin_receipt_destination_card_label'),
                      value: escapeTelegramMarkdown(params.cardSummary),
                    },
                  ]
                : []),
              {
                label: tForLocale(ts, adminLocale, 'admin_receipt_created_label'),
                value: localizedDateTimeForLocale(createdAt, adminLocale),
              },
            ],
          },
        ],
        footer: `⚡ ${tForLocale(ts, adminLocale, 'admin_receipt_approve_hint')}`,
      });
      if (caption.length > 1020) {
        caption = `${caption.slice(0, 1017)}...`;
      }
      const receiptMenu = new InlineKeyboard()
        .text(
          tForLocale(ts, adminLocale, 'admin_receipt_approve'),
          `receipt:quick_approve:${params.receiptId}`
        )
        .text(
          tForLocale(ts, adminLocale, 'admin_receipt_reject'),
          `receipt:reject_prompt:${params.receiptId}`
        )
        .row()
        .text(
          tForLocale(ts, adminLocale, 'admin_receipt_view_user_button'),
          `adm:usr:v:${params.telegramId}`
        )
        .text(tForLocale(ts, adminLocale, 'admin_receipt_open_queue_button'), 'adm:rcpt:q:1');
      if (params.duplicateOfReceiptId) {
        receiptMenu
          .row()
          .text(
            tForLocale(ts, adminLocale, 'admin_receipt_view_duplicate_button'),
            `adm:rcpt:va:${params.duplicateOfReceiptId}:1`
          );
      }
      receiptMenu.row().text(tForLocale(ts, adminLocale, 'menu_close'), 'ui:dismiss');

      try {
        if (mediaType === 'document') {
          const sentDoc = await withUiMessageRole('artifact', () =>
            api.sendDocument(adminId, params.photoFileId, {
              caption,
              parse_mode: 'Markdown',
              reply_markup: receiptMenu,
            })
          );
          registerDurablePushMessage(adminId, sentDoc?.message_id);
        } else {
          const sentPhoto = await withUiMessageRole('artifact', () =>
            api.sendPhoto(adminId, params.photoFileId, {
              caption,
              parse_mode: 'Markdown',
              reply_markup: receiptMenu,
            })
          );
          registerDurablePushMessage(adminId, sentPhoto?.message_id);
        }
      } catch (mediaErr) {
        logger.warn(
          { err: mediaErr, adminId, receiptId: params.receiptId },
          'Media receipt notification failed; falling back to text alert'
        );
        const sentFallback = await withUiMessageRole('notification', () =>
          api.sendMessage(adminId, caption, {
            parse_mode: 'Markdown',
            reply_markup: receiptMenu,
          })
        );
        registerDurablePushMessage(adminId, sentFallback?.message_id);
      }
    } catch (err) {
      logger.warn(
        { err, adminId, receiptId: params.receiptId },
        'Failed to notify admin of new receipt'
      );
    }
  }

  if (services.reportGroupService?.isConfigured?.()) {
    await services.reportGroupService
      .notifyReceipt({
        receiptId: params.receiptId,
        shortId,
        telegramId: params.telegramId,
        amount: params.amount,
        photoFileId: params.photoFileId,
        mediaType,
        cardSummary: params.cardSummary,
        duplicateOfReceiptId: params.duplicateOfReceiptId,
      })
      .catch((err) => {
        logger.warn(
          { err, receiptId: params.receiptId },
          'Failed to mirror receipt notification to Report Group'
        );
      });
  }
}

export async function sendReceiptApprovalNotification(
  api: Api,
  services: AdminNotificationServices,
  params: {
    telegramId: number;
    amount: number;
    receiptId: string;
  }
): Promise<void> {
  try {
    const locale =
      (await services.userService.getLocale(params.telegramId)) ??
      resolveServiceLocale(services.translationService);

    const sent = await withUiMessageRole('notification', () =>
      api.sendMessage(
        params.telegramId,
        buildUserScreen({
          emoji: '✅',
          title: tForLocale(services.translationService, locale, 'receipt_result_approved_title'),
          subtitle: tForLocale(
            services.translationService,
            locale,
            'receipt_result_approved_subtitle'
          ),
          primary: {
            label: tForLocale(services.translationService, locale, 'receipt_result_amount_label'),
            value: `${localizedNumberForLocale(params.amount, locale)} ${tForLocale(services.translationService, locale, 'currency_toman')}`,
            emphasizeValue: true,
          },
          footer: tForLocale(services.translationService, locale, 'receipt_result_next_hint'),
        }),
        {
          parse_mode: 'Markdown',
          reply_markup: new InlineKeyboard()
            .text(
              tForLocale(services.translationService, locale, 'receipt_approved_shop_button'),
              'nav:shop'
            )
            .text(
              tForLocale(services.translationService, locale, 'receipt_approved_services_button'),
              'subs:page:1'
            )
            .row()
            .text(tForLocale(services.translationService, locale, 'menu_wallet'), 'nav:wallet')
            .text(tForLocale(services.translationService, locale, 'menu_close'), 'ui:dismiss'),
        }
      )
    );
    registerDurablePushMessage(params.telegramId, sent?.message_id);
  } catch (err) {
    logger.warn(
      { err, telegramId: params.telegramId, receiptId: params.receiptId },
      'Failed to deliver receipt approval to user'
    );
  }
}

export async function sendReceiptRejectionNotification(
  api: Api,
  services: AdminNotificationServices,
  params: {
    telegramId: number;
    receiptId: string;
    reason?: string;
  }
): Promise<void> {
  try {
    const locale =
      (await services.userService.getLocale(params.telegramId)) ??
      resolveServiceLocale(services.translationService);

    const normalizedReason = params.reason === 'mismatch' ? 'amount_mismatch' : params.reason;
    const reason =
      normalizedReason && VALID_REJECT_REASONS.has(normalizedReason) ? normalizedReason : undefined;
    const reasonDetailKey = reason ? `receipt_result_rejected_reason_${reason}` : undefined;
    const reasonDetail = reasonDetailKey
      ? tForLocale(services.translationService, locale, reasonDetailKey)
      : params.reason;

    const sent = await withUiMessageRole('notification', () =>
      api.sendMessage(
        params.telegramId,
        buildUserScreen({
          emoji: '⚠️',
          title: tForLocale(services.translationService, locale, 'receipt_result_rejected_title'),
          subtitle: tForLocale(
            services.translationService,
            locale,
            'receipt_result_rejected_subtitle'
          ),
          ...(reasonDetail
            ? {
                primary: {
                  label: tForLocale(
                    services.translationService,
                    locale,
                    'receipt_result_rejected_reason_label'
                  ),
                  value: reason ? reasonDetail : escapeTelegramMarkdown(reasonDetail),
                },
              }
            : {}),
          footer: tForLocale(services.translationService, locale, 'receipt_result_next_hint'),
        }),
        {
          parse_mode: 'Markdown',
          reply_markup: new InlineKeyboard()
            .text(
              tForLocale(services.translationService, locale, 'admin_receipt_resubmit_button'),
              'topup:direct'
            )
            .row()
            .text(tForLocale(services.translationService, locale, 'menu_wallet'), 'nav:wallet'),
        }
      )
    );
    registerDurablePushMessage(params.telegramId, sent?.message_id);
  } catch (err) {
    logger.warn(
      { err, telegramId: params.telegramId, receiptId: params.receiptId },
      'Failed to deliver receipt rejection to user'
    );
  }
}

export async function sendReceiptVoidedNotification(
  api: Api,
  services: AdminNotificationServices,
  params: {
    telegramId: number;
    receiptId: string;
    amount: number;
    deductedAmount?: number;
    disabledConfigsCount?: number;
    shortId?: string;
  }
): Promise<void> {
  try {
    const locale =
      (await services.userService.getLocale(params.telegramId)) ??
      resolveServiceLocale(services.translationService);
    const ts = services.translationService;
    const shortId = params.shortId ?? defaultShortId(params.receiptId);
    const effectiveAmount = params.deductedAmount ?? params.amount;
    const currency = tForLocale(ts, locale, 'currency_toman');
    const disabledCount = params.disabledConfigsCount ?? 0;

    const sent = await withUiMessageRole('notification', () =>
      api.sendMessage(
        params.telegramId,
        buildUserScreen({
          emoji: '🚫',
          title: tForLocale(ts, locale, 'receipt_result_voided_title'),
          subtitle: tForLocale(ts, locale, 'receipt_result_voided_subtitle', {
            short_id: shortId,
            amount: localizedNumberForLocale(effectiveAmount, locale),
            currency,
          }),
          primary: {
            label: tForLocale(ts, locale, 'receipt_result_amount_label'),
            value: `${localizedNumberForLocale(effectiveAmount, locale)} ${currency}`,
            emphasizeValue: true,
          },
          footer:
            disabledCount > 0
              ? tForLocale(ts, locale, 'receipt_result_voided_disabled_configs', {
                  count: localizedNumberForLocale(disabledCount, locale),
                })
              : tForLocale(ts, locale, 'receipt_result_next_hint'),
        }),
        {
          parse_mode: 'Markdown',
          reply_markup: new InlineKeyboard().text(
            tForLocale(ts, locale, 'menu_wallet'),
            'nav:wallet'
          ),
        }
      )
    );
    registerDurablePushMessage(params.telegramId, sent?.message_id);
  } catch (err) {
    logger.warn(
      { err, telegramId: params.telegramId, receiptId: params.receiptId },
      'Failed to deliver receipt void notification to user'
    );
  }
}

export async function sendBalanceAdjustmentNotification(
  api: Api,
  services: AdminNotificationServices,
  params: {
    telegramId: number;
    newBalance: number;
  }
): Promise<void> {
  try {
    const locale =
      (await services.userService.getLocale(params.telegramId)) ??
      resolveServiceLocale(services.translationService);

    const sent = await withUiMessageRole('notification', () =>
      api.sendMessage(
        params.telegramId,
        buildUserScreen({
          emoji: '💳',
          title: tForLocale(services.translationService, locale, 'wallet_dashboard_title'),
          subtitle: tForLocale(services.translationService, locale, 'tx_type_admin_adjustment'),
          primary: {
            label: tForLocale(services.translationService, locale, 'wallet_available_balance'),
            value: `${localizedNumberForLocale(params.newBalance, locale)} ${tForLocale(
              services.translationService,
              locale,
              'currency_toman'
            )}`,
            emphasizeValue: true,
          },
        }),
        {
          parse_mode: 'Markdown',
          reply_markup: new InlineKeyboard().text(
            tForLocale(services.translationService, locale, 'menu_wallet'),
            'nav:wallet'
          ),
        }
      )
    );
    registerDurablePushMessage(params.telegramId, sent?.message_id);
  } catch (err) {
    logger.warn(
      { err, telegramId: params.telegramId },
      'Failed to deliver balance adjustment notification to user'
    );
  }
}

function resolveNotificationAdminIds(services: AdminNotificationServices): number[] {
  const ts = services.translationService;
  const notifyEnabled =
    typeof ts.getSettingBool === 'function'
      ? ts.getSettingBool('receipt_notify_enabled', true)
      : true;
  if (!notifyEnabled) return [];

  const notifyAdminsSetting =
    typeof ts.getSetting === 'function' ? ts.getSetting('receipt_notify_admins', '').trim() : '';
  const liveAdminIds = services.adminIds ?? [];
  const liveAdminSet = new Set(liveAdminIds);
  let targetAdminIds = liveAdminIds;
  if (notifyAdminsSetting && notifyAdminsSetting !== 'all') {
    const configuredIds = notifyAdminsSetting
      .split(',')
      .map((id) => Number(id.trim()))
      .filter((id) => Number.isSafeInteger(id) && id > 0 && liveAdminSet.has(id));
    if (configuredIds.length > 0) {
      targetAdminIds = configuredIds;
    }
  }
  return targetAdminIds;
}

/**
 * Best-effort deletion of temporary pending invoice / reminder messages linked
 * to an automated payment order once it completes, cancels, or is superseded.
 * Never deletes the permanent completion receipt message.
 */
export async function deleteOrderTelegramMessages(
  api: Pick<Api, 'deleteMessage'> | { deleteMessage?: Api['deleteMessage'] },
  telegramId: number,
  metadata: string | null | undefined,
  extraMessageIds: readonly number[] = [],
  scheduledMessageDeletionService?: ScheduledMessageDeletionService
): Promise<void> {
  if (typeof api.deleteMessage !== 'function') return;
  const ids = new Set<number>(extractOrderTelegramMessageIds(metadata));
  for (const id of extraMessageIds) {
    if (Number.isSafeInteger(id) && id > 0) ids.add(id);
  }
  for (const msgId of ids) {
    try {
      await api.deleteMessage(telegramId, msgId);
      if (scheduledMessageDeletionService) {
        await scheduledMessageDeletionService.cancelForMessage(telegramId, msgId).catch(() => {});
      }
    } catch {
      // Message may already be deleted or older than Telegram's 48h delete window
    }
  }
}

export async function sendAutomatedTopupSuccessNotification(
  api: Api,
  services: AdminNotificationServices,
  params: {
    telegramId: number;
    amount: number;
    cashbackAmount?: number;
    balanceAfter?: number;
    provider: 'forapp_card' | 'nowpayments';
    orderId: string;
    orderMetadata?: string | null;
  }
): Promise<void> {
  try {
    // Delete stale pending invoice/nudge messages before delivering the durable receipt.
    await deleteOrderTelegramMessages(api, params.telegramId, params.orderMetadata);

    const ts = services.translationService;
    const locale =
      (await services.userService.getLocale(params.telegramId)) ?? resolveServiceLocale(ts);
    const currency = tForLocale(ts, locale, 'currency_toman');
    const providerLabel =
      params.provider === 'nowpayments'
        ? tForLocale(ts, locale, 'payment_method_nowpayments')
        : tForLocale(ts, locale, 'payment_method_forapp_auto');
    const shortId = defaultShortId(params.orderId);

    const fields: Array<{ label: string; value: string }> = [
      {
        label: tForLocale(ts, locale, 'auto_pay_method_label'),
        value: escapeTelegramMarkdown(providerLabel),
      },
      {
        label: tForLocale(ts, locale, 'auto_pay_order_id_label'),
        value: `\`#${sanitizeTelegramInlineCode(shortId)}\``,
      },
    ];
    if (params.cashbackAmount && params.cashbackAmount > 0) {
      fields.push({
        label: tForLocale(ts, locale, 'auto_pay_cashback_label'),
        value: `+${localizedNumberForLocale(params.cashbackAmount, locale)} ${currency}`,
      });
    }
    if (params.balanceAfter !== undefined) {
      fields.push({
        label: tForLocale(ts, locale, 'wallet_available_balance'),
        value: `${localizedNumberForLocale(params.balanceAfter, locale)} ${currency}`,
      });
    }

    const sent = await withUiMessageRole('notification', () =>
      api.sendMessage(
        params.telegramId,
        buildUserScreen({
          emoji: '✅',
          title: tForLocale(ts, locale, 'auto_pay_credited_title'),
          subtitle: tForLocale(ts, locale, 'auto_pay_credited_subtitle'),
          primary: {
            label: tForLocale(ts, locale, 'receipt_result_amount_label'),
            value: `+${localizedNumberForLocale(params.amount, locale)} ${currency}`,
            emphasizeValue: true,
          },
          sections: [{ fields }],
          footer: tForLocale(ts, locale, 'receipt_result_next_hint'),
        }),
        {
          parse_mode: 'Markdown',
          reply_markup: new InlineKeyboard()
            .text(tForLocale(ts, locale, 'receipt_approved_shop_button'), 'nav:shop')
            .text(tForLocale(ts, locale, 'receipt_approved_services_button'), 'subs:page:1')
            .row()
            .text(tForLocale(ts, locale, 'menu_wallet'), 'nav:wallet')
            .text(tForLocale(ts, locale, 'menu_close'), 'ui:dismiss'),
        }
      )
    );
    registerDurablePushMessage(params.telegramId, sent?.message_id);
  } catch (err) {
    logger.warn(
      { err, telegramId: params.telegramId, orderId: params.orderId },
      'Failed to deliver automated top-up success notification to user'
    );
  }
}

export async function sendAdminAutomatedTopupReport(
  api: Api,
  services: AdminNotificationServices,
  params: {
    telegramId: number;
    amount: number;
    cashbackAmount?: number;
    provider: 'forapp_card' | 'nowpayments';
    orderId: string;
    bank?: string | null;
    payCurrency?: string | null;
    matchMode?: 'exact_payable' | 'auto_round_amount';
  }
): Promise<void> {
  const ts = services.translationService;
  const targetAdminIds = resolveNotificationAdminIds(services);
  const shortId = defaultShortId(params.orderId);

  for (const adminId of targetAdminIds) {
    try {
      const adminLocale =
        (await services.userService.getLocale(adminId)) ?? resolveServiceLocale(ts);
      const currency = tForLocale(ts, adminLocale, 'currency_toman');
      const providerLabel =
        params.provider === 'nowpayments'
          ? tForLocale(ts, adminLocale, 'payment_method_nowpayments')
          : params.matchMode === 'auto_round_amount'
            ? tForLocale(ts, adminLocale, 'admin_forapp_round_auto_matched_badge')
            : tForLocale(ts, adminLocale, 'payment_method_forapp_auto');

      const fields: Array<{ label: string; value: string }> = [
        {
          label: tForLocale(ts, adminLocale, 'admin_receipt_user_label'),
          value: `\`${params.telegramId}\``,
        },
        {
          label: tForLocale(ts, adminLocale, 'auto_pay_method_label'),
          value: escapeTelegramMarkdown(providerLabel),
        },
        {
          label: tForLocale(ts, adminLocale, 'auto_pay_order_id_label'),
          value: `\`#${sanitizeTelegramInlineCode(shortId)}\``,
        },
      ];
      if (params.bank) {
        fields.push({
          label: tForLocale(ts, adminLocale, 'topup_card_bank_label'),
          value: escapeTelegramMarkdown(params.bank),
        });
      }
      if (params.payCurrency) {
        fields.push({
          label: tForLocale(ts, adminLocale, 'auto_pay_crypto_currency_label'),
          value: `\`${sanitizeTelegramInlineCode(params.payCurrency.toUpperCase())}\``,
        });
      }
      if (params.cashbackAmount && params.cashbackAmount > 0) {
        fields.push({
          label: tForLocale(ts, adminLocale, 'auto_pay_cashback_label'),
          value: `+${localizedNumberForLocale(params.cashbackAmount, adminLocale)} ${currency}`,
        });
      }

      const screen = buildAdminScreen({
        emoji: '⚡',
        title: tForLocale(ts, adminLocale, 'admin_auto_pay_report_title'),
        primary: {
          emoji: '💰',
          label: tForLocale(ts, adminLocale, 'admin_receipt_amount_label'),
          value: `${localizedNumberForLocale(params.amount, adminLocale)} ${currency}`,
          inline: true,
          emphasizeValue: true,
        },
        sections: [{ fields }],
      });

      const sent = await withUiMessageRole('notification', () =>
        api.sendMessage(adminId, screen, {
          parse_mode: 'Markdown',
          reply_markup: new InlineKeyboard()
            .text(
              tForLocale(ts, adminLocale, 'admin_receipt_view_user_button'),
              `adm:usr:v:${params.telegramId}`
            )
            .text(tForLocale(ts, adminLocale, 'menu_close'), 'ui:dismiss'),
        })
      );
      registerDurablePushMessage(adminId, sent?.message_id);
    } catch (err) {
      logger.warn(
        { err, adminId, orderId: params.orderId },
        'Failed to deliver automated top-up report to admin'
      );
    }
  }
}

export function localizeForAppCorrelationReason(
  ts: TranslationService,
  locale: SupportedLocale,
  reason: ForAppUnmatchedCorrelationReason | 'auto_round_matched' | null | undefined
): string | null {
  if (!reason) return null;
  const keyMap: Record<string, string> = {
    exact_requested_amount: 'admin_forapp_reason_exact_requested_amount',
    late_or_cancelled_order: 'admin_forapp_reason_late_or_cancelled',
    rial_instead_of_toman: 'admin_forapp_reason_rial_instead_of_toman',
    extra_zero_rial: 'admin_forapp_reason_extra_zero_rial',
    near_forapp_order: 'admin_forapp_reason_near_amount',
    bank_mismatch: 'admin_forapp_reason_bank_mismatch',
    card_mismatch: 'admin_forapp_reason_card_mismatch',
    auto_round_matched: 'admin_forapp_round_auto_matched_badge',
  };
  const key = keyMap[reason];
  if (!key) return null;
  return tForLocale(ts, locale, key);
}

function formatCompactDuration(seconds: number, locale: SupportedLocale): string {
  const safe = Math.max(0, Math.round(seconds));
  if (safe < 60) {
    return locale === 'fa'
      ? `${localizedNumberForLocale(safe, locale)} ثانیه بعد`
      : `${safe}s after`;
  }
  const mins = Math.floor(safe / 60);
  if (mins < 60) {
    return locale === 'fa'
      ? `${localizedNumberForLocale(mins, locale)} دقیقه بعد`
      : `${mins}m after`;
  }
  const hours = Math.floor(mins / 60);
  const remMins = mins % 60;
  if (locale === 'fa') {
    return remMins > 0
      ? `${localizedNumberForLocale(hours, locale)} ساعت و ${localizedNumberForLocale(remMins, locale)} دقیقه بعد`
      : `${localizedNumberForLocale(hours, locale)} ساعت بعد`;
  }
  return remMins > 0 ? `${hours}h ${remMins}m after` : `${hours}h after`;
}

function formatCandidatePlainName(candidate: {
  firstName?: string | null;
  lastName?: string | null;
  username?: string | null;
  telegramId: number;
}): string {
  const full = [candidate.firstName, candidate.lastName].filter(Boolean).join(' ').trim();
  if (full && candidate.username) return `${full} (@${candidate.username})`;
  if (full) return full;
  if (candidate.username) return `@${candidate.username}`;
  return String(candidate.telegramId);
}

function truncateInlineButton(label: string, max = 38): string {
  const chars = [...label];
  return chars.length > max ? `${chars.slice(0, max - 1).join('')}…` : label;
}

export async function sendAdminForAppUnmatchedDepositAlert(
  api: Api,
  services: AdminNotificationServices,
  params: {
    depositId: string;
    amountRial: number;
    amountToman: number | null;
    bank?: string | null;
    sender?: string | null;
    note?: string | null;
    relatedOrderId?: string | null;
    relatedTelegramId?: number | null;
    correlationReason?: ForAppUnmatchedCorrelationReason | null;
    candidates?: readonly ForAppDepositCandidate[];
  }
): Promise<void> {
  const ts = services.translationService;
  const targetAdminIds = resolveNotificationAdminIds(services);
  const shortId = defaultShortId(params.depositId);
  const parsedNote = parseForAppDepositNote(params.note);
  const effectiveReason =
    params.correlationReason ??
    (parsedNote.reason && parsedNote.reason !== 'auto_round_matched' ? parsedNote.reason : null);
  const candidates = params.candidates ?? [];

  // Fallback user profile lookup when a single relatedTelegramId was supplied without pre-enriched candidates.
  let fallbackProfile: {
    firstName?: string | null;
    lastName?: string | null;
    username?: string | null;
  } | null = null;
  if (candidates.length === 0 && params.relatedTelegramId) {
    fallbackProfile = await services.userService
      .findProfile(String(params.relatedTelegramId))
      .catch(() => null);
  }

  for (const adminId of targetAdminIds) {
    try {
      const adminLocale =
        (await services.userService.getLocale(adminId)) ?? resolveServiceLocale(ts);
      const currency = tForLocale(ts, adminLocale, 'currency_toman');
      const rialLabel = tForLocale(ts, adminLocale, 'currency_rial');
      const amountDisplay =
        params.amountToman !== null
          ? `${localizedNumberForLocale(params.amountToman, adminLocale)} ${currency} (${localizedNumberForLocale(params.amountRial, adminLocale)} ${rialLabel})`
          : `${localizedNumberForLocale(params.amountRial, adminLocale)} ${rialLabel}`;

      const reasonText = localizeForAppCorrelationReason(ts, adminLocale, effectiveReason);

      const depositFields: Array<{ label: string; value: string }> = [
        {
          label: tForLocale(ts, adminLocale, 'admin_forapp_deposit_id_label'),
          value: `\`#${sanitizeTelegramInlineCode(shortId)}\``,
        },
      ];
      if (params.bank) {
        depositFields.push({
          label: tForLocale(ts, adminLocale, 'topup_card_bank_label'),
          value: escapeTelegramMarkdown(params.bank),
        });
      }
      if (params.sender) {
        depositFields.push({
          label: tForLocale(ts, adminLocale, 'admin_forapp_sender_label'),
          value: `\`${sanitizeTelegramInlineCode(params.sender)}\``,
        });
      }

      const sections: Array<{
        emoji?: string;
        title?: string;
        fields: Array<{ label?: string; value: string }>;
      }> = [{ fields: depositFields }];

      const primaryCandidate = candidates[0];
      if (candidates.length > 0) {
        const candFields: Array<{ label: string; value: string }> = [];
        candidates.slice(0, 3).forEach((cand, idx) => {
          const namePlain = formatCandidatePlainName(cand);
          const timing = formatCompactDuration(cand.deltaSeconds, adminLocale);
          const expectedSummary = `${localizedNumberForLocale(cand.requestedAmount, adminLocale)} / ${localizedNumberForLocale(cand.payableAmount, adminLocale)} ${currency}`;
          const receiptFlag = cand.hasPendingReceipt
            ? ` · ⚠️ ${tForLocale(ts, adminLocale, 'admin_forapp_candidate_has_receipt')}`
            : '';
          candFields.push({
            label:
              candidates.length > 1
                ? `${tForLocale(ts, adminLocale, 'admin_forapp_candidate_user_label')} #${localizedNumberForLocale(idx + 1, adminLocale)}`
                : tForLocale(ts, adminLocale, 'admin_forapp_candidate_user_label'),
            value: `${escapeTelegramMarkdown(namePlain)} (\`${cand.telegramId}\`)\n#${sanitizeTelegramInlineCode(cand.orderShortId)} · ${expectedSummary} · ${timing}${receiptFlag}`,
          });
        });
        sections.push({
          emoji: '🎯',
          title: tForLocale(ts, adminLocale, 'admin_forapp_smart_suggestion_title'),
          fields: candFields,
        });
      } else if (params.relatedOrderId || params.relatedTelegramId) {
        const legacyFields: Array<{ label: string; value: string }> = [];
        if (params.relatedOrderId) {
          legacyFields.push({
            label: tForLocale(ts, adminLocale, 'auto_pay_order_id_label'),
            value: `\`#${sanitizeTelegramInlineCode(defaultShortId(params.relatedOrderId))}\``,
          });
        }
        if (params.relatedTelegramId) {
          const namePlain = formatCandidatePlainName({
            telegramId: params.relatedTelegramId,
            firstName: fallbackProfile?.firstName,
            lastName: fallbackProfile?.lastName,
            username: fallbackProfile?.username,
          });
          legacyFields.push({
            label: tForLocale(ts, adminLocale, 'admin_forapp_candidate_user_label'),
            value:
              namePlain !== String(params.relatedTelegramId)
                ? `${escapeTelegramMarkdown(namePlain)} (\`${params.relatedTelegramId}\`)`
                : `\`${params.relatedTelegramId}\``,
          });
        }
        sections.push({
          emoji: '🎯',
          title: tForLocale(ts, adminLocale, 'admin_forapp_smart_suggestion_title'),
          fields: legacyFields,
        });
      }

      const screen = buildAdminScreen({
        emoji: '⚠️',
        title: tForLocale(ts, adminLocale, 'admin_forapp_unmatched_alert_title'),
        subtitle: tForLocale(ts, adminLocale, 'admin_forapp_unmatched_alert_subtitle'),
        notice: reasonText ? { tone: 'warning', text: reasonText } : undefined,
        primary: {
          emoji: '💰',
          label: tForLocale(ts, adminLocale, 'admin_receipt_amount_label'),
          value: amountDisplay,
          inline: true,
          emphasizeValue: true,
        },
        sections,
      });

      const kb = new InlineKeyboard();
      const quickMatchPrefix = tForLocale(ts, adminLocale, 'admin_forapp_quick_match_prefix');
      if (candidates.length > 0) {
        candidates.slice(0, 3).forEach((cand, idx) => {
          if (cand.hasApprovedReceipt) return;
          const shortName = formatCandidatePlainName(cand);
          kb.text(
            truncateInlineButton(`${quickMatchPrefix} ${shortName}`),
            callbackData('adm', 'pg', 'fad', 'qm', params.depositId, idx)
          ).row();
        });
      } else if (params.relatedTelegramId) {
        const shortName = formatCandidatePlainName({
          telegramId: params.relatedTelegramId,
          firstName: fallbackProfile?.firstName,
          lastName: fallbackProfile?.lastName,
          username: fallbackProfile?.username,
        });
        kb.text(
          truncateInlineButton(`${quickMatchPrefix} ${shortName}`),
          callbackData('adm', 'pg', 'fad', 'qm', params.depositId, 0)
        ).row();
      }

      kb.text(
        tForLocale(ts, adminLocale, 'admin_forapp_open_unmatched_button'),
        callbackData('adm', 'pg', 'fad', 'v', params.depositId)
      )
        .text(
          tForLocale(ts, adminLocale, 'admin_forapp_deposit_dismiss_short_button'),
          callbackData('adm', 'pg', 'fad', 'd', params.depositId)
        )
        .row();

      const profileTargetId = primaryCandidate?.telegramId ?? params.relatedTelegramId;
      if (profileTargetId) {
        kb.text(
          tForLocale(ts, adminLocale, 'admin_receipt_view_user_button'),
          callbackData('adm', 'usr', 'v', profileTargetId)
        );
      }
      kb.text(tForLocale(ts, adminLocale, 'menu_close'), 'ui:dismiss');

      const sent = await withUiMessageRole('notification', () =>
        api.sendMessage(adminId, screen, {
          parse_mode: 'Markdown',
          reply_markup: kb,
        })
      );
      registerDurablePushMessage(adminId, sent?.message_id);
    } catch (err) {
      logger.warn(
        { err, adminId, depositId: params.depositId },
        'Failed to deliver ForApp unmatched deposit alert to admin'
      );
    }
  }
}

export async function sendAdminNowPaymentsRejectedAlert(
  api: Api,
  services: AdminNotificationServices,
  params: {
    telegramId: number;
    orderId: string;
    reason: 'amount_mismatch' | 'sandbox_mismatch' | 'payment_id_conflict';
    expectedAmountToman: number;
    expectedUsd?: string | null;
    paymentId?: string | null;
    payCurrency?: string | null;
    payAmount?: string | null;
    actuallyPaid?: string | null;
  }
): Promise<void> {
  const ts = services.translationService;
  const targetAdminIds = resolveNotificationAdminIds(services);
  const shortId = defaultShortId(params.orderId);

  for (const adminId of targetAdminIds) {
    try {
      const adminLocale =
        (await services.userService.getLocale(adminId)) ?? resolveServiceLocale(ts);
      const currency = tForLocale(ts, adminLocale, 'currency_toman');
      const reasonKey =
        params.reason === 'sandbox_mismatch'
          ? 'admin_nowpayments_rejected_sandbox'
          : params.reason === 'payment_id_conflict'
            ? 'admin_nowpayments_rejected_conflict'
            : 'admin_nowpayments_rejected_amount';

      const fields: Array<{ label: string; value: string }> = [
        {
          label: tForLocale(ts, adminLocale, 'admin_receipt_user_label'),
          value: `\`${params.telegramId}\``,
        },
        {
          label: tForLocale(ts, adminLocale, 'auto_pay_order_id_label'),
          value: `\`#${sanitizeTelegramInlineCode(shortId)}\``,
        },
        {
          label: tForLocale(ts, adminLocale, 'admin_receipt_amount_label'),
          value: `${localizedNumberForLocale(params.expectedAmountToman, adminLocale)} ${currency}${params.expectedUsd ? ` (\`$${sanitizeTelegramInlineCode(params.expectedUsd)}\`)` : ''}`,
        },
      ];
      if (params.paymentId) {
        fields.push({
          label: 'Payment ID',
          value: `\`${sanitizeTelegramInlineCode(params.paymentId)}\``,
        });
      }
      if (params.actuallyPaid || params.payAmount) {
        fields.push({
          label: tForLocale(ts, adminLocale, 'nowpayments_actually_paid_label'),
          value: `\`${sanitizeTelegramInlineCode(`${params.actuallyPaid ?? '—'} / ${params.payAmount ?? '—'}${params.payCurrency ? ` ${params.payCurrency.toUpperCase()}` : ''}`)}\``,
        });
      }

      const screen = buildAdminScreen({
        emoji: '🚨',
        title: tForLocale(ts, adminLocale, 'admin_nowpayments_rejected_title'),
        notice: { tone: 'error', text: tForLocale(ts, adminLocale, reasonKey) },
        sections: [{ fields }],
      });

      const sent = await withUiMessageRole('notification', () =>
        api.sendMessage(adminId, screen, {
          parse_mode: 'Markdown',
          reply_markup: new InlineKeyboard()
            .text(
              tForLocale(ts, adminLocale, 'admin_receipt_view_user_button'),
              callbackData('adm', 'usr', 'v', params.telegramId)
            )
            .text(tForLocale(ts, adminLocale, 'menu_close'), 'ui:dismiss'),
        })
      );
      registerDurablePushMessage(adminId, sent?.message_id);
    } catch (err) {
      logger.warn(
        { err, adminId, orderId: params.orderId },
        'Failed to deliver NOWPayments rejected settlement alert to admin'
      );
    }
  }
}

export async function sendNowPaymentsPartialPaymentNotification(
  api: Api,
  services: AdminNotificationServices,
  params: {
    telegramId: number;
    orderId: string;
    expectedAmountToman: number;
    payCurrency?: string | null;
    payAmount?: string | null;
    actuallyPaid?: string | null;
  }
): Promise<void> {
  const ts = services.translationService;
  const shortId = defaultShortId(params.orderId);

  try {
    const userLocale =
      (await services.userService.getLocale(params.telegramId)) ?? resolveServiceLocale(ts);
    const currency = tForLocale(ts, userLocale, 'currency_toman');
    const sentUser = await withUiMessageRole('notification', () =>
      api.sendMessage(
        params.telegramId,
        buildUserScreen({
          emoji: '⚠️',
          title: tForLocale(ts, userLocale, 'nowpayments_partially_paid_title'),
          subtitle: tForLocale(ts, userLocale, 'nowpayments_partially_paid_subtitle'),
          primary: {
            label: tForLocale(ts, userLocale, 'auto_pay_order_id_label'),
            value: `\`#${sanitizeTelegramInlineCode(shortId)}\``,
            inline: true,
          },
          sections: [
            {
              fields: [
                {
                  label: tForLocale(ts, userLocale, 'receipt_result_amount_label'),
                  value: `${localizedNumberForLocale(params.expectedAmountToman, userLocale)} ${currency}`,
                },
                ...(params.actuallyPaid
                  ? [
                      {
                        label: tForLocale(ts, userLocale, 'nowpayments_actually_paid_label'),
                        value: `\`${sanitizeTelegramInlineCode(`${params.actuallyPaid}${params.payCurrency ? ` ${params.payCurrency.toUpperCase()}` : ''}`)}\``,
                      },
                    ]
                  : []),
              ],
            },
          ],
        }),
        {
          parse_mode: 'Markdown',
          reply_markup: new InlineKeyboard().text(
            tForLocale(ts, userLocale, 'menu_wallet'),
            'nav:wallet'
          ),
        }
      )
    );
    registerDurablePushMessage(params.telegramId, sentUser?.message_id);
  } catch (err) {
    logger.warn(
      { err, telegramId: params.telegramId, orderId: params.orderId },
      'Failed to deliver NOWPayments partial payment notice to user'
    );
  }

  const targetAdminIds = resolveNotificationAdminIds(services);
  for (const adminId of targetAdminIds) {
    try {
      const adminLocale =
        (await services.userService.getLocale(adminId)) ?? resolveServiceLocale(ts);
      const sentAdmin = await withUiMessageRole('notification', () =>
        api.sendMessage(
          adminId,
          buildAdminScreen({
            emoji: '⚠️',
            title: tForLocale(ts, adminLocale, 'nowpayments_partially_paid_title'),
            sections: [
              {
                fields: [
                  {
                    label: tForLocale(ts, adminLocale, 'admin_receipt_user_label'),
                    value: `\`${params.telegramId}\``,
                  },
                  {
                    label: tForLocale(ts, adminLocale, 'auto_pay_order_id_label'),
                    value: `\`#${sanitizeTelegramInlineCode(shortId)}\``,
                  },
                  {
                    label: tForLocale(ts, adminLocale, 'nowpayments_actually_paid_label'),
                    value: `\`${sanitizeTelegramInlineCode(`${params.actuallyPaid ?? '—'} / ${params.payAmount ?? '—'}${params.payCurrency ? ` ${params.payCurrency.toUpperCase()}` : ''}`)}\``,
                  },
                ],
              },
            ],
          }),
          {
            parse_mode: 'Markdown',
            reply_markup: new InlineKeyboard()
              .text(
                tForLocale(ts, adminLocale, 'admin_receipt_view_user_button'),
                `adm:usr:v:${params.telegramId}`
              )
              .text(tForLocale(ts, adminLocale, 'menu_close'), 'ui:dismiss'),
          }
        )
      );
      registerDurablePushMessage(adminId, sentAdmin?.message_id);
    } catch (err) {
      logger.warn(
        { err, adminId, orderId: params.orderId },
        'Failed to deliver NOWPayments partial payment alert to admin'
      );
    }
  }
}

/**
 * Notify a user when an administrator renews their service from their wallet
 * (via either Telegram admin panel or WebApp admin panel). Best-effort; never throws.
 */
export async function sendAdminConfigRenewNotification(
  api: Pick<Api, 'sendMessage'> | undefined,
  services: AdminNotificationServices | undefined,
  params: {
    telegramId: number;
    configId: string;
    configUsername: string;
    userLabel?: string | null;
    packageName: string;
    gbAmount?: number;
    durationDays?: number;
    isCustom?: boolean;
    amount: number;
    balanceAfter?: number;
  }
): Promise<void> {
  if (!api || typeof api.sendMessage !== 'function' || !services?.translationService) return;
  try {
    const ts = services.translationService;
    const locale =
      (typeof services.userService?.getLocale === 'function'
        ? await services.userService.getLocale(params.telegramId)
        : undefined) ?? resolveServiceLocale(ts);
    const currency = tForLocale(ts, locale, 'currency_toman');
    const resolvedPackageName =
      params.isCustom &&
      typeof params.gbAmount === 'number' &&
      params.gbAmount > 0 &&
      typeof params.durationDays === 'number' &&
      params.durationDays > 0
        ? tForLocale(ts, locale, 'custom_package_name', {
            gb: localizedNumberForLocale(params.gbAmount, locale),
            days: localizedNumberForLocale(params.durationDays, locale),
          })
        : resolveBilingualLabel(params.packageName, locale);
    const serviceRef = formatTelegramConfigRef(params.configUsername, params.userLabel);
    const fields: Array<{ label: string; value: string }> = [
      {
        label: tForLocale(ts, locale, 'renewal_success_service_label'),
        value: serviceRef,
      },
      {
        label: tForLocale(ts, locale, 'renewal_success_package_label'),
        value: escapeTelegramMarkdown(resolvedPackageName),
      },
      {
        label: tForLocale(ts, locale, 'checkout_total_label'),
        value: `${localizedNumberForLocale(params.amount, locale)} ${currency}`,
      },
    ];
    if (typeof params.balanceAfter === 'number' && Number.isFinite(params.balanceAfter)) {
      fields.push({
        label: tForLocale(ts, locale, 'renewal_success_balance_label'),
        value: `${localizedNumberForLocale(params.balanceAfter, locale)} ${currency}`,
      });
    }
    const text = buildUserScreen({
      emoji: '🔄',
      title: tForLocale(ts, locale, 'admin_renew_user_notice_title'),
      subtitle: tmForLocale(
        ts,
        locale,
        'admin_renew_user_notice_body',
        {
          service: serviceRef,
          package: resolvedPackageName,
        },
        ['service']
      ),
      sections: [{ fields }],
      direction: locale === 'fa' ? 'rtl' : 'ltr',
    });
    const keyboard = new InlineKeyboard()
      .text(
        tForLocale(ts, locale, 'subscription_view_detail'),
        callbackData('config', 'view', params.configId)
      )
      .text(tForLocale(ts, locale, 'menu_close'), 'ui:dismiss');
    const sent = await withUiMessageRole('notification', () =>
      api.sendMessage(params.telegramId, text, {
        parse_mode: 'Markdown',
        reply_markup: keyboard,
      })
    );
    registerDurablePushMessage(params.telegramId, sent?.message_id);
  } catch (err) {
    logger.warn(
      { err, telegramId: params.telegramId, configUsername: params.configUsername },
      'Failed to deliver admin-initiated renewal notice to user'
    );
  }
}
