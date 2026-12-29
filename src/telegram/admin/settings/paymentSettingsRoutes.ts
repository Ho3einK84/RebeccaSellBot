import { InlineKeyboard } from 'grammy';
import { parseBankCardsJson } from '../../../domain/services/PaymentService.js';
import {
  cardPaymentMinAccountDays,
  currencyPriceRoundingStep,
  currencyRateMaxAgeMinutes,
  forappEnabled,
  nowpaymentsEnabled,
  paymentMessageAutoDeleteHours,
  uniqueTopupAmountEnabled,
} from '../../../domain/services/FeatureSettings.js';
import { localizedNumber, normalizeInputDigits, resolveContextLocale, t } from '../../locale.js';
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
import { displayAdminSettingValue, truncateButtonLabel } from './presentation.js';

export async function renderPaymentSettingsScreen(
  ctx: MenuContext,
  notice?: AdminScreenNotice
): Promise<void> {
  if (!ctx.services) return;
  markAdminContext(ctx);
  if (ctx.session) {
    delete ctx.session.bankCardsReturnTo;
  }
  const ts = ctx.services.translationService;
  const configuredCards = parseBankCardsJson(ts.getSetting('bank_cards_json', '[]'));
  const activeCardsCount = configuredCards.filter((c) => c.enabled).length;
  const uniqueOn = uniqueTopupAmountEnabled(ts);
  const minCardDays = cardPaymentMinAccountDays(ts, 0);
  const autoDeleteHours = paymentMessageAutoDeleteHours(ts, 0);
  const transferOn = ts.getSettingBool('wallet_transfer_enabled', true);
  const transferMin = ts.getSettingNum('wallet_transfer_min_amount', 5000);
  const topupMin = ts.getSettingNum('topup_min_amount', 10_000);
  const topupMax = ts.getSettingNum('topup_max_amount', 10_000_000);
  const notifyOn = ts.getSettingBool('receipt_notify_enabled', true);
  const notifyMode = ts.getSetting('receipt_notify_mode', 'full') === 'simple' ? 'simple' : 'full';
  const dupPolicy =
    ts.getSetting('receipt_duplicate_policy', 'warn').trim().toLowerCase() === 'block'
      ? 'block'
      : 'warn';
  const notifyAdminsRaw = ts.getSetting('receipt_notify_admins', '').trim();
  const isAllAdmins = !notifyAdminsRaw || notifyAdminsRaw === 'all';
  const notifyCount = isAllAdmins ? 0 : notifyAdminsRaw.split(',').filter(Boolean).length;
  const forappOn = forappEnabled(ts);
  const nowpaymentsOn = nowpaymentsEnabled(ts);
  const usdtRoundingStep = currencyPriceRoundingStep(ts, 1_000);
  const usdtMaxAgeMin = currencyRateMaxAgeMinutes(ts, 60);
  const isFa = resolveContextLocale(ctx) === 'fa';
  const unmatchedCount =
    (await ctx.services.automatedPaymentService?.getForAppUnmatchedCount?.().catch(() => 0)) ?? 0;

  const text = buildAdminScreen({
    emoji: '💳',
    title: t(ctx, 'admin_cfg_payment_button'),
    breadcrumb: buildBreadcrumb(
      t(ctx, 'admin_home_title'),
      t(ctx, 'admin_menu_settings'),
      t(ctx, 'admin_cfg_payment_button')
    ),
    notice,
    sections: [
      {
        emoji: '💳',
        title: t(ctx, 'payment_method_card_to_card'),
        fields: [
          {
            label: t(ctx, 'admin_setting_bank_cards_json'),
            value: escapeTelegramMarkdown(displayAdminSettingValue(ctx, 'bank_cards_json')),
          },
          {
            label: t(ctx, 'admin_setting_unique_topup_amount_enabled'),
            value: buildStatusBadge(ctx, uniqueOn ? 'active' : 'inactive'),
          },
          {
            label: t(ctx, 'admin_setting_card_payment_min_account_days'),
            value:
              minCardDays === 0
                ? t(ctx, 'admin_setting_disabled_zero')
                : `${localizedNumber(minCardDays, ctx)} ${t(ctx, 'days_unit')}`,
          },
          {
            label: t(ctx, 'admin_setting_payment_message_auto_delete_hours'),
            value:
              autoDeleteHours === 0
                ? t(ctx, 'admin_setting_payment_message_auto_delete_disabled')
                : `${localizedNumber(autoDeleteHours, ctx)} ${t(ctx, 'hours_unit')}`,
          },
        ],
      },
      {
        emoji: '⚡',
        title: t(ctx, 'admin_auto_pay_section'),
        fields: [
          {
            label: t(ctx, 'admin_forapp_title'),
            value:
              unmatchedCount > 0
                ? `${buildStatusBadge(ctx, forappOn ? 'active' : 'inactive')} · ${localizedNumber(unmatchedCount, ctx)} ${t(ctx, 'admin_forapp_unmatched_label')}`
                : buildStatusBadge(ctx, forappOn ? 'active' : 'inactive'),
          },
          {
            label: t(ctx, 'admin_nowpayments_title'),
            value: buildStatusBadge(ctx, nowpaymentsOn ? 'active' : 'inactive'),
          },
          {
            label: isFa ? 'رُندینگ قیمت USDT' : 'USDT Toman Rounding',
            value: `${localizedNumber(usdtRoundingStep, ctx)} ${t(ctx, 'currency_toman')}`,
          },
          {
            label: isFa ? 'حداکثر عمر نرخ USDT (fail-closed)' : 'Max USDT Rate Age',
            value: `${localizedNumber(usdtMaxAgeMin, ctx)} ${isFa ? 'دقیقه' : 'min'}`,
          },
        ],
      },
      {
        emoji: '🔄',
        title: t(ctx, 'admin_setting_wallet_transfer_enabled'),
        fields: [
          {
            label: t(ctx, 'admin_setting_wallet_transfer_enabled'),
            value: buildStatusBadge(ctx, transferOn ? 'active' : 'inactive'),
          },
          {
            label: t(ctx, 'admin_setting_wallet_transfer_min_amount'),
            value: `${localizedNumber(transferMin, ctx)} ${t(ctx, 'currency_toman')}`,
          },
          {
            label: t(ctx, 'admin_setting_topup_min_amount'),
            value: `${localizedNumber(topupMin, ctx)} ${t(ctx, 'currency_toman')}`,
          },
          {
            label: t(ctx, 'admin_setting_topup_max_amount'),
            value: `${localizedNumber(topupMax, ctx)} ${t(ctx, 'currency_toman')}`,
          },
        ],
      },
      {
        emoji: '🔔',
        title: t(ctx, 'admin_setting_receipt_notify_enabled'),
        fields: [
          {
            label: t(ctx, 'admin_setting_receipt_notify_enabled'),
            value: buildStatusBadge(ctx, notifyOn ? 'active' : 'inactive'),
          },
          {
            label: t(ctx, 'admin_setting_receipt_notify_mode'),
            value:
              notifyMode === 'simple'
                ? t(ctx, 'admin_receipt_notify_mode_simple')
                : t(ctx, 'admin_receipt_notify_mode_full'),
          },
          {
            label: t(ctx, 'admin_setting_receipt_duplicate_policy'),
            value:
              dupPolicy === 'block'
                ? t(ctx, 'admin_receipt_duplicate_policy_block')
                : t(ctx, 'admin_receipt_duplicate_policy_warn'),
          },
          {
            label: t(ctx, 'admin_setting_receipt_notify_admins'),
            value: isAllAdmins
              ? t(ctx, 'admin_receipt_notify_admins_all')
              : `${localizedNumber(notifyCount, ctx)} ${t(ctx, 'admin_receipt_notify_admins_select')}`,
          },
        ],
      },
    ],
  });

  const cardsBadge =
    configuredCards.length > 0
      ? ` (${localizedNumber(activeCardsCount, ctx)}/${localizedNumber(configuredCards.length, ctx)})`
      : '';
  const unmatchedBadge = unmatchedCount > 0 ? ` (${localizedNumber(unmatchedCount, ctx)})` : '';

  const kb = new InlineKeyboard()
    .text(`${t(ctx, 'admin_sales_bank_cards_button')}${cardsBadge}`, 'adm:bc:p:1')
    .row()
    .text(`${t(ctx, 'admin_forapp_button')}${unmatchedBadge}`, 'adm:pg:fa')
    .text(t(ctx, 'admin_nowpayments_button'), 'adm:pg:np')
    .row()
    .text(
      isFa
        ? `💲 رُندینگ USDT: ${localizedNumber(usdtRoundingStep, ctx)}`
        : `💲 USDT Round: ${usdtRoundingStep}`,
      'adm:cfg:pay:rnd'
    )
    .text(
      isFa
        ? `⏱️ عمر نرخ USDT: ${localizedNumber(usdtMaxAgeMin, ctx)}m`
        : `⏱️ Rate TTL: ${usdtMaxAgeMin}m`,
      'adm:cfg:pay:age'
    )
    .row()
    .text(
      `${t(ctx, 'admin_setting_unique_topup_amount_enabled')}: ${uniqueOn ? '🟢' : '⚪'}`,
      'adm:cfg:tg:unique_topup_amount_enabled:pay'
    )
    .row()
    .text(
      truncateButtonLabel(
        `${t(ctx, 'admin_setting_card_payment_min_account_days')}: ${
          minCardDays === 0
            ? t(ctx, 'admin_setting_disabled_zero')
            : `${localizedNumber(minCardDays, ctx)} ${t(ctx, 'days_unit')}`
        }`
      ),
      'adm:cfg:ed:card_payment_min_account_days:pay'
    )
    .row()
    .text(
      truncateButtonLabel(
        `${t(ctx, 'admin_setting_payment_message_auto_delete_hours')}: ${
          autoDeleteHours === 0
            ? t(ctx, 'admin_setting_payment_message_auto_delete_disabled')
            : `${localizedNumber(autoDeleteHours, ctx)} ${t(ctx, 'hours_unit')}`
        }`
      ),
      'adm:cfg:ed:payment_message_auto_delete_hours:pay'
    )
    .row()
    .text(
      `${t(ctx, 'admin_setting_wallet_transfer_enabled')}: ${transferOn ? '🟢' : '⚪'}`,
      'adm:cfg:tg:wallet_transfer_enabled:pay'
    )
    .row()
    .text(
      t(ctx, 'admin_setting_wallet_transfer_min_amount'),
      'adm:cfg:ed:wallet_transfer_min_amount:pay'
    )
    .row()
    .text(t(ctx, 'admin_setting_topup_min_amount'), 'adm:cfg:ed:topup_min_amount:pay')
    .text(t(ctx, 'admin_setting_topup_max_amount'), 'adm:cfg:ed:topup_max_amount:pay')
    .row()
    .text(
      `${t(ctx, 'admin_setting_receipt_notify_enabled')}: ${notifyOn ? '🟢' : '⚪'}`,
      'adm:cfg:tg:receipt_notify_enabled:pay'
    )
    .row()
    .text(
      notifyMode === 'simple'
        ? t(ctx, 'admin_receipt_notify_mode_simple')
        : t(ctx, 'admin_receipt_notify_mode_full'),
      'adm:cfg:pay:mode'
    )
    .text(
      dupPolicy === 'block'
        ? t(ctx, 'admin_receipt_duplicate_policy_block')
        : t(ctx, 'admin_receipt_duplicate_policy_warn'),
      'adm:cfg:pay:dup'
    )
    .row()
    .text(t(ctx, 'admin_setting_receipt_notify_admins'), 'adm:cfg:pay:adm')
    .row();
  appendAdminFooterNav(kb, ctx, {
    backCallback: 'adm:cfg',
    backLabel: t(ctx, 'admin_cfg_back_settings'),
    showHome: true,
  });

  await renderScreen(ctx, text, { parse_mode: 'Markdown', reply_markup: kb });
}

/** Named admin selector for receipt notifications (shows display names / usernames, not raw IDs!). */
async function renderReceiptNotifyAdminsScreen(
  ctx: MenuContext,
  notice?: AdminScreenNotice
): Promise<void> {
  if (!ctx.services) return;
  markAdminContext(ctx);
  const ts = ctx.services.translationService;
  const raw = ts.getSetting('receipt_notify_admins', '').trim();
  const isAll = !raw || raw === 'all';
  const selectedIds = new Set(
    isAll
      ? []
      : raw
          .split(',')
          .map((s) => Number(s.trim()))
          .filter((n) => Number.isSafeInteger(n) && n > 0)
  );
  const adminIds = ctx.services.adminIds ?? [];
  const profiles = await Promise.all(
    adminIds.map(
      (id) =>
        ctx.services!.userService?.findProfile?.(String(id)).catch(() => null) ??
        Promise.resolve(null)
    )
  );

  const kb = new InlineKeyboard()
    .text(
      `${isAll ? '✅ ' : '⬜ '}${t(ctx, 'admin_receipt_notify_admins_all')}`,
      'adm:cfg:pay:adm:all'
    )
    .row();
  adminIds.forEach((id, i) => {
    const profile = profiles[i];
    const nameLabel = profile?.username
      ? `@${profile.username}`
      : profile?.firstName?.trim()
        ? `${profile.firstName.trim()} (${id})`
        : String(id);
    const isSel = !isAll && selectedIds.has(id);
    kb.text(
      truncateButtonLabel(`${isSel ? '✅ ' : '⬜ '}${nameLabel}`),
      `adm:cfg:pay:adm:tg:${id}`
    ).row();
  });
  appendAdminFooterNav(kb, ctx, {
    backCallback: 'adm:cfg:pay',
    backLabel: `‹ ${t(ctx, 'admin_cfg_payment_button')}`,
    showHome: true,
  });

  const text = buildAdminScreen({
    emoji: '👥',
    title: t(ctx, 'admin_receipt_notify_admins_title'),
    breadcrumb: buildBreadcrumb(
      t(ctx, 'admin_menu_settings'),
      t(ctx, 'admin_cfg_payment_button'),
      t(ctx, 'admin_receipt_notify_admins_title')
    ),
    subtitle: t(ctx, 'admin_receipt_notify_admins_subtitle'),
    notice,
  });

  await renderScreen(ctx, text, { parse_mode: 'Markdown', reply_markup: kb });
}

// ── Bank Cards Stateless Manager (`adm:bc:*`) ────────────────────────────────

export function registerPaymentSettingsRoutes(): void {
  registerAdminRoute('adm:cfg:pay:mode', async (ctx) => {
    if (!ctx.services) return;
    const cur = ctx.services.translationService.getSetting('receipt_notify_mode', 'full');
    await ctx.services.translationService.updateSetting(
      'receipt_notify_mode',
      cur === 'simple' ? 'full' : 'simple'
    );
    await renderPaymentSettingsScreen(ctx, {
      tone: 'success',
      text: t(ctx, 'admin_setting_saved_title'),
    });
  });

  registerAdminRoute('adm:cfg:pay:dup', async (ctx) => {
    if (!ctx.services) return;
    const cur = ctx.services.translationService.getSetting('receipt_duplicate_policy', 'warn');
    await ctx.services.translationService.updateSetting(
      'receipt_duplicate_policy',
      cur === 'block' ? 'warn' : 'block'
    );
    await renderPaymentSettingsScreen(ctx, {
      tone: 'success',
      text: t(ctx, 'admin_setting_saved_title'),
    });
  });

  registerAdminRoute('adm:cfg:pay:adm', async (ctx, _m, notice) =>
    renderReceiptNotifyAdminsScreen(ctx, notice)
  );

  registerAdminRoute('adm:cfg:pay:adm:all', async (ctx) => {
    await ctx.services?.translationService.updateSetting('receipt_notify_admins', '');
    await renderReceiptNotifyAdminsScreen(ctx, {
      tone: 'success',
      text: t(ctx, 'admin_setting_saved_title'),
    });
  });

  registerAdminRoute(/^adm:cfg:pay:adm:tg:(\d+)$/u, async (ctx, match) => {
    if (!ctx.services) return;
    const targetId = Number(match![1]);
    const raw = ctx.services.translationService.getSetting('receipt_notify_admins', '').trim();
    const isAll = !raw || raw === 'all';
    const set = new Set(
      isAll
        ? []
        : raw
            .split(',')
            .map((s) => Number(s.trim()))
            .filter((n) => Number.isSafeInteger(n) && n > 0)
    );
    if (isAll) {
      set.add(targetId);
    } else if (set.has(targetId)) {
      set.delete(targetId);
    } else {
      set.add(targetId);
    }
    await ctx.services.translationService.updateSetting(
      'receipt_notify_admins',
      set.size === 0 ? '' : Array.from(set).join(',')
    );
    await renderReceiptNotifyAdminsScreen(ctx);
  });

  registerAdminRoute('adm:cfg:pay:rnd', async (ctx) => {
    if (!ctx.services) return;
    const cur = currencyPriceRoundingStep(ctx.services.translationService, 1_000);
    const next = cur === 100 ? 1_000 : cur === 1_000 ? 10_000 : 100;
    await ctx.services.translationService.updateSetting(
      'currency_price_rounding_step',
      String(next)
    );
    await renderPaymentSettingsScreen(ctx, {
      tone: 'success',
      text: t(ctx, 'admin_setting_saved_title'),
    });
  });

  registerAdminRoute('adm:cfg:pay:age', async (ctx) => {
    if (!ctx.services) return;
    const isFa = resolveContextLocale(ctx) === 'fa';
    const cur = currencyRateMaxAgeMinutes(ctx.services.translationService, 60);
    await startAdminInput(ctx, {
      kind: 'pay:usdt_age',
      returnRoute: 'adm:cfg:pay',
      promptText: buildAdminPromptScreen({
        emoji: '⏱️',
        title: isFa ? 'حداکثر عمر مجاز نرخ USDT (دقیقه)' : 'Max USDT Exchange Rate Age (minutes)',
        currentValue: `${localizedNumber(cur, ctx)} ${isFa ? 'دقیقه' : 'min'}`,
        body: isFa
          ? 'عددی بین `5` تا `1440` دقیقه ارسال کنید. اگر نرخ USDT از این مقدار قدیمی‌تر شود، خرید بسته‌های دلاری به‌صورت fail-closed متوقف می‌شود.'
          : 'Send an integer between `5` and `1440` minutes. Stale rates fail closed for USDT packages.',
      }),
    });
  });

  registerAdminInputHandler('pay:usdt_age', async (ctx, rawText) => {
    if (!ctx.services) return { status: 'done', redirectRoute: 'adm:cfg:pay' };
    const isFa = resolveContextLocale(ctx) === 'fa';
    const cleaned = normalizeInputDigits(rawText).trim();
    const parsed = Number(cleaned);
    if (!/^\d+$/u.test(cleaned) || !Number.isSafeInteger(parsed) || parsed < 5 || parsed > 1440) {
      return {
        status: 'retry',
        promptText: buildAdminPromptScreen({
          emoji: '⚠️',
          title: isFa ? 'مقدار نامعتبر' : 'Invalid Value',
          body: isFa
            ? 'یک عدد صحیح بین `5` تا `1440` دقیقه ارسال کنید.'
            : 'Send an integer between `5` and `1440`.',
        }),
        keyboard: adminInputCancelKeyboard(ctx),
      };
    }
    await ctx.services.translationService.updateSetting(
      'currency_rate_max_age_minutes',
      String(parsed)
    );
    return {
      status: 'done',
      redirectRoute: 'adm:cfg:pay',
      notice: { tone: 'success', text: t(ctx, 'admin_setting_saved_title') },
    };
  });

  // Service Rules: refresh naming preview, display mode, mode picker, template presets
}
