import { InlineKeyboard } from 'grammy';
import type {
  PurchaseGiftRewardType,
  PurchaseGiftRow,
  PurchaseGiftTriggerType,
} from '../../../domain/services/PurchaseGiftService.js';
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

function triggerLabel(trigger: string, isFa: boolean): string {
  switch (trigger) {
    case 'first_purchase':
      return isFa ? 'خرید اول' : 'First Purchase';
    case 'package':
      return isFa ? 'بسته مشخص' : 'Specific Package';
    case 'category':
      return isFa ? 'دسته مشخص' : 'Specific Category';
    case 'early_renewal':
      return isFa ? 'تمدید زودهنگام' : 'Early Renewal';
    default:
      return trigger;
  }
}

function rewardSummary(gift: PurchaseGiftRow, ctx: MenuContext, isFa: boolean): string {
  const val = localizedNumber(gift.rewardValue, ctx);
  switch (gift.rewardType) {
    case 'extra_gb':
      return isFa ? `+${val} گیگابایت حجم` : `+${val} GB`;
    case 'extra_days':
      return isFa ? `+${val} روز اعتبار` : `+${val} Days`;
    case 'wallet_credit':
      return `${val} ${t(ctx, 'currency_toman')}`;
    case 'promo_code':
      return gift.promoDiscountType === 'discount_fixed'
        ? isFa
          ? `کد تخفیف ${val} تومانی`
          : `Promo (${val} Toman)`
        : isFa
          ? `کد تخفیف ${val}٪`
          : `Promo (${val}%)`;
    default:
      return `${gift.rewardType} (${val})`;
  }
}

export async function renderPurchaseGiftsListScreen(
  ctx: MenuContext,
  notice?: AdminScreenNotice
): Promise<void> {
  const svc = ctx.services?.purchaseGiftService;
  if (!svc) return;
  markAdminContext(ctx);
  const isFa = resolveContextLocale(ctx) === 'fa';
  const gifts = await svc.listGifts(true);
  const activeCount = gifts.filter((g) => g.active).length;

  const text = buildAdminScreen({
    emoji: '🎁',
    title: isFa ? 'هدیه خرید و تمدید زودهنگام' : 'Purchase & Early Renewal Gifts',
    breadcrumb: buildBreadcrumb(
      t(ctx, 'admin_home_title'),
      t(ctx, 'admin_sales_title'),
      isFa ? 'هدیه خرید' : 'Purchase Gifts'
    ),
    notice,
    primary: {
      emoji: activeCount > 0 ? '🟢' : '⚪',
      label: isFa ? 'پیشنهادهای فعال' : 'Active Offers',
      value: `${localizedNumber(activeCount, ctx)} / ${localizedNumber(gifts.length, ctx)}`,
      inline: true,
    },
    sections: [
      {
        fields:
          gifts.length > 0
            ? gifts.slice(0, 12).map((g) => ({
                label: `${g.active ? '🟢' : '⚪'} ${escapeTelegramMarkdown(g.title)}`,
                value: `${triggerLabel(g.triggerType, isFa)}${g.minEarlyDays ? (isFa ? ` (≥${localizedNumber(g.minEarlyDays, ctx)} روز)` : ` (≥${localizedNumber(g.minEarlyDays, ctx)}d)`) : ''} · ${rewardSummary(g, ctx, isFa)}`,
              }))
            : [
                {
                  label: isFa ? 'وضعیت' : 'Status',
                  value: isFa
                    ? 'هنوز هیچ هدیه خودکاری تعریف نشده است.'
                    : 'No purchase or early-renewal gifts configured yet.',
                },
              ],
      },
    ],
    footer: isFa
      ? 'هدیه‌ها بلافاصله پس از خرید/تمدید اعمال شده و در صورت ریفاند خودکار بازپس‌گیری می‌شوند.'
      : 'Gifts are applied automatically after purchase/renewal and clawed back on refund.',
  });

  const kb = new InlineKeyboard()
    .text(isFa ? '➕ افزودن هدیه جدید' : '➕ Create Gift Offer', 'adm:pgft:new')
    .row();

  for (const g of gifts.slice(0, 12)) {
    const shortTitle = g.title.length > 26 ? `${g.title.slice(0, 25)}…` : g.title;
    kb.text(`${g.active ? '🟢' : '⚪'} ${shortTitle}`, `adm:pgft:v:${g.id}`).row();
  }

  appendAdminFooterNav(kb, ctx, {
    backCallback: 'adm:sales',
    backLabel: t(ctx, 'admin_menu_back_to_sales'),
    showHome: true,
  });

  await renderScreen(ctx, text, { parse_mode: 'Markdown', reply_markup: kb });
}

export async function renderPurchaseGiftDetailScreen(
  ctx: MenuContext,
  giftId: string,
  notice?: AdminScreenNotice
): Promise<void> {
  const svc = ctx.services?.purchaseGiftService;
  if (!svc) return;
  markAdminContext(ctx);
  const isFa = resolveContextLocale(ctx) === 'fa';
  const gift = await svc.getGiftById(giftId);
  if (!gift) {
    await renderPurchaseGiftsListScreen(ctx, {
      tone: 'error',
      text: isFa ? 'هدیه مورد نظر یافت نشد.' : 'Gift offer not found.',
    });
    return;
  }

  const text = buildAdminScreen({
    emoji: '🎁',
    title: escapeTelegramMarkdown(gift.title),
    breadcrumb: buildBreadcrumb(
      t(ctx, 'admin_sales_title'),
      isFa ? 'هدیه خرید' : 'Purchase Gifts',
      gift.title
    ),
    notice,
    sections: [
      {
        fields: [
          {
            label: isFa ? 'وضعیت' : 'Status',
            value: buildStatusBadge(ctx, gift.active ? 'active' : 'inactive'),
          },
          {
            label: isFa ? 'شرط فعال‌سازی' : 'Trigger',
            value: triggerLabel(gift.triggerType, isFa),
          },
          ...(gift.targetId
            ? [{ label: isFa ? 'شناسه هدف' : 'Target ID', value: `\`${gift.targetId}\`` }]
            : []),
          ...(gift.minEarlyDays
            ? [
                {
                  label: isFa ? 'حداقل روز باقی‌مانده (تمدید زودهنگام)' : 'Min Remaining Days',
                  value: localizedNumber(gift.minEarlyDays, ctx),
                },
              ]
            : []),
          {
            label: isFa ? 'پاداش' : 'Reward',
            value: rewardSummary(gift, ctx, isFa),
          },
          ...(gift.maxUsesPerUser
            ? [
                {
                  label: isFa ? 'سقف استفاده هر کاربر' : 'Max Uses / User',
                  value: localizedNumber(gift.maxUsesPerUser, ctx),
                },
              ]
            : []),
        ],
      },
    ],
  });

  const kb = new InlineKeyboard()
    .text(
      gift.active ? (isFa ? '⏸️ غیرفعال کردن' : '⏸️ Disable') : isFa ? '▶️ فعال کردن' : '▶️ Enable',
      `adm:pgft:tg:${gift.id}`
    )
    .text(isFa ? '🗑️ حذف' : '🗑️ Delete', `adm:pgft:del:${gift.id}`)
    .row();

  appendAdminFooterNav(kb, ctx, {
    backCallback: 'adm:pgft:m',
    backLabel: isFa ? 'بازگشت به هدیه‌ها' : 'Back to Gifts',
    showHome: true,
  });

  await renderScreen(ctx, text, { parse_mode: 'Markdown', reply_markup: kb });
}

export function registerPurchaseGiftsRoutes(): void {
  registerAdminRoute('adm:pgft:m', async (ctx, _match, notice) => {
    await renderPurchaseGiftsListScreen(ctx, notice);
  });

  registerAdminRoute(/^adm:pgft:v:([A-Za-z0-9_-]{4,40})$/u, async (ctx, match, notice) => {
    const id = match?.[1];
    if (!id) return;
    await renderPurchaseGiftDetailScreen(ctx, id, notice);
  });

  registerAdminRoute(/^adm:pgft:tg:([A-Za-z0-9_-]{4,40})$/u, async (ctx, match) => {
    const svc = ctx.services?.purchaseGiftService;
    const id = match?.[1];
    if (!svc || !id || !ctx.services) return;
    const isFa = resolveContextLocale(ctx) === 'fa';
    const existing = await svc.getGiftById(id);
    if (!existing) {
      await renderPurchaseGiftsListScreen(ctx);
      return;
    }
    const updated = await svc.updateGift(id, { active: !existing.active });
    await ctx.services.userService
      .recordAdminAction({
        actorTelegramId: ctx.from!.id,
        action: 'admin_update_purchase_gift',
        entityType: 'purchase_gift',
        entityId: id,
        metadata: { active: updated?.active ?? !existing.active, source: 'telegram' },
      })
      .catch(() => {});
    await renderPurchaseGiftDetailScreen(ctx, id, {
      tone: 'success',
      text: updated?.active
        ? isFa
          ? 'هدیه فعال شد.'
          : 'Gift offer enabled.'
        : isFa
          ? 'هدیه غیرفعال شد.'
          : 'Gift offer disabled.',
    });
  });

  registerAdminRoute(/^adm:pgft:del:([A-Za-z0-9_-]{4,40})$/u, async (ctx, match) => {
    const id = match?.[1];
    if (!id) return;
    const isFa = resolveContextLocale(ctx) === 'fa';
    const text = buildAdminScreen({
      emoji: '🗑️',
      title: isFa ? 'حذف پیشنهاد هدیه' : 'Delete Gift Offer',
      sections: [
        {
          fields: [
            {
              label: isFa ? 'تأیید حذف' : 'Confirm',
              value: isFa
                ? 'آیا از حذف دائمی این پیشنهاد هدیه مطمئن هستید؟'
                : 'Permanently delete this gift offer?',
            },
          ],
        },
      ],
    });
    const kb = new InlineKeyboard()
      .text(isFa ? '✅ بله، حذف شود' : '✅ Yes, Delete', `adm:pgft:delok:${id}`)
      .text(t(ctx, 'menu_cancel'), `adm:pgft:v:${id}`);
    await renderScreen(ctx, text, { parse_mode: 'Markdown', reply_markup: kb });
  });

  registerAdminRoute(/^adm:pgft:delok:([A-Za-z0-9_-]{4,40})$/u, async (ctx, match) => {
    const svc = ctx.services?.purchaseGiftService;
    const id = match?.[1];
    if (!svc || !id || !ctx.services) return;
    const isFa = resolveContextLocale(ctx) === 'fa';
    await svc.deleteGift(id);
    await ctx.services.userService
      .recordAdminAction({
        actorTelegramId: ctx.from!.id,
        action: 'admin_delete_purchase_gift',
        entityType: 'purchase_gift',
        entityId: id,
        metadata: { source: 'telegram' },
      })
      .catch(() => {});
    await renderPurchaseGiftsListScreen(ctx, {
      tone: 'success',
      text: isFa ? 'پیشنهاد هدیه با موفقیت حذف شد.' : 'Gift offer deleted.',
    });
  });

  // Step 1 of Create Wizard: choose trigger type
  registerAdminRoute('adm:pgft:new', async (ctx) => {
    markAdminContext(ctx);
    const isFa = resolveContextLocale(ctx) === 'fa';
    const text = buildAdminScreen({
      emoji: '➕',
      title: isFa ? 'ساخت هدیه جدید (گام ۱ از ۳)' : 'Create Gift Offer (Step 1/3)',
      sections: [
        {
          fields: [
            {
              label: isFa ? 'شرط فعال‌سازی' : 'Trigger Type',
              value: isFa
                ? 'انتخاب کنید این هدیه در چه حالتی به کاربر اعطا شود:'
                : 'Choose when this gift should be awarded:',
            },
          ],
        },
      ],
    });
    const kb = new InlineKeyboard()
      .text(isFa ? '🌟 خرید اول' : '🌟 First Purchase', 'adm:pgft:nt:first_purchase')
      .text(isFa ? '⏰ تمدید زودهنگام' : '⏰ Early Renewal', 'adm:pgft:nt:early_renewal')
      .row()
      .text(t(ctx, 'menu_cancel'), 'adm:pgft:m');
    await renderScreen(ctx, text, { parse_mode: 'Markdown', reply_markup: kb });
  });

  // Step 2 of Create Wizard: choose reward type
  registerAdminRoute(/^adm:pgft:nt:(first_purchase|early_renewal)$/u, async (ctx, match) => {
    const trigger = match?.[1] as PurchaseGiftTriggerType | undefined;
    if (!trigger) return;
    const isFa = resolveContextLocale(ctx) === 'fa';
    const text = buildAdminScreen({
      emoji: '🎁',
      title: isFa ? 'ساخت هدیه جدید (گام ۲ از ۳)' : 'Create Gift Offer (Step 2/3)',
      sections: [
        {
          fields: [
            { label: isFa ? 'شرط انتخاب‌شده' : 'Trigger', value: triggerLabel(trigger, isFa) },
            {
              label: isFa ? 'نوع پاداش' : 'Reward Type',
              value: isFa ? 'نوع پاداش خودکار را انتخاب کنید:' : 'Select the automatic reward:',
            },
          ],
        },
      ],
    });
    const kb = new InlineKeyboard()
      .text(isFa ? '📦 حجم اضافه (گیگابایت)' : '📦 Extra GB', `adm:pgft:nr:${trigger}:extra_gb`)
      .text(isFa ? '📅 روز اضافه' : '📅 Extra Days', `adm:pgft:nr:${trigger}:extra_days`)
      .row()
      .text(
        isFa ? '💰 اعتبار کیف پول (تومان)' : '💰 Wallet Credit',
        `adm:pgft:nr:${trigger}:wallet_credit`
      )
      .text(
        isFa ? '🎟️ کد تخفیف یک‌بارمصرف (٪)' : '🎟️ Single-Use Promo (%)',
        `adm:pgft:nr:${trigger}:promo_code`
      )
      .row()
      .text(t(ctx, 'menu_cancel'), 'adm:pgft:m');
    await renderScreen(ctx, text, { parse_mode: 'Markdown', reply_markup: kb });
  });

  // Step 3 of Create Wizard: prompt for value (+ minEarlyDays if early_renewal) + title
  registerAdminRoute(
    /^adm:pgft:nr:(first_purchase|early_renewal):(extra_gb|extra_days|wallet_credit|promo_code)$/u,
    async (ctx, match) => {
      const trigger = match?.[1] as PurchaseGiftTriggerType | undefined;
      const reward = match?.[2] as PurchaseGiftRewardType | undefined;
      if (!trigger || !reward) return;
      const isFa = resolveContextLocale(ctx) === 'fa';
      const unitHint =
        reward === 'extra_gb'
          ? isFa
            ? 'حجم به گیگابایت (مثلاً `5`)'
            : 'GB amount (e.g. `5`)'
          : reward === 'extra_days'
            ? isFa
              ? 'تعداد روز (مثلاً `7`)'
              : 'Days (e.g. `7`)'
            : reward === 'wallet_credit'
              ? isFa
                ? 'مبلغ به تومان (مثلاً `25000`)'
                : 'Amount in Toman (e.g. `25000`)'
              : isFa
                ? 'درصد تخفیف بین 1 تا 100 (مثلاً `15`)'
                : 'Discount percent 1-100 (e.g. `15`)';

      const formatInstruction =
        trigger === 'early_renewal'
          ? isFa
            ? `مقدار پاداش (${unitHint})، حداقل روز باقی‌مانده و عنوان را با ` +
              '`|` جدا کنید.\nمثال: `5 | 3 | هدیه تمدید زودهنگام`'
            : `Send \`value | minEarlyDays | title\` (${unitHint}).\nExample: \`5 | 3 | Early Renewal Bonus\``
          : isFa
            ? `مقدار پاداش (${unitHint}) و عنوان هدیه را با ` +
              '`|` جدا کنید.\nمثال: `5 | هدیه خرید اول`'
            : `Send \`value | title\` (${unitHint}).\nExample: \`5 | First Purchase Bonus\``;

      await startAdminInput(ctx, {
        kind: 'pgft_create',
        payload: { trigger, reward },
        returnRoute: 'adm:pgft:m',
        promptText: buildAdminPromptScreen({
          emoji: '🎁',
          title: isFa ? 'ساخت هدیه جدید (گام ۳ از ۳)' : 'Create Gift Offer (Step 3/3)',
          body: formatInstruction,
        }),
      });
    }
  );

  registerAdminInputHandler('pgft_create', async (ctx, rawText, state) => {
    const svc = ctx.services?.purchaseGiftService;
    const trigger = state.payload?.trigger as PurchaseGiftTriggerType | undefined;
    const reward = state.payload?.reward as PurchaseGiftRewardType | undefined;
    if (!svc || !trigger || !reward || !ctx.services) {
      return { status: 'done', redirectRoute: 'adm:pgft:m' };
    }
    const isFa = resolveContextLocale(ctx) === 'fa';
    const parts = rawText.split('|').map((p) => p.trim());
    const rawVal = normalizeInputDigits(parts[0] ?? '').trim();
    const rewardValue = Number(rawVal);

    let minEarlyDays: number | null = null;
    let title: string;
    if (trigger === 'early_renewal') {
      const rawMin = normalizeInputDigits(parts[1] ?? '').trim();
      const parsedMin = Number(rawMin);
      if (!Number.isSafeInteger(parsedMin) || parsedMin < 1 || parsedMin > 365) {
        return {
          status: 'retry',
          promptText: buildAdminPromptScreen({
            emoji: '⚠️',
            title: isFa ? 'ورودی نامعتبر' : 'Invalid Input',
            body: isFa
              ? 'فرمت صحیح برای تمدید زودهنگام: `مقدار | حداقل_روز_باقی‌مانده | عنوان`\nمثال: `5 | 3 | هدیه تمدید زودهنگام`'
              : 'Expected format: `value | minEarlyDays | title`\nExample: `5 | 3 | Early Bonus`',
          }),
          keyboard: adminInputCancelKeyboard(ctx),
        };
      }
      minEarlyDays = parsedMin;
      title = parts.slice(2).join(' | ').trim();
    } else {
      title = parts.slice(1).join(' | ').trim();
    }

    if (
      !Number.isSafeInteger(rewardValue) ||
      rewardValue <= 0 ||
      (reward === 'promo_code' && rewardValue > 100) ||
      !title
    ) {
      return {
        status: 'retry',
        promptText: buildAdminPromptScreen({
          emoji: '⚠️',
          title: isFa ? 'ورودی نامعتبر' : 'Invalid Input',
          body:
            trigger === 'early_renewal'
              ? isFa
                ? 'مقدار عدد صحیح مثبت و عنوان معتبر بفرستید: `مقدار | حداقل_روز | عنوان`'
                : 'Send positive integer value, min days, and title: `value | minDays | title`'
              : isFa
                ? 'مقدار عدد صحیح مثبت و عنوان معتبر بفرستید: `مقدار | عنوان`'
                : 'Send positive integer value and title: `value | title`',
        }),
        keyboard: adminInputCancelKeyboard(ctx),
      };
    }

    try {
      const created = await svc.createGift({
        title,
        triggerType: trigger,
        ...(minEarlyDays !== null ? { minEarlyDays } : {}),
        rewardType: reward,
        rewardValue,
        ...(reward === 'promo_code'
          ? { promoDiscountType: 'discount_percent' as const, promoValidDays: 30 }
          : {}),
        active: true,
      });
      await ctx.services.userService
        .recordAdminAction({
          actorTelegramId: ctx.from!.id,
          action: 'admin_create_purchase_gift',
          entityType: 'purchase_gift',
          entityId: created.id,
          metadata: { trigger, reward, rewardValue, source: 'telegram' },
        })
        .catch(() => {});
      return {
        status: 'done',
        redirectRoute: `adm:pgft:v:${created.id}`,
        notice: {
          tone: 'success',
          text: isFa ? 'پیشنهاد هدیه جدید با موفقیت ساخته شد.' : 'Gift offer created successfully.',
        },
      };
    } catch (err) {
      return {
        status: 'retry',
        promptText: buildAdminPromptScreen({
          emoji: '⚠️',
          title: isFa ? 'خطا در ثبت هدیه' : 'Could Not Create Gift',
          body: escapeTelegramMarkdown(err instanceof Error ? err.message : 'INVALID_GIFT_INPUT'),
        }),
        keyboard: adminInputCancelKeyboard(ctx),
      };
    }
  });
}
