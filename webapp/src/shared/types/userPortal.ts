import type { AppVersionInfo } from './api.js';

export type UserTabType = 'dashboard' | 'services' | 'shop' | 'wallet' | 'referral';

export type TransactionFilterType = 'all' | 'topup' | 'purchase' | 'rewards' | 'transfer';

export interface VolumePricingTierItem {
  id: string;
  minGb: number;
  maxGb?: number;
  pricePerGb?: number;
  discountPercent?: number;
}

export interface UserGroupSummary {
  id: string;
  name: string;
  badge: string | null;
  isDefault: boolean;
  isAssigned: boolean;
  expiresAt: string | null;
  discountPercent: number;
  applyDiscountToCustomVolume?: boolean;
  customPricePerGb: number | null;
  customPricePerDay: number | null;
  allowCatalogDiscounts: boolean;
  allowPromoCodes: boolean;
  allowCashback: boolean;
  allowLuckyWheel: boolean;
  allowCustomServiceName: boolean;
  creditLimit: number;
}

export interface UserPortalProfile {
  id: string;
  telegramId: number;
  username: string | null;
  firstName: string | null;
  lastName: string | null;
  balance: number;
  reservedBalance: number;
  availableBalance: number;
  transferableBalance?: number;
  creditLimit?: number;
  purchasingPower?: number;
  debtAmount?: number;
  group?: UserGroupSummary | null;
  referralCode: string;
  totalSpend: number;
  activeSubscriptionCount: number;
  transactionCount: number;
  referredUserCount: number;
  activeBuyersCount?: number;
  referralBonusEarned: number;
  cashbackEarned: number;
  hasUsedTrial: boolean;
  phoneVerificationRequired?: boolean;
  phoneVerified?: boolean;
  createdAt: string;
}

export interface CustomVolumeSettings {
  enabled: boolean;
  pricePerGb: number;
  pricePerDay: number;
  defaultDays: number;
  minGb: number;
  maxGb: number;
  groupDiscountPercent?: number;
  hasGroupCustomRate?: boolean;
  tiers?: VolumePricingTierItem[];
  available?: boolean;
  remainingStock?: number | null;
  lowStock?: boolean;
  unavailableReason?: string | null;
}

export interface PendingReceiptInfo {
  id: string;
  shortId?: string;
  amount: number;
  status: string;
  createdAt: string;
}

export interface CustomVolumeQuoteResponse {
  gbAmount: number;
  durationDays: number;
  totalPrice: number;
  originalPrice?: number;
  effectivePrice?: number;
  groupDiscountPercent?: number;
  groupDiscountAmount?: number;
  catalogDiscountAmount?: number;
  activeDiscountTitle?: string | null;
  discountExpiresAt?: string | null;
  pricePerGb: number;
  pricePerDay: number;
  tierId?: string | null;
}

export interface UserPortalSettings {
  currency: string;
  cardNumber: string;
  cardHolder: string;
  bankName?: string;
  cardId?: string;
  allCardsCapReached?: boolean;
  cardPaymentEligible?: boolean;
  cardPaymentBlockReason?: 'blocked' | 'account_too_new' | null;
  cardPaymentMinAccountDays?: number;
  cardPaymentRemainingDays?: number;
  uniqueTopupAmountEnabled?: boolean;
  nativeReceiptUploadEnabled?: boolean;
  walletTransferEnabled?: boolean;
  walletTransferMinAmount?: number;
  supportUsername: string;
  supportUrl?: string;
  supportLabel?: string;
  supportEnabled: boolean;
  botUsername: string;
  topupMinAmount?: number;
  topupMaxAmount?: number;
  forappEnabled?: boolean;
  forappOrderExpiryMinutes?: number;
  nowpaymentsEnabled?: boolean;
  nowpaymentsMinAmountToman?: number;
  nowpaymentsMaxAmountToman?: number;
  nowpaymentsCashbackPercent?: number;
  nowpaymentsUsdRateToman?: number;
  referralBonusToman?: number;
  cashbackPercent?: number;
  allowPromoCodes?: boolean;
  allowCashback?: boolean;
  allowLuckyWheel?: boolean;
  maintenanceMode?: boolean;
  isAdminBypass?: boolean;
  customServiceNameEnabled?: boolean;
  onHoldDefaultEnabled?: boolean;
  renewalRolloverEnabled?: boolean;
  tutorialsEnabled?: boolean;
  customVolume?: CustomVolumeSettings;
}

export interface UserTrialStatus {
  enabled: boolean;
  eligible: boolean;
  hasUsedTrial: boolean;
  gb: number;
  days: number;
  requirePhone: boolean;
  phoneVerificationRequired?: boolean;
  capacityAvailable?: boolean;
  remainingStock?: number | null;
  unavailableReason?: string | null;
}

export interface TrialClaimResponse {
  success: boolean;
  configUsername: string;
  subUrl: string;
  handoffToken?: string | null;
  gb: number;
  days: number;
}

export interface LuckyWheelHistoryItem {
  id: string;
  amount: number;
  spinNumber: number;
  createdAt: string;
}

export interface LuckyWheelSummary {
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
}

export interface LuckyWheelStatusResponse extends LuckyWheelSummary {
  currentEffectiveLuck: number;
  history: LuckyWheelHistoryItem[];
}

export interface LuckyWheelSpinResponse {
  success: boolean;
  amount: number;
  balanceAfter: number;
  spinNumber: number;
  spinsRemaining: number;
  nextSpinAt: string | null;
}

export interface UserPaymentOrderDto {
  id: string;
  shortId: string;
  provider: 'forapp_card' | 'nowpayments' | string;
  status:
    | 'pending'
    | 'confirming'
    | 'completed'
    | 'partially_paid'
    | 'expired'
    | 'cancelled'
    | 'failed'
    | string;
  requestedAmount: number;
  payableAmount: number;
  payableAmountRial?: number | null;
  creditedAmount?: number | null;
  cashbackAmount?: number;
  cashbackPercent?: number;
  cardId?: string | null;
  cardNumber?: string | null;
  cardHolder?: string | null;
  bankName?: string | null;
  paymentUrl?: string | null;
  fiatAmountUsd?: string | null;
  exchangeRateTomanPerUsd?: number | null;
  payCurrency?: string | null;
  payAmount?: string | null;
  actuallyPaid?: string | null;
  providerStatus?: string | null;
  expiresAt: string;
  completedAt?: string | null;
  createdAt: string;
}

export interface CreateForAppOrderResponse {
  order: UserPaymentOrderDto;
  nativeUploadEnabled: boolean;
}

export interface CreateNowPaymentsOrderResponse {
  order: UserPaymentOrderDto;
}

export interface CheckPaymentOrderStatusResponse {
  order: UserPaymentOrderDto;
  newlyCompleted: boolean;
}

export interface CancelPaymentOrderResponse {
  success: boolean;
  order: UserPaymentOrderDto;
}

export interface UserProfileResponse {
  user: UserPortalProfile;
  settings: UserPortalSettings;
  trial?: UserTrialStatus | null;
  luckyWheel?: LuckyWheelSummary | null;
  pendingReceipt?: PendingReceiptInfo | null;
  activePaymentOrder?: UserPaymentOrderDto | null;
  appVersion?: AppVersionInfo;
}

export interface UserConfigRecord {
  id: string;
  configUsername: string;
  userLabel?: string | null;
  panelId?: string | null;
  panelName?: string | null;
  serviceId?: number | null;
  subUrl: string | null;
  handoffToken?: string | null;
  panelStatus: string | null;
  panelDataLimit: number | null;
  panelUsedTraffic: number | null;
  panelExpire: number | null;
  panelOnHoldExpireDuration?: number | null;
  autoRenewEnabled: boolean;
  autoRenewPackageId?: string | null;
  autoRenewPackageName?: string | null;
  autoRenewPrice?: number | null;
  lastSyncedAt?: string | null;
  createdAt: string;
}

export interface UserConfigUsageNode {
  nodeId: number | null;
  nodeName: string;
  usedTraffic: number;
}

export interface UserConfigNextPlanDto {
  id: number | null;
  dataLimit: number | null;
  expire: number | null;
  onHoldExpireDuration: number | null;
  duration: number | null;
  addRemainingTraffic: boolean;
  addRemainingTime: boolean;
}

export interface UserConfigUsageResponse {
  onlineAt: string | null;
  isOnline?: boolean;
  subUpdatedAt: string | null;
  subLastUserAgent?: string | null;
  lifetimeUsedTraffic: number | null;
  ipLimit?: number;
  speedLimitKbps?: number;
  dataLimitResetStrategy?: string;
  nextPlans?: UserConfigNextPlanDto[];
  onlineIps?: string[];
  links?: string[];
  nodes: UserConfigUsageNode[];
}

export interface ConfigRefundQuoteResponse {
  eligible: boolean;
  reason?: string;
  configId?: string;
  configUsername?: string;
  grossAmount?: number;
  cashbackWithheld?: number;
  refundAmount?: number;
  purchasedAt?: string;
}

export interface ConfigDeleteResponse {
  success: boolean;
  refunded: boolean;
  refundAmount: number;
  configUsername: string;
}

export interface RecipientPreview {
  telegramId: number;
  displayName: string;
  username: string | null;
}

export interface ConfigTransferPreviewResponse {
  recipient: RecipientPreview;
  autoRenewWillReset: boolean;
}

export interface ConfigTransferResponse {
  success: boolean;
  configUsername: string;
  toTelegramId: number;
}

export interface ClaimSubLinkResponse {
  success: boolean;
  username: string;
  panelId?: string | null;
  messageKey: string;
}

export interface SyncAllConfigsResponse {
  success: boolean;
  total: number;
  synced: number;
  failed: number;
}

export interface ToggleAutoRenewResponse {
  success: boolean;
  autoRenewEnabled: boolean;
  packageId?: string;
  packageName?: string;
  price?: number;
}

export interface ToggleConfigStatusResponse {
  success: boolean;
  status: string;
}

export interface RevokeConfigResponse {
  success: boolean;
  subUrl: string;
  handoffToken?: string | null;
}

export interface UpdateConfigLabelResponse {
  success: boolean;
  id: string;
  configUsername: string;
  userLabel: string | null;
}

export interface RefreshConfigResponse {
  success: boolean;
  config: {
    panelStatus: string | null;
    panelDataLimit: number | null;
    panelUsedTraffic: number | null;
    panelExpire: number | null;
    panelOnHoldExpireDuration?: number | null;
    lastSyncedAt: string | Date | null;
  };
}

export interface UserConfigsResponse {
  configs: UserConfigRecord[];
}

export interface UserCategoryItem {
  id: string;
  name: string;
  description?: string | null;
  icon?: string | null;
  displayOrder: number;
}

export interface UserPackageItem {
  id: string;
  name: string;
  gbAmount: number;
  durationDays: number;
  durationHours?: number | null;
  price: number;
  originalPrice?: number;
  effectivePrice?: number;
  discountAmount?: number;
  firstPurchasePrice?: number | null;
  firstPurchaseApplied?: boolean;
  priceCurrency?: 'IRT' | 'USDT';
  currencyPrice?: number | null;
  appliedUsdtRate?: number | null;
  checkoutNote?: string | null;
  groupDiscountPercent?: number;
  groupDiscountAmount?: number;
  catalogDiscountAmount?: number;
  activeDiscountTitle?: string | null;
  discountExpiresAt?: string | null;
  categoryId?: string | null;
  startOnFirstUse?: boolean;
  rolloverQuota?: boolean;
  ipLimit?: number | null;
  speedLimitKbps?: number | null;
  dataLimitResetStrategy?: string | null;
  featured?: boolean;
  remainingStock?: number | null;
  lowStock?: boolean;
  available?: boolean;
  unavailableReason?: string | null;
  userLimitReached?: boolean;
  maxPurchasesPerUser?: number | null;
}

export interface UserPackagesResponse {
  packages: UserPackageItem[];
  categories?: UserCategoryItem[];
  volumePricingTiers?: VolumePricingTierItem[];
}

export interface RolloverPreviewDto {
  enabled: boolean;
  currentRemainingGb?: number | null;
  currentRemainingDays?: number | null;
  projectedTotalGb?: number | null;
  projectedTotalDays?: number | null;
}

export interface EarlyRenewalGiftDto {
  giftId: string;
  title: string;
  minEarlyDays: number;
  rewardType: 'extra_gb' | 'extra_days' | 'wallet_credit' | 'promo_code';
  rewardValue: number;
  promoDiscountType: string | null;
  promoValidDays: number | null;
}

export interface GrantedPurchaseGiftDto {
  grantId: string;
  giftId: string;
  title: string;
  rewardType: 'extra_gb' | 'extra_days' | 'wallet_credit' | 'promo_code';
  rewardValue: number;
  generatedPromoCode?: string;
  promoDiscountType?: string | null;
}

export interface UserRenewalOptionsResponse {
  config: {
    id: string;
    configUsername: string;
    userLabel?: string | null;
    panelStatus: string | null;
    currentRemainingGb: number | null;
    currentRemainingDays: number | null;
    autoRenewEnabled: boolean;
    autoRenewPackageId: string | null;
    autoRenewPackageName?: string | null;
    autoRenewPrice: number | null;
  };
  packages: UserPackageItem[];
  defaultRolloverEnabled: boolean;
  customVolumeEnabled: boolean;
  canUseNextPlan?: boolean;
  earlyRenewalGifts?: EarlyRenewalGiftDto[];
}

export interface UserAddonOptionsResponse {
  configId: string;
  configUsername: string;
  panelStatus: string;
  groupDiscountPercent: number;
  extraGb: {
    enabled: boolean;
    eligible: boolean;
    reason: string | null;
    pricePerGb: number;
    effectivePricePerGb: number;
    minGb: number;
    maxGb: number;
  };
  extraDays: {
    enabled: boolean;
    eligible: boolean;
    reason: string | null;
    pricePerDay: number;
    effectivePricePerDay: number;
    minDays: number;
    maxDays: number;
  };
}

export interface ActivateNextPlanResponse {
  success: boolean;
  config: {
    panelStatus: string | null;
    panelDataLimit: number | null;
    panelUsedTraffic: number;
    panelExpire: number | null;
    nextPlans: UserConfigNextPlanDto[];
  };
}

export interface PromoQuoteResponse {
  valid: boolean;
  code: string;
  type: 'percent' | 'fixed' | 'gift_gb' | string;
  value: number;
  originalPrice: number;
  effectivePrice: number;
  finalAmount: number;
  discountAmount: number;
  baseGb: number;
  bonusGb: number;
  finalGb: number;
}

export interface PromoRedeemResponse {
  success: boolean;
  code?: string;
  type: 'gift_credit';
  value: number;
  messageKey: string;
  availableBalance?: number;
}

export interface WalletDeficitContext {
  amount: number;
  itemName: string;
}

export interface UserTransactionRecord {
  id: string;
  amount: number;
  balanceAfter: number;
  type: string;
  description: string;
  createdAt: string;
}

export interface UserTransactionsResponse {
  transactions: UserTransactionRecord[];
  total: number;
  totalPages: number;
  page: number;
  filter?: TransactionFilterType;
}

export interface UserReceiptRecord {
  id: string;
  shortId: string;
  amount: number;
  status: string;
  cardNumber: string | null;
  createdAt: string;
  updatedAt: string;
}

export interface UserReceiptsResponse {
  receipts: UserReceiptRecord[];
  total: number;
  totalPages: number;
  page: number;
}

export interface PrepareTopupResponse {
  requestedAmount: number;
  payableAmount: number;
  isUniqueAmount: boolean;
  card: {
    id: string;
    cardNumber: string;
    cardHolder: string;
    bankName: string;
  };
  nativeUploadEnabled: boolean;
}

export interface SubmitTopupReceiptResponse {
  success: boolean;
  receiptId: string;
  shortId: string;
  amount: number;
  status: string;
  duplicateWarning?: boolean;
}

export interface WalletTransferPreviewResponse {
  recipient: RecipientPreview;
}

export interface WalletTransferResponse {
  success: boolean;
  amount: number;
  toTelegramId: number;
  fromBalanceAfter: number;
}

export interface CreateCheckoutPayload {
  kind?: 'new_config' | 'renew_config' | 'extra_gb' | 'extra_days';
  configId?: string;
  packageId?: string;
  custom?: {
    gb: number;
    days: number;
  };
  addon?: {
    quantity: number;
  };
  promoCode?: string;
  requestedUsername?: string;
  useNextPlan?: boolean;
}

export interface UserCheckoutResponse {
  checkoutId: string;
  kind?: 'new_config' | 'renew_config' | 'extra_gb' | 'extra_days';
  configId?: string;
  configUsername?: string;
  name: string;
  gb: number;
  bonusGb?: number;
  finalGb?: number;
  days: number;
  durationHours?: number | null;
  checkoutNote?: string | null;
  firstPurchaseApplied?: boolean;
  priceCurrency?: 'IRT' | 'USDT';
  currencyPrice?: number | null;
  appliedUsdtRate?: number | null;
  price: number;
  basePrice?: number;
  quotedAmount: number;
  originalPrice?: number;
  effectivePrice?: number;
  discountAmount?: number;
  groupDiscountPercent?: number;
  groupDiscountAmount?: number;
  catalogDiscountAmount?: number;
  activeDiscountTitle?: string | null;
  discountExpiresAt?: string | null;
  promoCode?: string | null;
  promoType?: string | null;
  promoDiscountAmount?: number;
  requestedUsername?: string | null;
  startOnFirstUse?: boolean;
  rolloverEnabled?: boolean;
  useNextPlan?: boolean;
  rolloverPreview?: RolloverPreviewDto;
  availableBalance: number;
  creditLimit?: number;
  purchasingPower?: number;
  expiresAt: string;
}

export interface UserConfirmCheckoutResponse {
  success: boolean;
  kind?: 'new_config' | 'renew_config' | 'extra_gb' | 'extra_days';
  configUsername: string;
  subUrl?: string;
  handoffToken?: string | null;
  startOnFirstUse?: boolean;
  queuedAsNextPlan?: boolean;
  nextPlansCount?: number | null;
  grantedGifts?: GrantedPurchaseGiftDto[];
  availableBalanceAfter?: number;
  creditLimit?: number;
  purchasingPowerAfter?: number;
}

export type ForcedJoinScopeDto = 'off' | 'all' | 'trial_only' | 'purchase_and_trial';

export interface ForcedJoinChannelDto {
  id: string;
  channelId: string;
  title: string;
  inviteLink: string;
}

export interface ForcedJoinErrorPayload {
  code?: string;
  scope?: ForcedJoinScopeDto;
  channels?: ForcedJoinChannelDto[];
}

export interface ForcedJoinCheckResponse {
  joined: boolean;
  scope: ForcedJoinScopeDto;
  channels: ForcedJoinChannelDto[];
}

export interface UserBootstrapResponse {
  profile: UserProfileResponse;
  configs: UserConfigsResponse;
  transactions: UserTransactionsResponse;
}

export type UserTutorialOs = 'android' | 'ios' | 'windows' | 'macos';
export type UserTutorialSmartConnectId =
  'happ' | 'v2rayng' | 'hiddify' | 'karing' | 'streisand' | 'v2box' | null;

export interface UserDeviceTutorialDto {
  id: string;
  os: UserTutorialOs;
  appName: string;
  smartConnectAppId: UserTutorialSmartConnectId;
  installUrl: string;
  stepsFa: string[];
  stepsEn: string[];
  recommended: boolean;
  enabled: boolean;
}

export interface UserTutorialsResponse {
  enabled?: boolean;
  tutorials: UserDeviceTutorialDto[];
}
