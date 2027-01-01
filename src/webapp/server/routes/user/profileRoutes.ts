import type { FastifyInstance } from 'fastify';
import { sealSmartConnectToken } from '../connectRedirectRoutes.js';
import {
  detectIranianBankName,
  normalizeCardNumber,
  parseBankCardsJson,
} from '../../../../domain/services/PaymentService.js';
import { parseVolumePricingTiersJson } from '../../../../domain/services/PricingService.js';
import {
  customVolumeEnabled,
  forappOrderExpiryMinutes,
  isCustomServiceNameAllowed,
  nowpaymentsCashbackPercent,
  nowpaymentsManualUsdRateToman,
  nowpaymentsMaxAmountToman,
  nowpaymentsMinAmountToman,
  onHoldDefaultEnabled,
  renewalRolloverEnabled,
  requirePhoneForTrial,
  uniqueTopupAmountEnabled,
  walletTransferEnabled,
  walletTransferMinAmount,
} from '../../../../domain/services/FeatureSettings.js';
import {
  formatPaymentOrderShortId,
  parseOrderMetadataObject,
} from '../../../../domain/services/AutomatedPaymentService.js';
import type { ContactVerificationService } from '../../../../domain/services/ContactVerificationService.js';
import { mapInventoryReasonToCode } from '../../../../domain/services/InventoryService.js';
import { TutorialService } from '../../../../domain/services/TutorialService.js';
import { safeGetEffectiveUserPolicy } from '../../../../domain/services/UserGroupService.js';
import { sendWebAppConfigArtifact } from '../../../../telegram/webappNotifications.js';
import { getAppVersionInfo, toPublicAppVersion } from '../../../../infra/appVersion.js';
import {
  resolveSupportInfoForUser,
  resolveUserLocale,
  type UserRateLimitConfigs,
  type UserRoutesOptions,
} from './shared.js';
import { buildUserConfigsPayload } from './configRoutes.js';
import { buildUserTransactionsPayload } from './walletRoutes.js';

async function resolveUsdRateWithTimeout(
  resolveFn: () => Promise<{ rateToman: number }>,
  fallbackRate: number,
  timeoutMs = 1_500
): Promise<number> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const resolved = await Promise.race([
      resolveFn(),
      new Promise<null>((resolve) => {
        timer = setTimeout(() => resolve(null), timeoutMs);
      }),
    ]);
    return resolved?.rateToman ?? fallbackRate;
  } catch {
    return fallbackRate;
  } finally {
    if (timer) clearTimeout(timer);
  }
}

async function buildUserProfilePayload(
  telegramId: number,
  options: UserRoutesOptions,
  contactVerificationService: ContactVerificationService,
  preloadedProfile?: Awaited<ReturnType<UserRoutesOptions['userService']['findProfile']>>
) {
  let profile = preloadedProfile ?? (await options.userService.findProfile(String(telegramId)));
  if (!profile) {
    await options.walletService.getOrCreateUser(telegramId);
    profile = await options.userService.findProfile(String(telegramId));
  }

  if (!profile) {
    return null;
  }

  const ts = options.translationService;
  const isNowPaymentsEnabled = Boolean(options.automatedPaymentService?.isNowPaymentsEnabled?.());
  const manualUsdRate = ts ? nowpaymentsManualUsdRateToman(ts) : 80_000;

  // Run independent DB & external-rate lookups concurrently instead of serially
  const [
    locale,
    userPolicy,
    pendingReceiptRow,
    npUsdRate,
    activeOrderRow,
    phoneFlags,
    inventoryAvail,
    wheelStatus,
    refStats,
    cardUsageOrSelected,
    cardEligibility,
  ] = await Promise.all([
    resolveUserLocale(telegramId, options),
    safeGetEffectiveUserPolicy(options.userGroupService, telegramId),
    options.walletService.getPendingReceiptForUser
      ? options.walletService.getPendingReceiptForUser(telegramId).catch(() => null)
      : Promise.resolve(null),
    isNowPaymentsEnabled &&
    typeof options.automatedPaymentService?.resolveUsdToTomanRate === 'function'
      ? resolveUsdRateWithTimeout(
          () => options.automatedPaymentService!.resolveUsdToTomanRate(),
          manualUsdRate
        )
      : Promise.resolve(manualUsdRate),
    typeof options.automatedPaymentService?.getActivePendingOrderForUser === 'function'
      ? options.automatedPaymentService.getActivePendingOrderForUser(telegramId).catch(() => null)
      : Promise.resolve(null),
    Promise.all([
      contactVerificationService.shouldRequirePhoneForPurchase(telegramId, ts),
      contactVerificationService.isUserPhoneVerified(telegramId),
      contactVerificationService.shouldRequirePhoneForTrial(telegramId, ts),
    ]).catch(() => [false, false, false] as [boolean, boolean, boolean]),
    (async () => {
      if (!options.inventoryService) return { custom: null, trial: null };
      try {
        const fleetSnapshot = await options.inventoryService.getFleetCapacitySnapshot();
        const cvTarget = options.pricingService?.getCustomVolumeTarget?.();
        const [custom, trial] = await Promise.all([
          options.inventoryService
            .getCustomVolumeAvailability(cvTarget, { fleetSnapshot })
            .catch(() => null),
          options.inventoryService
            .getTrialAvailability(undefined, { fleetSnapshot })
            .catch(() => null),
        ]);
        return { custom, trial };
      } catch {
        return { custom: null, trial: null };
      }
    })(),
    typeof options.luckyWheelService?.getStatus === 'function'
      ? options.luckyWheelService.getStatus(telegramId).catch(() => null)
      : Promise.resolve(null),
    typeof options.referralService?.getReferralStats === 'function'
      ? options.referralService.getReferralStats(telegramId).catch(() => null)
      : Promise.resolve(null),
    (async () => {
      if (!options.paymentService) return { kind: 'none' as const };
      if (typeof options.paymentService.getActiveBankCards === 'function') {
        const activeCards = options.paymentService.getActiveBankCards();
        if (
          activeCards.length > 0 &&
          typeof options.paymentService.getTodayCardUsageMap === 'function' &&
          typeof options.paymentService.canCardAcceptAmount === 'function'
        ) {
          const usageMap = await options.paymentService.getTodayCardUsageMap();
          return { kind: 'usage' as const, activeCards, usageMap };
        }
        return { kind: 'active' as const, activeCards };
      }
      const selectedCard =
        typeof options.paymentService.selectCardForTopupWithDailyCaps === 'function'
          ? await options.paymentService.selectCardForTopupWithDailyCaps({ telegramId })
          : typeof options.paymentService.selectCardForTopup === 'function'
            ? options.paymentService.selectCardForTopup({
                userGroupId:
                  (await safeGetEffectiveUserPolicy(options.userGroupService, telegramId))
                    .groupId ?? null,
              })
            : null;
      return { kind: 'selected' as const, selectedCard };
    })(),
    typeof options.paymentService?.evaluateCardPaymentEligibility === 'function'
      ? options.paymentService.evaluateCardPaymentEligibility(telegramId).catch(() => ({
          allowed: true as const,
          policy: null,
        }))
      : Promise.resolve({ allowed: true as const, policy: null }),
  ]);

  const customCurrency = ts?.getSetting('currency', '').trim();
  const translatedCurrency = ts?.get('currency_toman', locale);
  const localizedDefaultCurrency =
    translatedCurrency && translatedCurrency !== 'currency_toman'
      ? translatedCurrency
      : locale === 'en'
        ? 'Toman'
        : 'تومان';
  const currency =
    customCurrency && customCurrency !== 'تومان' ? customCurrency : localizedDefaultCurrency;
  let cardNumber = '';
  let cardHolder = '';
  let bankName = '';
  let cardId = '';
  let allCardsCapReached = false;

  const pickScopedCards = <T extends { allowedGroupIds?: string[] }>(cards: readonly T[]): T[] => {
    const gid = userPolicy.groupId?.trim() || null;
    if (gid) {
      const vip = cards.filter(
        (c) => Array.isArray(c.allowedGroupIds) && c.allowedGroupIds.includes(gid)
      );
      if (vip.length > 0) return vip;
    }
    return cards.filter((c) => !Array.isArray(c.allowedGroupIds) || c.allowedGroupIds.length === 0);
  };

  // Read-only card preview on profile load (never mutates PaymentService.rotationCounter!)
  // Completely hide bank card details when the user is blocked or too new for card-to-card payments.
  if (!cardEligibility.allowed) {
    // Card-to-card / ForApp restricted for this account; crypto & rest of portal remain available.
  } else if (cardUsageOrSelected.kind === 'usage') {
    const scopedActive = pickScopedCards(cardUsageOrSelected.activeCards);
    const eligible = scopedActive.filter((card) =>
      options.paymentService!.canCardAcceptAmount!(card, 0, cardUsageOrSelected.usageMap)
    );
    if (eligible.length > 0) {
      const picked = eligible[0]!;
      cardId = picked.id;
      cardNumber = picked.cardNumber;
      cardHolder = picked.cardHolder;
      bankName = picked.bankName || detectIranianBankName(cardNumber, locale) || '';
    } else if (scopedActive.length > 0) {
      allCardsCapReached = true;
    }
  } else if (cardUsageOrSelected.kind === 'active') {
    const picked = pickScopedCards(cardUsageOrSelected.activeCards)[0];
    if (picked) {
      cardId = picked.id;
      cardNumber = picked.cardNumber;
      cardHolder = picked.cardHolder;
      bankName = picked.bankName || detectIranianBankName(cardNumber, locale) || '';
    }
  } else if (cardUsageOrSelected.kind === 'selected') {
    const selectedCard = cardUsageOrSelected.selectedCard;
    if (selectedCard) {
      cardId = selectedCard.id;
      cardNumber = selectedCard.cardNumber;
      cardHolder = selectedCard.cardHolder;
      bankName = selectedCard.bankName || detectIranianBankName(cardNumber, locale) || '';
    }
  } else if (ts) {
    const allEnabled = parseBankCardsJson(ts.getSetting('bank_cards_json', '[]')).filter(
      (card) => card.enabled
    );
    const configuredEnabled = pickScopedCards(allEnabled);
    if (configuredEnabled.length > 0) {
      const picked = configuredEnabled[0]!;
      cardId = picked.id;
      cardNumber = picked.cardNumber;
      cardHolder = picked.cardHolder;
      bankName = picked.bankName || detectIranianBankName(cardNumber, locale) || '';
    } else if (allEnabled.length === 0) {
      cardNumber = normalizeCardNumber(ts.getSetting('card_number', ''));
      cardHolder = ts.getSetting('card_holder', '').trim();
      bankName = cardNumber ? (detectIranianBankName(cardNumber, locale) ?? '') : '';
    }
  }

  const support = resolveSupportInfoForUser(options);
  const availableBalance = profile.balance - profile.reservedBalance;
  const transferableBalance = Math.max(0, availableBalance);
  const creditLimit = userPolicy.creditLimit;
  const purchasingPower = Math.max(0, availableBalance + creditLimit);
  const debtAmount = Math.max(0, -profile.balance);

  const pendingReceipt = pendingReceiptRow
    ? {
        id: pendingReceiptRow.id,
        amount: pendingReceiptRow.amount,
        status: pendingReceiptRow.status,
        createdAt:
          pendingReceiptRow.createdAt instanceof Date
            ? pendingReceiptRow.createdAt.toISOString()
            : String(pendingReceiptRow.createdAt),
      }
    : null;

  const cvEnabled = ts ? customVolumeEnabled(ts) : true;
  const basePricePerGb =
    typeof ts?.getSettingNum === 'function' ? ts.getSettingNum('price_per_gb', 5000) : 5000;
  const basePricePerDay =
    typeof ts?.getSettingNum === 'function' ? ts.getSettingNum('price_per_day', 0) : 0;
  const hasGroupCustomRate =
    userPolicy.customPricePerGb !== null || userPolicy.customPricePerDay !== null;
  const pricePerGb =
    userPolicy.customPricePerGb !== null ? userPolicy.customPricePerGb : basePricePerGb;
  const pricePerDay =
    userPolicy.customPricePerDay !== null ? userPolicy.customPricePerDay : basePricePerDay;
  const topupMinAmount =
    typeof ts?.getSettingNum === 'function' ? ts.getSettingNum('topup_min_amount', 10_000) : 10_000;
  const topupMaxAmount =
    typeof ts?.getSettingNum === 'function'
      ? ts.getSettingNum('topup_max_amount', 10_000_000)
      : 10_000_000;
  const defaultDays =
    typeof ts?.getSettingNum === 'function' ? ts.getSettingNum('custom_default_days', 30) : 30;
  const minGb = typeof ts?.getSettingNum === 'function' ? ts.getSettingNum('custom_min_gb', 5) : 5;
  const maxGb =
    typeof ts?.getSettingNum === 'function' ? ts.getSettingNum('custom_max_gb', 500) : 500;
  const volumePricingTiers = hasGroupCustomRate
    ? []
    : (parseVolumePricingTiersJson(ts?.getSetting('volume_pricing_tiers_json', '') ?? '') ?? []);

  const customNameEnabled = ts
    ? isCustomServiceNameAllowed(ts, userPolicy)
    : userPolicy.allowCustomServiceName;
  const onHoldDefault = ts ? onHoldDefaultEnabled(ts) : false;
  const rolloverDefault = ts ? renewalRolloverEnabled(ts) : true;
  const isUniqueTopupEnabled = ts ? uniqueTopupAmountEnabled(ts) : false;
  const isWalletTransferEnabled = ts ? walletTransferEnabled(ts) : true;
  const walletTransferMin = ts ? walletTransferMinAmount(ts) : 5_000;
  const isForAppEnabled = Boolean(options.automatedPaymentService?.isForAppEnabled?.());
  const forAppExpiryMin = ts ? forappOrderExpiryMinutes(ts) : 20;
  const npMinAmount = ts ? nowpaymentsMinAmountToman(ts) : 100_000;
  const npMaxAmount = ts ? nowpaymentsMaxAmountToman(ts) : 50_000_000;
  const npCashback = userPolicy.allowCashback && ts ? nowpaymentsCashbackPercent(ts) : 0;

  let activePaymentOrder: {
    id: string;
    shortId: string;
    provider: string;
    status: string;
    requestedAmount: number;
    payableAmount: number;
    payableAmountRial: number | null;
    cardId: string | null;
    cardNumber: string | null;
    cardHolder: string | null;
    bankName: string | null;
    paymentUrl: string | null;
    fiatAmountUsd: string | null;
    exchangeRateTomanPerUsd: number | null;
    payCurrency: string | null;
    payAmount: string | null;
    actuallyPaid: string | null;
    providerStatus: string | null;
    cashbackAmount: number;
    cashbackPercent: number;
    expiresAt: string;
    createdAt: string;
  } | null = null;
  if (activeOrderRow) {
    const orderMeta = parseOrderMetadataObject(activeOrderRow.metadata);
    const rawCbPct = Number(orderMeta.cashbackPercent);
    const orderCashbackPercent =
      Number.isSafeInteger(rawCbPct) && rawCbPct > 0 && rawCbPct <= 50 ? rawCbPct : 0;
    activePaymentOrder = {
      id: activeOrderRow.id,
      shortId: formatPaymentOrderShortId(activeOrderRow.id),
      provider: activeOrderRow.provider,
      status: activeOrderRow.status,
      requestedAmount: activeOrderRow.requestedAmount,
      payableAmount: activeOrderRow.payableAmount,
      payableAmountRial: activeOrderRow.payableAmountRial ?? null,
      cardId: activeOrderRow.cardId ?? null,
      cardNumber: activeOrderRow.cardNumber ?? null,
      cardHolder: activeOrderRow.cardHolder ?? null,
      bankName: activeOrderRow.bankName ?? null,
      paymentUrl: activeOrderRow.paymentUrl ?? null,
      fiatAmountUsd: activeOrderRow.fiatAmountUsd ?? null,
      exchangeRateTomanPerUsd: activeOrderRow.exchangeRateTomanPerUsd ?? null,
      payCurrency: activeOrderRow.payCurrency ?? null,
      payAmount: activeOrderRow.payAmount ?? null,
      actuallyPaid: activeOrderRow.actuallyPaid ?? null,
      providerStatus: activeOrderRow.providerStatus ?? null,
      cashbackAmount: activeOrderRow.cashbackAmount ?? 0,
      cashbackPercent: orderCashbackPercent,
      expiresAt:
        activeOrderRow.expiresAt instanceof Date
          ? activeOrderRow.expiresAt.toISOString()
          : String(activeOrderRow.expiresAt),
      createdAt:
        activeOrderRow.createdAt instanceof Date
          ? activeOrderRow.createdAt.toISOString()
          : String(activeOrderRow.createdAt),
    };
  }
  const botEnabled =
    typeof ts?.getSettingBool === 'function' ? ts.getSettingBool('bot_enabled', true) : true;
  const isAdmin =
    Boolean(options.adminService?.isAdmin?.(telegramId)) ||
    Boolean(options.adminIds?.includes(telegramId));

  const [phoneVerificationRequired, phoneVerified, trialPhoneRequired] = phoneFlags;

  // Free Trial summary
  const trialEnabled =
    typeof ts?.getSettingBool === 'function' ? ts.getSettingBool('trial_enabled', true) : true;
  const trialGb = typeof ts?.getSettingNum === 'function' ? ts.getSettingNum('trial_gb', 1) : 1;
  const trialDays = typeof ts?.getSettingNum === 'function' ? ts.getSettingNum('trial_days', 3) : 3;
  const trialRequiresPhoneSetting = ts ? requirePhoneForTrial(ts) : false;

  const customAvailability = inventoryAvail.custom;
  const trialAvailability = inventoryAvail.trial;

  // Lucky Wheel summary (best-effort)
  let luckyWheelSummary: {
    enabled: boolean;
    canSpin: boolean;
    reason?: string;
    totalSpins: number;
    maxSpins: number;
    spinsRemaining: number;
    minPrize: number;
    maxPrize: number;
    nextSpinAt: string | null;
    secondsRemaining: number | null;
  } | null = null;
  if (typeof options.luckyWheelService?.getStatus === 'function') {
    if (wheelStatus) {
      luckyWheelSummary = {
        enabled: wheelStatus.enabled,
        canSpin: wheelStatus.canSpin,
        ...(wheelStatus.reason ? { reason: wheelStatus.reason } : {}),
        totalSpins: wheelStatus.totalSpins,
        maxSpins: wheelStatus.maxSpins,
        spinsRemaining: Math.max(0, wheelStatus.maxSpins - wheelStatus.totalSpins),
        minPrize: wheelStatus.minPrize,
        maxPrize: wheelStatus.maxPrize,
        nextSpinAt: wheelStatus.nextSpinAt ? wheelStatus.nextSpinAt.toISOString() : null,
        secondsRemaining: wheelStatus.secondsRemaining ?? null,
      };
    }
  } else {
    const wheelEnabled =
      typeof ts?.getSettingBool === 'function'
        ? ts.getSettingBool('lucky_wheel_enabled', true)
        : false;
    if (wheelEnabled) {
      luckyWheelSummary = {
        enabled: false,
        canSpin: false,
        reason: 'disabled',
        totalSpins: 0,
        maxSpins: 0,
        spinsRemaining: 0,
        minPrize: 0,
        maxPrize: 0,
        nextSpinAt: null,
        secondsRemaining: null,
      };
    }
  }

  // Referral & Cashback rich summary (mirrors Telegram Bot `mainMenu.ts`)
  const referralBonusToman =
    typeof ts?.getSettingNum === 'function'
      ? ts.getSettingNum('referral_bonus_toman', 10_000)
      : 10_000;
  const rawCashbackPercent =
    typeof ts?.getSettingNum === 'function' ? ts.getSettingNum('cashback_percent', 0) : 0;
  const cashbackPercent = userPolicy.allowCashback ? rawCashbackPercent : 0;
  if (!userPolicy.allowLuckyWheel && luckyWheelSummary) {
    luckyWheelSummary = {
      ...luckyWheelSummary,
      enabled: false,
      canSpin: false,
      reason: 'disabled',
    };
  }
  const activeBuyers = refStats?.activeBuyers ?? 0;

  const groupSummary = userPolicy.groupId
    ? {
        id: userPolicy.groupId,
        name: userPolicy.groupName ?? '',
        badge: userPolicy.badge,
        isDefault: userPolicy.isDefaultGroup,
        isAssigned: userPolicy.isAssigned,
        expiresAt: userPolicy.expiresAt ? userPolicy.expiresAt.toISOString() : null,
        discountPercent: userPolicy.discountPercent,
        applyDiscountToCustomVolume: userPolicy.applyDiscountToCustomVolume,
        customPricePerGb: userPolicy.customPricePerGb,
        customPricePerDay: userPolicy.customPricePerDay,
        allowCatalogDiscounts: userPolicy.allowCatalogDiscounts,
        allowPromoCodes: userPolicy.allowPromoCodes,
        allowCashback: userPolicy.allowCashback,
        allowLuckyWheel: userPolicy.allowLuckyWheel,
        allowCustomServiceName: userPolicy.allowCustomServiceName,
        creditLimit: userPolicy.creditLimit,
      }
    : null;

  return {
    user: {
      id: profile.id,
      telegramId: profile.telegramId,
      username: profile.username,
      firstName: profile.firstName,
      lastName: profile.lastName,
      balance: profile.balance,
      reservedBalance: profile.reservedBalance,
      availableBalance,
      transferableBalance,
      creditLimit,
      purchasingPower,
      debtAmount,
      group: groupSummary,
      referralCode: profile.referralCode,
      totalSpend: profile.totalSpend,
      activeSubscriptionCount: profile.activeSubscriptionCount,
      transactionCount: profile.transactionCount,
      referredUserCount: profile.referredUserCount,
      activeBuyersCount: activeBuyers,
      referralBonusEarned: profile.referralBonusEarned,
      cashbackEarned: profile.cashbackEarned,
      hasUsedTrial: profile.hasUsedTrial,
      phoneVerificationRequired,
      phoneVerified,
      createdAt: profile.createdAt,
    },
    settings: {
      currency,
      cardNumber,
      cardHolder,
      ...(bankName ? { bankName } : {}),
      ...(cardId ? { cardId } : {}),
      allCardsCapReached,
      cardPaymentEligible: cardEligibility.allowed,
      ...(!cardEligibility.allowed && 'reason' in cardEligibility && cardEligibility.reason
        ? { cardPaymentBlockReason: cardEligibility.reason }
        : {}),
      ...(!cardEligibility.allowed &&
      'minAccountDays' in cardEligibility &&
      cardEligibility.minAccountDays !== undefined
        ? { cardPaymentMinAccountDays: cardEligibility.minAccountDays }
        : {}),
      ...(!cardEligibility.allowed &&
      'remainingDays' in cardEligibility &&
      cardEligibility.remainingDays !== undefined
        ? { cardPaymentRemainingDays: cardEligibility.remainingDays }
        : {}),
      uniqueTopupAmountEnabled: isUniqueTopupEnabled,
      nativeReceiptUploadEnabled: Boolean(options.botApi),
      forappEnabled: isForAppEnabled,
      forappOrderExpiryMinutes: forAppExpiryMin,
      nowpaymentsEnabled: isNowPaymentsEnabled,
      nowpaymentsMinAmountToman: npMinAmount,
      nowpaymentsMaxAmountToman: npMaxAmount,
      nowpaymentsCashbackPercent: npCashback,
      nowpaymentsUsdRateToman: npUsdRate,
      walletTransferEnabled: isWalletTransferEnabled,
      walletTransferMinAmount: walletTransferMin,
      supportUsername: support.supportUsername,
      supportUrl: support.supportUrl,
      supportLabel: support.supportLabel,
      supportEnabled: support.supportEnabled,
      botUsername: options.botUsername || '',
      topupMinAmount,
      topupMaxAmount,
      referralBonusToman,
      cashbackPercent,
      allowPromoCodes: userPolicy.allowPromoCodes,
      allowCashback: userPolicy.allowCashback,
      allowLuckyWheel: userPolicy.allowLuckyWheel,
      maintenanceMode: !botEnabled,
      isAdminBypass: !botEnabled && isAdmin,
      customServiceNameEnabled: customNameEnabled,
      onHoldDefaultEnabled: onHoldDefault,
      renewalRolloverEnabled: rolloverDefault,
      tutorialsEnabled: (() => {
        const tutSvc = options.tutorialService ?? (ts ? new TutorialService(ts) : null);
        return tutSvc ? tutSvc.hasActiveTutorials() : false;
      })(),
      customVolume: {
        enabled: cvEnabled,
        pricePerGb,
        pricePerDay,
        defaultDays,
        minGb,
        maxGb,
        groupDiscountPercent: userPolicy.applyDiscountToCustomVolume
          ? userPolicy.discountPercent
          : 0,
        hasGroupCustomRate,
        tiers: volumePricingTiers,
        available: customAvailability?.available ?? true,
        remainingStock: customAvailability?.effectiveRemaining ?? null,
        lowStock: customAvailability?.lowStock ?? false,
        unavailableReason: customAvailability?.unavailableReason ?? null,
      },
    },
    trial: {
      enabled: trialEnabled && Boolean(options.trialService),
      eligible: trialEnabled && Boolean(options.trialService) && !profile.hasUsedTrial,
      hasUsedTrial: profile.hasUsedTrial,
      gb: trialGb,
      days: trialDays,
      requirePhone: trialRequiresPhoneSetting,
      phoneVerificationRequired: trialPhoneRequired,
      capacityAvailable: trialAvailability?.available ?? true,
      remainingStock: trialAvailability?.effectiveRemaining ?? null,
      unavailableReason: trialAvailability?.unavailableReason ?? null,
    },
    luckyWheel: luckyWheelSummary,
    pendingReceipt,
    appVersion: isAdmin ? getAppVersionInfo() : toPublicAppVersion(getAppVersionInfo()),
    activePaymentOrder,
  };
}

export function registerUserProfileRoutes(
  userScope: FastifyInstance,
  options: UserRoutesOptions,
  limits: UserRateLimitConfigs,
  contactVerificationService: ContactVerificationService
): void {
  // GET /api/user/profile
  userScope.get(
    '/api/user/profile',
    {
      config: {
        rateLimit: limits.standard,
      },
    },
    async (request, reply) => {
      const telegramId = request.userSession?.telegramId;
      if (!telegramId) {
        return reply.code(401).send({ error: 'Unauthorized' });
      }
      const profilePayload = await buildUserProfilePayload(
        telegramId,
        options,
        contactVerificationService
      );
      if (!profilePayload) {
        return reply.code(404).send({ error: 'User profile not found' });
      }
      return reply.code(200).send(profilePayload);
    }
  );

  // GET /api/user/bootstrap — aggregates profile + configs + latest transactions in 1 round-trip
  userScope.get(
    '/api/user/bootstrap',
    {
      config: {
        rateLimit: limits.standard,
      },
    },
    async (request, reply) => {
      const telegramId = request.userSession?.telegramId;
      if (!telegramId) {
        return reply.code(401).send({ error: 'Unauthorized' });
      }

      let existingProfile = await options.userService.findProfile(String(telegramId));
      if (!existingProfile) {
        await options.walletService.getOrCreateUser(telegramId);
        existingProfile = await options.userService.findProfile(String(telegramId));
      }
      if (!existingProfile) {
        return reply.code(404).send({ error: 'User profile not found' });
      }

      const [profilePayload, configs, transactions] = await Promise.all([
        buildUserProfilePayload(telegramId, options, contactVerificationService, existingProfile),
        buildUserConfigsPayload(telegramId, options),
        buildUserTransactionsPayload(telegramId, options, { page: 1, limit: 10, type: 'all' }),
      ]);

      if (!profilePayload) {
        return reply.code(404).send({ error: 'User profile not found' });
      }

      return reply.code(200).send({
        profile: profilePayload,
        configs,
        transactions,
      });
    }
  );

  // GET /api/user/trial/status
  userScope.get(
    '/api/user/trial/status',
    {
      config: {
        rateLimit: limits.standard,
      },
    },
    async (request, reply) => {
      const telegramId = request.userSession?.telegramId;
      if (!telegramId) {
        return reply.code(401).send({ error: 'Unauthorized' });
      }

      const ts = options.translationService;
      const profile = await options.userService.findProfile(String(telegramId));
      const hasUsedTrial = profile?.hasUsedTrial ?? false;
      const enabled =
        Boolean(options.trialService) &&
        (typeof ts?.getSettingBool === 'function'
          ? ts.getSettingBool('trial_enabled', true)
          : true);
      const gb = typeof ts?.getSettingNum === 'function' ? ts.getSettingNum('trial_gb', 1) : 1;
      const days = typeof ts?.getSettingNum === 'function' ? ts.getSettingNum('trial_days', 3) : 3;
      const requirePhone = ts ? requirePhoneForTrial(ts) : false;

      let phoneVerificationRequired: boolean;
      try {
        phoneVerificationRequired = await contactVerificationService.shouldRequirePhoneForTrial(
          telegramId,
          ts
        );
      } catch {
        phoneVerificationRequired = false;
      }

      const trialAvailability = options.inventoryService
        ? await options.inventoryService.getTrialAvailability().catch(() => null)
        : null;

      return reply.code(200).send({
        enabled,
        eligible: enabled && !hasUsedTrial,
        hasUsedTrial,
        gb,
        days,
        requirePhone,
        phoneVerificationRequired,
        capacityAvailable: trialAvailability?.available ?? true,
        remainingStock: trialAvailability?.effectiveRemaining ?? null,
        unavailableReason: trialAvailability?.unavailableReason ?? null,
      });
    }
  );

  // POST /api/user/trial/claim
  userScope.post(
    '/api/user/trial/claim',
    {
      config: {
        rateLimit: limits.confirm,
      },
    },
    async (request, reply) => {
      const telegramId = request.userSession?.telegramId;
      if (!telegramId) {
        return reply.code(401).send({ error: 'Unauthorized' });
      }

      if (typeof options.trialService?.claimTrial !== 'function') {
        return reply
          .code(503)
          .send({ error: 'Trial service unavailable', code: 'SERVICE_UNAVAILABLE' });
      }

      // Ensure user row exists before claiming
      const profile = await options.userService.findProfile(String(telegramId));
      if (!profile) {
        await options.walletService.getOrCreateUser(telegramId);
      }

      const isAdmin =
        Boolean(options.adminService?.isAdmin?.(telegramId)) ||
        Boolean(options.adminIds?.includes(telegramId));
      if (!isAdmin && options.forcedJoinService) {
        const fjCheck = await options.forcedJoinService.checkMembership(telegramId, 'trial');
        if (!fjCheck.allowed) {
          return reply.code(403).send({
            error: 'Channel membership required',
            code: 'CHANNEL_JOIN_REQUIRED',
            scope: fjCheck.scope,
            channels: fjCheck.missingChannels,
          });
        }
      }

      if (
        await contactVerificationService.shouldRequirePhoneForTrial(
          telegramId,
          options.translationService
        )
      ) {
        return reply.code(403).send({
          error: 'Phone verification is required before claiming a free trial',
          code: 'PHONE_VERIFICATION_REQUIRED',
        });
      }

      let panelId: string | undefined;
      let serviceId: number | undefined;
      try {
        if (typeof options.panelRegistry?.resolveTarget === 'function') {
          const target = await options.panelRegistry.resolveTarget();
          panelId = target.panelId;
          serviceId = target.serviceId;
        }
      } catch {
        return reply.code(503).send({
          error: 'No active panel available for trial',
          code: 'PANEL_DOWN',
          messageKey: 'trial_creation_failed',
        });
      }

      const configName =
        typeof options.configService?.generateConfigName === 'function'
          ? await options.configService.generateConfigName(telegramId, panelId)
          : `trial_${telegramId}_${Date.now()}`;

      const result = await options.trialService.claimTrial(
        telegramId,
        configName,
        panelId,
        serviceId
      );

      if (!result.success) {
        if (
          result.unavailableReason ||
          result.messageKey === 'trial_capacity_full' ||
          result.messageKey === 'trial_out_of_stock' ||
          result.messageKey === 'trial_daily_limit_reached'
        ) {
          const code = result.unavailableReason
            ? mapInventoryReasonToCode(result.unavailableReason)
            : result.messageKey === 'trial_out_of_stock'
              ? 'OUT_OF_STOCK'
              : result.messageKey === 'trial_daily_limit_reached'
                ? 'DAILY_LIMIT_REACHED'
                : 'CAPACITY_FULL';
          return reply.code(409).send({
            error: result.messageKey,
            code,
            reason: result.unavailableReason ?? null,
            messageKey: result.messageKey,
          });
        }
        const statusCode =
          result.messageKey === 'trial_already_used'
            ? 409
            : result.messageKey === 'trial_disabled'
              ? 403
              : 503;
        const code =
          result.messageKey === 'trial_already_used'
            ? 'TRIAL_ALREADY_USED'
            : result.messageKey === 'trial_disabled'
              ? 'TRIAL_DISABLED'
              : 'TRIAL_CREATION_FAILED';
        return reply.code(statusCode).send({
          error: result.messageKey,
          code,
          messageKey: result.messageKey,
        });
      }

      const ts = options.translationService;
      const trialGb = typeof ts?.getSettingNum === 'function' ? ts.getSettingNum('trial_gb', 1) : 1;
      const trialDays =
        typeof ts?.getSettingNum === 'function' ? ts.getSettingNum('trial_days', 3) : 3;

      if (options.botApi && ts) {
        void sendWebAppConfigArtifact(
          options.botApi,
          { userService: options.userService, translationService: ts },
          {
            telegramId,
            kind: 'trial',
            configUsername: configName,
            subUrl: result.subUrl,
            gbAmount: trialGb,
            durationDays: trialDays,
            webAppUrl: options.webAppUrl,
          }
        );
      }

      return reply.code(200).send({
        success: true,
        configUsername: configName,
        subUrl: result.subUrl ?? '',
        handoffToken:
          result.subUrl && options.sessionSecret
            ? sealSmartConnectToken(
                { subUrl: result.subUrl, label: configName },
                options.sessionSecret
              )
            : null,
        gb: trialGb,
        days: trialDays,
      });
    }
  );

  // POST /api/user/forced-join/check — invalidates user cache and re-verifies channel membership
  userScope.post<{
    Body?: { action?: 'any' | 'trial' | 'purchase' };
  }>(
    '/api/user/forced-join/check',
    {
      config: {
        rateLimit: limits.action30,
      },
    },
    async (request, reply) => {
      const telegramId = request.userSession?.telegramId;
      if (!telegramId) {
        return reply.code(401).send({ error: 'Unauthorized' });
      }

      if (!options.forcedJoinService) {
        return reply.code(200).send({ joined: true, scope: 'off', channels: [] });
      }

      const isAdmin =
        Boolean(options.adminService?.isAdmin?.(telegramId)) ||
        Boolean(options.adminIds?.includes(telegramId));
      if (isAdmin) {
        return reply.code(200).send({
          joined: true,
          scope: options.forcedJoinService.getScope(),
          channels: [],
        });
      }

      const rawAction = request.body?.action;
      const action: 'any' | 'trial' | 'purchase' =
        rawAction === 'trial' || rawAction === 'purchase' ? rawAction : 'any';

      const check = await options.forcedJoinService.checkMembership(telegramId, action, {
        bypassCache: true,
      });

      return reply.code(200).send({
        joined: check.allowed,
        scope: check.scope,
        channels: check.missingChannels,
      });
    }
  );

  // GET /api/user/wheel/status
  userScope.get(
    '/api/user/wheel/status',
    {
      config: {
        rateLimit: limits.standard,
      },
    },
    async (request, reply) => {
      const telegramId = request.userSession?.telegramId;
      if (!telegramId) {
        return reply.code(401).send({ error: 'Unauthorized' });
      }

      if (typeof options.luckyWheelService?.getStatus !== 'function') {
        return reply.code(200).send({
          enabled: false,
          canSpin: false,
          reason: 'disabled',
          totalSpins: 0,
          maxSpins: 0,
          spinsRemaining: 0,
          minPrize: 0,
          maxPrize: 0,
          currentEffectiveLuck: 0,
          nextSpinAt: null,
          secondsRemaining: null,
          history: [],
        });
      }

      // Ensure user row exists so first-time WebApp visitors can immediately spin
      const existing = await options.userService.findProfile(String(telegramId));
      if (!existing) {
        await options.walletService.getOrCreateUser(telegramId);
      }

      const [status, rawHistory] = await Promise.all([
        options.luckyWheelService.getStatus(telegramId),
        typeof options.luckyWheelService.listSpinsForUser === 'function'
          ? options.luckyWheelService.listSpinsForUser(telegramId, 10)
          : Promise.resolve([]),
      ]);

      return reply.code(200).send({
        enabled: status.enabled,
        canSpin: status.canSpin,
        ...(status.reason ? { reason: status.reason } : {}),
        totalSpins: status.totalSpins,
        maxSpins: status.maxSpins,
        spinsRemaining: Math.max(0, status.maxSpins - status.totalSpins),
        minPrize: status.minPrize,
        maxPrize: status.maxPrize,
        currentEffectiveLuck: status.currentEffectiveLuck,
        nextSpinAt: status.nextSpinAt ? status.nextSpinAt.toISOString() : null,
        secondsRemaining: status.secondsRemaining ?? null,
        history: rawHistory.map((row) => ({
          id: row.id,
          amount: row.amount,
          spinNumber: row.spinNumber,
          createdAt:
            row.createdAt instanceof Date ? row.createdAt.toISOString() : String(row.createdAt),
        })),
      });
    }
  );

  // POST /api/user/wheel/spin
  userScope.post(
    '/api/user/wheel/spin',
    {
      config: {
        rateLimit: limits.action10,
      },
    },
    async (request, reply) => {
      const telegramId = request.userSession?.telegramId;
      if (!telegramId) {
        return reply.code(401).send({ error: 'Unauthorized' });
      }

      if (typeof options.luckyWheelService?.spin !== 'function') {
        return reply
          .code(503)
          .send({ error: 'Lucky wheel service unavailable', code: 'SERVICE_UNAVAILABLE' });
      }

      const existing = await options.userService.findProfile(String(telegramId));
      if (!existing) {
        await options.walletService.getOrCreateUser(telegramId);
      }

      try {
        const result = await options.luckyWheelService.spin(telegramId);
        return reply.code(200).send({
          success: true,
          amount: result.amount,
          balanceAfter: result.balanceAfter,
          spinNumber: result.spinNumber,
          spinsRemaining: result.spinsRemaining,
          nextSpinAt: result.nextSpinAt ? result.nextSpinAt.toISOString() : null,
        });
      } catch (err: unknown) {
        const msg = err instanceof Error ? err.message : '';
        if (msg === 'LUCKY_WHEEL_DISABLED') {
          return reply
            .code(403)
            .send({ error: 'Lucky wheel is disabled', code: 'LUCKY_WHEEL_DISABLED' });
        }
        if (msg === 'COOLDOWN_ACTIVE') {
          return reply.code(429).send({ error: 'Cooldown is active', code: 'COOLDOWN_ACTIVE' });
        }
        if (msg === 'MAX_SPINS_REACHED') {
          return reply
            .code(409)
            .send({ error: 'Maximum spins reached', code: 'MAX_SPINS_REACHED' });
        }
        if (msg === 'USER_BANNED') {
          return reply.code(403).send({ error: 'User is banned', code: 'USER_BANNED' });
        }
        return reply.code(500).send({ error: 'Spin failed', code: 'WHEEL_SPIN_FAILED' });
      }
    }
  );

  // GET /api/user/tutorials — structured OS-categorized device setup tutorials
  userScope.get(
    '/api/user/tutorials',
    {
      config: {
        rateLimit: limits.standard,
      },
    },
    async (request, reply) => {
      const telegramId = request.userSession?.telegramId;
      if (!telegramId) {
        return reply.code(401).send({ error: 'Unauthorized' });
      }
      const svc =
        options.tutorialService ??
        (options.translationService ? new TutorialService(options.translationService) : null);
      const enabled = svc ? svc.isEnabled() : false;
      return reply.code(200).send({
        enabled,
        tutorials: svc && enabled ? svc.listTutorials({ includeDisabled: false }) : [],
      });
    }
  );
}
