import { InlineKeyboard } from 'grammy';
import type { ConversationContext, MyConversation } from '../../types.js';
import { localizedNumber, normalizeInputDigits, t } from '../../locale.js';
import {
  buildUserEmptyState,
  buildUserPromptScreen,
  buildUserScreen,
  promptInConversation,
  replyInConversation,
  waitForTextOrCallbackInput,
} from '../../ui.js';
import { normalizeCustomServiceName } from '../../../domain/services/ConfigService.js';
import type { ResolvedCatalogDiscount } from '../../../domain/services/CatalogDiscountService.js';
import {
  parseVolumePricingTiersJson,
  resolveEffectiveCustomPerGbRate,
} from '../../../domain/services/PricingService.js';
import { safeGetEffectiveUserPolicy } from '../../../domain/services/UserGroupService.js';
import { customVolumeEnabled } from '../../../domain/services/FeatureSettings.js';
import {
  buildUnifiedCheckoutScreen,
  type RolloverPreview,
  type UnifiedCheckoutPromo,
} from '../../checkoutRenderer.js';

export async function requireCustomVolume(
  conversation: MyConversation,
  ctx: ConversationContext,
  clearRenewalSession = false
): Promise<boolean> {
  const enabled = await conversation.external((outsideCtx) => {
    const isEnabled =
      !!outsideCtx.services && customVolumeEnabled(outsideCtx.services.translationService);
    if (!isEnabled && clearRenewalSession) {
      outsideCtx.session.renewConfigId = undefined;
      outsideCtx.session.renewConfigUsername = undefined;
    }
    return isEnabled;
  });
  if (!enabled) {
    await replyInConversation(conversation, ctx, t(ctx, 'custom_volume_unavailable'));
  }
  return enabled;
}

export function customPackageName(
  ctx: ConversationContext,
  gbAmount: number,
  durationDays: number
): string {
  return t(ctx, 'custom_package_name', {
    gb: localizedNumber(gbAmount, ctx),
    days: localizedNumber(durationDays, ctx),
  });
}

const CUSTOM_GB_PRESETS = [10, 20, 30, 50, 100, 200] as const;

export function getCustomVolumeBounds(ctx: ConversationContext): { minGb: number; maxGb: number } {
  const ts = ctx.services?.translationService;
  const rawMin = typeof ts?.getSettingNum === 'function' ? ts.getSettingNum('custom_min_gb', 5) : 5;
  const rawMax =
    typeof ts?.getSettingNum === 'function' ? ts.getSettingNum('custom_max_gb', 500) : 500;
  const minGb = Number.isSafeInteger(rawMin) && rawMin >= 1 && rawMin <= 10_000 ? rawMin : 5;
  const maxGb =
    Number.isSafeInteger(rawMax) && rawMax >= minGb && rawMax <= 10_000
      ? rawMax
      : Math.max(minGb, 500);
  return { minGb, maxGb };
}

export async function promptCustomVolumeGb(
  conversation: MyConversation,
  ctx: ConversationContext,
  options: { cancelDestination?: 'home' | 'shop' | 'wallet'; targetTelegramId?: number } = {}
): Promise<number | undefined> {
  const config = await conversation.external(async (outsideCtx) => {
    const targetCtx = outsideCtx ?? ctx;
    const ts = targetCtx.services?.translationService;
    const bounds = getCustomVolumeBounds(targetCtx);
    const days = customDurationDays(targetCtx);
    const basePricePerGb =
      typeof ts?.getSettingNum === 'function' ? ts.getSettingNum('price_per_gb', 5000) : 5000;
    const userPolicy = await safeGetEffectiveUserPolicy(
      targetCtx.services?.userGroupService,
      options.targetTelegramId ?? targetCtx.from?.id
    );
    const hasGroupCustomRate =
      userPolicy.customPricePerGb !== null || userPolicy.customPricePerDay !== null;
    const pricePerGb = resolveEffectiveCustomPerGbRate(basePricePerGb, userPolicy);
    const rawTiers = hasGroupCustomRate
      ? '[]'
      : typeof ts?.getSetting === 'function'
        ? ts.getSetting('volume_pricing_tiers_json', '[]')
        : '[]';
    const tiers = (parseVolumePricingTiersJson(rawTiers) ?? [])
      .slice()
      .sort((a, b) => a.minGb - b.minGb);
    return { ...bounds, days, pricePerGb, tiers };
  });

  const { minGb, maxGb, days, pricePerGb, tiers } = config;
  const gbUnit = t(ctx, 'traffic_unit_gb');
  const presets = CUSTOM_GB_PRESETS.filter((gb) => gb >= minGb && gb <= maxGb);

  const keyboard = new InlineKeyboard();
  for (let i = 0; i < presets.length; i += 3) {
    const row = presets.slice(i, i + 3);
    for (const gb of row) {
      keyboard.text(`${localizedNumber(gb, ctx)} ${gbUnit}`, `cv_preset:${gb}`);
    }
    keyboard.row();
  }
  keyboard.text(t(ctx, 'menu_cancel'), 'conversation:cancel');

  const sections = [
    {
      bullet: '',
      fields: [
        {
          emoji: '💰',
          value: t(ctx, 'custom_volume_rate_info', {
            price: localizedNumber(pricePerGb, ctx),
            days: localizedNumber(days, ctx),
          }),
        },
      ],
    },
    ...(tiers.length > 0
      ? [
          {
            emoji: '💎',
            title: t(ctx, 'custom_volume_tiers_section'),
            fields: tiers.map((tier) => ({
              value:
                tier.discountPercent !== undefined
                  ? t(ctx, 'custom_volume_tier_percent', {
                      min: localizedNumber(tier.minGb, ctx),
                      percent: localizedNumber(tier.discountPercent, ctx),
                    })
                  : t(ctx, 'custom_volume_tier_price', {
                      min: localizedNumber(tier.minGb, ctx),
                      price: localizedNumber(tier.pricePerGb ?? pricePerGb, ctx),
                    }),
            })),
          },
        ]
      : []),
  ];

  const promptText = buildUserScreen({
    emoji: '✏️',
    title: t(ctx, 'custom_volume_title'),
    subtitle: t(ctx, 'custom_volume_subtitle'),
    sections,
    footer: t(ctx, 'custom_volume_range_hint', {
      min: localizedNumber(minGb, ctx),
      max: localizedNumber(maxGb, ctx),
    }),
  });

  await promptInConversation(conversation, ctx, promptText, {
    parse_mode: 'Markdown',
    reply_markup: keyboard,
  });

  for (;;) {
    const input = await waitForTextOrCallbackInput(
      conversation,
      ['cv_preset:'],
      options.cancelDestination ?? 'home'
    );
    if (!input) return undefined;

    let val: number;
    if (input.type === 'callback') {
      val = Number(input.data.slice('cv_preset:'.length));
    } else {
      const trimmed = normalizeInputDigits(input.text).trim();
      if (!/^[1-9]\d*$/.test(trimmed)) {
        await promptInConversation(
          conversation,
          ctx,
          buildUserEmptyState('⚠️', t(ctx, 'custom_volume_title'), t(ctx, 'custom_gb_invalid')),
          { parse_mode: 'Markdown', reply_markup: keyboard }
        );
        continue;
      }
      val = Number(trimmed);
    }

    if (!Number.isSafeInteger(val) || val < minGb || val > maxGb) {
      await promptInConversation(
        conversation,
        ctx,
        buildUserEmptyState(
          '⚠️',
          t(ctx, 'custom_volume_title'),
          t(ctx, 'custom_gb_invalid_range', {
            min: localizedNumber(minGb, ctx),
            max: localizedNumber(maxGb, ctx),
          })
        ),
        { parse_mode: 'Markdown', reply_markup: keyboard }
      );
      continue;
    }

    return val;
  }
}

export type CustomNamePromptResult =
  { kind: 'custom'; name: string } | { kind: 'random' } | { kind: 'cancel' };

export async function promptCustomServiceName(
  conversation: MyConversation,
  ctx: ConversationContext
): Promise<CustomNamePromptResult> {
  const keyboard = new InlineKeyboard()
    .text(t(ctx, 'custom_name_random_button'), 'custom_name:random')
    .row()
    .text(t(ctx, 'menu_cancel'), 'conversation:cancel');

  await promptInConversation(
    conversation,
    ctx,
    buildUserPromptScreen(
      '🏷️',
      t(ctx, 'custom_name_prompt_title'),
      t(ctx, 'custom_name_prompt_body'),
      t(ctx, 'custom_name_prompt_subtitle')
    ),
    { parse_mode: 'Markdown', reply_markup: keyboard }
  );

  for (;;) {
    const input = await waitForTextOrCallbackInput(conversation, ['custom_name:random']);
    if (!input) return { kind: 'cancel' };
    if (input.type === 'callback' && input.data === 'custom_name:random') {
      return { kind: 'random' };
    }
    if (input.type === 'text') {
      const normalized = normalizeCustomServiceName(input.text);
      if (normalized) {
        return { kind: 'custom', name: normalized };
      }
      await promptInConversation(
        conversation,
        ctx,
        buildUserEmptyState(
          '⚠️',
          t(ctx, 'custom_name_prompt_title'),
          t(ctx, 'custom_name_invalid')
        ),
        { parse_mode: 'Markdown', reply_markup: keyboard }
      );
    }
  }
}

export function buildCustomCheckoutScreen(
  ctx: ConversationContext,
  input: {
    mode: 'purchase' | 'renewal';
    username?: string;
    requestedUsername?: string;
    gbAmount: number;
    durationDays: number;
    amount: number;
    pricePerGb: number;
    walletAvailableBalance?: number;
    creditLimit?: number;
    groupLabel?: string | null;
    groupDiscountPercent?: number;
    groupDiscountAmount?: number;
    originalPrice?: number;
    startOnFirstUse?: boolean;
    promoCode?: string;
    promo?: UnifiedCheckoutPromo;
    rolloverEnabled?: boolean;
    rollover?: RolloverPreview;
    catalogDiscount?: ResolvedCatalogDiscount;
    actingForTelegramId?: number;
  }
): string {
  return buildUnifiedCheckoutScreen(ctx, {
    mode: input.mode,
    packageName: customPackageName(ctx, input.gbAmount, input.durationDays),
    gbAmount: input.gbAmount,
    durationDays: input.durationDays,
    finalAmount: input.amount,
    originalPrice: input.originalPrice ?? input.catalogDiscount?.originalPrice,
    effectivePrice: input.catalogDiscount?.effectivePrice,
    pricePerGb: input.pricePerGb,
    walletAvailableBalance: input.walletAvailableBalance,
    creditLimit: input.creditLimit,
    groupLabel: input.groupLabel,
    groupDiscountPercent: input.groupDiscountPercent,
    groupDiscountAmount: input.groupDiscountAmount,
    serviceUsername: input.username,
    requestedUsername: input.requestedUsername,
    startOnFirstUse: input.startOnFirstUse,
    actingForTelegramId: input.actingForTelegramId,
    rollover: input.rollover ?? (input.rolloverEnabled ? { enabled: true } : undefined),
    catalogDiscount: input.catalogDiscount,
    promo: input.promo ?? (input.promoCode ? { code: input.promoCode } : undefined),
  });
}

// ── Shared helper ─────────────────────────────────────────────────────────────

export function customDurationDays(ctx: ConversationContext): number {
  const configured =
    ctx.services?.translationService.getSettingNum('custom_default_days', 30) ?? 30;
  if (!Number.isSafeInteger(configured) || configured <= 0) return 30;
  return Math.min(configured, 3_650);
}
