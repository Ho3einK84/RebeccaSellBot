import { z } from 'zod';
import { normalizeDataLimit } from '../domain/services/TrafficLimit.js';

export const REBECCA_DATA_LIMIT_RESET_STRATEGIES = [
  'no_reset',
  'day',
  'week',
  'month',
  'year',
] as const;
export type RebeccaDataLimitResetStrategy = (typeof REBECCA_DATA_LIMIT_RESET_STRATEGIES)[number];

const safeInteger = z.number().int().min(0).max(Number.MAX_SAFE_INTEGER);
const positiveSafeInteger = z.number().int().positive().max(Number.MAX_SAFE_INTEGER);
const optionalPositiveSafeInteger = z.preprocess(
  (val) => (val === null || val === undefined || val === 0 ? undefined : val),
  positiveSafeInteger.optional()
);
const nullableExpireTimestamp = z
  .preprocess((val) => (val === 0 ? null : val), safeInteger.nullable())
  .optional()
  .default(null);
const nullablePositiveSafeInteger = z
  .preprocess((val) => (val === 0 ? null : val), positiveSafeInteger.nullable())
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
const nullableTelegramIdSchema = z
  .union([z.string(), z.number().transform((n) => String(n))])
  .nullable()
  .optional()
  .default(null);
const dataLimitResetStrategySchema = z
  .string()
  .nullable()
  .optional()
  .transform((v) => v ?? 'no_reset');
const safeTagsSchema = z
  .array(
    z.union([
      z.string(),
      z
        .object({ name: z.string() })
        .passthrough()
        .transform((obj) => obj.name),
    ])
  )
  .nullable()
  .optional()
  .transform((v) => v ?? []);

export const rebeccaNextPlanSchema = z
  .object({
    id: optionalPositiveSafeInteger,
    data_limit: trafficLimitSchema,
    expire: nullableExpireTimestamp,
    on_hold_expire_duration: nullablePositiveSafeInteger,
    duration: nullablePositiveSafeInteger,
    add_remaining_traffic: z.boolean().optional(),
    add_remaining_time: z.boolean().optional(),
  })
  .passthrough();

const safeNextPlansSchema = z
  .array(rebeccaNextPlanSchema)
  .nullable()
  .optional()
  .transform((v) => v ?? []);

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
    id: optionalPositiveSafeInteger,
    username: z.string().min(1),
    credential_key: z.string().nullable().optional().default(null),
    key_subscription_url: z.string().nullable().optional().default(null),
    status: userStatusSchema,
    used_traffic: safeInteger,
    lifetime_used_traffic: safeInteger.optional().default(0),
    data_limit: trafficLimitSchema,
    data_limit_reset_strategy: dataLimitResetStrategySchema,
    expire: nullableExpireTimestamp,
    on_hold_expire_duration: nullablePositiveSafeInteger,
    on_hold_timeout: z.string().nullable().optional().default(null),
    auto_delete_in_days: nullablePositiveSafeInteger,
    created_at: z.string().optional().default(''),
    subscription_url: safeSubscriptionUrl,
    subscription_urls: subscriptionUrlsSchema,
    links: safeLinks,
    proxies: proxyMapSchema.optional().default({}),
    inbounds: inboundMapSchema.optional().default({}),
    note: z.string().nullable().optional().default(null),
    telegram_id: nullableTelegramIdSchema,
    contact_number: z.string().nullable().optional().default(null),
    sub_updated_at: z.string().nullable().optional().default(null),
    sub_last_user_agent: z.string().nullable().optional().default(null),
    online_at: z.string().nullable().optional().default(null),
    is_online: z.boolean().optional(),
    ip_limit: safeInteger.optional().default(0),
    speed_limit_kbps: safeInteger.optional().default(0),
    service_id: safeInteger.nullable().optional().default(null),
    service_name: z.string().nullable().optional().default(null),
    admin_id: safeInteger.nullable().optional().default(null),
    admin_username: z.string().nullable().optional().default(null),
    group: z.unknown().nullable().optional().default(null),
    tags: safeTagsSchema,
    next_plans: safeNextPlansSchema,
  })
  .passthrough();

export const rebeccaUserListItemSchema = z
  .object({
    id: optionalPositiveSafeInteger,
    username: z.string().min(1),
    status: userStatusSchema,
    used_traffic: safeInteger,
    lifetime_used_traffic: safeInteger.optional(),
    data_limit: trafficLimitSchema,
    data_limit_reset_strategy: dataLimitResetStrategySchema,
    expire: nullableExpireTimestamp,
    on_hold_expire_duration: nullablePositiveSafeInteger,
    subscription_url: safeSubscriptionUrl,
    subscription_urls: subscriptionUrlsSchema,
    links: safeLinks,
    online_at: z.string().nullable().optional().default(null),
    is_online: z.boolean().optional(),
    created_at: z.string().optional().default(''),
    speed_limit_kbps: safeInteger.optional(),
    service_id: safeInteger.nullable().optional().default(null),
    service_name: z.string().nullable().optional().default(null),
    admin_id: safeInteger.nullable().optional().default(null),
    admin_username: z.string().nullable().optional().default(null),
    group: z.unknown().nullable().optional().default(null),
    tags: safeTagsSchema,
  })
  .passthrough();

export const rebeccaUsersResponseSchema = z
  .object({
    users: z.array(rebeccaUserListItemSchema),
    total: safeInteger,
    status_breakdown: z.record(z.string(), safeInteger),
    usage_total: safeInteger.optional(),
    online_total: safeInteger.optional(),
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
const permissionFlagMapSchema = z.record(z.string(), z.boolean()).optional();

export const rebeccaAdminUserPermissionsSchema = z
  .object({
    create: z.boolean().optional().default(true),
    delete: z.boolean().optional().default(true),
    reset_usage: z.boolean().optional().default(true),
    periodic_usage_reset: z.boolean().optional().default(false),
    revoke: z.boolean().optional().default(true),
    create_on_hold: z.boolean().optional().default(true),
    allow_unlimited_data: z.boolean().optional().default(true),
    allow_unlimited_expire: z.boolean().optional().default(true),
    allow_next_plan: z.boolean().optional().default(false),
    advanced_actions: z.boolean().optional().default(false),
    set_flow: z.boolean().optional().default(false),
    allow_custom_key: z.boolean().optional().default(false),
    max_data_limit_per_user: nullableInt,
    min_data_limit_per_user: nullableInt,
    manage_speed_limit: z.boolean().optional().default(false),
    max_speed_limit_per_user: nullableInt,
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
    delete_user_usage_limit_enabled: z.boolean().optional().default(false),
    delete_user_usage_limit: nullableInt,
    deleted_users_usage: safeInteger.optional().default(0),
    user_speed_limit_enabled: z.boolean().optional().default(false),
    totp_enabled: z.boolean().optional().default(false),
    require_2fa: z.boolean().optional().default(false),
    subscription_domain: z.string().nullable().optional().default(null),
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
        sections: permissionFlagMapSchema,
        self_permissions: permissionFlagMapSchema,
        sudo: permissionFlagMapSchema,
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

export const rebeccaServiceSummarySchema = z
  .object({
    id: positiveSafeInteger,
    name: z.string().min(1),
    description: z.string().nullable().optional().default(null),
    usage_coefficient: z.number().finite().min(0).optional().default(1),
    used_traffic: safeInteger.optional().default(0),
    lifetime_used_traffic: safeInteger.optional().default(0),
    host_count: safeInteger.optional().default(0),
    user_count: safeInteger.optional().default(0),
    has_hosts: z.boolean().optional().default(true),
    broken: z.boolean().optional().default(false),
  })
  .passthrough();

export const rebeccaServicesResponseSchema = z.preprocess(
  (val) => (Array.isArray(val) ? { services: val, total: val.length } : val),
  z
    .object({
      services: z
        .array(rebeccaServiceSummarySchema)
        .nullable()
        .optional()
        .transform((v) => v ?? []),
      total: safeInteger.optional(),
    })
    .passthrough()
    .transform((obj) => ({
      ...obj,
      total: obj.total ?? obj.services.length,
    }))
);

export const rebeccaServiceHostSchema = z
  .object({
    id: safeInteger,
    remark: z.string().optional().default(''),
    inbound_tag: z.string().nullable().optional().default(null),
    inbound_protocol: z.string().nullable().optional().default(null),
    sort: z.number().int().optional().default(0),
    address: z.string().nullable().optional().default(null),
    port: z.number().int().nullable().optional().default(null),
  })
  .passthrough();

export const rebeccaServiceDetailSchema = rebeccaServiceSummarySchema.extend({
  admin_ids: z
    .array(safeInteger)
    .nullable()
    .optional()
    .transform((v) => v ?? []),
  host_ids: z
    .array(safeInteger)
    .nullable()
    .optional()
    .transform((v) => v ?? []),
  hosts: z
    .array(rebeccaServiceHostSchema)
    .nullable()
    .optional()
    .transform((v) => v ?? []),
});

const resourceUsageSchema = z
  .object({
    current: safeInteger.optional().default(0),
    total: safeInteger.optional().default(0),
    percent: z.number().finite().min(0).optional().default(0),
  })
  .nullable()
  .optional()
  .default(null);

/**
 * Safe subset of GET /api/system telemetry. Intentionally omits large time-series
 * history arrays so telemetry responses stay compact and deterministic.
 */
export const rebeccaSystemStatsSchema = z.object({
  version: z.string().nullable().optional().default(null),
  channel: z.string().nullable().optional().default(null),
  os: z.string().nullable().optional().default(null),
  cpu_cores: safeInteger.optional().default(0),
  cpu_threads: safeInteger.optional().default(0),
  cpu_usage: z.number().finite().min(0).optional().default(0),
  total_user: safeInteger.optional().default(0),
  online_users: safeInteger.optional().default(0),
  online_users_usage: safeInteger.optional().default(0),
  online_users_upload_speed: safeInteger.optional().default(0),
  online_users_download_speed: safeInteger.optional().default(0),
  users_active: safeInteger.optional().default(0),
  users_on_hold: safeInteger.optional().default(0),
  users_disabled: safeInteger.optional().default(0),
  users_expired: safeInteger.optional().default(0),
  users_limited: safeInteger.optional().default(0),
  incoming_bandwidth: safeInteger.optional().default(0),
  outgoing_bandwidth: safeInteger.optional().default(0),
  incoming_bandwidth_speed: safeInteger.optional().default(0),
  outgoing_bandwidth_speed: safeInteger.optional().default(0),
  total_incoming_bandwidth_speed: safeInteger.optional().default(0),
  total_outgoing_bandwidth_speed: safeInteger.optional().default(0),
  memory: resourceUsageSchema,
  swap: resourceUsageSchema,
  disk: resourceUsageSchema,
  load_avg: z
    .array(z.number().finite())
    .nullable()
    .optional()
    .transform((v) => v ?? []),
  uptime_seconds: safeInteger.optional().default(0),
  panel_uptime_seconds: safeInteger.optional().default(0),
  xray_running: z.boolean().optional().default(false),
  xray_version: z.string().nullable().optional().default(null),
  panel_cpu_percent: z.number().finite().min(0).optional().default(0),
  panel_memory_percent: z.number().finite().min(0).optional().default(0),
  last_xray_error: z.string().nullable().optional().default(null),
  last_telegram_error: z.string().nullable().optional().default(null),
});

/**
 * Safe subset of GET /api/nodes items. Explicitly strips private keys
 * (`node_certificate_key`, `node_certificate`, proxy credentials) by omitting
 * `.passthrough()`.
 */
export const rebeccaNodeSummarySchema = z.object({
  id: positiveSafeInteger,
  name: z.string().min(1),
  address: z.string().nullable().optional().default(null),
  port: safeInteger.nullable().optional().default(null),
  status: z.string().optional().default('unknown'),
  agent_status: z.string().nullable().optional().default(null),
  xray_status: z.string().nullable().optional().default(null),
  xray_version: z.string().nullable().optional().default(null),
  uplink: safeInteger.optional().default(0),
  downlink: safeInteger.optional().default(0),
  upload_speed: safeInteger.optional().default(0),
  download_speed: safeInteger.optional().default(0),
  cpu_usage_percent: z.number().finite().min(0).optional().default(0),
  memory_usage_percent: z.number().finite().min(0).optional().default(0),
  usage_coefficient: z.number().finite().min(0).optional().default(1),
  uptime_seconds: safeInteger.optional().default(0),
  message: z.string().nullable().optional().default(null),
  applied_revision: safeInteger.nullable().optional().default(null),
  desired_revision: safeInteger.nullable().optional().default(null),
});

export const rebeccaNodesResponseSchema = z.preprocess(
  (val) =>
    val && typeof val === 'object' && !Array.isArray(val) && 'nodes' in val
      ? (val as { nodes: unknown }).nodes
      : val,
  z.array(rebeccaNodeSummarySchema)
);

export const rebeccaAccountNodesResponseSchema = z
  .object({
    node_usages: z
      .array(rebeccaUserUsagePointSchema)
      .nullable()
      .optional()
      .transform((v) => v ?? []),
  })
  .passthrough();

export const rebeccaBulkUserActionResponseSchema = z
  .object({
    action: z.string().optional(),
    matched: safeInteger.optional(),
    affected: safeInteger.optional(),
    updated: safeInteger.optional(),
    failed: safeInteger.optional(),
    skipped: safeInteger.optional(),
    status: z.string().optional(),
    detail: z.string().optional(),
  })
  .passthrough();
