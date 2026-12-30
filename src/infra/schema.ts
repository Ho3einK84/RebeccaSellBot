import {
  pgTable,
  text,
  uuid,
  bigint,
  integer,
  doublePrecision,
  boolean,
  timestamp,
  primaryKey,
  check,
  foreignKey,
  index,
  uniqueIndex,
} from 'drizzle-orm/pg-core';
import { sql } from 'drizzle-orm';

// Rebecca panels are runtime-managed from Telegram. Credentials are encrypted
// before persistence; only the clean HTTPS origin and non-secret labels remain
// readable in the database. The legacy row gives existing single-panel data a
// deterministic migration target without forcing panel credentials at install.
export const rebeccaPanels = pgTable(
  'rebecca_panels',
  {
    id: text('id').primaryKey(),
    name: text('name').notNull(),
    baseUrl: text('base_url'),
    apiKeyEncrypted: text('api_key_encrypted'),
    adminUsername: text('admin_username'),
    adminPasswordEncrypted: text('admin_password_encrypted'),
    enabled: boolean('enabled').notNull().default(false),
    isDefault: boolean('is_default').notNull().default(false),
    maxConfigs: integer('max_configs'),
    stockRemaining: integer('stock_remaining'),
    dailyCreateLimit: integer('daily_create_limit'),
    reservedCreations: integer('reserved_creations').notNull().default(0),
    createdAt: timestamp('created_at').notNull().defaultNow(),
    updatedAt: timestamp('updated_at').notNull().defaultNow(),
  },
  (table) => [
    check('rebecca_panels_name_present', sql`length(btrim(${table.name})) BETWEEN 1 AND 80`),
    check(
      'rebecca_panels_max_configs_safe',
      sql`${table.maxConfigs} IS NULL OR ${table.maxConfigs} >= 0`
    ),
    check(
      'rebecca_panels_stock_remaining_safe',
      sql`${table.stockRemaining} IS NULL OR ${table.stockRemaining} >= 0`
    ),
    check(
      'rebecca_panels_daily_create_limit_safe',
      sql`${table.dailyCreateLimit} IS NULL OR ${table.dailyCreateLimit} >= 0`
    ),
    check('rebecca_panels_reserved_creations_nonnegative', sql`${table.reservedCreations} >= 0`),
    uniqueIndex('rebecca_panels_one_default')
      .on(table.isDefault)
      .where(sql`${table.isDefault} = true`),
  ]
);

export const rebeccaPanelServices = pgTable(
  'rebecca_panel_services',
  {
    panelId: text('panel_id')
      .notNull()
      .references(() => rebeccaPanels.id, { onDelete: 'cascade' }),
    serviceId: integer('service_id').notNull(),
    name: text('name').notNull(),
    enabled: boolean('enabled').notNull().default(true),
    isDefault: boolean('is_default').notNull().default(false),
    maxConfigs: integer('max_configs'),
    stockRemaining: integer('stock_remaining'),
    dailyCreateLimit: integer('daily_create_limit'),
    reservedCreations: integer('reserved_creations').notNull().default(0),
    createdAt: timestamp('created_at').notNull().defaultNow(),
    updatedAt: timestamp('updated_at').notNull().defaultNow(),
  },
  (table) => [
    primaryKey({ columns: [table.panelId, table.serviceId] }),
    check(
      'rebecca_panel_services_id_positive',
      sql`${table.serviceId} > 0 AND ${table.serviceId} <= 2147483647`
    ),
    check(
      'rebecca_panel_services_name_present',
      sql`length(btrim(${table.name})) BETWEEN 1 AND 80`
    ),
    check(
      'rebecca_panel_services_max_configs_safe',
      sql`${table.maxConfigs} IS NULL OR ${table.maxConfigs} >= 0`
    ),
    check(
      'rebecca_panel_services_stock_remaining_safe',
      sql`${table.stockRemaining} IS NULL OR ${table.stockRemaining} >= 0`
    ),
    check(
      'rebecca_panel_services_daily_create_limit_safe',
      sql`${table.dailyCreateLimit} IS NULL OR ${table.dailyCreateLimit} >= 0`
    ),
    check(
      'rebecca_panel_services_reserved_creations_nonnegative',
      sql`${table.reservedCreations} >= 0`
    ),
    uniqueIndex('rebecca_panel_services_one_default')
      .on(table.panelId)
      .where(sql`${table.isDefault} = true`),
  ]
);

// User groups (Phase 1 pricing, anti-double-discount policy & VIP credit limits).
export const userGroups = pgTable(
  'user_groups',
  {
    id: text('id').primaryKey(),
    name: text('name').notNull(),
    badge: text('badge'),
    isDefault: boolean('is_default').notNull().default(false),
    discountPercent: integer('discount_percent').notNull().default(0),
    applyDiscountToCustomVolume: boolean('apply_discount_to_custom_volume')
      .notNull()
      .default(false),
    customPricePerGb: bigint('custom_price_per_gb', { mode: 'number' }),
    customPricePerDay: bigint('custom_price_per_day', { mode: 'number' }),
    allowCatalogDiscounts: boolean('allow_catalog_discounts').notNull().default(true),
    allowPromoCodes: boolean('allow_promo_codes').notNull().default(true),
    allowCashback: boolean('allow_cashback').notNull().default(true),
    allowLuckyWheel: boolean('allow_lucky_wheel').notNull().default(true),
    allowCustomServiceName: boolean('allow_custom_service_name').notNull().default(false),
    creditLimit: bigint('credit_limit', { mode: 'number' }).notNull().default(0),
    createdAt: timestamp('created_at').notNull().defaultNow(),
    updatedAt: timestamp('updated_at').notNull().defaultNow(),
  },
  (table) => [
    check('user_groups_name_present', sql`length(btrim(${table.name})) BETWEEN 1 AND 80`),
    check(
      'user_groups_badge_valid',
      sql`${table.badge} IS NULL OR (length(btrim(${table.badge})) BETWEEN 1 AND 40)`
    ),
    check('user_groups_discount_percent_range', sql`${table.discountPercent} BETWEEN 0 AND 90`),
    check(
      'user_groups_custom_price_per_gb_safe',
      sql`${table.customPricePerGb} IS NULL OR (${table.customPricePerGb} >= 0 AND ${table.customPricePerGb} <= 9007199254740991)`
    ),
    check(
      'user_groups_custom_price_per_day_safe',
      sql`${table.customPricePerDay} IS NULL OR (${table.customPricePerDay} >= 0 AND ${table.customPricePerDay} <= 9007199254740991)`
    ),
    check(
      'user_groups_credit_limit_safe',
      sql`${table.creditLimit} >= 0 AND ${table.creditLimit} <= 9007199254740991`
    ),
    uniqueIndex('user_groups_one_default')
      .on(table.isDefault)
      .where(sql`${table.isDefault} = true`),
  ]
);

// Users table (Telegram users)
export const users = pgTable(
  'users',
  {
    // Telegram IDs remain the operational primary key. A generated UUID gives
    // administrators a stable, non-guessable identifier for profile lookup.
    id: uuid('id').notNull().defaultRandom().unique(),
    telegramId: bigint('telegram_id', { mode: 'number' }).primaryKey(),
    username: text('username'),
    firstName: text('first_name'),
    lastName: text('last_name'),
    balance: bigint('balance', { mode: 'number' }).notNull().default(0), // configured currency minor units (may be negative for VIP credit)
    reservedBalance: bigint('reserved_balance', { mode: 'number' }).notNull().default(0),
    isBanned: boolean('is_banned').notNull().default(false),
    hasUsedTrial: boolean('has_used_trial').notNull().default(false),
    // Persist the most recently observed supported Telegram locale so
    // background jobs (which do not have a Telegram update context) can send
    // localized notifications too.
    locale: text('locale').notNull().default('fa'),
    // Once a user selects a language explicitly, Telegram's app locale must
    // no longer overwrite that preference on later updates.
    localeManual: boolean('locale_manual').notNull().default(false),
    referrerId: bigint('referrer_id', { mode: 'number' }),
    referralCode: text('referral_code').notNull().unique(),
    referralBonusPaidAt: timestamp('referral_bonus_paid_at'),
    /** Durable activity/CRM fields; monetary amounts remain integer minor units. */
    registrationSource: text('registration_source').notNull().default('telegram'),
    lastSeenAt: timestamp('last_seen_at').notNull().defaultNow(),
    totalSpend: bigint('total_spend', { mode: 'number' }).notNull().default(0),
    activeSubscriptionCount: integer('active_subscription_count').notNull().default(0),
    phoneHash: text('phone_hash'),
    phoneVerifiedAt: timestamp('phone_verified_at'),
    groupId: text('group_id').references(() => userGroups.id, { onDelete: 'set null' }),
    groupExpiresAt: timestamp('group_expires_at'),
    pendingCheckoutJson: text('pending_checkout_json'),
    cardPaymentPolicy: text('card_payment_policy'),
    referralRewardsSuspended: boolean('referral_rewards_suspended').notNull().default(false),
    createdAt: timestamp('created_at').notNull().defaultNow(),
    updatedAt: timestamp('updated_at').notNull().defaultNow(),
  },
  (table) => [
    check(
      'users_card_payment_policy_supported',
      sql`${table.cardPaymentPolicy} IS NULL OR ${table.cardPaymentPolicy} IN ('allow', 'block')`
    ),
    check('users_reserved_balance_nonnegative', sql`${table.reservedBalance} >= 0`),
    check(
      'users_available_balance_nonnegative',
      sql`(${table.balance} - ${table.reservedBalance}) BETWEEN -9007199254740991 AND 9007199254740991`
    ),
    check('users_locale_supported', sql`${table.locale} IN ('fa', 'en')`),
    check('users_total_spend_nonnegative', sql`${table.totalSpend} >= 0`),
    check(
      'users_telegram_id_safe_integer',
      sql`${table.telegramId} > 0 AND ${table.telegramId} <= 9007199254740991`
    ),
    check(
      'users_balance_safe_integer',
      sql`${table.balance} BETWEEN -9007199254740991 AND 9007199254740991`
    ),
    check('users_total_spend_safe_integer', sql`${table.totalSpend} <= 9007199254740991`),
    check(
      'users_referrer_id_safe_integer',
      sql`${table.referrerId} IS NULL OR (${table.referrerId} > 0 AND ${table.referrerId} <= 9007199254740991)`
    ),
    check(
      'users_active_subscription_count_nonnegative',
      sql`${table.activeSubscriptionCount} >= 0`
    ),
    uniqueIndex('users_phone_hash_unique')
      .on(table.phoneHash)
      .where(sql`${table.phoneHash} IS NOT NULL`),
    uniqueIndex('users_lower_username_unique')
      .on(sql`lower(${table.username})`)
      .where(sql`${table.username} IS NOT NULL AND length(btrim(${table.username})) > 0`),
    index('users_group_id_idx').on(table.groupId),
    index('users_referrer_id_idx')
      .on(table.referrerId)
      .where(sql`${table.referrerId} IS NOT NULL`),
    index('users_group_expires_at_idx')
      .on(table.groupExpiresAt)
      .where(sql`${table.groupExpiresAt} IS NOT NULL`),
  ]
);

export const WALLET_TRANSACTION_TYPES = [
  'topup',
  'topup_void',
  'purchase',
  'refund',
  'admin_adjustment',
  'promo',
  'referral_bonus',
  'cashback',
  'trial',
  'transfer_sent',
  'transfer_received',
  'lucky_wheel',
  'purchase_gift',
  'purchase_gift_clawback',
] as const;
export type WalletTransactionType = (typeof WALLET_TRANSACTION_TYPES)[number];

// Wallet Transaction Audit Log
export const walletTransactions = pgTable(
  'wallet_transactions',
  {
    id: text('id').primaryKey(), // UUID or custom unique ID (e.g. tx_...)
    telegramId: bigint('telegram_id', { mode: 'number' })
      .notNull()
      .references(() => users.telegramId),
    amount: bigint('amount', { mode: 'number' }).notNull(), // positive for credit, negative for debit
    balanceAfter: bigint('balance_after', { mode: 'number' }).notNull(),
    type: text('type').notNull(), // 'topup', 'topup_void', 'purchase', 'refund', 'admin_adjustment', 'promo', 'referral_bonus', 'cashback', 'trial', 'transfer_sent', 'transfer_received', 'lucky_wheel'
    referenceId: text('reference_id').unique(), // Deterministic ID for idempotency (e.g. cashback_<intentId>, ref_<intentId>)
    description: text('description').notNull(),
    createdAt: timestamp('created_at').notNull().defaultNow(),
  },
  (table) => [
    check(
      'wallet_transactions_amount_safe_integer',
      sql`${table.amount} BETWEEN -9007199254740991 AND 9007199254740991`
    ),
    check(
      'wallet_transactions_balance_after_safe_integer',
      sql`${table.balanceAfter} BETWEEN -9007199254740991 AND 9007199254740991`
    ),
    check(
      'wallet_transactions_type_supported',
      sql`${table.type} IN ('topup', 'topup_void', 'purchase', 'refund', 'admin_adjustment', 'promo', 'referral_bonus', 'cashback', 'trial', 'transfer_sent', 'transfer_received', 'lucky_wheel', 'purchase_gift', 'purchase_gift_clawback')`
    ),
    index('wallet_transactions_user_created_idx').on(table.telegramId, table.createdAt),
    index('wallet_transactions_type_created_at_idx').on(table.type, table.createdAt),
  ]
);

// Purchase Intents (Saga Pattern)
export const purchaseIntents = pgTable(
  'purchase_intents',
  {
    id: text('id').primaryKey(), // pi_...
    telegramId: bigint('telegram_id', { mode: 'number' })
      .notNull()
      .references(() => users.telegramId),
    panelId: text('panel_id')
      .notNull()
      .default('legacy')
      .references(() => rebeccaPanels.id),
    serviceId: integer('service_id').notNull().default(1),
    checkoutId: text('checkout_id'),
    amount: bigint('amount', { mode: 'number' }).notNull(),
    type: text('type').notNull(), // 'new_config', 'renew_config', 'extra_gb', 'extra_days'
    status: text('status').notNull(), // 'pending', 'completed', 'failed'
    configUsername: text('config_username'),
    remoteUserId: bigint('remote_user_id', { mode: 'number' }),
    packageId: text('package_id'),
    packageName: text('package_name'),
    gbAmount: integer('gb_amount'),
    durationDays: integer('duration_days'),
    durationHours: integer('duration_hours'),
    useNextPlan: boolean('use_next_plan').notNull().default(false),
    previousNextPlansCount: integer('previous_next_plans_count'),
    expectedNextPlansCount: integer('expected_next_plans_count'),
    // Renewal state is persisted before the remote PUT. This lets the
    // reconciliation worker distinguish a confirmed update from an operation
    // whose result is still unknown after a process/network failure.
    previousDataLimit: bigint('previous_data_limit', { mode: 'number' }),
    previousExpire: bigint('previous_expire', { mode: 'number' }),
    previousOnHoldExpireDuration: bigint('previous_on_hold_expire_duration', { mode: 'number' }),
    previousStatus: text('previous_status'),
    previousUsedTraffic: bigint('previous_used_traffic', { mode: 'number' }),
    resetDispatchedAt: timestamp('reset_dispatched_at'),
    expectedDataLimit: bigint('expected_data_limit', { mode: 'number' }),
    expectedExpire: bigint('expected_expire', { mode: 'number' }),
    expectedOnHoldExpireDuration: bigint('expected_on_hold_expire_duration', { mode: 'number' }),
    expectedStatus: text('expected_status'),
    errorMessage: text('error_message'),
    // NULL is a durable retry marker when post-commit referral/cashback
    // settlement was interrupted. The ledger remains the idempotency source.
    bonusesProcessedAt: timestamp('bonuses_processed_at'),
    // Snapshotted financial bonus terms — immutable once the intent is reserved.
    cashbackPercent: integer('cashback_percent'),
    cashbackAmount: bigint('cashback_amount', { mode: 'number' }),
    referrerTelegramId: bigint('referrer_telegram_id', { mode: 'number' }),
    referralBonusAmount: bigint('referral_bonus_amount', { mode: 'number' }),
    // Snapshotted effective VIP credit limit at reservation time so mid-purchase
    // group expiry/removal cannot break commit or reconciliation.
    creditLimit: bigint('credit_limit', { mode: 'number' }).notNull().default(0),
    refundedAt: timestamp('refunded_at'),
    // A reconciler may only claim work after this foreground-operation lease
    // expires. Heartbeats prevent a slow but active Rebecca request from being
    // compensated by a concurrent recovery worker.
    operationStartedAt: timestamp('operation_started_at'),
    leaseExpiresAt: timestamp('lease_expires_at'),
    retryCount: integer('retry_count').notNull().default(0),
    nextRetryAt: timestamp('next_retry_at'),
    bonusRetryCount: integer('bonus_retry_count').notNull().default(0),
    bonusNextRetryAt: timestamp('bonus_next_retry_at'),
    completedAt: timestamp('completed_at'),
    createdAt: timestamp('created_at').notNull().defaultNow(),
    updatedAt: timestamp('updated_at').notNull().defaultNow(),
  },
  (table) => [
    check(
      'purchase_intents_amount_positive_safe_integer',
      sql`${table.amount} >= 0 AND ${table.amount} <= 9007199254740991`
    ),
    check(
      'purchase_intents_type_supported',
      sql`${table.type} IN ('new_config', 'renew_config', 'extra_gb', 'extra_days')`
    ),
    check(
      'purchase_intents_status_supported',
      sql`${table.status} IN ('pending', 'reconciliation_required', 'needs_manual_review', 'completed', 'failed', 'refunded')`
    ),
    check('purchase_intents_retry_count_nonnegative', sql`${table.retryCount} >= 0`),
    check('purchase_intents_bonus_retry_count_nonnegative', sql`${table.bonusRetryCount} >= 0`),
    check(
      'purchase_intents_gb_amount_positive',
      sql`${table.gbAmount} IS NULL OR ${table.gbAmount} >= 0`
    ),
    check(
      'purchase_intents_duration_days_positive',
      sql`${table.durationDays} IS NULL OR ${table.durationDays} >= 0`
    ),
    check(
      'purchase_intents_duration_hours_safe',
      sql`${table.durationHours} IS NULL OR (${table.durationHours} >= 1 AND ${table.durationHours} <= 87600)`
    ),
    check(
      'purchase_intents_previous_next_plans_safe',
      sql`${table.previousNextPlansCount} IS NULL OR ${table.previousNextPlansCount} >= 0`
    ),
    check(
      'purchase_intents_expected_next_plans_safe',
      sql`${table.expectedNextPlansCount} IS NULL OR ${table.expectedNextPlansCount} >= 0`
    ),
    check(
      'purchase_intents_service_id_positive',
      sql`${table.serviceId} > 0 AND ${table.serviceId} <= 2147483647`
    ),
    foreignKey({
      columns: [table.panelId, table.serviceId],
      foreignColumns: [rebeccaPanelServices.panelId, rebeccaPanelServices.serviceId],
      name: 'purchase_intents_panel_service_fk',
    }),
    check(
      'purchase_intents_previous_data_limit_safe',
      sql`${table.previousDataLimit} IS NULL OR ${table.previousDataLimit} BETWEEN 0 AND 9007199254740991`
    ),
    check(
      'purchase_intents_previous_used_traffic_safe',
      sql`${table.previousUsedTraffic} IS NULL OR ${table.previousUsedTraffic} BETWEEN 0 AND 9007199254740991`
    ),
    check(
      'purchase_intents_expected_data_limit_safe',
      sql`${table.expectedDataLimit} IS NULL OR ${table.expectedDataLimit} BETWEEN 0 AND 9007199254740991`
    ),
    check(
      'purchase_intents_previous_expire_safe',
      sql`${table.previousExpire} IS NULL OR ${table.previousExpire} BETWEEN 0 AND 9007199254740991`
    ),
    check(
      'purchase_intents_expected_expire_safe',
      sql`${table.expectedExpire} IS NULL OR ${table.expectedExpire} BETWEEN 0 AND 9007199254740991`
    ),
    check(
      'purchase_intents_previous_on_hold_expire_duration_safe',
      sql`${table.previousOnHoldExpireDuration} IS NULL OR ${table.previousOnHoldExpireDuration} BETWEEN 0 AND 9007199254740991`
    ),
    check(
      'purchase_intents_expected_on_hold_expire_duration_safe',
      sql`${table.expectedOnHoldExpireDuration} IS NULL OR ${table.expectedOnHoldExpireDuration} BETWEEN 0 AND 9007199254740991`
    ),
    check(
      'purchase_intents_previous_status_supported',
      sql`${table.previousStatus} IS NULL OR ${table.previousStatus} IN ('active', 'disabled', 'on_hold', 'limited', 'expired')`
    ),
    check(
      'purchase_intents_expected_status_supported',
      sql`${table.expectedStatus} IS NULL OR ${table.expectedStatus} IN ('active', 'disabled', 'on_hold', 'limited', 'expired')`
    ),
    check(
      'purchase_intents_cashback_percent_safe',
      sql`${table.cashbackPercent} IS NULL OR (${table.cashbackPercent} >= 0 AND ${table.cashbackPercent} <= 100)`
    ),
    check(
      'purchase_intents_cashback_amount_safe',
      sql`${table.cashbackAmount} IS NULL OR (${table.cashbackAmount} >= 0 AND ${table.cashbackAmount} <= 9007199254740991)`
    ),
    check(
      'purchase_intents_referrer_id_safe',
      sql`${table.referrerTelegramId} IS NULL OR (${table.referrerTelegramId} > 0 AND ${table.referrerTelegramId} <= 9007199254740991)`
    ),
    check(
      'purchase_intents_referral_bonus_amount_safe',
      sql`${table.referralBonusAmount} IS NULL OR (${table.referralBonusAmount} >= 0 AND ${table.referralBonusAmount} <= 9007199254740991)`
    ),
    check(
      'purchase_intents_credit_limit_safe',
      sql`${table.creditLimit} >= 0 AND ${table.creditLimit} <= 9007199254740991`
    ),
    check(
      'purchase_intents_remote_user_id_safe',
      sql`${table.remoteUserId} IS NULL OR (${table.remoteUserId} > 0 AND ${table.remoteUserId} <= 9007199254740991)`
    ),
    // A generated new-config name changes on every tap, so a per-config
    // uniqueness constraint does not prevent duplicate purchases. One active
    // financial intent per wallet is the race-safe re-entry guard.
    uniqueIndex('purchase_intents_one_pending_per_user')
      .on(table.telegramId)
      .where(sql`${table.status} IN ('pending', 'reconciliation_required')`),
    index('purchase_intents_nonterminal_updated_at_idx')
      .on(table.updatedAt)
      .where(sql`${table.status} IN ('pending', 'reconciliation_required')`),
    index('purchase_intents_nonterminal_user_idx')
      .on(table.telegramId)
      .where(sql`${table.status} IN ('pending', 'reconciliation_required')`),
    index('purchase_intents_bonus_retry_idx')
      .on(table.createdAt)
      .where(sql`${table.status} = 'completed' AND ${table.bonusesProcessedAt} IS NULL`),
    uniqueIndex('purchase_intents_checkout_unique')
      .on(table.checkoutId)
      .where(sql`${table.checkoutId} IS NOT NULL`),
    index('purchase_intents_user_created_idx').on(table.telegramId, table.createdAt),
    index('purchase_intents_panel_username_status_idx').on(
      table.panelId,
      table.configUsername,
      table.status
    ),
    index('purchase_intents_next_retry_idx')
      .on(table.nextRetryAt)
      .where(sql`${table.status} IN ('pending', 'reconciliation_required')`),
  ]
);

export const CONFIG_DISABLED_REASONS = ['user', 'admin', 'void_receipt'] as const;
export type ConfigDisabledReason = (typeof CONFIG_DISABLED_REASONS)[number];

// User Configs (claimed or purchased configs bound to user)
export const userConfigs = pgTable(
  'user_configs',
  {
    id: text('id').primaryKey(),
    telegramId: bigint('telegram_id', { mode: 'number' })
      .notNull()
      .references(() => users.telegramId),
    panelId: text('panel_id')
      .notNull()
      .default('legacy')
      .references(() => rebeccaPanels.id),
    serviceId: integer('service_id').notNull().default(1),
    configUsername: text('config_username').notNull(),
    remoteUserId: bigint('remote_user_id', { mode: 'number' }),
    userLabel: text('user_label'),
    subUrl: text('sub_url'),
    isClaimed: boolean('is_claimed').notNull().default(false),
    claimedAt: timestamp('claimed_at'),
    // Cached observations from the panel. The panel remains the source of
    // truth; these fields power lifecycle reporting without a live request in
    // every Telegram interaction.
    panelStatus: text('panel_status'),
    disabledReason: text('disabled_reason'),
    panelDataLimit: bigint('panel_data_limit', { mode: 'number' }),
    panelUsedTraffic: bigint('panel_used_traffic', { mode: 'number' }),
    panelExpire: bigint('panel_expire', { mode: 'number' }),
    panelOnHoldExpireDuration: bigint('panel_on_hold_expire_duration', { mode: 'number' }),
    autoRenewEnabled: boolean('auto_renew_enabled').notNull().default(false),
    // Only a stable package ID is persisted. Price/quota/duration are resolved
    // from PricingService when the renewal actually runs.
    autoRenewPackageId: text('auto_renew_package_id'),
    // User-approved ceiling snapshot. Package price changes require a fresh
    // Telegram confirmation instead of silently charging the new amount.
    autoRenewPrice: bigint('auto_renew_price', { mode: 'number' }),
    remoteCreatedAt: text('remote_created_at'),
    lastSyncedAt: timestamp('last_synced_at'),
    limitedSince: timestamp('limited_since'),
    firstUseCheckedAt: timestamp('first_use_checked_at'),
    cleanupHoldUntil: timestamp('cleanup_hold_until'),
    createdAt: timestamp('created_at').notNull().defaultNow(),
    updatedAt: timestamp('updated_at').notNull().defaultNow(),
  },
  (table) => [
    check(
      'user_configs_panel_status_supported',
      sql`${table.panelStatus} IS NULL OR ${table.panelStatus} IN ('active', 'disabled', 'limited', 'expired', 'on_hold', 'deleted')`
    ),
    check(
      'user_configs_disabled_reason_supported',
      sql`${table.disabledReason} IS NULL OR ${table.disabledReason} IN ('user', 'admin', 'void_receipt')`
    ),
    check(
      'user_configs_panel_data_limit_safe',
      sql`${table.panelDataLimit} IS NULL OR ${table.panelDataLimit} BETWEEN 0 AND 9007199254740991`
    ),
    check(
      'user_configs_panel_used_traffic_safe',
      sql`${table.panelUsedTraffic} IS NULL OR ${table.panelUsedTraffic} BETWEEN 0 AND 9007199254740991`
    ),
    check(
      'user_configs_panel_expire_safe',
      sql`${table.panelExpire} IS NULL OR ${table.panelExpire} BETWEEN 0 AND 9007199254740991`
    ),
    check(
      'user_configs_panel_on_hold_expire_duration_safe',
      sql`${table.panelOnHoldExpireDuration} IS NULL OR ${table.panelOnHoldExpireDuration} BETWEEN 0 AND 9007199254740991`
    ),
    index('user_configs_telegram_id_idx').on(table.telegramId),
    index('user_configs_sub_url_idx').on(table.subUrl),
    index('user_configs_config_username_idx').on(table.configUsername),
    index('user_configs_auto_renew_enabled_idx')
      .on(table.panelExpire)
      .where(sql`${table.autoRenewEnabled} = true`),
    index('user_configs_panel_service_status_idx').on(
      table.panelId,
      table.serviceId,
      table.panelStatus
    ),
    uniqueIndex('user_configs_panel_username_unique').on(table.panelId, table.configUsername),
    uniqueIndex('user_configs_panel_remote_user_id_unique')
      .on(table.panelId, table.remoteUserId)
      .where(sql`${table.remoteUserId} IS NOT NULL`),
    index('user_configs_first_use_pending_idx')
      .on(table.createdAt)
      .where(sql`${table.firstUseCheckedAt} IS NULL`),
    index('user_configs_expired_cleanup_idx')
      .on(table.panelStatus, table.panelExpire, table.cleanupHoldUntil)
      .where(sql`${table.panelStatus} = 'expired'`),
    index('user_configs_limited_cleanup_idx')
      .on(table.panelStatus, table.limitedSince, table.cleanupHoldUntil)
      .where(sql`${table.panelStatus} = 'limited'`),
    check(
      'user_configs_service_id_positive',
      sql`${table.serviceId} > 0 AND ${table.serviceId} <= 2147483647`
    ),
    check(
      'user_configs_auto_renew_price_safe',
      sql`${table.autoRenewPrice} IS NULL OR ${table.autoRenewPrice} BETWEEN 0 AND 9007199254740991`
    ),
    check(
      'user_configs_user_label_valid_chk',
      sql`${table.userLabel} IS NULL OR (char_length(btrim(${table.userLabel})) BETWEEN 1 AND 40)`
    ),
    check(
      'user_configs_remote_user_id_safe',
      sql`${table.remoteUserId} IS NULL OR (${table.remoteUserId} > 0 AND ${table.remoteUserId} <= 9007199254740991)`
    ),
    foreignKey({
      columns: [table.panelId, table.serviceId],
      foreignColumns: [rebeccaPanelServices.panelId, rebeccaPanelServices.serviceId],
      name: 'user_configs_panel_service_fk',
    }),
  ]
);

// Durable, one-time purchase consent. Package, panel and price are snapshotted
// before Telegram renders the confirmation button, removing both double-tap
// charging and package-edit TOCTOU bugs.
export const purchaseCheckouts = pgTable(
  'purchase_checkouts',
  {
    id: text('id').primaryKey(),
    telegramId: bigint('telegram_id', { mode: 'number' })
      .notNull()
      .references(() => users.telegramId),
    kind: text('kind').notNull(),
    configId: text('config_id'),
    packageId: text('package_id').notNull(),
    packageName: text('package_name').notNull(),
    panelId: text('panel_id')
      .notNull()
      .references(() => rebeccaPanels.id),
    serviceId: integer('service_id').notNull(),
    amount: bigint('amount', { mode: 'number' }).notNull(),
    quotedAmount: bigint('quoted_amount', { mode: 'number' }).notNull(),
    gbAmount: integer('gb_amount').notNull(),
    durationDays: integer('duration_days').notNull(),
    durationHours: integer('duration_hours'),
    useNextPlan: boolean('use_next_plan').notNull().default(false),
    firstPurchaseApplied: boolean('first_purchase_applied').notNull().default(false),
    promoCode: text('promo_code'),
    requestedUsername: text('requested_username'),
    status: text('status').notNull().default('pending'),
    expiresAt: timestamp('expires_at').notNull(),
    claimedAt: timestamp('claimed_at'),
    createdAt: timestamp('created_at').notNull().defaultNow(),
    updatedAt: timestamp('updated_at').notNull().defaultNow(),
  },
  (table) => [
    check(
      'purchase_checkouts_kind_supported',
      sql`${table.kind} IN ('new_config', 'renew_config', 'extra_gb', 'extra_days')`
    ),
    check(
      'purchase_checkouts_status_supported',
      sql`${table.status} IN ('pending', 'processing', 'completed', 'failed', 'expired')`
    ),
    check(
      'purchase_checkouts_amount_safe',
      sql`${table.amount} >= 0 AND ${table.amount} <= 9007199254740991`
    ),
    check(
      'purchase_checkouts_quoted_amount_safe',
      sql`${table.quotedAmount} >= 0 AND ${table.quotedAmount} <= ${table.amount}`
    ),
    check('purchase_checkouts_gb_positive', sql`${table.gbAmount} >= 0`),
    check('purchase_checkouts_days_positive', sql`${table.durationDays} >= 0`),
    check(
      'purchase_checkouts_duration_hours_safe',
      sql`${table.durationHours} IS NULL OR (${table.durationHours} >= 1 AND ${table.durationHours} <= 87600)`
    ),
    check(
      'purchase_checkouts_service_positive',
      sql`${table.serviceId} > 0 AND ${table.serviceId} <= 2147483647`
    ),
    foreignKey({
      columns: [table.panelId, table.serviceId],
      foreignColumns: [rebeccaPanelServices.panelId, rebeccaPanelServices.serviceId],
      name: 'purchase_checkouts_panel_service_fk',
    }),
    index('purchase_checkouts_expiry_idx')
      .on(table.expiresAt)
      .where(sql`${table.status} = 'pending'`),
    index('purchase_checkouts_processing_claimed_idx')
      .on(table.claimedAt)
      .where(sql`${table.status} = 'processing'`),
    index('purchase_checkouts_prune_terminal_idx')
      .on(table.updatedAt)
      .where(sql`${table.status} <> 'pending'`),
    index('purchase_checkouts_expires_at_idx').on(table.expiresAt),
  ]
);

// Persistent notification state. The composite primary key lets the notifier
// atomically suppress repeat alerts per config/reason, while `conditionActive`
// is reset once the condition recovers so a later recurrence is announced.
export const notificationDeliveries = pgTable(
  'notification_deliveries',
  {
    telegramId: bigint('telegram_id', { mode: 'number' })
      .notNull()
      .references(() => users.telegramId),
    panelId: text('panel_id')
      .notNull()
      .default('legacy')
      .references(() => rebeccaPanels.id),
    configUsername: text('config_username').notNull(),
    notificationType: text('notification_type').notNull(), // notifier NotificationType values
    conditionActive: boolean('condition_active').notNull().default(false),
    lastSentAt: timestamp('last_sent_at'),
    createdAt: timestamp('created_at').notNull().defaultNow(),
    updatedAt: timestamp('updated_at').notNull().defaultNow(),
  },
  (table) => [
    check(
      'notification_deliveries_type_supported',
      sql`${table.notificationType} IN ('low_traffic', 'near_expiry', 'auto_renew_low_balance', 'auto_renew_package_missing', 'first_use_nudge', 'expired_cleanup_warn_first', 'expired_cleanup_warn_last')`
    ),
    primaryKey({
      columns: [table.telegramId, table.panelId, table.configUsername, table.notificationType],
    }),
    index('notification_deliveries_prune_idx')
      .on(table.updatedAt, table.lastSentAt)
      .where(sql`${table.conditionActive} = false`),
  ]
);

// Refund deletion saga. A refund is tied to the original paid new-config intent
// and becomes idempotent through the unique source purchase reference.
export const refundIntents = pgTable(
  'refund_intents',
  {
    id: text('id').primaryKey(),
    purchaseIntentId: text('purchase_intent_id')
      .notNull()
      .references(() => purchaseIntents.id),
    telegramId: bigint('telegram_id', { mode: 'number' })
      .notNull()
      .references(() => users.telegramId),
    panelId: text('panel_id')
      .notNull()
      .default('legacy')
      .references(() => rebeccaPanels.id),
    configUsername: text('config_username').notNull(),
    grossAmount: bigint('gross_amount', { mode: 'number' }).notNull(),
    cashbackWithheld: bigint('cashback_withheld', { mode: 'number' }).notNull().default(0),
    refundAmount: bigint('refund_amount', { mode: 'number' }).notNull(),
    status: text('status').notNull().default('pending'),
    errorMessage: text('error_message'),
    operationStartedAt: timestamp('operation_started_at'),
    leaseExpiresAt: timestamp('lease_expires_at'),
    createdAt: timestamp('created_at').notNull().defaultNow(),
    updatedAt: timestamp('updated_at').notNull().defaultNow(),
  },
  (table) => [
    uniqueIndex('refund_intents_purchase_unique').on(table.purchaseIntentId),
    uniqueIndex('refund_intents_one_nonterminal_per_config')
      .on(table.panelId, table.configUsername)
      .where(sql`${table.status} IN ('pending', 'reconciliation_required')`),
    index('refund_intents_reconciliation_updated_at_idx')
      .on(table.updatedAt)
      .where(sql`${table.status} IN ('pending', 'reconciliation_required')`),
    check(
      'refund_intents_gross_positive',
      sql`${table.grossAmount} >= 0 AND ${table.grossAmount} <= 9007199254740991`
    ),
    check(
      'refund_intents_cashback_safe',
      sql`${table.cashbackWithheld} >= 0 AND ${table.cashbackWithheld} <= ${table.grossAmount}`
    ),
    check(
      'refund_intents_amount_safe',
      sql`${table.refundAmount} >= 0 AND ${table.refundAmount} <= ${table.grossAmount}`
    ),
    check(
      'refund_intents_status_supported',
      sql`${table.status} IN ('pending', 'reconciliation_required', 'completed', 'failed')`
    ),
  ]
);

// Durable orphan observations generated by the reconciliation worker.
export const configReconciliationIssues = pgTable(
  'config_reconciliation_issues',
  {
    id: uuid('id').notNull().defaultRandom().primaryKey(),
    kind: text('kind').notNull(),
    panelId: text('panel_id')
      .notNull()
      .default('legacy')
      .references(() => rebeccaPanels.id),
    configUsername: text('config_username').notNull(),
    localConfigId: text('local_config_id'),
    localOwnerTelegramId: bigint('local_owner_telegram_id', { mode: 'number' }),
    // Rebecca's creation timestamp fingerprints the specific remote service
    // incarnation. Baseline/ignored rows only suppress that exact incarnation,
    // so a later service reusing the same username can be surfaced again.
    remoteCreatedAt: text('remote_created_at'),
    remoteUserId: bigint('remote_user_id', { mode: 'number' }),
    status: text('status').notNull().default('open'),
    firstSeenAt: timestamp('first_seen_at').notNull().defaultNow(),
    lastSeenAt: timestamp('last_seen_at').notNull().defaultNow(),
    resolvedAt: timestamp('resolved_at'),
  },
  (table) => [
    uniqueIndex('config_reconciliation_issue_unique').on(
      table.panelId,
      table.kind,
      table.configUsername
    ),
    index('config_reconciliation_open_idx')
      .on(table.lastSeenAt)
      .where(sql`${table.status} = 'open'`),
    index('config_reconciliation_active_queue_idx')
      .on(table.status, table.kind, table.firstSeenAt)
      .where(sql`${table.status} IN ('open', 'ignored')`),
    index('config_reconciliation_panel_stale_idx')
      .on(table.panelId, table.lastSeenAt)
      .where(sql`${table.status} IN ('open', 'ignored')`),
    index('config_reconciliation_resolved_prune_idx')
      .on(table.panelId, table.resolvedAt)
      .where(sql`${table.status} = 'resolved'`),
    check(
      'config_reconciliation_issue_kind_supported',
      sql`${table.kind} IN ('local_missing_remote', 'remote_unbound')`
    ),
    check(
      'config_reconciliation_issue_status_supported',
      sql`${table.status} IN ('open', 'ignored', 'resolved')`
    ),
    check(
      'config_reconciliation_issues_remote_user_id_safe',
      sql`${table.remoteUserId} IS NULL OR (${table.remoteUserId} > 0 AND ${table.remoteUserId} <= 9007199254740991)`
    ),
  ]
);

// Dynamic Telegram administrators. ADMIN_IDS is used only to bootstrap this
// table when it is empty, so in-bot changes persist across restarts.
export const botAdmins = pgTable(
  'bot_admins',
  {
    telegramId: bigint('telegram_id', { mode: 'number' }).primaryKey(),
    addedBy: bigint('added_by', { mode: 'number' }),
    createdAt: timestamp('created_at').notNull().defaultNow(),
  },
  (table) => [
    check(
      'bot_admins_telegram_id_safe',
      sql`${table.telegramId} > 0 AND ${table.telegramId} <= 9007199254740991`
    ),
    check(
      'bot_admins_added_by_safe',
      sql`${table.addedBy} IS NULL OR (${table.addedBy} > 0 AND ${table.addedBy} <= 9007199254740991)`
    ),
  ]
);

// Durable segmented broadcast queue. Recipient rows snapshot the selected
// audience at queue time, making progress/cancellation restart-safe.
export const broadcastJobs = pgTable(
  'broadcast_jobs',
  {
    id: uuid('id').notNull().defaultRandom().primaryKey(),
    actorTelegramId: bigint('actor_telegram_id', { mode: 'number' }).notNull(),
    audience: text('audience').notNull(),
    groupId: text('group_id').references(() => userGroups.id, { onDelete: 'set null' }),
    panelId: text('panel_id').references(() => rebeccaPanels.id, { onDelete: 'set null' }),
    localeFilter: text('locale_filter'),
    parseMode: text('parse_mode').notNull().default('HTML'),
    mediaType: text('media_type').notNull().default('none'),
    mediaFileId: text('media_file_id'),
    buttonsJson: text('buttons_json'),
    disableNotification: boolean('disable_notification').notNull().default(false),
    pinMessage: boolean('pin_message').notNull().default(false),
    scheduledAt: timestamp('scheduled_at'),
    message: text('message').notNull(),
    status: text('status').notNull().default('queued'),
    recipientCount: integer('recipient_count').notNull().default(0),
    sentCount: integer('sent_count').notNull().default(0),
    failedCount: integer('failed_count').notNull().default(0),
    createdAt: timestamp('created_at').notNull().defaultNow(),
    startedAt: timestamp('started_at'),
    completedAt: timestamp('completed_at'),
    updatedAt: timestamp('updated_at').notNull().defaultNow(),
  },
  (table) => [
    check(
      'broadcast_jobs_actor_safe',
      sql`${table.actorTelegramId} > 0 AND ${table.actorTelegramId} <= 9007199254740991`
    ),
    check(
      'broadcast_jobs_audience_supported',
      sql`${table.audience} IN ('all', 'active_subscription', 'no_subscription', 'no_purchase_30d', 'no_active_subscription', 'expiring_soon', 'trial_unconverted', 'has_balance')`
    ),
    check(
      'broadcast_jobs_parse_mode_supported',
      sql`${table.parseMode} IN ('HTML', 'Markdown', 'plain')`
    ),
    check(
      'broadcast_jobs_media_type_supported',
      sql`${table.mediaType} IN ('none', 'photo', 'video')`
    ),
    check(
      'broadcast_jobs_locale_filter_supported',
      sql`${table.localeFilter} IS NULL OR ${table.localeFilter} IN ('fa', 'en')`
    ),
    check(
      'broadcast_jobs_status_supported',
      sql`${table.status} IN ('queued', 'running', 'cancel_requested', 'cancelled', 'completed')`
    ),
    check(
      'broadcast_jobs_counts_safe',
      sql`${table.recipientCount} >= 0 AND ${table.sentCount} >= 0 AND ${table.failedCount} >= 0 AND ${table.sentCount} + ${table.failedCount} <= ${table.recipientCount}`
    ),
    index('broadcast_jobs_runnable_idx')
      .on(table.createdAt)
      .where(sql`${table.status} IN ('queued', 'running', 'cancel_requested')`),
    index('broadcast_jobs_scheduled_idx')
      .on(table.scheduledAt)
      .where(sql`${table.status} = 'queued' AND ${table.scheduledAt} IS NOT NULL`),
  ]
);

export const broadcastRecipients = pgTable(
  'broadcast_recipients',
  {
    jobId: uuid('job_id')
      .notNull()
      .references(() => broadcastJobs.id, { onDelete: 'cascade' }),
    telegramId: bigint('telegram_id', { mode: 'number' })
      .notNull()
      .references(() => users.telegramId),
    status: text('status').notNull().default('pending'),
    attempts: integer('attempts').notNull().default(0),
    claimedAt: timestamp('claimed_at'),
    sentAt: timestamp('sent_at'),
    lastError: text('last_error'),
    updatedAt: timestamp('updated_at').notNull().defaultNow(),
  },
  (table) => [
    primaryKey({ columns: [table.jobId, table.telegramId] }),
    check(
      'broadcast_recipients_status_supported',
      sql`${table.status} IN ('pending', 'sending', 'sent', 'failed', 'cancelled')`
    ),
    check('broadcast_recipients_attempts_safe', sql`${table.attempts} >= 0`),
    index('broadcast_recipients_pending_idx')
      .on(table.jobId, table.telegramId)
      .where(sql`${table.status} = 'pending'`),
    index('broadcast_recipients_stale_idx')
      .on(table.claimedAt)
      .where(sql`${table.status} = 'sending'`),
  ]
);

// Free-trial saga state. A row is reserved before the remote create call so a
// Telegram ID cannot create two trials concurrently. Pending rows are retained
// for recovery if the process loses the remote response.
export const trialClaims = pgTable(
  'trial_claims',
  {
    telegramId: bigint('telegram_id', { mode: 'number' })
      .primaryKey()
      .references(() => users.telegramId),
    panelId: text('panel_id')
      .notNull()
      .default('legacy')
      .references(() => rebeccaPanels.id),
    serviceId: integer('service_id').notNull().default(1),
    configUsername: text('config_username').notNull(),
    remoteUserId: bigint('remote_user_id', { mode: 'number' }),
    gbAmount: doublePrecision('gb_amount').notNull(),
    durationDays: integer('duration_days').notNull(),
    status: text('status').notNull().default('pending'), // pending, compensating, review_required, completed, failed
    subUrl: text('sub_url'),
    createdAt: timestamp('created_at').notNull().defaultNow(),
    updatedAt: timestamp('updated_at').notNull().defaultNow(),
  },
  (table) => [
    check(
      'trial_claims_remote_user_id_safe',
      sql`${table.remoteUserId} IS NULL OR (${table.remoteUserId} > 0 AND ${table.remoteUserId} <= 9007199254740991)`
    ),
    check('trial_claims_gb_amount_positive', sql`${table.gbAmount} > 0`),
    check('trial_claims_duration_days_positive', sql`${table.durationDays} > 0`),
    check(
      'trial_claims_service_id_positive',
      sql`${table.serviceId} > 0 AND ${table.serviceId} <= 2147483647`
    ),
    check(
      'trial_claims_status_supported',
      sql`${table.status} IN ('pending', 'compensating', 'review_required', 'completed', 'converted', 'failed')`
    ),
    foreignKey({
      columns: [table.panelId, table.serviceId],
      foreignColumns: [rebeccaPanelServices.panelId, rebeccaPanelServices.serviceId],
      name: 'trial_claims_panel_service_fk',
    }),
    uniqueIndex('trial_claims_panel_username_unique').on(table.panelId, table.configUsername),
    index('trial_claims_recovery_idx')
      .on(table.createdAt)
      .where(sql`${table.status} IN ('pending', 'compensating')`),
  ]
);

// Settings & Translations (Dynamic K/V Cache)
export const settings = pgTable('settings', {
  key: text('key').primaryKey(),
  value: text('value').notNull(),
  updatedAt: timestamp('updated_at').notNull().defaultNow(),
});

// Promo Codes
export const promoCodes = pgTable(
  'promo_codes',
  {
    /** Stable callback-safe identifier; the human code remains the domain key. */
    id: uuid('id').notNull().defaultRandom().unique(),
    code: text('code').primaryKey(),
    type: text('type').notNull(), // 'discount_percent', 'discount_fixed', 'gift_credit', 'gift_gb'
    value: integer('value').notNull(), // percent or minor currency or GB
    maxUses: integer('max_uses').notNull().default(1),
    maxUsesPerUser: integer('max_uses_per_user').notNull().default(1),
    currentUses: integer('current_uses').notNull().default(0),
    minPurchaseAmount: bigint('min_purchase_amount', { mode: 'number' }).notNull().default(0),
    maxDiscountAmount: bigint('max_discount_amount', { mode: 'number' }),
    firstPurchaseOnly: boolean('first_purchase_only').notNull().default(false),
    expiresAt: timestamp('expires_at'),
    active: boolean('active').notNull().default(true),
    createdAt: timestamp('created_at').notNull().defaultNow(),
  },
  (table) => [
    check(
      'promo_codes_type_supported',
      sql`${table.type} IN ('discount_percent', 'discount_fixed', 'gift_credit', 'gift_gb')`
    ),
    check('promo_codes_value_positive', sql`${table.value} > 0`),
    check(
      'promo_codes_percent_range',
      sql`${table.type} <> 'discount_percent' OR ${table.value} BETWEEN 1 AND 100`
    ),
    check('promo_codes_max_uses_positive', sql`${table.maxUses} > 0`),
    check('promo_codes_max_uses_per_user_positive', sql`${table.maxUsesPerUser} > 0`),
    check(
      'promo_codes_current_uses_valid',
      sql`${table.currentUses} >= 0 AND ${table.currentUses} <= ${table.maxUses}`
    ),
    check(
      'promo_codes_min_purchase_safe',
      sql`${table.minPurchaseAmount} BETWEEN 0 AND 9007199254740991`
    ),
    check(
      'promo_codes_max_discount_safe',
      sql`${table.maxDiscountAmount} IS NULL OR (${table.maxDiscountAmount} > 0 AND ${table.maxDiscountAmount} <= 9007199254740991)`
    ),
  ]
);

// Promo Code Redemptions
export const codeRedemptions = pgTable(
  'code_redemptions',
  {
    id: text('id').primaryKey(),
    code: text('code')
      .notNull()
      .references(() => promoCodes.code),
    telegramId: bigint('telegram_id', { mode: 'number' })
      .notNull()
      .references(() => users.telegramId),
    // Purchase promos are reserved with their financial intent. This lets a
    // failed or reconciled saga release the cap safely instead of burning it.
    purchaseIntentId: text('purchase_intent_id').references(() => purchaseIntents.id),
    status: text('status').notNull().default('completed'), // 'pending', 'completed'
    redeemedAt: timestamp('redeemed_at').notNull().defaultNow(),
  },
  (t) => [
    check('code_redemptions_status_supported', sql`${t.status} IN ('pending', 'completed')`),
    uniqueIndex('code_redemptions_purchase_intent_unique')
      .on(t.purchaseIntentId)
      .where(sql`${t.purchaseIntentId} IS NOT NULL`),
    index('code_redemptions_user_code_idx').on(t.code, t.telegramId),
  ]
);

/**
 * Immutable administrative event stream. It complements (rather than
 * overloads) the financial ledger, so rejected receipts and control actions
 * remain auditable even when no money moved.
 */
export const auditLogs = pgTable(
  'audit_logs',
  {
    id: text('id').primaryKey(),
    actorTelegramId: bigint('actor_telegram_id', { mode: 'number' }),
    action: text('action').notNull(),
    entityType: text('entity_type').notNull(),
    entityId: text('entity_id').notNull(),
    targetTelegramId: bigint('target_telegram_id', { mode: 'number' }),
    metadata: text('metadata'),
    createdAt: timestamp('created_at').notNull().defaultNow(),
  },
  (table) => [
    index('audit_logs_entity_idx').on(table.entityType, table.entityId),
    index('audit_logs_target_idx').on(table.targetTelegramId),
    index('audit_logs_created_at_idx').on(table.createdAt),
    index('audit_logs_actor_created_idx').on(table.actorTelegramId, table.createdAt),
    index('audit_logs_action_created_idx').on(table.action, table.createdAt),
  ]
);

export const TOPUP_RECEIPT_STATUSES = ['pending', 'approved', 'rejected', 'voided'] as const;
export type TopupReceiptStatus = (typeof TOPUP_RECEIPT_STATUSES)[number];

// Top-up Receipts (Manual payments pending admin approval)
export const topupReceipts = pgTable(
  'topup_receipts',
  {
    id: text('id').primaryKey(),
    telegramId: bigint('telegram_id', { mode: 'number' })
      .notNull()
      .references(() => users.telegramId),
    amount: bigint('amount', { mode: 'number' }).notNull(),
    photoFileId: text('photo_file_id').notNull(),
    mediaType: text('media_type').notNull().default('photo'),
    fileUniqueId: text('file_unique_id'),
    fileSha256: text('file_sha256'),
    duplicateOfReceiptId: text('duplicate_of_receipt_id'),
    cardId: text('card_id'),
    cardNumber: text('card_number'),
    paymentOrderId: text('payment_order_id').references(() => paymentOrders.id, {
      onDelete: 'set null',
    }),
    status: text('status').notNull().default('pending'), // 'pending', 'approved', 'rejected', 'voided'
    reviewedBy: bigint('reviewed_by', { mode: 'number' }),
    voidedAt: timestamp('voided_at'),
    voidedBy: bigint('voided_by', { mode: 'number' }),
    voidReason: text('void_reason'),
    createdAt: timestamp('created_at').notNull().defaultNow(),
    updatedAt: timestamp('updated_at').notNull().defaultNow(),
  },
  (table) => [
    check(
      'topup_receipts_amount_positive_safe_integer',
      sql`${table.amount} > 0 AND ${table.amount} <= 9007199254740991`
    ),
    check('topup_receipts_media_type_supported', sql`${table.mediaType} IN ('photo', 'document')`),
    check(
      'topup_receipts_status_supported',
      sql`${table.status} IN ('pending', 'approved', 'rejected', 'voided')`
    ),
    check(
      'topup_receipts_reviewed_by_safe_integer',
      sql`${table.reviewedBy} IS NULL OR (${table.reviewedBy} > 0 AND ${table.reviewedBy} <= 9007199254740991)`
    ),
    check(
      'topup_receipts_voided_by_safe_integer',
      sql`${table.voidedBy} IS NULL OR (${table.voidedBy} > 0 AND ${table.voidedBy} <= 9007199254740991)`
    ),
    index('topup_receipts_status_created_idx').on(table.status, table.createdAt),
    index('topup_receipts_user_status_idx').on(table.telegramId, table.status),
    index('topup_receipts_file_unique_id_idx').on(table.fileUniqueId),
    index('topup_receipts_file_sha256_idx').on(table.fileSha256),
    index('topup_receipts_card_created_idx').on(table.cardId, table.createdAt),
    uniqueIndex('topup_receipts_active_payment_order_unique')
      .on(table.paymentOrderId)
      .where(
        sql`${table.paymentOrderId} IS NOT NULL AND ${table.status} IN ('pending', 'approved')`
      ),
  ]
);

// grammY Session Storage Table
export const grammySessions = pgTable(
  'grammy_sessions',
  {
    key: text('key').primaryKey(),
    value: text('value').notNull(),
    updatedAt: timestamp('updated_at').notNull().defaultNow(),
  },
  (table) => [index('grammy_sessions_updated_at_idx').on(table.updatedAt)]
);

// Counter Table for Dynamic Naming Sync
export const configCounters = pgTable(
  'config_counters',
  {
    mode: text('mode').primaryKey(), // 'prefix_number', etc.
    currentCount: integer('current_count').notNull().default(0),
    updatedAt: timestamp('updated_at').notNull().defaultNow(),
  },
  (table) => [check('config_counters_nonnegative', sql`${table.currentCount} >= 0`)]
);

// Package Categories (Optional categorization for packages)
export const packageCategories = pgTable(
  'package_categories',
  {
    id: text('id').primaryKey(),
    name: text('name').notNull(),
    description: text('description'),
    displayOrder: integer('display_order').notNull().default(0),
    icon: text('icon'),
    enabled: boolean('enabled').notNull().default(true),
    createdAt: timestamp('created_at').notNull().defaultNow(),
    updatedAt: timestamp('updated_at').notNull().defaultNow(),
  },
  (table) => [
    check('package_categories_id_safe', sql`length(btrim(${table.id})) BETWEEN 1 AND 64`),
    check('package_categories_name_safe', sql`length(btrim(${table.name})) BETWEEN 1 AND 100`),
    check('package_categories_display_order_safe', sql`${table.displayOrder} >= 0`),
    index('package_categories_order_idx').on(table.displayOrder, table.createdAt),
  ]
);

// Lucky Wheel Spins Table
export const luckyWheelSpins = pgTable(
  'lucky_wheel_spins',
  {
    id: text('id').primaryKey(),
    telegramId: bigint('telegram_id', { mode: 'number' })
      .notNull()
      .references(() => users.telegramId),
    amount: bigint('amount', { mode: 'number' }).notNull(),
    effectiveLuckPercent: integer('effective_luck_percent').notNull(),
    spinNumber: integer('spin_number').notNull(),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [
    index('lucky_wheel_spins_telegram_id_idx').on(table.telegramId),
    index('lucky_wheel_spins_created_at_idx').on(table.createdAt),
    check('lucky_wheel_spins_amount_safe', sql`${table.amount} >= 0`),
    check('lucky_wheel_spins_spin_number_safe', sql`${table.spinNumber} >= 1`),
  ]
);

export const CATALOG_DISCOUNT_SCOPES = ['all', 'category', 'package'] as const;
export type CatalogDiscountScope = (typeof CATALOG_DISCOUNT_SCOPES)[number];

export const CATALOG_DISCOUNT_TYPES = ['percent', 'fixed'] as const;
export type CatalogDiscountType = (typeof CATALOG_DISCOUNT_TYPES)[number];

// Scheduled Catalog Discounts / Flash Sales
export const catalogDiscounts = pgTable(
  'catalog_discounts',
  {
    id: text('id').primaryKey(),
    title: text('title').notNull(),
    scope: text('scope').notNull(), // 'all', 'category', 'package'
    targetId: text('target_id'),
    discountType: text('discount_type').notNull(), // 'percent', 'fixed'
    value: integer('value').notNull(),
    maxDiscountAmount: bigint('max_discount_amount', { mode: 'number' }),
    startsAt: timestamp('starts_at').notNull(),
    expiresAt: timestamp('expires_at'),
    active: boolean('active').notNull().default(true),
    createdAt: timestamp('created_at').defaultNow().notNull(),
  },
  (table) => [
    check(
      'catalog_discounts_scope_supported',
      sql`${table.scope} IN ('all', 'category', 'package')`
    ),
    check('catalog_discounts_type_supported', sql`${table.discountType} IN ('percent', 'fixed')`),
    check('catalog_discounts_value_positive', sql`${table.value} > 0`),
    check(
      'catalog_discounts_percent_range',
      sql`${table.discountType} <> 'percent' OR ${table.value} <= 100`
    ),
    check(
      'catalog_discounts_max_discount_safe',
      sql`${table.maxDiscountAmount} IS NULL OR (${table.maxDiscountAmount} > 0 AND ${table.maxDiscountAmount} <= 9007199254740991)`
    ),
    index('catalog_discounts_active_window_idx').on(table.active, table.startsAt, table.expiresAt),
    index('catalog_discounts_scope_target_idx').on(table.scope, table.targetId),
  ]
);

export type CatalogDiscountRow = typeof catalogDiscounts.$inferSelect;
export type NewCatalogDiscountRow = typeof catalogDiscounts.$inferInsert;

export const PAYMENT_ORDER_PROVIDERS = ['forapp_card', 'nowpayments'] as const;
export type PaymentOrderProvider = (typeof PAYMENT_ORDER_PROVIDERS)[number];

export const PAYMENT_ORDER_STATUSES = [
  'pending',
  'confirming',
  'partially_paid',
  'completed',
  'expired',
  'failed',
  'cancelled',
] as const;
export type PaymentOrderStatus = (typeof PAYMENT_ORDER_STATUSES)[number];

// Automated Wallet Payment Orders (ForApp Card-to-Card & NOWPayments Crypto)
export const paymentOrders = pgTable(
  'payment_orders',
  {
    id: text('id').primaryKey(), // po_<timestamp>_<hex>
    telegramId: bigint('telegram_id', { mode: 'number' })
      .notNull()
      .references(() => users.telegramId),
    provider: text('provider').notNull(), // 'forapp_card' | 'nowpayments'
    status: text('status').notNull().default('pending'),
    requestedAmount: bigint('requested_amount', { mode: 'number' }).notNull(),
    payableAmount: bigint('payable_amount', { mode: 'number' }).notNull(),
    payableAmountRial: bigint('payable_amount_rial', { mode: 'number' }),
    creditedAmount: bigint('credited_amount', { mode: 'number' }),
    cashbackAmount: bigint('cashback_amount', { mode: 'number' }).notNull().default(0),
    cardId: text('card_id'),
    cardNumber: text('card_number'),
    cardHolder: text('card_holder'),
    bankName: text('bank_name'),
    externalId: text('external_id'), // NOWPayments invoice_id or ForApp matched deposit id
    externalPaymentId: text('external_payment_id'), // NOWPayments payment_id
    paymentUrl: text('payment_url'),
    fiatAmountUsd: text('fiat_amount_usd'),
    exchangeRateTomanPerUsd: bigint('exchange_rate_toman_per_usd', { mode: 'number' }),
    payCurrency: text('pay_currency'),
    payAmount: text('pay_amount'),
    actuallyPaid: text('actually_paid'),
    providerStatus: text('provider_status'),
    walletTransactionId: text('wallet_transaction_id'),
    metadata: text('metadata'),
    expiresAt: timestamp('expires_at').notNull(),
    completedAt: timestamp('completed_at'),
    createdAt: timestamp('created_at').notNull().defaultNow(),
    updatedAt: timestamp('updated_at').notNull().defaultNow(),
  },
  (table) => [
    check(
      'payment_orders_provider_supported',
      sql`${table.provider} IN ('forapp_card', 'nowpayments')`
    ),
    check(
      'payment_orders_status_supported',
      sql`${table.status} IN ('pending', 'confirming', 'partially_paid', 'completed', 'expired', 'failed', 'cancelled')`
    ),
    check(
      'payment_orders_requested_amount_safe',
      sql`${table.requestedAmount} > 0 AND ${table.requestedAmount} <= 9007199254740991`
    ),
    check(
      'payment_orders_payable_amount_safe',
      sql`${table.payableAmount} > 0 AND ${table.payableAmount} <= 9007199254740991`
    ),
    check(
      'payment_orders_payable_rial_safe',
      sql`${table.payableAmountRial} IS NULL OR (${table.payableAmountRial} > 0 AND ${table.payableAmountRial} <= 9007199254740991)`
    ),
    check(
      'payment_orders_credited_amount_safe',
      sql`${table.creditedAmount} IS NULL OR (${table.creditedAmount} >= 0 AND ${table.creditedAmount} <= 9007199254740991)`
    ),
    check(
      'payment_orders_cashback_amount_safe',
      sql`${table.cashbackAmount} >= 0 AND ${table.cashbackAmount} <= 9007199254740991`
    ),
    check(
      'payment_orders_exchange_rate_safe',
      sql`${table.exchangeRateTomanPerUsd} IS NULL OR (${table.exchangeRateTomanPerUsd} > 0 AND ${table.exchangeRateTomanPerUsd} <= 9007199254740991)`
    ),
    index('payment_orders_user_status_idx').on(table.telegramId, table.status, table.createdAt),
    index('payment_orders_forapp_pending_match_idx')
      .on(table.payableAmount, table.expiresAt)
      .where(sql`${table.provider} = 'forapp_card' AND ${table.status} = 'pending'`),
    uniqueIndex('payment_orders_forapp_pending_payable_unique')
      .on(table.payableAmount)
      .where(sql`${table.provider} = 'forapp_card' AND ${table.status} = 'pending'`),
    uniqueIndex('payment_orders_forapp_one_pending_per_user')
      .on(table.telegramId)
      .where(sql`${table.provider} = 'forapp_card' AND ${table.status} = 'pending'`),
    index('payment_orders_forapp_cooldown_idx')
      .on(table.updatedAt, table.payableAmount)
      .where(
        sql`${table.provider} = 'forapp_card' AND ${table.status} IN ('expired', 'cancelled')`
      ),
    index('payment_orders_external_id_idx')
      .on(table.provider, table.externalId)
      .where(sql`${table.externalId} IS NOT NULL`),
    uniqueIndex('payment_orders_external_payment_id_unique_idx')
      .on(table.externalPaymentId)
      .where(sql`${table.externalPaymentId} IS NOT NULL`),
    index('payment_orders_provider_status_created_at_idx').on(
      table.provider,
      table.status,
      table.createdAt
    ),
    index('payment_orders_expiry_idx')
      .on(table.expiresAt)
      .where(sql`${table.status} IN ('pending', 'confirming')`),
  ]
);

export type PaymentOrderRow = typeof paymentOrders.$inferSelect;
export type NewPaymentOrderRow = typeof paymentOrders.$inferInsert;

export const FORAPP_DEPOSIT_STATUSES = [
  'matched',
  'unmatched',
  'ignored',
  'manual_matched',
  'dismissed',
] as const;
export type ForAppDepositStatus = (typeof FORAPP_DEPOSIT_STATUSES)[number];

// Idempotent Audit Log of Incoming ForApp Bank SMS Webhook Deliveries
export const forappDeposits = pgTable(
  'forapp_deposits',
  {
    id: text('id').primaryKey(), // fad_<timestamp>_<hex>
    idempotencyKey: text('idempotency_key').notNull().unique(),
    forappMessageId: text('forapp_message_id'),
    amountRial: bigint('amount_rial', { mode: 'number' }).notNull(),
    amountToman: bigint('amount_toman', { mode: 'number' }),
    unit: text('unit').notNull().default('rial'),
    isDeposit: boolean('is_deposit'),
    bank: text('bank'),
    sender: text('sender'),
    code: text('code'),
    rawBody: text('raw_body'),
    device: text('device'),
    receivedAt: timestamp('received_at'),
    status: text('status').notNull().default('unmatched'),
    matchedOrderId: text('matched_order_id').references(() => paymentOrders.id),
    matchedTelegramId: bigint('matched_telegram_id', { mode: 'number' }).references(
      () => users.telegramId
    ),
    matchedByAdminId: bigint('matched_by_admin_id', { mode: 'number' }),
    walletTransactionId: text('wallet_transaction_id'),
    note: text('note'),
    createdAt: timestamp('created_at').notNull().defaultNow(),
    updatedAt: timestamp('updated_at').notNull().defaultNow(),
  },
  (table) => [
    check(
      'forapp_deposits_status_supported',
      sql`${table.status} IN ('matched', 'unmatched', 'ignored', 'manual_matched', 'dismissed')`
    ),
    check(
      'forapp_deposits_amount_rial_safe',
      sql`${table.amountRial} >= 0 AND ${table.amountRial} <= 9007199254740991`
    ),
    check(
      'forapp_deposits_amount_toman_safe',
      sql`${table.amountToman} IS NULL OR (${table.amountToman} >= 0 AND ${table.amountToman} <= 9007199254740991)`
    ),
    check(
      'forapp_deposits_matched_admin_safe',
      sql`${table.matchedByAdminId} IS NULL OR (${table.matchedByAdminId} > 0 AND ${table.matchedByAdminId} <= 9007199254740991)`
    ),
    index('forapp_deposits_status_created_idx').on(table.status, table.createdAt),
    index('forapp_deposits_amount_toman_idx')
      .on(table.amountToman)
      .where(sql`${table.status} = 'unmatched'`),
    index('forapp_deposits_matched_order_idx')
      .on(table.matchedOrderId)
      .where(sql`${table.matchedOrderId} IS NOT NULL`),
    index('forapp_deposits_created_at_idx').on(table.createdAt.desc()),
    index('forapp_deposits_amount_status_idx').on(table.amountRial, table.status),
    uniqueIndex('forapp_deposits_message_id_unique')
      .on(table.forappMessageId)
      .where(
        sql`${table.forappMessageId} IS NOT NULL AND length(btrim(${table.forappMessageId})) > 0`
      ),
  ]
);

export type ForAppDepositRow = typeof forappDeposits.$inferSelect;
export type NewForAppDepositRow = typeof forappDeposits.$inferInsert;

export const BULK_GIFT_TARGET_STATUSES = ['active', 'on_hold', 'limited'] as const;
export type BulkGiftTargetStatus = (typeof BULK_GIFT_TARGET_STATUSES)[number];

export const BULK_GIFT_JOB_STATUSES = [
  'queued',
  'running',
  'cancel_requested',
  'cancelled',
  'completed',
] as const;
export type BulkGiftJobStatus = (typeof BULK_GIFT_JOB_STATUSES)[number];

export const BULK_GIFT_ITEM_STATUSES = [
  'pending',
  'processing',
  'applied',
  'failed',
  'skipped',
  'cancelled',
] as const;
export type BulkGiftItemStatus = (typeof BULK_GIFT_ITEM_STATUSES)[number];

// Durable Bulk Gift queue (traffic GB and/or validity days). Item rows snapshot
// eligible services at queue time, making execution restart-safe, cancellable,
// and strictly idempotent per campaign.
export const bulkGiftJobs = pgTable(
  'bulk_gift_jobs',
  {
    id: uuid('id').notNull().defaultRandom().primaryKey(),
    actorTelegramId: bigint('actor_telegram_id', { mode: 'number' }).notNull(),
    giftGb: integer('gift_gb').notNull().default(0),
    giftDays: integer('gift_days').notNull().default(0),
    targetStatuses: text('target_statuses').notNull(), // JSON array of BulkGiftTargetStatus
    panelId: text('panel_id').references(() => rebeccaPanels.id),
    serviceId: integer('service_id'),
    notifyMessage: text('notify_message'),
    status: text('status').notNull().default('queued'),
    totalCount: integer('total_count').notNull().default(0),
    appliedCount: integer('applied_count').notNull().default(0),
    failedCount: integer('failed_count').notNull().default(0),
    skippedCount: integer('skipped_count').notNull().default(0),
    createdAt: timestamp('created_at').notNull().defaultNow(),
    startedAt: timestamp('started_at'),
    completedAt: timestamp('completed_at'),
    updatedAt: timestamp('updated_at').notNull().defaultNow(),
  },
  (table) => [
    check(
      'bulk_gift_jobs_actor_safe',
      sql`${table.actorTelegramId} > 0 AND ${table.actorTelegramId} <= 9007199254740991`
    ),
    check(
      'bulk_gift_jobs_gift_positive',
      sql`${table.giftGb} >= 0 AND ${table.giftDays} >= 0 AND (${table.giftGb} > 0 OR ${table.giftDays} > 0) AND ${table.giftGb} <= 10000 AND ${table.giftDays} <= 3650`
    ),
    check(
      'bulk_gift_jobs_service_id_safe',
      sql`${table.serviceId} IS NULL OR (${table.serviceId} > 0 AND ${table.serviceId} <= 2147483647)`
    ),
    check(
      'bulk_gift_jobs_status_supported',
      sql`${table.status} IN ('queued', 'running', 'cancel_requested', 'cancelled', 'completed')`
    ),
    check(
      'bulk_gift_jobs_counts_safe',
      sql`${table.totalCount} >= 0 AND ${table.appliedCount} >= 0 AND ${table.failedCount} >= 0 AND ${table.skippedCount} >= 0 AND ${table.appliedCount} + ${table.failedCount} + ${table.skippedCount} <= ${table.totalCount}`
    ),
    index('bulk_gift_jobs_runnable_idx')
      .on(table.createdAt)
      .where(sql`${table.status} IN ('queued', 'running', 'cancel_requested')`),
  ]
);

export const bulkGiftItems = pgTable(
  'bulk_gift_items',
  {
    jobId: uuid('job_id')
      .notNull()
      .references(() => bulkGiftJobs.id, { onDelete: 'cascade' }),
    configId: text('config_id').notNull(),
    telegramId: bigint('telegram_id', { mode: 'number' })
      .notNull()
      .references(() => users.telegramId),
    panelId: text('panel_id')
      .notNull()
      .references(() => rebeccaPanels.id),
    serviceId: integer('service_id').notNull(),
    configUsername: text('config_username').notNull(),
    status: text('status').notNull().default('pending'),
    attempts: integer('attempts').notNull().default(0),
    claimedAt: timestamp('claimed_at'),
    appliedAt: timestamp('applied_at'),
    notifiedAt: timestamp('notified_at'),
    previousDataLimit: bigint('previous_data_limit', { mode: 'number' }),
    newDataLimit: bigint('new_data_limit', { mode: 'number' }),
    previousExpire: bigint('previous_expire', { mode: 'number' }),
    newExpire: bigint('new_expire', { mode: 'number' }),
    previousOnHoldDuration: bigint('previous_on_hold_duration', { mode: 'number' }),
    newOnHoldDuration: bigint('new_on_hold_duration', { mode: 'number' }),
    lastError: text('last_error'),
    updatedAt: timestamp('updated_at').notNull().defaultNow(),
  },
  (table) => [
    primaryKey({ columns: [table.jobId, table.configId] }),
    uniqueIndex('bulk_gift_items_job_panel_username_unique').on(
      table.jobId,
      table.panelId,
      table.configUsername
    ),
    check(
      'bulk_gift_items_status_supported',
      sql`${table.status} IN ('pending', 'processing', 'applied', 'failed', 'skipped', 'cancelled')`
    ),
    check('bulk_gift_items_attempts_safe', sql`${table.attempts} >= 0`),
    check(
      'bulk_gift_items_service_id_positive',
      sql`${table.serviceId} > 0 AND ${table.serviceId} <= 2147483647`
    ),
    index('bulk_gift_items_pending_idx')
      .on(table.jobId, table.configId)
      .where(sql`${table.status} = 'pending'`),
    index('bulk_gift_items_stale_idx')
      .on(table.claimedAt)
      .where(sql`${table.status} = 'processing'`),
  ]
);

export type BulkGiftJobRow = typeof bulkGiftJobs.$inferSelect;
export type BulkGiftItemRow = typeof bulkGiftItems.$inferSelect;

export const SCHEDULED_DELETION_STATUSES = ['pending', 'deleted', 'failed', 'cancelled'] as const;
export type ScheduledDeletionStatus = (typeof SCHEDULED_DELETION_STATUSES)[number];

// Persistent auto-delete queue for Telegram payment / card-number messages
// (Telegram Bot API limits deleteMessage to 48 hours).
export const scheduledMessageDeletions = pgTable(
  'scheduled_message_deletions',
  {
    id: uuid('id').defaultRandom().primaryKey(),
    chatId: bigint('chat_id', { mode: 'number' }).notNull(),
    messageId: integer('message_id').notNull(),
    reason: text('reason').notNull(),
    deleteAt: timestamp('delete_at').notNull(),
    status: text('status').notNull().default('pending'),
    attempts: integer('attempts').notNull().default(0),
    lastError: text('last_error'),
    processedAt: timestamp('processed_at'),
    createdAt: timestamp('created_at').notNull().defaultNow(),
    updatedAt: timestamp('updated_at').notNull().defaultNow(),
  },
  (table) => [
    uniqueIndex('scheduled_message_deletions_chat_msg_uidx').on(table.chatId, table.messageId),
    index('scheduled_message_deletions_due_idx')
      .on(table.deleteAt)
      .where(sql`${table.status} = 'pending'`),
    index('scheduled_message_deletions_prune_idx')
      .on(table.updatedAt)
      .where(sql`${table.status} IN ('deleted', 'failed', 'cancelled')`),
    check('scheduled_message_deletions_chat_id_chk', sql`${table.chatId} <> 0`),
    check('scheduled_message_deletions_message_id_chk', sql`${table.messageId} > 0`),
    check(
      'scheduled_message_deletions_status_chk',
      sql`${table.status} IN ('pending', 'deleted', 'failed', 'cancelled')`
    ),
    check('scheduled_message_deletions_attempts_chk', sql`${table.attempts} >= 0`),
  ]
);

export type ScheduledMessageDeletionRow = typeof scheduledMessageDeletions.$inferSelect;
export type NewScheduledMessageDeletionRow = typeof scheduledMessageDeletions.$inferInsert;

export const INVENTORY_RESERVATION_KINDS = ['purchase', 'trial'] as const;
export type InventoryReservationKind = (typeof INVENTORY_RESERVATION_KINDS)[number];

export const INVENTORY_RESERVATION_OPS = [
  'new_config',
  'renew_config',
  'extra_gb',
  'extra_days',
  'trial',
] as const;
export type InventoryReservationOperation = (typeof INVENTORY_RESERVATION_OPS)[number];

export const INVENTORY_RESERVATION_STATUSES = [
  'reserved',
  'committed',
  'released',
  'refunded',
] as const;
export type InventoryReservationStatus = (typeof INVENTORY_RESERVATION_STATUSES)[number];

// Relational stock and per-user purchase limits for packages and special SKUs
// ('__trial__', '__custom_volume__'). Kept out of settings.packages_json so
// concurrent checkouts cannot race with admin catalog edits.
export const packageInventory = pgTable(
  'package_inventory',
  {
    packageId: text('package_id').primaryKey(),
    stockRemaining: integer('stock_remaining'),
    reservedCount: integer('reserved_count').notNull().default(0),
    soldCount: integer('sold_count').notNull().default(0),
    maxPurchasesPerUser: integer('max_purchases_per_user'),
    updatedAt: timestamp('updated_at').notNull().defaultNow(),
  },
  (table) => [
    check('package_inventory_id_safe', sql`length(btrim(${table.packageId})) BETWEEN 1 AND 80`),
    check(
      'package_inventory_stock_remaining_safe',
      sql`${table.stockRemaining} IS NULL OR ${table.stockRemaining} >= 0`
    ),
    check('package_inventory_reserved_count_nonnegative', sql`${table.reservedCount} >= 0`),
    check('package_inventory_sold_count_nonnegative', sql`${table.soldCount} >= 0`),
    check(
      'package_inventory_max_per_user_positive',
      sql`${table.maxPurchasesPerUser} IS NULL OR ${table.maxPurchasesPerUser} >= 1`
    ),
  ]
);

export type PackageInventoryRow = typeof packageInventory.$inferSelect;
export type NewPackageInventoryRow = typeof packageInventory.$inferInsert;

// Atomic 3-phase saga ledger for panel, panel-service, and package inventory.
// Snapshotted boolean flags preserve exact accounting even if an admin edits
// stock limits while a purchase or trial is in flight.
export const inventoryReservations = pgTable(
  'inventory_reservations',
  {
    id: text('id').primaryKey(), // ir_...
    kind: text('kind').notNull(), // 'purchase' | 'trial'
    referenceId: text('reference_id').notNull().unique(), // purchase_intents.id or trial:<tg>:<user>
    telegramId: bigint('telegram_id', { mode: 'number' })
      .notNull()
      .references(() => users.telegramId),
    operationType: text('operation_type').notNull(), // 'new_config' | 'renew_config' | 'trial'
    panelId: text('panel_id')
      .notNull()
      .references(() => rebeccaPanels.id),
    serviceId: integer('service_id').notNull(),
    packageId: text('package_id'),
    creationReserved: boolean('creation_reserved').notNull().default(false),
    panelStockConsumed: boolean('panel_stock_consumed').notNull().default(false),
    serviceStockConsumed: boolean('service_stock_consumed').notNull().default(false),
    packageReserved: boolean('package_reserved').notNull().default(false),
    packageStockConsumed: boolean('package_stock_consumed').notNull().default(false),
    status: text('status').notNull().default('reserved'), // 'reserved' | 'committed' | 'released' | 'refunded'
    createdAt: timestamp('created_at').notNull().defaultNow(),
    updatedAt: timestamp('updated_at').notNull().defaultNow(),
  },
  (table) => [
    check('inventory_reservations_kind_supported', sql`${table.kind} IN ('purchase', 'trial')`),
    check(
      'inventory_reservations_operation_supported',
      sql`${table.operationType} IN ('new_config', 'renew_config', 'extra_gb', 'extra_days', 'trial')`
    ),
    check(
      'inventory_reservations_status_supported',
      sql`${table.status} IN ('reserved', 'committed', 'released', 'refunded')`
    ),
    check(
      'inventory_reservations_service_id_positive',
      sql`${table.serviceId} > 0 AND ${table.serviceId} <= 2147483647`
    ),
    index('inventory_reservations_user_pkg_idx').on(
      table.telegramId,
      table.packageId,
      table.status
    ),
    index('inventory_reservations_panel_service_created_idx')
      .on(table.panelId, table.serviceId, table.createdAt)
      .where(sql`${table.status} IN ('reserved', 'committed')`),
    index('inventory_reservations_pkg_created_idx')
      .on(table.packageId, table.createdAt)
      .where(sql`${table.status} IN ('reserved', 'committed')`),
    index('inventory_reservations_prune_idx')
      .on(table.updatedAt)
      .where(sql`${table.status} IN ('released', 'refunded', 'committed')`),
  ]
);

export type InventoryReservationRow = typeof inventoryReservations.$inferSelect;
export type NewInventoryReservationRow = typeof inventoryReservations.$inferInsert;

// Lightweight row-based lease table for per-config remote Rebecca mutations so
// holding a config lock across HTTP requests never pins a main pg.Pool socket.
export const configMutationLeases = pgTable(
  'config_mutation_leases',
  {
    lockKey: text('lock_key').primaryKey(),
    ownerId: text('owner_id').notNull(),
    acquiredAt: timestamp('acquired_at').notNull().defaultNow(),
    leaseExpiresAt: timestamp('lease_expires_at').notNull(),
  },
  (table) => [index('config_mutation_leases_expires_idx').on(table.leaseExpiresAt)]
);

export type ConfigMutationLeaseRow = typeof configMutationLeases.$inferSelect;
export type NewConfigMutationLeaseRow = typeof configMutationLeases.$inferInsert;

// Managed Telegram channels for rich post publishing, scheduling, and editing.
export const managedChannels = pgTable(
  'managed_channels',
  {
    id: text('id').primaryKey(), // ch_...
    chatId: text('chat_id').notNull().unique(),
    title: text('title').notNull(),
    username: text('username'),
    inviteLink: text('invite_link'),
    canPost: boolean('can_post').notNull().default(false),
    lastCheckedAt: timestamp('last_checked_at'),
    createdAt: timestamp('created_at').notNull().defaultNow(),
    updatedAt: timestamp('updated_at').notNull().defaultNow(),
  },
  (table) => [
    check(
      'managed_channels_chat_id_nonempty',
      sql`length(btrim(${table.chatId})) BETWEEN 1 AND 128`
    ),
    check('managed_channels_title_nonempty', sql`length(btrim(${table.title})) BETWEEN 1 AND 200`),
  ]
);

export type ManagedChannelRow = typeof managedChannels.$inferSelect;
export type NewManagedChannelRow = typeof managedChannels.$inferInsert;

// Channel posts (drafts, scheduled, published, failed, deleted) with live edit/delete support.
export const channelPosts = pgTable(
  'channel_posts',
  {
    id: text('id').primaryKey(), // cp_...
    channelId: text('channel_id')
      .notNull()
      .references(() => managedChannels.id, { onDelete: 'cascade' }),
    actorTelegramId: bigint('actor_telegram_id', { mode: 'number' }).notNull(),
    title: text('title'),
    parseMode: text('parse_mode').notNull().default('HTML'),
    text: text('text').notNull(),
    mediaType: text('media_type').notNull().default('none'),
    mediaFileId: text('media_file_id'),
    buttonsJson: text('buttons_json'),
    disableNotification: boolean('disable_notification').notNull().default(false),
    pinMessage: boolean('pin_message').notNull().default(false),
    status: text('status').notNull().default('draft'),
    scheduledAt: timestamp('scheduled_at'),
    publishedAt: timestamp('published_at'),
    telegramMessageId: integer('telegram_message_id'),
    lastError: text('last_error'),
    createdAt: timestamp('created_at').notNull().defaultNow(),
    updatedAt: timestamp('updated_at').notNull().defaultNow(),
  },
  (table) => [
    check(
      'channel_posts_actor_safe',
      sql`${table.actorTelegramId} > 0 AND ${table.actorTelegramId} <= 9007199254740991`
    ),
    check(
      'channel_posts_parse_mode_supported',
      sql`${table.parseMode} IN ('HTML', 'Markdown', 'plain')`
    ),
    check(
      'channel_posts_media_type_supported',
      sql`${table.mediaType} IN ('none', 'photo', 'video')`
    ),
    check(
      'channel_posts_status_supported',
      sql`${table.status} IN ('draft', 'scheduled', 'publishing', 'published', 'failed', 'deleted')`
    ),
    index('channel_posts_channel_created_idx').on(table.channelId, table.createdAt),
    index('channel_posts_scheduled_due_idx')
      .on(table.scheduledAt)
      .where(sql`${table.status} = 'scheduled' AND ${table.scheduledAt} IS NOT NULL`),
  ]
);

export type ChannelPostRow = typeof channelPosts.$inferSelect;
export type NewChannelPostRow = typeof channelPosts.$inferInsert;

// Aggregated daily funnel & behavioral analytics (Tehran YYYY-MM-DD buckets).
export const analyticsDailyEvents = pgTable(
  'analytics_daily_events',
  {
    eventDate: text('event_date').notNull(), // YYYY-MM-DD (Asia/Tehran)
    eventType: text('event_type').notNull(),
    dimension: text('dimension').notNull().default('all'),
    count: integer('count').notNull().default(0),
    updatedAt: timestamp('updated_at').notNull().defaultNow(),
  },
  (table) => [
    primaryKey({ columns: [table.eventDate, table.eventType, table.dimension] }),
    check('analytics_daily_events_count_nonnegative', sql`${table.count} >= 0`),
    index('analytics_daily_events_date_idx').on(table.eventDate),
  ]
);

export type AnalyticsDailyEventRow = typeof analyticsDailyEvents.$inferSelect;
export type NewAnalyticsDailyEventRow = typeof analyticsDailyEvents.$inferInsert;

// Pre-registered user grants by Telegram @username (auto-claimed on user's first /start).
export const pendingUsernameGrants = pgTable(
  'pending_username_grants',
  {
    id: text('id').primaryKey(), // pug_...
    usernameLower: text('username_lower').notNull(),
    initialBalance: bigint('initial_balance', { mode: 'number' }).notNull().default(0),
    groupId: text('group_id').references(() => userGroups.id, { onDelete: 'set null' }),
    groupDurationDays: integer('group_duration_days'),
    assignedConfigPanelId: text('assigned_config_panel_id').references(() => rebeccaPanels.id, {
      onDelete: 'restrict',
    }),
    assignedConfigUsername: text('assigned_config_username'),
    note: text('note'),
    createdBy: bigint('created_by', { mode: 'number' }).notNull(),
    claimedByTelegramId: bigint('claimed_by_telegram_id', { mode: 'number' }).references(
      () => users.telegramId,
      { onDelete: 'set null' }
    ),
    claimedAt: timestamp('claimed_at'),
    expiresAt: timestamp('expires_at'),
    createdAt: timestamp('created_at').notNull().defaultNow(),
    updatedAt: timestamp('updated_at').notNull().defaultNow(),
  },
  (table) => [
    check(
      'pending_username_grants_username_safe',
      sql`length(btrim(${table.usernameLower})) BETWEEN 3 AND 64`
    ),
    check(
      'pending_username_grants_balance_safe',
      sql`${table.initialBalance} >= 0 AND ${table.initialBalance} <= 9007199254740991`
    ),
    check(
      'pending_username_grants_group_days_safe',
      sql`${table.groupDurationDays} IS NULL OR (${table.groupDurationDays} >= 1 AND ${table.groupDurationDays} <= 3650)`
    ),
    check(
      'pending_username_grants_creator_safe',
      sql`${table.createdBy} > 0 AND ${table.createdBy} <= 9007199254740991`
    ),
    check(
      'pending_username_grants_config_pair_consistent',
      sql`(${table.assignedConfigPanelId} IS NULL AND ${table.assignedConfigUsername} IS NULL) OR (${table.assignedConfigPanelId} IS NOT NULL AND ${table.assignedConfigUsername} IS NOT NULL AND length(btrim(${table.assignedConfigUsername})) > 0)`
    ),
    uniqueIndex('pending_username_grants_unclaimed_unique')
      .on(table.usernameLower)
      .where(sql`${table.claimedAt} IS NULL`),
  ]
);

export type PendingUsernameGrantRow = typeof pendingUsernameGrants.$inferSelect;
export type NewPendingUsernameGrantRow = typeof pendingUsernameGrants.$inferInsert;

// Row-based lease table for background workers so scheduled jobs never pin
// sockets in the primary pg.Pool for the duration of their execution.
export const jobLeases = pgTable(
  'job_leases',
  {
    jobName: text('job_name').primaryKey(),
    ownerId: text('owner_id').notNull(),
    acquiredAt: timestamp('acquired_at').notNull().defaultNow(),
    leaseExpiresAt: timestamp('lease_expires_at').notNull(),
  },
  (table) => [index('job_leases_expires_idx').on(table.leaseExpiresAt)]
);

export type JobLeaseRow = typeof jobLeases.$inferSelect;
export type NewJobLeaseRow = typeof jobLeases.$inferInsert;

// Persistent Rebecca webhook deduplication table surviving process restarts and multi-replica fanout.
export const rebeccaWebhookDedupe = pgTable(
  'rebecca_webhook_dedupe',
  {
    dedupeKey: text('dedupe_key').primaryKey(),
    expiresAt: timestamp('expires_at').notNull(),
    createdAt: timestamp('created_at').notNull().defaultNow(),
  },
  (table) => [index('rebecca_webhook_dedupe_expires_idx').on(table.expiresAt)]
);

export type RebeccaWebhookDedupeRow = typeof rebeccaWebhookDedupe.$inferSelect;

export const PURCHASE_GIFT_TRIGGER_TYPES = [
  'first_purchase',
  'package',
  'category',
  'early_renewal',
] as const;
export type PurchaseGiftTriggerType = (typeof PURCHASE_GIFT_TRIGGER_TYPES)[number];

export const PURCHASE_GIFT_REWARD_TYPES = [
  'extra_gb',
  'extra_days',
  'wallet_credit',
  'promo_code',
] as const;
export type PurchaseGiftRewardType = (typeof PURCHASE_GIFT_REWARD_TYPES)[number];

// Promotional gifts attached to qualifying purchases or early renewals.
export const purchaseGifts = pgTable(
  'purchase_gifts',
  {
    id: text('id').primaryKey(), // pg_...
    title: text('title').notNull(),
    triggerType: text('trigger_type').notNull(), // 'first_purchase' | 'package' | 'category' | 'early_renewal'
    targetId: text('target_id'),
    minEarlyDays: integer('min_early_days'),
    rewardType: text('reward_type').notNull(), // 'extra_gb' | 'extra_days' | 'wallet_credit' | 'promo_code'
    rewardValue: bigint('reward_value', { mode: 'number' }).notNull(),
    promoDiscountType: text('promo_discount_type'), // 'discount_percent' | 'discount_fixed'
    promoValidDays: integer('promo_valid_days'),
    maxUsesPerUser: integer('max_uses_per_user'),
    startsAt: timestamp('starts_at'),
    expiresAt: timestamp('expires_at'),
    active: boolean('active').notNull().default(true),
    createdAt: timestamp('created_at').notNull().defaultNow(),
    updatedAt: timestamp('updated_at').notNull().defaultNow(),
  },
  (table) => [
    check('purchase_gifts_title_nonempty', sql`length(btrim(${table.title})) BETWEEN 1 AND 120`),
    check(
      'purchase_gifts_trigger_supported',
      sql`${table.triggerType} IN ('first_purchase', 'package', 'category', 'early_renewal')`
    ),
    check(
      'purchase_gifts_reward_supported',
      sql`${table.rewardType} IN ('extra_gb', 'extra_days', 'wallet_credit', 'promo_code')`
    ),
    check(
      'purchase_gifts_reward_value_safe',
      sql`${table.rewardValue} > 0 AND ${table.rewardValue} <= 9007199254740991`
    ),
    check(
      'purchase_gifts_min_early_days_safe',
      sql`${table.minEarlyDays} IS NULL OR (${table.minEarlyDays} >= 1 AND ${table.minEarlyDays} <= 365)`
    ),
    check(
      'purchase_gifts_promo_discount_type_safe',
      sql`${table.promoDiscountType} IS NULL OR ${table.promoDiscountType} IN ('discount_percent', 'discount_fixed')`
    ),
    check(
      'purchase_gifts_promo_valid_days_safe',
      sql`${table.promoValidDays} IS NULL OR (${table.promoValidDays} >= 1 AND ${table.promoValidDays} <= 365)`
    ),
    check(
      'purchase_gifts_max_uses_safe',
      sql`${table.maxUsesPerUser} IS NULL OR ${table.maxUsesPerUser} >= 1`
    ),
    index('purchase_gifts_active_trigger_idx').on(table.active, table.triggerType),
  ]
);

export type PurchaseGiftRow = typeof purchaseGifts.$inferSelect;
export type NewPurchaseGiftRow = typeof purchaseGifts.$inferInsert;

export const PURCHASE_GIFT_GRANT_STATUSES = ['granted', 'clawed_back'] as const;
export type PurchaseGiftGrantStatus = (typeof PURCHASE_GIFT_GRANT_STATUSES)[number];

// Idempotent record of awarded purchase gifts for refund clawback and per-user limits.
export const purchaseGiftGrants = pgTable(
  'purchase_gift_grants',
  {
    id: text('id').primaryKey(), // pgg_...
    giftId: text('gift_id').references(() => purchaseGifts.id, { onDelete: 'set null' }),
    purchaseIntentId: text('purchase_intent_id')
      .notNull()
      .references(() => purchaseIntents.id),
    telegramId: bigint('telegram_id', { mode: 'number' })
      .notNull()
      .references(() => users.telegramId),
    rewardType: text('reward_type').notNull(),
    rewardValue: bigint('reward_value', { mode: 'number' }).notNull(),
    generatedPromoCode: text('generated_promo_code'),
    walletTransactionId: text('wallet_transaction_id'),
    status: text('status').notNull().default('granted'),
    clawedBackAt: timestamp('clawed_back_at'),
    createdAt: timestamp('created_at').notNull().defaultNow(),
  },
  (table) => [
    check(
      'purchase_gift_grants_status_supported',
      sql`${table.status} IN ('granted', 'clawed_back')`
    ),
    check(
      'purchase_gift_grants_reward_value_safe',
      sql`${table.rewardValue} > 0 AND ${table.rewardValue} <= 9007199254740991`
    ),
    uniqueIndex('purchase_gift_grants_gift_intent_unique').on(table.giftId, table.purchaseIntentId),
    index('purchase_gift_grants_intent_idx').on(table.purchaseIntentId),
    index('purchase_gift_grants_user_gift_idx').on(table.telegramId, table.giftId),
  ]
);

export type PurchaseGiftGrantRow = typeof purchaseGiftGrants.$inferSelect;
export type NewPurchaseGiftGrantRow = typeof purchaseGiftGrants.$inferInsert;

export const REFERRAL_FRAUD_REASONS = ['burst_signups', 'idle_referrals'] as const;
export type ReferralFraudReason = (typeof REFERRAL_FRAUD_REASONS)[number];

export const REFERRAL_FRAUD_STATUSES = ['open', 'approved', 'rejected'] as const;
export type ReferralFraudStatus = (typeof REFERRAL_FRAUD_STATUSES)[number];

// Referral anti-fraud alerts and held bonus payouts pending administrator review.
export const referralFraudFlags = pgTable(
  'referral_fraud_flags',
  {
    id: text('id').primaryKey(), // rff_...
    referrerTelegramId: bigint('referrer_telegram_id', { mode: 'number' })
      .notNull()
      .references(() => users.telegramId),
    reason: text('reason').notNull(), // 'burst_signups' | 'idle_referrals'
    status: text('status').notNull().default('open'), // 'open' | 'approved' | 'rejected'
    evidenceJson: text('evidence_json'),
    heldIntentId: text('held_intent_id'),
    heldBuyerTelegramId: bigint('held_buyer_telegram_id', { mode: 'number' }),
    heldAmount: bigint('held_amount', { mode: 'number' }).notNull().default(0),
    reviewedBy: bigint('reviewed_by', { mode: 'number' }),
    reviewedAt: timestamp('reviewed_at'),
    createdAt: timestamp('created_at').notNull().defaultNow(),
    updatedAt: timestamp('updated_at').notNull().defaultNow(),
  },
  (table) => [
    check(
      'referral_fraud_flags_reason_supported',
      sql`${table.reason} IN ('burst_signups', 'idle_referrals')`
    ),
    check(
      'referral_fraud_flags_status_supported',
      sql`${table.status} IN ('open', 'approved', 'rejected')`
    ),
    check(
      'referral_fraud_flags_held_amount_safe',
      sql`${table.heldAmount} >= 0 AND ${table.heldAmount} <= 9007199254740991`
    ),
    index('referral_fraud_flags_referrer_status_idx').on(table.referrerTelegramId, table.status),
    index('referral_fraud_flags_status_created_idx').on(table.status, table.createdAt),
    uniqueIndex('referral_fraud_flags_held_intent_unique')
      .on(table.heldIntentId)
      .where(sql`${table.heldIntentId} IS NOT NULL`),
  ]
);

export type ReferralFraudFlagRow = typeof referralFraudFlags.$inferSelect;
export type NewReferralFraudFlagRow = typeof referralFraudFlags.$inferInsert;
