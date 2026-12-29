/**
 * Unified Telegram checkout & shortfall screen renderer.
 *
 * Centralizes purchase, custom-volume, and renewal review screens so catalog
 * discounts, promo codes (including `gift_gb`), wallet balance projections,
 * `on_hold` activation notices, and renewal rollover previews stay consistent
 * across every Telegram flow.
 */
import { InlineKeyboard } from 'grammy';
import type { ConversationContext } from './types.js';
import type { ResolvedCatalogDiscount } from '../domain/services/CatalogDiscountService.js';
import type { PurchasePromoType } from '../domain/services/PromoService.js';
import { formatRemainingDiscountDuration } from '../domain/services/PricingService.js';
import { normalizeDataLimit } from '../domain/services/TrafficLimit.js';
import { computePurchaseShortfall } from '../domain/services/WalletSupport.js';
import { formatPackageButtonLabel, localizedNumber, resolveContextLocale, t } from './locale.js';
import { buildUserScreen, type UserScreenField, type UserScreenSection } from './designSystem.js';
import { escapeTelegramMarkdown, sanitizeTelegramInlineCode } from './rendering.js';
import { formatTelegramConfigRef } from '../domain/services/TelegramFormatting.js';

export interface RolloverPreview {
  enabled: boolean;
  currentRemainingGb?: number | null;
  currentRemainingDays?: number | null;
  projectedTotalGb?: number | null;
  projectedTotalDays?: number | null;
}

export interface UnifiedCheckoutPromo {
  code: string;
  type?: PurchasePromoType;
  discountAmount?: number;
  bonusGb?: number;
}

export interface UnifiedCheckoutViewModel {
  mode: 'purchase' | 'renewal';
  packageName: string;
  gbAmount: number;
  durationDays: number;
  /** Optional exact hourly duration (1..720h) for hourly packages. */
  durationHours?: number;
  /** Optional pre-invoice note configured on the package. */
  checkoutNote?: string;
  /** True when the package's special `firstPurchasePrice` was applied. */
  firstPurchaseApplied?: boolean;
  /** Final amount charged to the wallet after catalog discount & promo. */
  finalAmount: number;
  /** Price before catalog discount (optional; defaults to effectivePrice or finalAmount). */
  originalPrice?: number;
  /** Price after catalog discount, before promo. */
  effectivePrice?: number;
  pricePerGb?: number;
  walletAvailableBalance?: number;
  creditLimit?: number;
  groupLabel?: string | null;
  groupDiscountPercent?: number;
  groupDiscountAmount?: number;
  serviceUsername?: string;
  serviceLabel?: string | null;
  requestedUsername?: string;
  startOnFirstUse?: boolean;
  useNextPlan?: boolean;
  rollover?: RolloverPreview;
  catalogDiscount?: ResolvedCatalogDiscount;
  promo?: UnifiedCheckoutPromo;
  /** When an admin renews/buys on behalf of another user, identifies whose wallet is debited. */
  actingForTelegramId?: number;
}

export interface InsufficientBalanceViewModel {
  packagePrice: number;
  balance: number;
  creditLimit?: number;
  includePromoHint?: boolean;
  /** When an admin acts on behalf of another user, shows user-targeted wallet guidance. */
  actingForTelegramId?: number;
}

const BYTES_PER_GB = 1024 ** 3;

/**
 * Compute a display-only rollover preview from observed service traffic and expiry.
 */
export function computeRolloverPreview(input: {
  enabled: boolean;
  addedGb: number;
  addedDays: number;
  addedHours?: number;
  dataLimitBytes?: number | null;
  usedTrafficBytes?: number | null;
  expireTimestampSec?: number | null;
  status?: string | null;
  onHoldExpireDurationSec?: number | null;
  nowMs?: number;
}): RolloverPreview {
  if (!input.enabled) {
    return { enabled: false };
  }

  const normalizedLimit = normalizeDataLimit(input.dataLimitBytes) ?? null;
  let currentRemainingGb: number | null = null;
  let projectedTotalGb: number | null = null;
  if (normalizedLimit !== null && normalizedLimit > 0) {
    const used =
      typeof input.usedTrafficBytes === 'number' && Number.isFinite(input.usedTrafficBytes)
        ? Math.max(0, input.usedTrafficBytes)
        : 0;
    const remBytes = Math.max(0, normalizedLimit - used);
    currentRemainingGb = Number((remBytes / BYTES_PER_GB).toFixed(1));
    projectedTotalGb = Number((currentRemainingGb + input.addedGb).toFixed(1));
  }

  const nowSec = Math.floor((input.nowMs ?? Date.now()) / 1000);
  let currentRemainingSec: number | null = null;
  if (input.status === 'on_hold') {
    const onHoldSec = input.onHoldExpireDurationSec;
    if (typeof onHoldSec === 'number' && Number.isFinite(onHoldSec) && onHoldSec > 0) {
      currentRemainingSec = onHoldSec;
    }
  } else if (
    typeof input.expireTimestampSec === 'number' &&
    Number.isFinite(input.expireTimestampSec)
  ) {
    currentRemainingSec = Math.max(0, input.expireTimestampSec - nowSec);
  }

  const currentRemainingDays =
    currentRemainingSec !== null
      ? currentRemainingSec > 0
        ? Math.ceil(currentRemainingSec / 86_400)
        : 0
      : null;

  const addedSec =
    typeof input.addedHours === 'number' &&
    Number.isFinite(input.addedHours) &&
    input.addedHours > 0
      ? input.addedHours * 3_600
      : Math.max(0, input.addedDays) * 86_400;

  const projectedTotalDays =
    currentRemainingSec !== null
      ? Math.max(0, Math.ceil((currentRemainingSec + addedSec) / 86_400))
      : null;

  return {
    enabled: true,
    currentRemainingGb,
    currentRemainingDays,
    projectedTotalGb,
    projectedTotalDays,
  };
}

/**
 * Format a compact mobile-safe Telegram button label for a package, avoiding
 * truncation when a catalog discount is active.
 */
export function formatCompactDiscountedPackageLabel(
  ctx: ConversationContext,
  pkg: {
    id: string;
    name: string;
    price: number;
    gbAmount?: number;
    durationDays?: number;
    durationHours?: number;
  },
  options: {
    effectivePrice: number;
    tag?: string;
    catalogDiscount?: ResolvedCatalogDiscount;
  }
): string {
  const tag = options.tag ?? '';
  const hasCatalogDiscount = Boolean(
    options.catalogDiscount && options.catalogDiscount.discountAmount > 0
  );

  if (!hasCatalogDiscount || !options.catalogDiscount) {
    return formatPackageButtonLabel(ctx, pkg, {
      effectivePrice: options.effectivePrice,
      tag,
    });
  }

  const discountPct =
    options.catalogDiscount.originalPrice > 0
      ? Math.round(
          (options.catalogDiscount.discountAmount / options.catalogDiscount.originalPrice) * 100
        )
      : 0;
  const discountTag = `${tag}🔥 `;
  const baseLabel = formatPackageButtonLabel(ctx, pkg, {
    effectivePrice: options.effectivePrice,
    tag: discountTag,
  });

  if (discountPct > 0) {
    const locale = resolveContextLocale(ctx);
    const pctText =
      locale === 'fa'
        ? `-${localizedNumber(discountPct, ctx)}٪`
        : `-${localizedNumber(discountPct, ctx)}%`;
    return `${baseLabel} (${pctText})`;
  }
  return baseLabel;
}

/**
 * Build the unified purchase or renewal checkout review screen.
 */
export function buildUnifiedCheckoutScreen(
  ctx: ConversationContext,
  input: UnifiedCheckoutViewModel
): string {
  const renewal = input.mode === 'renewal';
  const currency = t(ctx, 'currency_toman');
  const gbUnit = t(ctx, 'traffic_unit_gb');
  const daysUnit = t(ctx, 'days_unit');
  const locale = resolveContextLocale(ctx);

  const bonusGb = Math.max(0, input.promo?.bonusGb ?? 0);
  const totalGb = input.gbAmount + bonusGb;
  const computedUnitPrice =
    input.pricePerGb ?? (totalGb > 0 ? Math.round(input.finalAmount / totalGb) : input.finalAmount);

  const packageFields: UserScreenField[] = [];
  if (input.serviceUsername) {
    packageFields.push({
      label: t(ctx, 'checkout_service_label'),
      value: formatTelegramConfigRef(input.serviceUsername, input.serviceLabel),
    });
  }
  if (input.requestedUsername) {
    packageFields.push({
      label: t(ctx, 'checkout_custom_name_label'),
      value: `\`${sanitizeTelegramInlineCode(input.requestedUsername)}\``,
    });
  }
  packageFields.push({
    label: t(ctx, renewal ? 'renewal_success_package_label' : 'checkout_package_label'),
    value: escapeTelegramMarkdown(input.packageName),
  });
  packageFields.push({
    label: t(ctx, 'checkout_traffic_label'),
    value: `${localizedNumber(input.gbAmount, ctx)} ${gbUnit}`,
  });
  if (bonusGb > 0) {
    packageFields.push({
      label: t(ctx, 'checkout_total_gb_label'),
      value: `*${localizedNumber(totalGb, ctx)}* ${gbUnit}`,
    });
  }
  packageFields.push({
    label: t(ctx, 'checkout_duration_label'),
    value:
      typeof input.durationHours === 'number' && input.durationHours > 0
        ? `${localizedNumber(input.durationHours, ctx)} ${t(ctx, 'hours_unit')}`
        : `${localizedNumber(input.durationDays, ctx)} ${daysUnit}`,
  });
  packageFields.push({
    label: t(ctx, 'checkout_unit_price_label'),
    value: `${localizedNumber(computedUnitPrice, ctx)} ${currency}`,
  });

  if (input.firstPurchaseApplied) {
    packageFields.push({
      value: t(ctx, 'checkout_first_purchase_badge'),
    });
  }

  if (input.checkoutNote && input.checkoutNote.trim().length > 0) {
    packageFields.push({
      emoji: '📝',
      label: t(ctx, 'checkout_note_label'),
      value: escapeTelegramMarkdown(input.checkoutNote.trim()),
    });
  }

  if (!renewal && input.startOnFirstUse) {
    packageFields.push({
      emoji: '⏳',
      label: t(ctx, 'checkout_on_hold_label'),
      value: t(ctx, 'checkout_on_hold_notice'),
    });
  }

  if (renewal && input.useNextPlan) {
    packageFields.push({
      emoji: '⏭️',
      label: t(ctx, 'renewal_next_plan_label'),
      value: t(ctx, 'renewal_next_plan_notice'),
    });
  } else if (renewal && input.rollover?.enabled) {
    const hasNumericGb =
      typeof input.rollover.currentRemainingGb === 'number' &&
      input.rollover.currentRemainingGb > 0 &&
      typeof input.rollover.projectedTotalGb === 'number';
    const hasNumericDays =
      typeof input.rollover.currentRemainingDays === 'number' &&
      input.rollover.currentRemainingDays > 0 &&
      typeof input.rollover.projectedTotalDays === 'number';

    if (hasNumericGb || hasNumericDays) {
      const parts: string[] = [];
      if (hasNumericGb) {
        parts.push(
          t(ctx, 'renewal_rollover_preview_gb', {
            current: localizedNumber(input.rollover.currentRemainingGb!, ctx),
            added: localizedNumber(totalGb, ctx),
            total: localizedNumber(input.rollover.projectedTotalGb! + bonusGb, ctx),
          })
        );
      }
      if (hasNumericDays) {
        if (input.durationHours && input.durationHours > 0) {
          const isFa = resolveContextLocale(ctx) === 'fa';
          const hVal = localizedNumber(input.durationHours, ctx);
          parts.push(
            isFa
              ? `${localizedNumber(input.rollover.currentRemainingDays!, ctx)} روز + ${hVal} ساعت`
              : `${localizedNumber(input.rollover.currentRemainingDays!, ctx)}d + ${hVal}h`
          );
        } else {
          parts.push(
            t(ctx, 'renewal_rollover_preview_days', {
              current: localizedNumber(input.rollover.currentRemainingDays!, ctx),
              added: localizedNumber(input.durationDays, ctx),
              total: localizedNumber(input.rollover.projectedTotalDays!, ctx),
            })
          );
        }
      }
      packageFields.push({
        emoji: '♻️',
        label: t(ctx, 'renewal_rollover_label'),
        value: `${t(ctx, 'renewal_rollover_notice')}\n${parts.join(' · ')}`,
      });
    } else {
      packageFields.push({
        emoji: '♻️',
        label: t(ctx, 'renewal_rollover_label'),
        value: t(ctx, 'renewal_rollover_notice'),
      });
    }
  }

  const sections: UserScreenSection[] = [
    {
      title: t(ctx, 'checkout_package_section'),
      fields: packageFields,
    },
  ];

  if (input.groupDiscountAmount && input.groupDiscountAmount > 0) {
    sections.push({
      emoji: '🏷️',
      title: input.groupLabel
        ? `${t(ctx, 'checkout_group_discount_section')} (${escapeTelegramMarkdown(input.groupLabel)})`
        : t(ctx, 'checkout_group_discount_section'),
      fields: [
        ...(input.originalPrice !== undefined
          ? [
              {
                label: t(ctx, 'checkout_original_price_label'),
                value: `${localizedNumber(input.originalPrice, ctx)} ${currency}`,
              },
            ]
          : []),
        {
          label: t(ctx, 'checkout_group_discount_label'),
          value: `-${localizedNumber(input.groupDiscountAmount, ctx)} ${currency}${
            input.groupDiscountPercent
              ? ` (${localizedNumber(input.groupDiscountPercent, ctx)}${locale === 'fa' ? '٪' : '%'})`
              : ''
          }`,
        },
      ],
    });
  }

  const catalogDiscount = input.catalogDiscount;
  if (catalogDiscount && catalogDiscount.discountAmount > 0) {
    sections.push({
      emoji: '🔥',
      title: t(ctx, 'checkout_catalog_discount_label', {
        name: escapeTelegramMarkdown(catalogDiscount.activeDiscountTitle ?? ''),
      }),
      fields: [
        {
          label: t(ctx, 'checkout_original_price_label'),
          value: `${localizedNumber(catalogDiscount.originalPrice, ctx)} ${currency}`,
        },
        {
          label: t(ctx, 'checkout_effective_price_label'),
          value: t(ctx, 'shop_discount_price_line', {
            price: localizedNumber(catalogDiscount.originalPrice, ctx),
            amount: localizedNumber(catalogDiscount.effectivePrice, ctx),
            currency,
          }),
        },
        {
          label: t(ctx, 'checkout_savings_label'),
          value: `${localizedNumber(catalogDiscount.discountAmount, ctx)} ${currency}`,
        },
        ...(catalogDiscount.discountExpiresAt
          ? [
              {
                emoji: '⏳',
                value: t(ctx, 'shop_discount_time_remaining', {
                  remaining: formatRemainingDiscountDuration(
                    catalogDiscount.discountExpiresAt,
                    locale
                  ),
                }),
              },
            ]
          : []),
      ],
    });
  }

  if (input.promo?.code) {
    const promoDiscountAmount =
      input.promo.discountAmount ??
      Math.max(
        0,
        (input.effectivePrice ?? input.originalPrice ?? input.finalAmount) - input.finalAmount
      );
    const promoFields: UserScreenField[] = [
      {
        label: t(ctx, 'shop_promo_section'),
        value: `\`${sanitizeTelegramInlineCode(input.promo.code)}\``,
      },
    ];
    if (promoDiscountAmount > 0) {
      promoFields.push({
        label: t(ctx, 'checkout_discount_label'),
        value: `${localizedNumber(promoDiscountAmount, ctx)} ${currency}`,
      });
    }
    if (bonusGb > 0) {
      promoFields.push({
        label: t(ctx, 'checkout_bonus_gb_label'),
        value: `+${localizedNumber(bonusGb, ctx)} ${gbUnit}`,
      });
    }
    sections.push({
      emoji: '🎟️',
      title: t(ctx, 'checkout_promo_section'),
      fields: promoFields,
    });
  }

  if (input.walletAvailableBalance !== undefined) {
    const creditLimit = Math.max(0, input.creditLimit ?? 0);
    const projectedBalance = input.walletAvailableBalance - input.finalAmount;
    const remainingPurchasingPower = Math.max(0, projectedBalance + creditLimit);
    const walletFields: UserScreenField[] = [
      {
        label: t(ctx, 'checkout_wallet_balance_label'),
        value: `${localizedNumber(input.walletAvailableBalance, ctx)} ${currency}`,
      },
    ];
    if (creditLimit > 0) {
      walletFields.push({
        label: t(ctx, 'wallet_credit_limit_label'),
        value: `${localizedNumber(creditLimit, ctx)} ${currency}`,
      });
    }
    walletFields.push({
      label:
        projectedBalance < 0
          ? t(ctx, 'checkout_projected_debt_label')
          : t(ctx, 'checkout_remaining_balance_label'),
      value: `${localizedNumber(projectedBalance < 0 ? Math.abs(projectedBalance) : projectedBalance, ctx)} ${currency}`,
    });
    if (creditLimit > 0) {
      walletFields.push({
        label: t(ctx, 'checkout_remaining_credit_label'),
        value: `${localizedNumber(remainingPurchasingPower, ctx)} ${currency}`,
      });
    }
    sections.push({
      title: t(ctx, 'checkout_wallet_section'),
      fields: walletFields,
    });
  }

  const footerNote = input.actingForTelegramId
    ? `${t(ctx, 'admin_renew_acting_for_user_notice', { telegram_id: String(input.actingForTelegramId) })}\n${t(ctx, renewal ? 'checkout_confirmation_hint' : 'purchase_confirmation_hint')}`
    : t(ctx, renewal ? 'checkout_confirmation_hint' : 'purchase_confirmation_hint');

  return buildUserScreen({
    emoji: renewal ? '🔄' : '🧾',
    title: t(ctx, renewal ? 'renewal_review_title' : 'purchase_review_title'),
    subtitle: t(ctx, renewal ? 'renewal_review_subtitle' : 'purchase_review_subtitle'),
    primary: {
      label: t(ctx, 'checkout_total_label'),
      value: `${localizedNumber(input.finalAmount, ctx)} ${currency}`,
      emphasizeValue: true,
    },
    sections,
    footer: footerNote,
  });
}

/**
 * Build the unified insufficient-balance screen showing exact shortfall,
 * package total, and current available balance.
 */
export function buildUnifiedInsufficientBalanceScreen(
  ctx: ConversationContext,
  input: InsufficientBalanceViewModel
): string {
  const creditLimit = Math.max(0, input.creditLimit ?? 0);
  const purchasingPower = Math.max(0, input.balance + creditLimit);
  const deficit = computePurchaseShortfall(input.packagePrice, input.balance, creditLimit);
  const currency = t(ctx, 'currency_toman');
  const footerParts = [
    input.actingForTelegramId
      ? t(ctx, 'admin_renew_insufficient_balance_hint', {
          telegram_id: String(input.actingForTelegramId),
        })
      : t(ctx, 'insufficient_balance_continue_hint'),
  ];
  if (input.includePromoHint) {
    footerParts.push(t(ctx, 'insufficient_balance_promo_hint'));
  }

  const walletFields: UserScreenField[] = [
    ...(input.actingForTelegramId
      ? [
          {
            label: t(ctx, 'admin_receipt_user_label'),
            value: `\`${input.actingForTelegramId}\``,
          },
        ]
      : []),
    {
      label: t(ctx, 'insufficient_balance_price_label'),
      value: `${localizedNumber(input.packagePrice, ctx)} ${currency}`,
    },
    {
      label: t(ctx, 'insufficient_balance_balance_label'),
      value: `${localizedNumber(input.balance, ctx)} ${currency}`,
    },
  ];
  if (creditLimit > 0) {
    walletFields.push(
      {
        label: t(ctx, 'wallet_credit_limit_label'),
        value: `${localizedNumber(creditLimit, ctx)} ${currency}`,
      },
      {
        label: t(ctx, 'wallet_purchasing_power_label'),
        value: `${localizedNumber(purchasingPower, ctx)} ${currency}`,
      }
    );
  }

  return buildUserScreen({
    emoji: '💳',
    title: t(ctx, 'insufficient_balance_title'),
    subtitle: t(ctx, 'insufficient_balance_subtitle'),
    primary: {
      emoji: '🔻',
      label: t(ctx, 'insufficient_balance_deficit_label'),
      value: `${localizedNumber(deficit, ctx)} ${currency}`,
      emphasizeValue: true,
    },
    sections: [
      {
        title: t(ctx, 'insufficient_balance_wallet_section'),
        fields: walletFields,
      },
    ],
    footer: footerParts.join('\n'),
  });
}

/**
 * Build the unified insufficient-balance action keyboard (Top-up, optional Promo, Back).
 */
export function buildInsufficientBalanceKeyboard(
  ctx: ConversationContext,
  options: {
    backLabelKey: string;
    backCallback: string;
    promoCallback?: string;
    topupCallback?: string | null;
    topupLabelKey?: string;
  }
): InlineKeyboard {
  const kb = new InlineKeyboard();
  const topupCallback =
    options.topupCallback === undefined ? 'topup:direct' : options.topupCallback;
  if (topupCallback) {
    kb.text(t(ctx, options.topupLabelKey ?? 'direct_topup_button'), topupCallback).row();
  }
  if (options.promoCallback) {
    kb.text(t(ctx, 'shop_apply_promo_button'), options.promoCallback).row();
  }
  kb.text(t(ctx, options.backLabelKey), options.backCallback);
  return kb;
}
