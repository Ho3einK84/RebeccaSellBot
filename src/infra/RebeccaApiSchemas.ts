import { z } from 'zod';
import { normalizeDataLimit } from '../domain/services/TrafficLimit.js';

const safeInteger = z.number().int().min(0).max(Number.MAX_SAFE_INTEGER);
const nullableExpireTimestamp = z
  .preprocess((val) => (val === 0 ? null : val), safeInteger.nullable())
  .optional()
  .default(null);
const nullablePositiveSafeInteger = z
  .preprocess(
    (val) => (val === 0 ? null : val),
    z.number().int().positive().max(Number.MAX_SAFE_INTEGER).nullable()
  )
  .optional()
  .default(null);

export const trafficLimitSchema = z
  .preprocess((val) => {
    const normalized = normalizeDataLimit(val);
    return normalized === undefined ? val : normalized;
  }, safeInteger.nullable())
  .default(null);

const userStatusSchema = z.enum(['active', 'disabled', 'limited', 'expired', 'on_hold', 'deleted']);
const safeSubscriptionUrl = z
  .string()
  .nullable()
  .optional()
  .transform((v) => v ?? '');
const safeLinks = z
  .array(z.string())
  .nullable()
  .optional()
  .transform((v) => v ?? []);
const subscriptionUrlsSchema = z
  .record(z.string(), z.string())
  .nullable()
  .optional()
  .transform((v) => v ?? undefined);
const proxyMapSchema = z.record(z.string(), z.record(z.string(), z.unknown()));
const inboundMapSchema = z.record(z.string(), z.array(z.string()));

/** Authentication contract returned by POST /api/admin/token. */
export const rebeccaTokenResponseSchema = z
  .object({
    access_token: z.string().min(1),
    token_type: z.string().min(1).optional(),
  })
  .passthrough();

/**
 * Runtime contract for Rebecca's detailed user representation.
 *
 * Fields used for financial verification are intentionally strict. Less
 * critical metadata keeps compatibility with older Rebecca releases by using
 * sensible defaults when the panel omits the field.
 */
export const rebeccaUserDetailSchema = z
  .object({
    username: z.string().min(1),
    status: userStatusSchema,
    used_traffic: safeInteger,
    lifetime_used_traffic: safeInteger.optional().default(0),
    data_limit: trafficLimitSchema,
    expire: nullableExpireTimestamp,
    on_hold_expire_duration: nullablePositiveSafeInteger,
    created_at: z.string().optional().default(''),
    subscription_url: safeSubscriptionUrl,
    subscription_urls: subscriptionUrlsSchema,
    links: safeLinks,
    proxies: proxyMapSchema.optional().default({}),
    inbounds: inboundMapSchema.optional().default({}),
    note: z.string().nullable().optional().default(null),
    telegram_id: z.string().nullable().optional().default(null),
    sub_updated_at: z.string().nullable().optional().default(null),
    online_at: z.string().nullable().optional().default(null),
    ip_limit: safeInteger.optional().default(0),
    service_id: safeInteger.nullable().optional().default(null),
    service_name: z.string().nullable().optional().default(null),
    admin_username: z.string().nullable().optional().default(null),
  })
  .passthrough();

export const rebeccaUserListItemSchema = z
  .object({
    username: z.string().min(1),
    status: userStatusSchema,
    used_traffic: safeInteger,
    data_limit: trafficLimitSchema,
    expire: nullableExpireTimestamp,
    on_hold_expire_duration: nullablePositiveSafeInteger,
    subscription_url: safeSubscriptionUrl,
    subscription_urls: subscriptionUrlsSchema,
    links: safeLinks,
    online_at: z.string().nullable().optional().default(null),
    created_at: z.string().optional().default(''),
    service_id: safeInteger.nullable().optional().default(null),
    service_name: z.string().nullable().optional().default(null),
  })
  .passthrough();

export const rebeccaUsersResponseSchema = z
  .object({
    users: z.array(rebeccaUserListItemSchema),
    total: safeInteger,
    status_breakdown: z.record(z.string(), safeInteger),
  })
  .passthrough();

export const rebeccaDeleteResponseSchema = z
  .object({
    username: z.string().min(1),
    status: z.string().min(1),
  })
  .passthrough();

export const rebeccaUserUsagePointSchema = z
  .object({
    node_id: safeInteger.nullable().optional().default(null),
    node_name: z.string(),
    used_traffic: safeInteger,
  })
  .passthrough();

export const rebeccaUserUsageResponseSchema = z
  .object({
    username: z.string().min(1),
    usages: z.array(rebeccaUserUsagePointSchema),
  })
  .passthrough();

const nullableInt = z.number().int().nullable().optional().default(null);
const nullableBool = z.boolean().nullable().optional().default(null);

export const rebeccaAdminUserPermissionsSchema = z
  .object({
    create: z.boolean().optional().default(true),
    delete: z.boolean().optional().default(true),
    reset_usage: z.boolean().optional().default(true),
    revoke: z.boolean().optional().default(true),
    create_on_hold: z.boolean().optional().default(true),
    allow_unlimited_data: z.boolean().optional().default(true),
    allow_unlimited_expire: z.boolean().optional().default(true),
    max_data_limit_per_user: nullableInt,
    min_data_limit_per_user: nullableInt,
    manage_ip_limit: z.boolean().optional().default(false),
    max_ip_limit_per_user: nullableInt,
  })
  .passthrough();

export const rebeccaAdminServiceLimitSchema = z
  .object({
    service_id: safeInteger,
    service_name: z.string().nullable().optional(),
    traffic_limit_mode: z.string().nullable().optional(),
    traffic_basis: z.string().nullable().optional(),
    data_limit: trafficLimitSchema,
    remaining_data: nullableInt,
    used_traffic: safeInteger.optional().default(0),
    created_traffic: safeInteger.optional().default(0),
    lifetime_used_traffic: safeInteger.optional().default(0),
    users_limit: nullableInt,
    remaining_users: nullableInt,
    current_users_count: safeInteger.optional().default(0),
  })
  .passthrough();

export const rebeccaAdminProfileSchema = z
  .object({
    id: safeInteger.optional(),
    username: z.string().min(1),
    role: z.string().optional().default('standard'),
    status: z.string().optional().default('active'),
    data_limit: trafficLimitSchema,
    users_limit: nullableInt,
    users_count: nullableInt,
    users_usage: safeInteger.optional().default(0),
    created_traffic: safeInteger.optional().default(0),
    lifetime_usage: safeInteger.optional().default(0),
    expire: nullableInt,
    traffic_limit_mode: z.string().nullable().optional().default(null),
    use_service_traffic_limits: z.boolean().optional().default(false),
    services: z
      .array(safeInteger)
      .nullable()
      .optional()
      .transform((v) => v ?? []),
    service_limits: z
      .array(rebeccaAdminServiceLimitSchema)
      .nullable()
      .optional()
      .transform((v) => v ?? []),
    permissions: z
      .object({
        users: rebeccaAdminUserPermissionsSchema.optional(),
      })
      .passthrough()
      .optional(),
    show_user_traffic: nullableBool,
  })
  .passthrough();

export const rebeccaMyAccountSchema = z
  .object({
    current_users_count: safeInteger.optional().default(0),
    data_limit: trafficLimitSchema,
    remaining_data: nullableInt,
    users_limit: nullableInt,
    remaining_users: nullableInt,
    used_traffic: safeInteger.optional().default(0),
    expire: nullableInt,
    traffic_basis: z.string().nullable().optional().default(null),
    use_service_traffic_limits: z.boolean().optional().default(false),
    service_limits: z
      .array(rebeccaAdminServiceLimitSchema)
      .nullable()
      .optional()
      .transform((v) => v ?? []),
  })
  .passthrough();

export const rebeccaUserIpsResponseSchema = z
  .object({
    username: z.string().min(1).optional(),
    ips: z
      .array(
        z.union([
          z.string(),
          z
            .object({
              ip: z.string(),
            })
            .passthrough()
            .transform((obj) => obj.ip),
        ])
      )
      .nullable()
      .optional()
      .transform((v) => v ?? []),
  })
  .passthrough();
