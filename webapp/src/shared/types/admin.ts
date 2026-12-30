export type TabType = 'overview' | 'receipts' | 'users' | 'panels' | 'packages' | 'coming-soon';

export interface DashboardStats {
  totalUsers: number;
  totalSales: number;
  dailyRevenue: number;
  weeklyRevenue: number;
  monthlyRevenue: number;
  totalReferralBonus: number;
  totalCashback: number;
  activeSubscriptions: number;
  inactiveSubscriptions: number;
  pendingReceipts: number;
}

export interface PanelHealth {
  configured: number;
  healthy: number;
  allHealthy?: boolean;
  latencyMs?: number;
}

export type ReceiptDepositSource = 'manual_receipt' | 'forapp_auto' | 'forapp_manual';

export interface TopupReceipt {
  id: string;
  telegramId: number;
  amount: number;
  status: string;
  createdAt: string;
  updatedAt?: string;
  photoFileId?: string;
  mediaType?: string;
  reviewedBy?: number | null;
  rejectReason?: string | null;
  duplicateOfReceiptId?: string | null;
  duplicateWarning?: string | null;
  voidedAt?: string | null;
  voidedBy?: number | null;
  voidReason?: string | null;
  cardId?: string | null;
  cardNumber?: string | null;
  cardSummary?: string | null;
  source?: ReceiptDepositSource;
  bankName?: string | null;
  forappCode?: string | null;
  matchedOrderId?: string | null;
  rawBody?: string | null;
  user?: {
    username?: string | null;
    firstName?: string | null;
    lastName?: string | null;
    balance?: number;
  } | null;
}

export interface ReceiptAdminProfile {
  telegramId: number;
  username: string | null;
  firstName: string | null;
  lastName: string | null;
}

export interface ReceiptSettings {
  enabled: boolean;
  mode: 'full' | 'simple';
  duplicatePolicy?: 'warn' | 'block';
  admins: number[];
  allAdmins: number[];
  adminProfiles?: ReceiptAdminProfile[];
}

export interface AdminUserGroupBadge {
  id: string;
  name: string;
  badge: string | null;
  isDefault: boolean;
  isAssigned: boolean;
  expiresAt: string | null;
  discountPercent: number;
  applyDiscountToCustomVolume?: boolean;
  creditLimit: number;
}

export interface UserProfile {
  telegramId: number;
  username: string | null;
  firstName: string | null;
  lastName: string | null;
  balance: number;
  reservedBalance?: number;
  creditLimit?: number;
  group?: AdminUserGroupBadge | null;
  totalSpend: number;
  activeSubscriptionCount: number;
  isBanned?: boolean;
  isAdmin?: boolean;
  hasUsedTrial?: boolean;
  referralCode?: string | null;
  referredUserCount?: number;
  referralBonusEarned?: number;
  cashbackEarned?: number;
  cardPaymentPolicy?: 'allow' | 'block' | null;
  referralRewardsSuspended?: boolean;
  createdAt: string;
}

export interface UserAuditLogItem {
  id: string;
  actorTelegramId: number;
  action: string;
  entityType: string;
  entityId: string;
  targetTelegramId?: number | null;
  metadata?: string | null;
  createdAt: string;
}

export interface UserConfigItem {
  id: string;
  panelId: string;
  panelName?: string;
  serviceId: number;
  configUsername: string;
  userLabel?: string | null;
  subUrl: string | null;
  panelStatus: string | null;
  panelDataLimit: number | null;
  panelUsedTraffic: number | null;
  panelExpire: number | null;
  panelOnHoldExpireDuration?: number | null;
  autoRenewEnabled: boolean;
  isClaimed: boolean;
  createdAt: string;
}

export interface UserTransactionItem {
  id: string;
  amount: number;
  balanceAfter: number;
  type: string;
  description: string;
  referenceId?: string | null;
  createdAt: string;
}

export type UserFilterType = 'all' | 'active_subs' | 'has_balance' | 'negative_balance' | 'banned';
export type UserSortType = 'newest' | 'balance_desc' | 'subs_desc' | 'spend_desc';

export interface UserReportSummary {
  user: UserProfile;
  totalDeposit: number;
  totalSpend: number;
  totalRefund: number;
  totalCashback: number;
  totalReferralBonus: number;
  totalLuckyWheel: number;
  totalTransactions: number;
  activeConfigsCount: number;
  totalConfigsCount: number;
  totalOrdersCount: number;
  receiptsApprovedCount: number;
  receiptsRejectedCount: number;
  receiptsPendingCount: number;
  forappApprovedCount?: number;
  totalReceiptsCount: number;
  auditEventsCount: number;
}

export interface UserOrder {
  id: string;
  packageName?: string | null;
  type?: string;
  configUsername?: string | null;
  gbAmount?: number | null;
  durationDays?: number | null;
  amount: number;
  status: string;
  createdAt: string;
}

export interface UserReceiptItem {
  id: string;
  amount: number;
  status: string;
  createdAt: string;
  updatedAt?: string;
  photoFileId?: string | null;
  mediaType?: string | null;
  reviewedBy?: number | null;
  cardNumber?: string | null;
  duplicateOfReceiptId?: string | null;
  voidedAt?: string | null;
  voidedBy?: number | null;
  voidReason?: string | null;
  source?: ReceiptDepositSource;
  bankName?: string | null;
  forappCode?: string | null;
  matchedOrderId?: string | null;
  rawBody?: string | null;
  cardSummary?: string | null;
}

export type InventoryUnavailableReason =
  | 'panel_disabled'
  | 'service_disabled'
  | 'panel_capacity_full'
  | 'service_capacity_full'
  | 'panel_out_of_stock'
  | 'service_out_of_stock'
  | 'panel_daily_limit_reached'
  | 'service_daily_limit_reached'
  | 'package_out_of_stock'
  | 'package_user_limit_reached'
  | 'trial_out_of_stock'
  | 'trial_daily_limit_reached'
  | 'custom_volume_out_of_stock'
  | 'custom_volume_daily_limit_reached';

export interface FleetCapacitySummary {
  totalPanels: number;
  fullPanelsCount: number;
  lowCapacityPanelsCount: number;
  pausedServicesCount: number;
  fullServicesCount: number;
}

export interface PanelServiceSummary {
  serviceId: number;
  name: string;
  enabled?: boolean;
  isDefault: boolean;
  isCustomTarget?: boolean;
  maxConfigs?: number | null;
  stockRemaining?: number | null;
  dailyCreateLimit?: number | null;
  activeConfigsCount?: number;
  reservedCount?: number;
  todayCreatedCount?: number;
  remainingCapacity?: number | null;
  utilizationPercent?: number | null;
  isAvailableForCreate?: boolean;
  unavailableReason?: InventoryUnavailableReason | null;
}

export interface PanelSummary {
  id: string;
  name: string;
  baseUrl?: string;
  enabled: boolean;
  isDefault: boolean;
  credentialConfigured: boolean;
  credentialMode: 'api_key' | 'password' | 'none';
  maxConfigs?: number | null;
  stockRemaining?: number | null;
  dailyCreateLimit?: number | null;
  reservedCount?: number;
  todayCreatedCount?: number;
  remainingCapacity?: number | null;
  utilizationPercent?: number | null;
  isAvailableForCreate?: boolean;
  unavailableReason?: InventoryUnavailableReason | null;
  services: PanelServiceSummary[];
  packagesCount?: number;
  activeConfigsCount?: number;
  healthy?: boolean;
  latencyMs?: number;
}

export interface FleetSummary {
  totalPanels: number;
  healthyPanels: number;
  disabledPanels: number;
  unhealthyPanels: number;
  totalActiveConfigs: number;
  totalServices: number;
  allHealthy: boolean;
  fullPanelsCount?: number;
  lowCapacityPanelsCount?: number;
  pausedServicesCount?: number;
  fullServicesCount?: number;
}

export type BalanceOperation = 'add' | 'deduct' | 'set';

export type PackageResetStrategy = 'no_reset' | 'day' | 'week' | 'month' | 'year';
export type PackagePriceCurrency = 'IRT' | 'USDT';

export interface AdminPackageDto {
  id: string;
  name: string;
  gbAmount: number;
  durationDays: number;
  durationHours?: number;
  price: number;
  firstPurchasePrice?: number;
  forPurchase?: boolean;
  forRenewal?: boolean;
  checkoutNote?: string;
  priceCurrency?: PackagePriceCurrency;
  currencyPrice?: number;
  enabled: boolean;
  panelId?: string;
  serviceId?: number;
  categoryId?: string;
  startOnFirstUse?: boolean;
  rolloverQuota?: boolean;
  ipLimit?: number;
  speedLimitKbps?: number;
  dataLimitResetStrategy?: PackageResetStrategy;
  stockRemaining?: number | null;
  reservedCount?: number;
  soldCount?: number;
  maxPurchasesPerUser?: number | null;
  effectiveRemaining?: number | null;
  isOutOfStock?: boolean;
  outOfStockReason?: InventoryUnavailableReason | null;
}

export interface AdminCategoryDto {
  id: string;
  name: string;
  description: string | null;
  icon: string | null;
  displayOrder: number;
  enabled: boolean;
  linkedPackagesCount: number;
  createdAt: string;
  updatedAt: string;
}

export interface AdminTargetServiceDto {
  serviceId: number;
  name: string;
  isDefault: boolean;
  enabled?: boolean;
  isAvailableForCreate?: boolean;
  remainingCapacity?: number | null;
  unavailableReason?: InventoryUnavailableReason | null;
}

export interface AdminTargetPanelDto {
  panelId: string;
  panelName: string;
  enabled: boolean;
  isDefault: boolean;
  defaultServiceId: number | null;
  isAvailableForCreate?: boolean;
  remainingCapacity?: number | null;
  unavailableReason?: InventoryUnavailableReason | null;
  services: AdminTargetServiceDto[];
}

export interface AdminPackagePoliciesDto {
  packageDisplayMode: 'specs' | 'name';
  lowTrafficThresholdGb: number;
  expiryWarningDays: number;
  refundWindowHours: number;
  showOutOfStockPackages?: boolean;
  lowStockThreshold?: number;
  currencyPriceRoundingStep?: 100 | 1000 | 10000;
  currencyRateMaxAgeMinutes?: number;
  addonExtraGbEnabled?: boolean;
  addonExtraGbPricePerGb?: number;
  addonExtraGbMin?: number;
  addonExtraGbMax?: number;
  addonExtraDaysEnabled?: boolean;
  addonExtraDaysPricePerDay?: number;
  addonExtraDaysMin?: number;
  addonExtraDaysMax?: number;
  nextPlansEnabled?: boolean;
}

export interface AdminCurrencyRateDto {
  rateToman: number;
  provider: string;
  fetchedAt: string;
  fresh: boolean;
  roundingStep: 100 | 1000 | 10000;
  maxAgeMinutes: number;
}

export interface AdminPackagesBoundsDto {
  maxPackages: number;
  maxNameLength: number;
  maxGbAmount: number;
  maxDurationDays: number;
  maxPrice: number;
  maxLowTrafficThresholdGb: number;
  maxExpiryWarningDays: number;
  maxRefundWindowHours: number;
  maxLowStockThreshold?: number;
  maxStockRemaining?: number;
}

export interface AdminPackagesResponse {
  packages: AdminPackageDto[];
  totalPackages: number;
  isFallbackActive: boolean;
  categories: AdminCategoryDto[];
  policies: AdminPackagePoliciesDto;
  currencyRate?: AdminCurrencyRateDto | null;
  targets: AdminTargetPanelDto[];
  bounds: AdminPackagesBoundsDto;
}

export interface CreateAdminPackagePayload {
  id?: string;
  name: string;
  gbAmount: number;
  durationDays: number;
  durationHours?: number | null;
  price: number;
  firstPurchasePrice?: number | null;
  forPurchase?: boolean;
  forRenewal?: boolean;
  checkoutNote?: string | null;
  priceCurrency?: PackagePriceCurrency;
  currencyPrice?: number | null;
  enabled?: boolean;
  panelId?: string | null;
  serviceId?: number | null;
  categoryId?: string | null;
  startOnFirstUse?: boolean;
  rolloverQuota?: boolean;
  ipLimit?: number | null;
  speedLimitKbps?: number | null;
  dataLimitResetStrategy?: PackageResetStrategy | null;
  stockRemaining?: number | null;
  maxPurchasesPerUser?: number | null;
}

export interface UpdateAdminPackagePayload {
  name?: string;
  gbAmount?: number;
  durationDays?: number;
  durationHours?: number | null;
  price?: number;
  firstPurchasePrice?: number | null;
  forPurchase?: boolean;
  forRenewal?: boolean;
  checkoutNote?: string | null;
  priceCurrency?: PackagePriceCurrency;
  currencyPrice?: number | null;
  enabled?: boolean;
  panelId?: string | null;
  serviceId?: number | null;
  categoryId?: string | null;
  startOnFirstUse?: boolean | null;
  rolloverQuota?: boolean | null;
  ipLimit?: number | null;
  speedLimitKbps?: number | null;
  dataLimitResetStrategy?: PackageResetStrategy | null;
  stockRemaining?: number | null;
  maxPurchasesPerUser?: number | null;
}

export interface AdminPackageMutationResponse {
  package: AdminPackageDto;
  packages: AdminPackageDto[];
}

export interface AdminPackageReorderResponse {
  packages: AdminPackageDto[];
}

export interface AdminPackageDeleteResponse {
  deletedId: string;
  packages: AdminPackageDto[];
}

export interface AdminCategoriesBoundsDto {
  maxNameLength: number;
  maxDescriptionLength: number;
  maxIconLength: number;
}

export interface AdminCategoriesResponse {
  categories: AdminCategoryDto[];
  uncategorizedPackagesCount: number;
  bounds: AdminCategoriesBoundsDto;
}

export interface CreateAdminCategoryPayload {
  id?: string;
  name: string;
  description?: string | null;
  icon?: string | null;
  displayOrder?: number;
  enabled?: boolean;
}

export interface UpdateAdminCategoryPayload {
  name?: string;
  description?: string | null;
  icon?: string | null;
  displayOrder?: number;
  enabled?: boolean;
}

export interface AdminCategoryMutationResponse {
  category: AdminCategoryDto;
  categories: AdminCategoryDto[];
}

export interface AdminCategoryDeleteResponse {
  deletedId: string;
  unlinkedPackagesCount: number;
  categories: AdminCategoryDto[];
}

export interface CustomPricingTargetDto {
  panelId: string;
  serviceId: number;
}

export interface CustomPricingSettingsDto {
  enabled: boolean;
  pricePerGb: number;
  pricePerDay: number;
  minGb: number;
  maxGb: number;
  defaultDays: number;
  target: CustomPricingTargetDto | null;
  warnings: string[];
  stockRemaining?: number | null;
  reservedCount?: number;
  soldCount?: number;
  dailyCreateLimit?: number;
  todayCreatedCount?: number;
  available?: boolean;
  effectiveRemaining?: number | null;
  unavailableReason?: InventoryUnavailableReason | null;
}

export interface VolumePricingTierDto {
  id: string;
  minGb: number;
  maxGb?: number | null;
  pricePerGb?: number | null;
  discountPercent?: number | null;
}

export interface CustomPriceOverrideDto {
  id: string;
  minGb?: number | null;
  maxGb?: number | null;
  minDays?: number | null;
  maxDays?: number | null;
  price?: number | null;
  pricePerGb?: number | null;
  pricePerDay?: number | null;
}

export interface CustomPricingBoundsDto {
  minGbLimit: number;
  maxGbLimit: number;
  minDaysLimit: number;
  maxDaysLimit: number;
  webMaxDaysLimit: number;
  maxRules: number;
  maxPrice: number;
}

export interface AdminCustomPricingResponse {
  settings: CustomPricingSettingsDto;
  tiers: VolumePricingTierDto[];
  overrides: CustomPriceOverrideDto[];
  targets: AdminTargetPanelDto[];
  bounds: CustomPricingBoundsDto;
}

export interface UpdateCustomPricingSettingsPayload {
  enabled?: boolean;
  pricePerGb?: number;
  pricePerDay?: number;
  minGb?: number;
  maxGb?: number;
  defaultDays?: number;
  target?: CustomPricingTargetDto | null;
  stockRemaining?: number | null;
  dailyCreateLimit?: number | null;
}

export interface CreateVolumeTierPayload {
  id?: string;
  minGb: number;
  maxGb?: number | null;
  pricePerGb?: number | null;
  discountPercent?: number | null;
}

export interface UpdateVolumeTierPayload {
  minGb?: number;
  maxGb?: number | null;
  pricePerGb?: number | null;
  discountPercent?: number | null;
}

export interface VolumeTierMutationResponse {
  tier: VolumePricingTierDto;
  tiers: VolumePricingTierDto[];
}

export interface CreatePriceOverridePayload {
  id?: string;
  minGb?: number | null;
  maxGb?: number | null;
  minDays?: number | null;
  maxDays?: number | null;
  price?: number | null;
  pricePerGb?: number | null;
  pricePerDay?: number | null;
}

export interface UpdatePriceOverridePayload {
  minGb?: number | null;
  maxGb?: number | null;
  minDays?: number | null;
  maxDays?: number | null;
  price?: number | null;
  pricePerGb?: number | null;
  pricePerDay?: number | null;
}

export interface PriceOverrideMutationResponse {
  override: CustomPriceOverrideDto;
  overrides: CustomPriceOverrideDto[];
}

export interface AdminPricingQuoteResultDto {
  totalPrice: number;
  volumePrice: number;
  durationPrice: number;
  pricePerGb: number;
  pricePerDay: number;
  tierId?: string;
  overrideId?: string;
}

export interface AdminPricingQuoteResponse {
  quote: AdminPricingQuoteResultDto;
  gbAmount: number;
  durationDays: number;
  warnings: string[];
}

export interface AdminBankCardDto {
  id: string;
  cardNumber: string;
  cardHolder: string;
  enabled: boolean;
  dailyCapToman: number | null;
  bankName?: string;
  dailyUsageToman: number;
  remainingCapToman: number | null;
  isCapReached: boolean;
  detectedBankName?: string;
  luhnValid: boolean;
  allowedGroupIds?: string[];
}

export interface AdminLegacyBankCardDto {
  id: string;
  cardNumber: string;
  cardHolder: string;
  enabled: boolean;
  dailyCapToman: number | null;
  bankName?: string;
}

export interface AdminBankCardsResponse {
  cards: AdminBankCardDto[];
  legacyCard: AdminLegacyBankCardDto | null;
  activeCount: number;
  rotationActive: boolean;
  uniqueTopupAmountEnabled: boolean;
  cardPaymentMinAccountDays?: number;
  bounds: { maxCards: number };
}

export interface CreateAdminBankCardPayload {
  cardNumber: string;
  cardHolder: string;
  bankName?: string | null;
  dailyCapToman?: number | null;
  enabled?: boolean;
  allowedGroupIds?: string[] | null;
}

export interface UpdateAdminBankCardPayload {
  cardNumber?: string;
  cardHolder?: string;
  bankName?: string | null;
  dailyCapToman?: number | null;
  enabled?: boolean;
  allowedGroupIds?: string[] | null;
}

export interface UpdateAdminBankCardSettingsPayload {
  uniqueTopupAmountEnabled?: boolean;
  cardPaymentMinAccountDays?: number;
  cardNumber?: string;
  cardHolder?: string;
}

export interface AdminForAppStatsDto {
  matched24h: number;
  matched7d: number;
  manualMatched7d: number;
  totalVolume7dToman: number;
  lastWebhookAt: string | null;
  activeCardsCount: number;
}

export interface AdminForAppConfigDto {
  enabled: boolean;
  apiKeyConfigured: boolean;
  apiKeyMasked: string | null;
  orderExpiryMinutes: number;
  autoMatchRoundAmount?: boolean;
  webhookUrl: string | null;
  unmatchedCount: number;
  stats?: AdminForAppStatsDto;
}

export interface AdminNowPaymentsConfigDto {
  enabled: boolean;
  sandbox: boolean;
  apiKeyConfigured: boolean;
  apiKeyMasked?: string | null;
  ipnSecretConfigured: boolean;
  ipnSecretMasked?: string | null;
  rateMode: 'manual' | 'auto';
  manualUsdRateToman: number;
  effectiveUsdRateToman: number;
  effectiveRateSource: 'auto' | 'manual' | 'fallback';
  effectiveRateProvider?: string | null;
  effectiveRateFetchedAt?: string | null;
  minAmountToman: number;
  maxAmountToman: number;
  cashbackPercent: number;
  orderExpiryMinutes: number;
  webhookUrl: string | null;
}

export interface AdminPaymentGatewaysResponse {
  forapp: AdminForAppConfigDto;
  nowpayments: AdminNowPaymentsConfigDto;
}

export interface UpdateAdminForAppPayload {
  enabled?: boolean;
  orderExpiryMinutes?: number;
  autoMatchRoundAmount?: boolean;
}

export interface AdminRotateForAppKeyResponse {
  success: boolean;
  apiKey: string;
  apiKeyMasked: string;
  webhookUrl: string | null;
  forapp: AdminForAppConfigDto;
}

export interface AdminForAppUserSummaryDto {
  telegramId: number;
  firstName: string | null;
  lastName: string | null;
  username: string | null;
}

export interface AdminForAppDepositCandidateDto {
  orderId: string;
  orderShortId: string;
  telegramId: number;
  firstName: string | null;
  lastName: string | null;
  username: string | null;
  orderStatus: string;
  requestedAmount: number;
  payableAmount: number;
  bankName: string | null;
  orderCreatedAt: string;
  orderExpiresAt: string;
  deltaSeconds: number;
  reason: string;
  confidence: 'high' | 'medium';
  hasPendingReceipt: boolean;
  hasApprovedReceipt: boolean;
}

export interface AdminForAppDepositDto {
  id: string;
  idempotencyKey: string;
  forappMessageId: string | null;
  amountRial: number;
  amountToman: number | null;
  unit: string;
  isDeposit: boolean | null;
  bank: string | null;
  sender: string | null;
  code: string | null;
  rawBody: string | null;
  device: string | null;
  receivedAt: string | null;
  status: 'matched' | 'unmatched' | 'ignored' | 'manual_matched' | 'dismissed' | string;
  matchedOrderId: string | null;
  matchedTelegramId: number | null;
  matchedByAdminId: number | null;
  walletTransactionId: string | null;
  note: string | null;
  correlationReason?: string | null;
  relatedOrderId?: string | null;
  candidates?: AdminForAppDepositCandidateDto[];
  matchedUser?: AdminForAppUserSummaryDto | null;
  createdAt: string;
  updatedAt: string;
}

export interface AdminForAppDepositCountsDto {
  unmatched: number;
  matched: number;
  dismissed: number;
  ignored: number;
  all: number;
}

export interface AdminForAppDepositsResponse {
  items: AdminForAppDepositDto[];
  total: number;
  unmatchedCount: number;
  counts?: AdminForAppDepositCountsDto;
  page: number;
  totalPages: number;
}

export interface UpdateAdminNowPaymentsPayload {
  enabled?: boolean;
  sandbox?: boolean;
  apiKey?: string | null;
  ipnSecret?: string | null;
  rateMode?: 'manual' | 'auto';
  manualUsdRateToman?: number;
  minAmountToman?: number;
  maxAmountToman?: number;
  cashbackPercent?: number;
  orderExpiryMinutes?: number;
}

export interface TestNowPaymentsResponse {
  ok: boolean;
  message: string;
  sandbox: boolean;
  rateToman: number;
  rateSource: 'auto' | 'manual' | 'fallback';
  rateProvider?: string | null;
  apiReachable?: boolean;
  apiKeyConfigured?: boolean;
  apiKeyValid?: boolean | null;
  ipnSecretConfigured?: boolean;
  webhookConfigured?: boolean;
}

export type AdminForcedJoinScope = 'off' | 'all' | 'trial_only' | 'purchase_and_trial';

export interface AdminForcedJoinChannelDto {
  id: string;
  channelId: string;
  title: string;
  inviteLink: string;
  enabled: boolean;
}

export interface AdminForcedJoinConfigResponse {
  scope: AdminForcedJoinScope;
  channels: AdminForcedJoinChannelDto[];
  activeCount: number;
  maxChannels: number;
  scopes?: AdminForcedJoinScope[];
}

export interface AdminForcedJoinTestResponse {
  ok: boolean;
  isAdmin: boolean;
  channelId: string;
  status?: string;
  chatTitle?: string;
  inviteLink?: string;
  errorCode?: string;
  errorMessage?: string;
}

export interface CreateAdminForcedJoinChannelPayload {
  channelId: string;
  title: string;
  inviteLink?: string | null;
  enabled?: boolean;
}

export interface UpdateAdminForcedJoinChannelPayload {
  channelId?: string;
  title?: string;
  inviteLink?: string | null;
  enabled?: boolean;
}

export type BulkGiftTargetStatusDto = 'active' | 'on_hold' | 'limited';

export type BulkGiftJobStatusDto =
  'queued' | 'running' | 'cancel_requested' | 'cancelled' | 'completed';

export interface AdminBulkGiftJobDto {
  id: string;
  actorTelegramId: number;
  giftGb: number;
  giftDays: number;
  targetStatuses: BulkGiftTargetStatusDto[];
  panelId: string | null;
  serviceId: number | null;
  notifyMessage: string | null;
  status: BulkGiftJobStatusDto;
  totalCount: number;
  appliedCount: number;
  skippedCount: number;
  failedCount: number;
  createdAt: string;
  startedAt: string | null;
  completedAt: string | null;
  updatedAt: string;
}

export interface AdminBulkGiftPanelDto {
  id: string;
  name: string;
  enabled: boolean;
  services: Array<{
    serviceId: number;
    name: string;
    isDefault: boolean;
  }>;
}

export interface AdminBulkGiftJobsResponse {
  items: AdminBulkGiftJobDto[];
  total: number;
  page: number;
  totalPages: number;
  activeCount: number;
  panels: AdminBulkGiftPanelDto[];
  limits: {
    maxGb: number;
    maxDays: number;
    maxMessageLength: number;
  };
}

export interface BulkGiftPreviewPayload {
  targetStatuses: BulkGiftTargetStatusDto[];
  panelId?: string | null;
  serviceId?: number | null;
}

export interface BulkGiftPreviewResponse {
  configCount: number;
  userCount: number;
}

export interface CreateBulkGiftJobPayload extends BulkGiftPreviewPayload {
  giftGb: number;
  giftDays: number;
  notifyMessage?: string | null;
  referenceId?: string;
}

export interface AdminUserGroupDto {
  id: string;
  name: string;
  badge: string | null;
  isDefault: boolean;
  discountPercent: number;
  applyDiscountToCustomVolume: boolean;
  customPricePerGb: number | null;
  customPricePerDay: number | null;
  allowCatalogDiscounts: boolean;
  allowPromoCodes: boolean;
  allowCashback: boolean;
  allowLuckyWheel: boolean;
  allowCustomServiceName: boolean;
  creditLimit: number;
  memberCount: number;
  createdAt?: string;
  updatedAt?: string;
}

export interface AdminUserGroupsResponse {
  groups: AdminUserGroupDto[];
}

export interface CreateAdminUserGroupPayload {
  name: string;
  badge?: string | null;
  isDefault?: boolean;
  discountPercent?: number;
  applyDiscountToCustomVolume?: boolean;
  customPricePerGb?: number | null;
  customPricePerDay?: number | null;
  allowCatalogDiscounts?: boolean;
  allowPromoCodes?: boolean;
  allowCashback?: boolean;
  allowLuckyWheel?: boolean;
  allowCustomServiceName?: boolean;
  creditLimit?: number;
}

export type UpdateAdminUserGroupPayload = Partial<CreateAdminUserGroupPayload>;

export interface AssignUserGroupPayload {
  groupId: string | null;
  durationDays?: number | null;
  expiresAt?: string | null;
}

export interface DeleteAdminUserGroupResponse {
  success: boolean;
  deleted: boolean;
  transferredCount: number;
  targetGroupId: string | null;
}

// ── v0.5.5 Panel Role Limits, Username Grants, Direct Configs, Broadcast, Channels, Analytics, Cleanup ──

export interface PanelAdminUserPermissionsDto {
  create: boolean;
  delete: boolean;
  reset_usage: boolean;
  periodic_usage_reset?: boolean;
  revoke: boolean;
  create_on_hold: boolean;
  allow_unlimited_data: boolean;
  allow_unlimited_expire: boolean;
  allow_next_plan?: boolean;
  advanced_actions?: boolean;
  set_flow?: boolean;
  allow_custom_key?: boolean;
  max_data_limit_per_user: number | null;
  min_data_limit_per_user: number | null;
  manage_speed_limit?: boolean;
  max_speed_limit_per_user?: number | null;
  manage_ip_limit: boolean;
  max_ip_limit_per_user: number | null;
}

export interface RemotePanelServiceDto {
  id: number;
  name: string;
  description: string | null;
  usage_coefficient: number;
  used_traffic: number;
  lifetime_used_traffic: number;
  host_count: number;
  user_count: number;
  has_hosts: boolean;
  broken: boolean;
  alreadyImported: boolean;
  localName: string | null;
  localEnabled: boolean | null;
  localIsDefault: boolean;
}

export interface RemotePanelServicesResponse {
  panelId: string;
  panelName: string;
  services: RemotePanelServiceDto[];
}

export interface SyncPanelServicesResponse {
  success: boolean;
  panelId: string;
  added: number;
  updated: number;
  totalRemote: number;
  brokenServices: number[];
  noHostServices: number[];
  services: PanelServiceSummary[];
}

export interface PanelTelemetryResourceDto {
  current: number;
  total: number;
  percent: number;
}

export interface PanelTelemetrySystemDto {
  version: string | null;
  channel: string | null;
  os: string | null;
  cpu_cores: number;
  cpu_threads: number;
  cpu_usage: number;
  total_user: number;
  online_users: number;
  online_users_usage: number;
  online_users_upload_speed: number;
  online_users_download_speed: number;
  users_active: number;
  users_on_hold: number;
  users_disabled: number;
  users_expired: number;
  users_limited: number;
  incoming_bandwidth: number;
  outgoing_bandwidth: number;
  incoming_bandwidth_speed: number;
  outgoing_bandwidth_speed: number;
  total_incoming_bandwidth_speed: number;
  total_outgoing_bandwidth_speed: number;
  memory: PanelTelemetryResourceDto | null;
  swap: PanelTelemetryResourceDto | null;
  disk: PanelTelemetryResourceDto | null;
  load_avg: number[];
  uptime_seconds: number;
  panel_uptime_seconds: number;
  xray_running: boolean;
  xray_version: string | null;
  panel_cpu_percent: number;
  panel_memory_percent: number;
  last_xray_error: string | null;
  last_telegram_error: string | null;
}

export interface PanelTelemetryNodeDto {
  id: number;
  name: string;
  address: string | null;
  port: number | null;
  status: string;
  agent_status: string | null;
  xray_status: string | null;
  xray_version: string | null;
  uplink: number;
  downlink: number;
  upload_speed: number;
  download_speed: number;
  cpu_usage_percent: number;
  memory_usage_percent: number;
  usage_coefficient: number;
  uptime_seconds: number;
  message: string | null;
  applied_revision: number | null;
  desired_revision: number | null;
}

export interface PanelTelemetryResponse {
  fetchedAt: string;
  panelId: string;
  panelName: string;
  credentialMode: 'api_key' | 'password' | 'none';
  system: PanelTelemetrySystemDto | null;
  nodes: PanelTelemetryNodeDto[];
  accountNodes: Array<{
    node_id: number | null;
    node_name: string;
    used_traffic: number;
  }>;
  nodeSource: 'nodes' | 'myaccount_nodes' | 'unavailable';
}

export interface PanelAdminServiceLimitDto {
  serviceId: number;
  serviceName: string | null;
  dataLimit: number | null;
  usedTraffic: number;
  remainingData: number | null;
  usersLimit: number | null;
  currentUsersCount: number;
  remainingUsers: number | null;
  trafficBasis: string | null;
}

export interface PanelLimitsResponse {
  panelId: string;
  panelName: string;
  limits: {
    fetchedAt: string;
    username: string;
    role: string;
    status: string;
    expire: number | null;
    trafficBasis: string | null;
    dataLimit: number | null;
    usedTraffic: number;
    remainingData: number | null;
    usersLimit: number | null;
    currentUsersCount: number;
    remainingUsers: number | null;
    useServiceTrafficLimits: boolean;
    userSpeedLimitEnabled?: boolean;
    allowedServices: number[];
    userPermissions: PanelAdminUserPermissionsDto | null;
    serviceLimits: PanelAdminServiceLimitDto[];
  };
  warnings: Array<{
    packageId: string;
    packageName: string;
    reason: string;
  }>;
}

export interface PendingUsernameGrantDto {
  id: string;
  usernameLower: string;
  initialBalance: number;
  groupId: string | null;
  groupDurationDays: number | null;
  assignedConfigPanelId: string | null;
  assignedConfigUsername: string | null;
  note: string | null;
  createdBy: number;
  claimedByTelegramId: number | null;
  claimedAt: string | null;
  createdAt: string;
}

export interface CreateOrGrantUserPayload {
  identifier: string;
  initialBalance?: number;
  groupId?: string | null;
  groupDurationDays?: number | null;
  assignedConfigPanelId?: string | null;
  assignedConfigUsername?: string | null;
  note?: string | null;
}

export type RebeccaDataLimitResetStrategy = 'no_reset' | 'day' | 'week' | 'month' | 'year';

export interface AdminCreateConfigPayload {
  panelId?: string;
  serviceId?: number;
  configUsername?: string;
  gbAmount?: number | null;
  durationDays?: number | null;
  ipLimit?: number | null;
  speedLimitKbps?: number | null;
  dataLimitResetStrategy?: RebeccaDataLimitResetStrategy | null;
  status?: 'active' | 'on_hold';
  note?: string;
}

export interface AdminUpdateConfigPayload {
  panelId?: string;
  serviceId?: number | null;
  newUsername?: string | null;
  dataLimitGb?: number | null;
  dataLimitResetStrategy?: RebeccaDataLimitResetStrategy | null;
  expireTimestamp?: number | null;
  extendDays?: number | null;
  ipLimit?: number | null;
  speedLimitKbps?: number | null;
  status?: 'active' | 'disabled' | 'on_hold';
  note?: string | null;
}

export interface RichInlineButtonDto {
  text: string;
  kind: 'url' | 'shop' | 'trial' | 'webapp' | 'wallet';
  url?: string;
}

export interface AdminBroadcastJobDto {
  id: string;
  actorTelegramId: number;
  audience: string;
  groupId: string | null;
  panelId: string | null;
  localeFilter: string | null;
  parseMode: string;
  mediaType: string;
  mediaFileId: string | null;
  buttonsJson: string | null;
  disableNotification: boolean;
  pinMessage: boolean;
  scheduledAt: string | null;
  message: string;
  status: string;
  recipientCount: number;
  sentCount: number;
  failedCount: number;
  createdAt: string;
  startedAt: string | null;
  completedAt: string | null;
}

export interface ManagedChannelDto {
  id: string;
  chatId: string;
  title: string;
  username: string | null;
  inviteLink: string | null;
  canPost: boolean;
  lastCheckedAt: string | null;
  createdAt: string;
}

export interface ChannelPostDto {
  id: string;
  channelId: string;
  actorTelegramId: number;
  title: string | null;
  parseMode: string;
  text: string;
  mediaType: string;
  mediaFileId: string | null;
  buttonsJson: string | null;
  disableNotification: boolean;
  pinMessage: boolean;
  status: string;
  scheduledAt: string | null;
  publishedAt: string | null;
  telegramMessageId: number | null;
  lastError: string | null;
  createdAt: string;
}

export interface AdminAnalyticsResponse {
  range: '7d' | '30d' | '90d';
  days: number;
  funnelTrackingSince?: string | null;
  dailySeries: Array<{
    date: string;
    revenue: number;
    topups: number;
    newUsers: number;
    purchases: number;
    trials: number;
  }>;
  funnel: {
    botStarts: number;
    webappOpens: number;
    shopEnters: number;
    checkoutStarts: number;
    purchaseConfirms: number;
    purchaseFailed: number;
    trialClaims: number;
    trialConverted: number;
    wheelSpins: number;
    referralSignups: number;
  };
  topPackages: Array<{
    packageName: string;
    count: number;
    revenue: number;
  }>;
  paymentBreakdown: Array<{
    method: string;
    count: number;
    amount: number;
    kind?: 'topup' | 'purchase';
  }>;
  serviceStatuses: Record<string, number>;
}

export interface CleanupExpiredCandidateDto {
  id: string;
  telegramId: number;
  panelId: string;
  serviceId: number;
  configUsername: string;
  panelStatus: string | null;
  panelExpire: number | null;
  panelDataLimit: number | null;
  panelUsedTraffic: number | null;
  daysExpired: number | null;
  userGroupId: string | null;
}

export interface ManualReviewIntentDto {
  id: string;
  telegramId: number;
  panelId: string;
  serviceId: number;
  amount: number;
  type: string;
  configUsername: string | null;
  gbAmount: number | null;
  durationDays: number | null;
  errorMessage: string | null;
  retryCount: number;
  createdAt: string;
}

export interface OrphanUserSummaryDto {
  telegramId: number;
  firstName: string | null;
  lastName: string | null;
  username: string | null;
  isBanned: boolean;
}

export interface OrphanQueueSummaryDto {
  openTotal: number;
  remoteUnbound: number;
  localMissingRemote: number;
  ignored: number;
  resolved: number;
}

export interface RemoteOrphanSnapshotDto {
  status: string;
  usedTraffic: number;
  dataLimit: number | null;
  expire: number | null;
  onlineAt: string | null;
  createdAt: string | null;
  note: string | null;
  serviceId: number | null;
}

export interface OrphanIssueDto {
  id: string;
  kind: 'local_missing_remote' | 'remote_unbound';
  panelId: string;
  configUsername: string;
  localConfigId: string | null;
  localOwnerTelegramId: number | null;
  status: 'open' | 'ignored' | 'resolved';
  firstSeenAt: string;
  lastSeenAt: string;
  resolvedAt?: string | null;
  suggestedOwnerTelegramId?: number | null;
  suggestedOwner?: OrphanUserSummaryDto | null;
  localOwner?: OrphanUserSummaryDto | null;
}

export interface AdminRenewalPackageOptionDto {
  id: string;
  name: string;
  gbAmount: number;
  durationDays: number;
  originalPrice: number;
  effectivePrice: number;
  discountAmount: number;
  groupDiscountPercent: number;
  activeDiscountTitle: string | null;
  rolloverEnabled: boolean;
  projectedTotalGb: number | null;
  projectedTotalDays: number | null;
  available: boolean;
  remainingStock: number | null;
  unavailableReason: string | null;
  canAfford: boolean;
  shortfall: number;
}

export interface AdminRenewalCustomQuoteDto {
  gbAmount: number;
  durationDays: number;
  originalPrice: number;
  effectivePrice: number;
  discountAmount: number;
  groupDiscountPercent: number;
  activeDiscountTitle: string | null;
  pricePerGb: number;
  pricePerDay: number;
  rolloverEnabled: boolean;
  projectedTotalGb: number | null;
  projectedTotalDays: number | null;
  canAfford: boolean;
  shortfall: number;
}

export interface AdminConfigRenewalOptionsResponse {
  config: {
    id: string;
    panelId: string;
    panelName: string;
    serviceId: number;
    configUsername: string;
    userLabel: string | null;
    panelStatus: string | null;
    panelDataLimit: number | null;
    panelUsedTraffic: number | null;
    panelExpire: number | null;
    panelOnHoldExpireDuration: number | null;
  };
  wallet: {
    availableBalance: number;
    creditLimit: number;
    purchasingPower: number;
  };
  userGroup: {
    label: string | null;
    discountPercent: number;
    applyDiscountToCustomVolume: boolean;
  };
  rolloverDefault: boolean;
  packages: AdminRenewalPackageOptionDto[];
  customVolume: {
    enabled: boolean;
    pricePerGb: number;
    pricePerDay?: number;
    minGb: number;
    maxGb: number;
    defaultDays: number;
    quote?: AdminRenewalCustomQuoteDto | null;
  };
}

export interface AdminRenewConfigPayload {
  panelId?: string;
  mode: 'package' | 'custom';
  packageId?: string;
  gbAmount?: number;
  notifyUser?: boolean;
  useNextPlan?: boolean;
}

export interface AdminRenewConfigResponse {
  success: boolean;
  configUsername: string;
  amount: number;
  packageName: string;
  gbAmount: number;
  durationDays: number;
  balanceAfter: number;
  queuedAsNextPlan?: boolean;
  nextPlansCount?: number | null;
}

export interface GlobalAuditLogActorSummary {
  telegramId: number;
  username: string | null;
  firstName: string | null;
}

export type GlobalAuditLogCategory = 'payments' | 'services' | 'users' | 'system';

export interface GlobalAuditLogItem extends UserAuditLogItem {
  actorUsername?: string | null;
  actorFirstName?: string | null;
  targetUsername?: string | null;
  targetFirstName?: string | null;
  actorProfile?: {
    telegramId: number;
    username: string | null;
    firstName: string | null;
    lastName?: string | null;
  } | null;
  targetProfile?: {
    telegramId: number;
    username: string | null;
    firstName: string | null;
    lastName?: string | null;
  } | null;
}

export interface GlobalAuditLogsResponse {
  items: GlobalAuditLogItem[];
  logs?: GlobalAuditLogItem[];
  total: number;
  page: number;
  limit: number;
  totalPages: number;
  availableActions: string[];
  availableActors: GlobalAuditLogActorSummary[];
}

export interface AdminConfigUsageNode {
  nodeId: number | null;
  nodeName: string;
  usedTraffic: number;
}

export interface AdminConfigNextPlanDto {
  id: number | null;
  dataLimit: number | null;
  expire: number | null;
  onHoldExpireDuration: number | null;
  duration: number | null;
  addRemainingTraffic: boolean;
  addRemainingTime: boolean;
}

export interface AdminConfigUsageResponse {
  configId: string;
  configUsername: string;
  panelId: string;
  onlineAt: string | null;
  isOnline: boolean;
  subUpdatedAt: string | null;
  subLastUserAgent: string | null;
  lifetimeUsedTraffic: number | null;
  ipLimit: number;
  speedLimitKbps: number;
  dataLimitResetStrategy: string;
  nextPlans: AdminConfigNextPlanDto[];
  onlineIps: string[];
  nodes: AdminConfigUsageNode[];
}

export interface AdminTransferConfigResponse {
  success: boolean;
  configId: string;
  configUsername: string;
  panelId: string;
  fromTelegramId: number;
  toTelegramId: number;
}

export interface AdminActivateNextPlanResponse {
  success: boolean;
  config: {
    panelStatus: string | null;
    panelDataLimit: number | null;
    panelUsedTraffic: number;
    panelExpire: number | null;
    nextPlans: AdminConfigNextPlanDto[];
  };
}

export interface AdminModulesSummaryResponse {
  bankCards: {
    totalCount: number;
    activeCount: number;
    uniqueTopupAmountEnabled: boolean;
  };
  gateways: {
    forappEnabled: boolean;
    forappUnmatchedCount: number;
    nowpaymentsEnabled: boolean;
  };
  receiptSettings: {
    enabled: boolean;
    duplicatePolicy: 'warn' | 'block';
  };
  forcedJoin: {
    scope: AdminForcedJoinScope;
    activeCount: number;
  };
  bulkGift: {
    activeCount: number;
  };
  userGroups: {
    totalCount: number;
    defaultGroupName: string | null;
    creditVipCount: number;
  };
  broadcasts: {
    runningCount: number;
    inProgressCount?: number;
    scheduledCount: number;
  };
  channels: {
    totalCount: number;
    readyCount: number;
  };
  cleanup: {
    manualReviewPendingCount: number;
    openOrphansCount?: number;
  };
  promos: {
    totalCount: number;
    activeCount: number;
    totalRedemptions: number;
  };
  discounts: {
    totalCount: number;
    activeCount: number;
    scheduledCount: number;
  };
  purchaseGifts?: {
    totalCount: number;
    activeCount: number;
  };
  referralFraud?: {
    enabled: boolean;
    openCount: number;
  };
  reportGroup?: {
    enabled?: boolean;
    configured: boolean;
    dailyReportEnabled: boolean;
    backupEnabled?: boolean;
    backupIntervalHours?: number;
    mode?: AdminOpsGroupMode;
  };
  tutorials?: {
    enabled?: boolean;
    totalCount: number;
    enabledCount: number;
  };
  botTexts?: {
    totalKeys: number;
    customizedFaCount: number;
    customizedEnCount: number;
    customizedTotalCount: number;
    messageCount: number;
    buttonCount: number;
  };
}

// ── v0.8.0 Native Promo & Gift Codes + Seasonal / Catalog Discounts ──

export type AdminPromoType = 'discount_percent' | 'discount_fixed' | 'gift_credit' | 'gift_gb';
export type AdminPromoStatus = 'active' | 'inactive' | 'expired' | 'exhausted';
export type AdminPromoStatusFilter = 'all' | AdminPromoStatus;
export type AdminPromoTypeFilter = 'all' | 'discount' | 'gift' | AdminPromoType;

export interface AdminPromoDto {
  id: string;
  code: string;
  type: AdminPromoType;
  value: number;
  maxUses: number;
  maxUsesPerUser: number;
  currentUses: number;
  minPurchaseAmount: number;
  maxDiscountAmount: number | null;
  firstPurchaseOnly: boolean;
  expiresAt: string | null;
  active: boolean;
  status: AdminPromoStatus;
  createdAt: string;
}

export interface AdminPromosSummaryDto {
  totalCount: number;
  activeCount: number;
  giftCount: number;
  discountCount: number;
  totalRedemptions: number;
}

export interface AdminPromosResponse {
  items: AdminPromoDto[];
  total: number;
  page: number;
  totalPages: number;
  summary: AdminPromosSummaryDto;
}

export interface CreateAdminPromoPayload {
  mode?: 'single' | 'bulk';
  code?: string;
  prefix?: string;
  count?: number;
  type: AdminPromoType;
  value: number;
  maxUses?: number;
  maxUsesPerUser?: number;
  minPurchaseAmount?: number;
  maxDiscountAmount?: number | null;
  firstPurchaseOnly?: boolean;
  expiresAt?: string | null;
}

export interface CreateAdminPromoResponse {
  success: boolean;
  mode: 'single' | 'bulk';
  promo?: AdminPromoDto | null;
  codes?: string[];
}

export interface UpdateAdminPromoPayload {
  active?: boolean;
  maxUses?: number;
  maxUsesPerUser?: number;
  minPurchaseAmount?: number;
  maxDiscountAmount?: number | null;
  firstPurchaseOnly?: boolean;
  expiresAt?: string | null;
}

export interface AdminPromoRedemptionDto {
  id: string;
  code: string;
  telegramId: number;
  username: string | null;
  firstName: string | null;
  status: string;
  redeemedAt: string;
  purchaseIntentId: string | null;
  purchaseAmount: number | null;
  purchaseType: string | null;
}

export interface AdminPromoRedemptionsResponse {
  code: string;
  total: number;
  page: number;
  totalPages: number;
  items: AdminPromoRedemptionDto[];
}

export type AdminCatalogDiscountScope = 'all' | 'category' | 'package';
export type AdminCatalogDiscountType = 'percent' | 'fixed';
export type AdminCatalogDiscountStatus = 'active' | 'scheduled' | 'expired' | 'inactive';

export interface AdminCatalogDiscountDto {
  id: string;
  title: string;
  scope: AdminCatalogDiscountScope;
  targetId: string | null;
  targetName?: string | null;
  discountType: AdminCatalogDiscountType;
  value: number;
  maxDiscountAmount: number | null;
  startsAt: string;
  expiresAt: string | null;
  active: boolean;
  status: AdminCatalogDiscountStatus;
  createdAt: string;
}

export interface AdminCatalogDiscountTargetsDto {
  categories: Array<{ id: string; name: string; enabled: boolean }>;
  packages: Array<{
    id: string;
    name: string;
    gbAmount: number;
    durationDays: number;
    price: number;
    enabled: boolean;
  }>;
}

export interface AdminCatalogDiscountsResponse {
  discounts: AdminCatalogDiscountDto[];
  summary: {
    totalCount: number;
    activeCount: number;
    scheduledCount: number;
    expiredCount: number;
    inactiveCount: number;
  };
  targets: AdminCatalogDiscountTargetsDto;
}

export interface CreateAdminCatalogDiscountPayload {
  title: string;
  scope: AdminCatalogDiscountScope;
  targetId?: string | null;
  discountType: AdminCatalogDiscountType;
  value: number;
  maxDiscountAmount?: number | null;
  startsAt?: string | null;
  expiresAt?: string | null;
  active?: boolean;
}

export type UpdateAdminCatalogDiscountPayload = Partial<CreateAdminCatalogDiscountPayload>;

// ── v0.9.5 Purchase Gifts & Referral Anti-Fraud ──

export type PurchaseGiftTriggerType = 'first_purchase' | 'package' | 'category' | 'early_renewal';
export type PurchaseGiftRewardType = 'extra_gb' | 'extra_days' | 'wallet_credit' | 'promo_code';

export interface AdminPurchaseGiftDto {
  id: string;
  title: string;
  triggerType: PurchaseGiftTriggerType;
  targetId: string | null;
  minEarlyDays: number | null;
  rewardType: PurchaseGiftRewardType;
  rewardValue: number;
  promoDiscountType: 'discount_percent' | 'discount_fixed' | null;
  promoValidDays: number | null;
  maxUsesPerUser: number | null;
  startsAt: string | null;
  expiresAt: string | null;
  active: boolean;
  createdAt: string;
  updatedAt: string;
}

export interface AdminPurchaseGiftGrantDto {
  id: string;
  giftId: string;
  purchaseIntentId: string;
  telegramId: number;
  rewardType: PurchaseGiftRewardType;
  rewardValue: number;
  generatedPromoCode: string | null;
  status: string;
  clawedBackAt: string | null;
  createdAt: string;
}

export interface AdminPurchaseGiftsResponse {
  gifts: AdminPurchaseGiftDto[];
  recentGrants: AdminPurchaseGiftGrantDto[];
}

export interface CreateAdminPurchaseGiftPayload {
  title: string;
  triggerType: PurchaseGiftTriggerType;
  targetId?: string | null;
  minEarlyDays?: number | null;
  rewardType: PurchaseGiftRewardType;
  rewardValue: number;
  promoDiscountType?: 'discount_percent' | 'discount_fixed' | null;
  promoValidDays?: number | null;
  maxUsesPerUser?: number | null;
  startsAt?: string | null;
  expiresAt?: string | null;
  active?: boolean;
}

export type UpdateAdminPurchaseGiftPayload = Partial<CreateAdminPurchaseGiftPayload>;

export interface AdminReferralFraudFlagDto {
  id: string;
  referrerTelegramId: number;
  referrerUsername: string | null;
  referrerFirstName: string | null;
  referrerSuspended: boolean;
  reason: 'burst_signups' | 'idle_referrals' | string;
  status: 'open' | 'approved' | 'rejected' | string;
  evidenceJson: string | null;
  heldIntentId: string | null;
  heldBuyerTelegramId: number | null;
  heldAmount: number;
  reviewedBy: number | null;
  reviewedAt: string | null;
  createdAt: string;
  updatedAt: string;
}

export interface AdminReferralFraudSettingsDto {
  enabled: boolean;
  burstMaxSignups: number;
  burstWindowMinutes: number;
  idleMinInvited: number;
}

export interface AdminReferralFraudResponse {
  items: AdminReferralFraudFlagDto[];
  total: number;
  openCount: number;
  page: number;
  totalPages: number;
  settings: AdminReferralFraudSettingsDto;
}

// ── Unified Telegram Report Group & Auto Backup + Device Tutorials ──

export type AdminReportTopicKey =
  'purchases' | 'renewals' | 'receipts' | 'errors' | 'backups' | 'daily_report';

export type AdminOpsGroupMode =
  'unconfigured' | 'full' | 'backup_only' | 'reports_only' | 'daily_only' | 'paused';

export interface AdminReportGroupBackupConfigDto {
  enabled: boolean;
  intervalHours: number;
  includeEnv: boolean;
  lastRunAt: string | null;
  lastStatus: string | null;
  isDue: boolean;
  encrypted: boolean;
}

export interface AdminReportGroupConfigDto {
  enabled: boolean;
  chatId: string;
  mode: AdminOpsGroupMode;
  topics: Record<AdminReportTopicKey, number | null>;
  dailyReportEnabled: boolean;
  dailyReportTime: string;
  dailyReportLastSentDate: string | null;
  backup: AdminReportGroupBackupConfigDto;
}

export interface UpdateAdminReportGroupPayload {
  enabled?: boolean;
  chatId?: string | null;
  topics?: Partial<Record<AdminReportTopicKey, number | null>>;
  dailyReportEnabled?: boolean;
  dailyReportTime?: string;
  backup?: {
    enabled?: boolean;
    intervalHours?: number;
    includeEnv?: boolean;
  };
  autoCreateTopics?: boolean;
  locale?: 'fa' | 'en';
}

export interface AdminSendBackupNowResult {
  success: boolean;
  messageId?: number;
  fileName?: string;
  sizeBytes?: number;
  sizeWarning?: boolean;
  encrypted?: boolean;
  error?: string;
  code?: string;
  config: AdminReportGroupConfigDto;
}

export interface AdminReportGroupAutoCreateResult {
  ok: boolean;
  error?: string;
  config: AdminReportGroupConfigDto;
  created: Partial<Record<AdminReportTopicKey, number>>;
  skipped: AdminReportTopicKey[];
  failed: Array<{ topic: AdminReportTopicKey; error: string }>;
}

export type DeviceTutorialOs = 'android' | 'ios' | 'windows' | 'macos';
export type DeviceTutorialSmartConnectId =
  'happ' | 'v2rayng' | 'hiddify' | 'karing' | 'streisand' | 'v2box' | null;

export interface DeviceTutorialAppDto {
  id: string;
  os: DeviceTutorialOs;
  appName: string;
  smartConnectAppId: DeviceTutorialSmartConnectId;
  installUrl: string;
  stepsFa: string[];
  stepsEn: string[];
  recommended: boolean;
  enabled: boolean;
}

export interface AdminTutorialsResponse {
  enabled: boolean;
  disabledOs: DeviceTutorialOs[];
  tutorials: DeviceTutorialAppDto[];
}

export interface UpdateAdminTutorialsPayload {
  enabled?: boolean;
  disabledOs?: DeviceTutorialOs[];
  tutorials?: DeviceTutorialAppDto[];
}

// ── v0.9.6 Bot Texts & Buttons Editor ──

export type BotTextKind = 'message' | 'button';
export type BotTextAudience = 'user' | 'admin';
export type BotTextCategoryId =
  | 'user_home_nav'
  | 'user_shop_offers'
  | 'user_wallet'
  | 'user_services'
  | 'admin_users_receipts'
  | 'admin_sales_promos'
  | 'admin_panels_infra'
  | 'admin_system_texts';

export interface BotTextPlaceholderDto {
  name: string;
  descFa: string;
  descEn: string;
  sampleFa: string;
  sampleEn: string;
}

export interface BotTextItemDto {
  key: string;
  kind: BotTextKind;
  audience: BotTextAudience;
  categoryId: BotTextCategoryId | null;
  isEssential: boolean;
  labelFa: string | null;
  labelEn: string | null;
  descFa: string | null;
  descEn: string | null;
  currentValue: string;
  defaultValue: string;
  otherLocaleValue: string;
  otherLocaleDefaultValue?: string;
  otherLocaleCustomized: boolean;
  isCustomized: boolean;
  maxLength: number;
  placeholders: BotTextPlaceholderDto[];
}

export interface BotTextBucketCountsDto {
  messageUser: number;
  messageAdmin: number;
  buttonUser: number;
  buttonAdmin: number;
  customizedMessageUser: number;
  customizedMessageAdmin: number;
  customizedButtonUser: number;
  customizedButtonAdmin: number;
  customizedTotal: number;
}

export interface AdminBotTextsQueryParams {
  locale?: 'fa' | 'en';
  kind?: BotTextKind;
  audience?: BotTextAudience;
  category?: BotTextCategoryId;
  filter?: 'all' | 'essential' | 'customized';
  search?: string;
  page?: number;
  limit?: number;
}

export interface AdminBotTextsResponse {
  locale: 'fa' | 'en';
  kind: BotTextKind | 'all';
  audience: BotTextAudience | 'all';
  counts: BotTextBucketCountsDto;
  categories: Array<{
    id: BotTextCategoryId;
    count: number;
    customizedCount: number;
  }>;
  items: BotTextItemDto[];
  pagination: {
    page: number;
    limit: number;
    total: number;
    totalPages: number;
  };
}
