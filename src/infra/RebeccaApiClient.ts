/**
 * RebeccaApiClient — resilient HTTP client for the Rebecca Panel Go backend.
 *
 * Key contracts:
 *  - Auth:        POST /api/admin/token  (JSON body: {username, password})
 *                 Response: {access_token, token_type}
 *                 Token is a custom HS256 JWT; expiry is panel-configured
 *                 (default 0 = no expiry). We refresh proactively 60s before
 *                 the exp claim, or after a 401 response.
 *
 *  - API key:     If REBECCA_API_KEY is set it is sent as "Authorization: Bearer <key>"
 *                 and no token fetch is ever attempted.
 *
 *  - Cloudflare 521 / 5xx resilience:
 *                 Any 5xx or network error is retried with full exponential
 *                 backoff (1 s → 2 s → 4 s …) up to MAX_RETRIES attempts.
 *                 After exhausting retries a RebeccaOriginDownError is thrown
 *                 so callers can distinguish "panel is down" from any other
 *                 API error and react accordingly (saga rollback, admin alert).
 *
 *  - Request shapes verified against Rebecca `dev` branch:
 *      POST   /api/user              body: UserCreate
 *      GET    /api/user/:username
 *      PUT    /api/user/:username    body: UserModify
 *      DELETE /api/user/:username    200 {username, status}
 *      POST   /api/user/:username/reset
 *      POST   /api/user/:username/revoke_sub
 *      GET    /api/users?offset&limit&search&status
 *
 *  - Response shape: UserDetail (all nullable fields are *int64 / *string in Go,
 *    i.e. null | number | string in JSON — typed as optional below).
 */

import { logger } from './logger.js';
import {
  assertPublicDnsResolutionIfLive,
  readResponseTextWithLimit,
  ResponseTooLargeError,
  SsrfBlockedError,
  validateRebeccaBaseUrl,
} from './rebeccaBaseUrl.js';
import type { ZodType } from 'zod';
import {
  rebeccaAccountNodesResponseSchema,
  rebeccaAdminProfileSchema,
  rebeccaBulkUserActionResponseSchema,
  rebeccaDeleteResponseSchema,
  rebeccaMyAccountSchema,
  rebeccaNodesResponseSchema,
  rebeccaServiceDetailSchema,
  rebeccaServicesResponseSchema,
  rebeccaSystemStatsSchema,
  rebeccaTokenResponseSchema,
  rebeccaUserDetailSchema,
  rebeccaUserIpsResponseSchema,
  rebeccaUserUsageResponseSchema,
  rebeccaUsersResponseSchema,
  type RebeccaDataLimitResetStrategy,
} from './RebeccaApiSchemas.js';
import { normalizeDataLimit } from '../domain/services/TrafficLimit.js';

export type { RebeccaDataLimitResetStrategy };

// ─── Typed errors ────────────────────────────────────────────────────────────

export type RebeccaApiErrorCode =
  | 'not_found'
  | 'ambiguous_username'
  | 'username_exists'
  | 'permission_denied'
  | 'quota_exceeded'
  | 'validation_error'
  | 'unauthorized'
  | 'rate_limited'
  | 'unknown';

const MAX_SAFE_DETAIL_LENGTH = 200;

function redactSensitiveText(raw: string): string {
  return raw
    .replace(/\bhttps?:\/\/[^\s"'<>]+/giu, '[URL]')
    .replace(/\/sub\/[^\s"'<>]+/giu, '/sub/[REDACTED]')
    .replace(/\b(?:rk|rbmcp)_[A-Za-z0-9_-]{8,}\b/gu, '[TOKEN]')
    .replace(/\beyJ[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\b/gu, '[JWT]')
    .replace(/\?[A-Za-z0-9_=&%.-]+/gu, '')
    .replace(/\s+/gu, ' ')
    .trim();
}

function extractSafeApiErrorDetail(body: string): string | null {
  const trimmed = body.trim();
  if (!trimmed) return null;

  let extracted: string | null = null;
  if (trimmed.startsWith('{') || trimmed.startsWith('[')) {
    try {
      const parsed: unknown = JSON.parse(trimmed);
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
        const record = parsed as Record<string, unknown>;
        if (typeof record.detail === 'string' && record.detail.trim()) {
          extracted = record.detail;
        } else if (Array.isArray(record.detail)) {
          const messages = record.detail
            .map((entry) =>
              entry && typeof entry === 'object' && 'msg' in entry
                ? String((entry as { msg?: unknown }).msg ?? '').trim()
                : typeof entry === 'string'
                  ? entry.trim()
                  : ''
            )
            .filter(Boolean);
          if (messages.length > 0) extracted = messages.join('; ');
        } else if (typeof record.message === 'string' && record.message.trim()) {
          extracted = record.message;
        } else if (typeof record.error === 'string' && record.error.trim()) {
          extracted = record.error;
        }
      }
    } catch {
      // Non-JSON body; fall through to plain-text sanitization.
    }
  }

  if (extracted === null) {
    // Do not treat raw HTML error pages as user-facing API details.
    if (/^<!doctype\s+html\b|^<html\b/iu.test(trimmed)) return null;
    extracted = trimmed;
  }

  const sanitized = redactSensitiveText(extracted);
  if (!sanitized) return null;
  return sanitized.length > MAX_SAFE_DETAIL_LENGTH
    ? `${sanitized.slice(0, MAX_SAFE_DETAIL_LENGTH - 1)}…`
    : sanitized;
}

function parseEndpointPathAndQuery(endpoint: string): { path: string; queryString: string } {
  let raw = endpoint.trim();
  if (/^https?:\/\//iu.test(raw)) {
    try {
      const parsed = new URL(raw);
      return {
        path: parsed.pathname.replace(/\/+$/u, '') || '/',
        queryString: parsed.search.startsWith('?') ? parsed.search.slice(1) : '',
      };
    } catch {
      // Fall through to string parsing.
    }
  }
  const hashIdx = raw.indexOf('#');
  if (hashIdx !== -1) raw = raw.slice(0, hashIdx);
  const qIdx = raw.indexOf('?');
  const pathOnly = qIdx === -1 ? raw : raw.slice(0, qIdx);
  const queryString = qIdx === -1 ? '' : raw.slice(qIdx + 1);
  return {
    path: pathOnly.replace(/\/+$/u, '') || '/',
    queryString,
  };
}

function classifyRebeccaApiError(
  status: number,
  endpoint: string,
  detail: string | null
): RebeccaApiErrorCode {
  if (status === 404) return 'not_found';
  if (status === 401) return 'unauthorized';
  if (status === 429) return 'rate_limited';

  const normalizedDetail = (detail ?? '').toLowerCase();
  if (status === 409) {
    if (
      /multiple|ambiguous|by-id|by_id|use (?:the )?id endpoint|more than one|reused|reassigned|assigned to (?:a )?different|assigned to more than one|held by (?:more than one|different)|duplicate username lookup/u.test(
        normalizedDetail
      )
    ) {
      return 'ambiguous_username';
    }
    if (/already exist|already taken|in use|duplicate/u.test(normalizedDetail)) {
      return 'username_exists';
    }
    const { path: pathOnly, queryString } = parseEndpointPathAndQuery(endpoint);
    if (pathOnly === '/api/user' || pathOnly === '/api/v2/users') return 'username_exists';
    if (pathOnly.startsWith('/api/user/') || pathOnly.startsWith('/api/v2/users/')) {
      return 'ambiguous_username';
    }
    if (
      pathOnly === '/api/users/actions' ||
      /^\/api\/v2\/services\/\d+\/users\/actions$/u.test(pathOnly)
    ) {
      return 'ambiguous_username';
    }
    if (
      (pathOnly === '/api/users' || /^\/api\/v2\/services\/\d+\/users$/u.test(pathOnly)) &&
      queryString
    ) {
      const params = new URLSearchParams(queryString);
      if (params.getAll('username').some((value) => value.trim().length > 0)) {
        return 'ambiguous_username';
      }
    }
    return 'username_exists';
  }

  if (status === 403) {
    if (/quota|limit|exceed|insufficient|max\b/u.test(normalizedDetail)) {
      return 'quota_exceeded';
    }
    return 'permission_denied';
  }

  if (status === 400 || status === 422) {
    if (/quota|limit exceeded|max[_\s-]|min[_\s-]/u.test(normalizedDetail)) {
      return 'quota_exceeded';
    }
    return 'validation_error';
  }

  return 'unknown';
}

export class RebeccaApiError extends Error {
  public readonly endpoint: string;
  public readonly bodyLength: number;
  public readonly detail: string | null;
  public readonly code: RebeccaApiErrorCode;

  constructor(
    public readonly status: number,
    endpoint: string,
    body: string
  ) {
    const safeEndpoint = safeEndpointForLogs(endpoint);
    super(`Rebecca API [${status}] ${safeEndpoint}`);
    this.endpoint = safeEndpoint;
    this.bodyLength = body.length;
    this.detail = extractSafeApiErrorDetail(body);
    this.code = classifyRebeccaApiError(status, safeEndpoint, this.detail);
    this.name = 'RebeccaApiError';
  }

  isNotFound(): boolean {
    return this.status === 404;
  }

  isAmbiguousUsernameConflict(): boolean {
    return this.status === 409 && this.code === 'ambiguous_username';
  }

  isUsernameExistsConflict(): boolean {
    return this.status === 409 && this.code === 'username_exists';
  }
}

export class RebeccaContractError extends Error {
  public readonly endpoint: string;

  constructor(
    endpoint: string,
    public readonly issueCount: number,
    options?: ErrorOptions
  ) {
    const safeEndpoint = safeEndpointForLogs(endpoint);
    super(`Rebecca API contract mismatch on ${safeEndpoint}`, options);
    this.endpoint = safeEndpoint;
    this.name = 'RebeccaContractError';
  }
}

export class RebeccaOriginDownError extends Error {
  public readonly endpoint: string;

  constructor(
    endpoint: string,
    public readonly lastStatus: number | null,
    public readonly attempts: number,
    /** True when at least one retry may have left this process and its outcome is uncertain. */
    public readonly requestDispatched = false
  ) {
    const safeEndpoint = safeEndpointForLogs(endpoint);
    super(
      `Rebecca panel is unreachable (Cloudflare 5xx / origin down) after ${attempts} attempts on ${safeEndpoint}`
    );
    this.endpoint = safeEndpoint;
    this.name = 'RebeccaOriginDownError';
  }
}

// ─── API types (verified against internal/app/user/dto.go) ───────────────────

/** Valid statuses that can be set on create */
export type UserStatusCreate = 'active' | 'on_hold';

/** Valid statuses that can be set on update */
export type UserStatusModify = 'active' | 'disabled' | 'on_hold';

/** All statuses returned by the API */
export type UserStatus = 'active' | 'disabled' | 'limited' | 'expired' | 'on_hold' | 'deleted';

export interface RebeccaNextPlan {
  id?: number;
  data_limit: number | null;
  expire: number | null;
  on_hold_expire_duration?: number | null;
  duration?: number | null;
  add_remaining_traffic?: boolean;
  add_remaining_time?: boolean;
}

export interface RebeccaNextPlanInput {
  data_limit?: number | null;
  expire?: number | null;
  on_hold_expire_duration?: number | null;
  duration?: number | null;
  add_remaining_traffic?: boolean;
  add_remaining_time?: boolean;
}

/** Full user detail response (GET /api/users/by-id/:id, GET /api/user/:username, and mutation responses) */
export interface RebeccaUserDetail {
  id?: number;
  username: string;
  credential_key?: string | null;
  key_subscription_url?: string | null;
  status: UserStatus;
  used_traffic: number; // bytes
  lifetime_used_traffic: number;
  data_limit: number | null; // bytes, null = unlimited
  data_limit_reset_strategy?: string;
  expire: number | null; // Unix seconds, null = never
  /** Duration in seconds applied when the user is in `on_hold` status. */
  on_hold_expire_duration?: number | null;
  on_hold_timeout?: string | null;
  auto_delete_in_days?: number | null;
  created_at: string;
  subscription_url: string;
  /**
   * All canonical subscription URL variants generated by Rebecca (key, token,
   * username-key, and configured aliases).  The Go API serializes this as
   * `subscription_urls`; `links` below contains proxy configuration links and
   * must not be used to validate a subscription URL.
   */
  subscription_urls?: Record<string, string>;
  links: string[];
  proxies: Record<string, Record<string, unknown>>;
  inbounds: Record<string, string[]>;
  note: string | null;
  telegram_id: string | null;
  contact_number?: string | null;
  sub_updated_at: string | null;
  sub_last_user_agent?: string | null;
  online_at: string | null;
  is_online?: boolean;
  ip_limit: number;
  speed_limit_kbps?: number;
  service_id: number | null;
  service_name: string | null;
  admin_id?: number | null;
  admin_username: string | null;
  group?: unknown;
  tags?: string[];
  next_plans?: RebeccaNextPlan[];
}

/** Light item in the users list */
export interface RebeccaUserListItem {
  id?: number;
  username: string;
  status: UserStatus;
  used_traffic: number;
  lifetime_used_traffic?: number;
  data_limit: number | null;
  data_limit_reset_strategy?: string;
  expire: number | null;
  on_hold_expire_duration?: number | null;
  subscription_url: string;
  subscription_urls?: Record<string, string>;
  links: string[];
  online_at: string | null;
  is_online?: boolean;
  created_at: string;
  speed_limit_kbps?: number;
  service_id?: number | null;
  service_name?: string | null;
  admin_id?: number | null;
  admin_username?: string | null;
  group?: unknown;
  tags?: string[];
}

export interface RebeccaUsersResponse {
  users: RebeccaUserListItem[];
  total: number;
  status_breakdown: Record<string, number>;
  usage_total?: number;
  online_total?: number;
}

export interface RebeccaListUsersOptions {
  serviceId?: number;
  userIds?: number[];
  usernames?: string[];
  owner?: string;
  filter?: string[];
  sort?: string;
  links?: boolean;
}

export interface RebeccaListUsersQuery extends RebeccaListUsersOptions {
  offset?: number;
  limit?: number;
  search?: string;
  status?: UserStatus;
}

type RebeccaSubscriptionCarrier = {
  subscription_url: string;
  subscription_urls?: Record<string, string>;
  key_subscription_url?: string | null;
};

export interface RebeccaConnectionOptions {
  baseUrl: string;
  adminUsername?: string;
  adminPassword?: string;
  apiKey?: string;
  /** Strictly opt-in loopback allowance for env-bootstrapped same-host Rebecca API. */
  allowLocalLoopback?: boolean;
  /** Delay before retrying a momentary HTTP 401 on idempotent GET/health checks (default: 200ms). */
  transientAuthRetryDelayMs?: number;
}

/** Body for POST /api/user (Rebecca v0.3.0 rejects legacy inbounds/proxies fields with 400). */
export interface RebeccaCreateUserPayload {
  username: string;
  /** Required by current Rebecca dev API: every user belongs to a service. */
  service_id: number;
  status?: UserStatusCreate;
  data_limit?: number | null; // bytes, 0 = unlimited
  data_limit_reset_strategy?: RebeccaDataLimitResetStrategy;
  expire?: number | null; // Unix seconds, 0 or null = never
  on_hold_expire_duration?: number | null; // seconds, used when status === 'on_hold'
  on_hold_timeout?: string | null;
  auto_delete_in_days?: number | null;
  note?: string;
  ip_limit?: number;
  speed_limit_kbps?: number;
  credential_key?: string;
  telegram_id?: string | null;
  contact_number?: string | null;
  next_plans?: RebeccaNextPlanInput[];
}

/** Body for PUT /api/users/by-id/:id and PUT /api/user/:username */
export interface RebeccaUpdateUserPayload {
  service_id?: number;
  status?: UserStatusModify;
  data_limit?: number | null;
  data_limit_reset_strategy?: RebeccaDataLimitResetStrategy;
  expire?: number | null;
  on_hold_expire_duration?: number | null;
  on_hold_timeout?: string | null;
  auto_delete_in_days?: number | null;
  note?: string;
  ip_limit?: number;
  speed_limit_kbps?: number;
  credential_key?: string;
  telegram_id?: string | null;
  contact_number?: string | null;
  next_plans?: RebeccaNextPlanInput[];
}

/** Body for PATCH /api/users/by-id/:id (supports safe remote rename via `username`). */
export interface RebeccaPatchUserPayload extends RebeccaUpdateUserPayload {
  username?: string;
}

/** Response from DELETE /api/user/:username or DELETE /api/users/by-id/:id */
export interface RebeccaDeleteResponse {
  username: string;
  status: string;
}

/** Per-node traffic breakdown entry returned by GET /api/users/by-id/:id/usage */
export interface RebeccaUserUsagePoint {
  node_id: number | null;
  node_name: string;
  used_traffic: number;
}

/** Response from GET /api/users/by-id/:id/usage */
export interface RebeccaUserUsageResponse {
  username: string;
  usages: RebeccaUserUsagePoint[];
}

/** Optional query window for user usage endpoint */
export interface RebeccaUserUsageQueryOptions {
  start?: string;
  end?: string;
}

export interface RebeccaAdminUserPermissions {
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

export interface RebeccaAdminServiceLimit {
  service_id: number;
  service_name?: string | null;
  traffic_limit_mode?: string | null;
  traffic_basis?: string | null;
  data_limit: number | null;
  remaining_data: number | null;
  used_traffic: number;
  created_traffic: number;
  lifetime_used_traffic: number;
  users_limit: number | null;
  remaining_users: number | null;
  current_users_count: number;
}

export interface RebeccaAdminProfile {
  id?: number;
  username: string;
  role: string;
  status: string;
  data_limit: number | null;
  users_limit: number | null;
  users_count: number | null;
  users_usage: number;
  created_traffic?: number;
  lifetime_usage: number;
  expire: number | null;
  traffic_limit_mode: string | null;
  use_service_traffic_limits: boolean;
  delete_user_usage_limit_enabled?: boolean;
  delete_user_usage_limit?: number | null;
  deleted_users_usage?: number;
  user_speed_limit_enabled?: boolean;
  totp_enabled?: boolean;
  require_2fa?: boolean;
  subscription_domain?: string | null;
  services: number[];
  service_limits: RebeccaAdminServiceLimit[];
  permissions?: {
    users?: RebeccaAdminUserPermissions;
    sections?: Record<string, boolean>;
    self_permissions?: Record<string, boolean>;
    sudo?: Record<string, boolean>;
  };
}

export interface RebeccaMyAccount {
  current_users_count: number;
  data_limit: number | null;
  remaining_data: number | null;
  users_limit: number | null;
  remaining_users: number | null;
  used_traffic: number;
  expire: number | null;
  traffic_basis: string | null;
  use_service_traffic_limits: boolean;
  service_limits: RebeccaAdminServiceLimit[];
}

export interface RebeccaUserIpsResponse {
  username?: string;
  ips: string[];
}

export interface RebeccaServiceSummary {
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
}

export interface RebeccaServicesResponse {
  services: RebeccaServiceSummary[];
  total: number;
}

export interface RebeccaServiceHost {
  id: number;
  remark: string;
  inbound_tag: string | null;
  inbound_protocol: string | null;
  sort: number;
  address: string | null;
  port: number | null;
}

export interface RebeccaServiceDetail extends RebeccaServiceSummary {
  admin_ids: number[];
  host_ids: number[];
  hosts: RebeccaServiceHost[];
}

export interface RebeccaResourceUsage {
  current: number;
  total: number;
  percent: number;
}

export interface RebeccaSystemStats {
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
  memory: RebeccaResourceUsage | null;
  swap: RebeccaResourceUsage | null;
  disk: RebeccaResourceUsage | null;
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

export interface RebeccaNodeSummary {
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

export interface RebeccaAccountNodesResponse {
  node_usages: RebeccaUserUsagePoint[];
}

export interface RebeccaBulkUserActionPayload {
  action: string;
  user_ids?: number[];
  usernames?: string[];
  statuses?: UserStatus[];
  service_id?: number;
  target_service_id?: number;
  days?: number;
  seconds?: number;
  data_limit_delta?: number;
  [key: string]: unknown;
}

export interface RebeccaBulkUserActionResponse {
  action?: string;
  matched?: number;
  affected?: number;
  updated?: number;
  failed?: number;
  skipped?: number;
  status?: string;
  detail?: string;
}

// ─── Constants ───────────────────────────────────────────────────────────────

const MAX_RETRIES = 2;
const BASE_BACKOFF_MS = 300;
const MAX_BACKOFF_MS = 1_500;
const RATE_LIMIT_MIN_BACKOFF_MS = 100;
const RATE_LIMIT_DEFAULT_BACKOFF_MS = 500;
const RATE_LIMIT_MAX_BACKOFF_MS = 2_000;
const REQUEST_TIMEOUT_MS = 5_000;
const HEALTH_TIMEOUT_MS = 3_000;
const CIRCUIT_OPEN_COOLDOWN_MS = 15_000;
const CIRCUIT_FAILURE_THRESHOLD = 2;
const MAX_REBECCA_RESPONSE_BYTES = 10 * 1024 * 1024; // 10 MiB
const MAX_REBECCA_ERROR_BODY_BYTES = 64 * 1024; // 64 KiB

/** HTTP status codes that indicate Cloudflare / origin-level failure */
const RETRYABLE_5XX = new Set([500, 502, 503, 504, 520, 521, 522, 523, 524, 525, 526, 530]);

function parseRetryAfterMs(headerValue: string | null | undefined): number {
  if (!headerValue) return RATE_LIMIT_DEFAULT_BACKOFF_MS;
  const trimmed = headerValue.trim();
  if (!trimmed) return RATE_LIMIT_DEFAULT_BACKOFF_MS;
  const asSeconds = Number(trimmed);
  if (Number.isFinite(asSeconds) && asSeconds >= 0) {
    return Math.min(
      RATE_LIMIT_MAX_BACKOFF_MS,
      Math.max(RATE_LIMIT_MIN_BACKOFF_MS, Math.round(asSeconds * 1000))
    );
  }
  const asDateMs = Date.parse(trimmed);
  if (Number.isFinite(asDateMs)) {
    const delta = asDateMs - Date.now();
    return Math.min(RATE_LIMIT_MAX_BACKOFF_MS, Math.max(RATE_LIMIT_MIN_BACKOFF_MS, delta));
  }
  return RATE_LIMIT_DEFAULT_BACKOFF_MS;
}

function assertValidRemoteUserId(id: number): number {
  if (!Number.isSafeInteger(id) || id <= 0) {
    throw new Error(`INVALID_REBECCA_USER_ID:${String(id)}`);
  }
  return id;
}

function assertValidRemoteServiceId(serviceId: number): number {
  if (!Number.isSafeInteger(serviceId) || serviceId <= 0 || serviceId > 2_147_483_647) {
    throw new Error(`INVALID_REBECCA_SERVICE_ID:${String(serviceId)}`);
  }
  return serviceId;
}

// ─── JWT expiry decoder (no external dep) ────────────────────────────────────

function jwtExpiry(token: string): number | null {
  try {
    const parts = token.split('.');
    if (parts.length < 2) return null;
    const payload = JSON.parse(Buffer.from(parts[1]!, 'base64url').toString('utf8')) as {
      exp?: number;
    };
    return typeof payload.exp === 'number' && Number.isFinite(payload.exp) && payload.exp > 0
      ? payload.exp
      : null;
  } catch {
    return null;
  }
}

async function cancelResponseBody(res: Response): Promise<void> {
  try {
    await res.body?.cancel?.();
  } catch {
    // Ignore stream cancellation errors on mocked or closed responses.
  }
}

function isAbortLikeError(err: unknown): boolean {
  return (
    err instanceof Error &&
    (err.name === 'AbortError' || err.name === 'TimeoutError' || err.name === 'NetworkError')
  );
}

// ─── Client ──────────────────────────────────────────────────────────────────

export class RebeccaApiClient {
  private baseUrl: string;
  private adminUsername: string;
  private adminPassword: string;
  private apiKey: string | undefined;
  private allowLocalLoopback: boolean;

  private accessToken: string | null = null;
  /** Unix seconds — expire claim from JWT, or heuristic 24 h */
  private tokenExpiresAt: number = 0;
  /** Collapse concurrent cold-start/refresh authentication into one request. */
  private authTokenRequest: { generation: number; promise: Promise<string> } | null = null;
  /** Invalidates in-flight auth work when live panel credentials are reconfigured. */
  private authGeneration = 0;

  /** Circuit breaker state to fast-fail on unreachable origins without hanging the process */
  private circuitState: 'CLOSED' | 'OPEN' | 'HALF_OPEN' = 'CLOSED';
  private consecutiveFailures = 0;
  private circuitOpenedAt = 0;
  /** Ensures only a single probe is admitted while the circuit is HALF_OPEN. */
  private halfOpenProbeInFlight = false;
  /** Tracks consecutive 401 responses to separate momentary panel restarts from revoked keys. */
  private consecutiveAuthFailures = 0;
  private readonly transientAuthRetryDelayMs: number;
  private authFailureHook:
    | ((details: {
        endpoint: string;
        status: number;
        confirmed?: boolean;
        consecutiveFailures?: number;
      }) => void)
    | null = null;

  constructor(options: RebeccaConnectionOptions) {
    this.allowLocalLoopback = options.allowLocalLoopback === true;
    this.transientAuthRetryDelayMs = Math.max(
      0,
      Math.trunc(options.transientAuthRetryDelayMs ?? 200)
    );
    this.baseUrl = validateRebeccaBaseUrl(options.baseUrl, {
      allowLocalLoopback: this.allowLocalLoopback,
    });
    this.adminUsername = options.adminUsername ?? 'admin';
    this.adminPassword = options.adminPassword ?? '';
    this.apiKey = options.apiKey;
  }

  /** Register a hook invoked when confirmed panel authentication fails (HTTP 401). */
  setAuthFailureHook(
    hook:
      | ((details: {
          endpoint: string;
          status: number;
          confirmed?: boolean;
          consecutiveFailures?: number;
        }) => void)
      | null
  ): void {
    this.authFailureHook = hook;
  }

  /** Return current circuit breaker state (used for observability & metrics). */
  getCircuitState(): 'CLOSED' | 'OPEN' | 'HALF_OPEN' {
    if (
      this.circuitState === 'OPEN' &&
      Date.now() - this.circuitOpenedAt >= CIRCUIT_OPEN_COOLDOWN_MS
    ) {
      return 'HALF_OPEN';
    }
    return this.circuitState;
  }

  /**
   * Check if circuit breaker is currently open (fast-failing).
   */
  isCircuitOpen(): boolean {
    return (
      this.circuitState === 'OPEN' && Date.now() - this.circuitOpenedAt < CIRCUIT_OPEN_COOLDOWN_MS
    );
  }

  /**
   * Reset circuit breaker state to closed (healthy).
   */
  resetCircuitBreaker(): void {
    this.circuitState = 'CLOSED';
    this.consecutiveFailures = 0;
    this.circuitOpenedAt = 0;
    this.halfOpenProbeInFlight = false;
  }

  /**
   * Check circuit state and acquire the single HALF_OPEN probe slot if transitioning
   * from OPEN. Returns `true` when this caller owns the active HALF_OPEN probe.
   */
  private acquireCircuitPermit(endpoint: string): boolean {
    if (this.circuitState === 'OPEN') {
      if (Date.now() - this.circuitOpenedAt < CIRCUIT_OPEN_COOLDOWN_MS) {
        throw new RebeccaOriginDownError(endpoint, null, 0, false);
      }
      this.circuitState = 'HALF_OPEN';
      this.halfOpenProbeInFlight = true;
      return true;
    }
    if (this.circuitState === 'HALF_OPEN') {
      if (this.halfOpenProbeInFlight) {
        throw new RebeccaOriginDownError(endpoint, null, 0, false);
      }
      this.halfOpenProbeInFlight = true;
      return true;
    }
    return false;
  }

  private recordSuccess(): void {
    this.consecutiveAuthFailures = 0;
    if (
      this.circuitState !== 'CLOSED' ||
      this.consecutiveFailures > 0 ||
      this.halfOpenProbeInFlight
    ) {
      this.resetCircuitBreaker();
    }
  }

  private recordConfirmedAuthFailure(endpoint: string, status: number, confirmed: boolean): void {
    this.consecutiveAuthFailures += 1;
    const isConfirmed = confirmed || this.consecutiveAuthFailures >= 2;
    if (isConfirmed) {
      this.authFailureHook?.({
        endpoint,
        status,
        confirmed: true,
        consecutiveFailures: this.consecutiveAuthFailures,
      });
    } else {
      logger.warn(
        {
          endpoint: safeEndpointForLogs(endpoint),
          status,
          consecutiveAuthFailures: this.consecutiveAuthFailures,
        },
        'Observed isolated HTTP 401 from Rebecca panel (possible transient restart); holding revoked-key alert pending confirmation'
      );
    }
  }

  private recordFailure(): void {
    this.consecutiveFailures += 1;
    this.halfOpenProbeInFlight = false;
    if (
      this.consecutiveFailures >= CIRCUIT_FAILURE_THRESHOLD ||
      this.circuitState === 'HALF_OPEN'
    ) {
      this.circuitState = 'OPEN';
      this.circuitOpenedAt = Date.now();
    }
  }

  /**
   * Apply live connection settings from the bot settings store. TLS remains
   * enforced by Node's native fetch implementation; insecure HTTP is rejected.
   */
  configure(options: Partial<RebeccaConnectionOptions>): void {
    if (options.allowLocalLoopback !== undefined) {
      this.allowLocalLoopback = options.allowLocalLoopback === true;
    }
    if (options.baseUrl !== undefined) {
      this.baseUrl = validateRebeccaBaseUrl(options.baseUrl, {
        allowLocalLoopback: this.allowLocalLoopback,
      });
    }
    if (options.adminUsername !== undefined) this.adminUsername = options.adminUsername;
    if (options.adminPassword !== undefined) this.adminPassword = options.adminPassword;
    if (options.apiKey !== undefined) this.apiKey = options.apiKey || undefined;
    this.invalidateToken();
    this.resetCircuitBreaker();
  }

  // ── Auth ───────────────────────────────────────────────────────────────────

  private async getAuthToken(bypassCircuitCheck = false): Promise<string> {
    if (this.apiKey) return this.apiKey;

    if (!bypassCircuitCheck && this.isCircuitOpen()) {
      throw new RebeccaOriginDownError('/api/admin/token', null, 0, false);
    }

    const nowSec = Math.floor(Date.now() / 1000);
    // Reuse if not expiring within 60 s
    if (this.accessToken && this.tokenExpiresAt > nowSec + 60) {
      return this.accessToken;
    }

    const generation = this.authGeneration;
    if (this.authTokenRequest?.generation === generation) return this.authTokenRequest.promise;
    const request = this.fetchAuthToken(nowSec, generation);
    this.authTokenRequest = { generation, promise: request };
    try {
      return await request;
    } finally {
      if (this.authTokenRequest?.promise === request) this.authTokenRequest = null;
    }
  }

  private async fetchAuthToken(nowSec: number, generation: number): Promise<string> {
    const url = `${this.baseUrl}/api/admin/token`;
    const targetHost = new URL(this.baseUrl).hostname;
    // Rebecca accepts JSON body (confirmed in admin_auth.go readAdminLoginRequest)
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), REQUEST_TIMEOUT_MS);
    let accessToken: string;
    try {
      let res: Response;
      try {
        await assertPublicDnsResolutionIfLive(targetHost, {
          allowLocalLoopback: this.allowLocalLoopback,
        });
        res = await fetch(url, {
          method: 'POST',
          redirect: 'error',
          headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
          body: JSON.stringify({ username: this.adminUsername, password: this.adminPassword }),
          signal: controller.signal,
        });
      } catch (networkErr: unknown) {
        if (networkErr instanceof SsrfBlockedError) {
          throw networkErr;
        }
        this.recordFailure();
        logger.error(
          { err: networkErr, endpoint: '/api/admin/token' },
          'Rebecca API: token fetch network failure'
        );
        throw new RebeccaOriginDownError('/api/admin/token', null, 1, false);
      }

      if (!res.ok) {
        const errBody = await readResponseTextWithLimit(res, MAX_REBECCA_ERROR_BODY_BYTES).catch(
          () => ''
        );
        logger.error(
          { status: res.status, errorBodyLength: errBody.length },
          'Rebecca API: token fetch failed'
        );
        if (RETRYABLE_5XX.has(res.status)) {
          this.recordFailure();
          throw new RebeccaOriginDownError('/api/admin/token', res.status, 1, false);
        }
        if (res.status === 401 || res.status === 403) {
          this.recordConfirmedAuthFailure('/api/admin/token', res.status, true);
        }
        throw new RebeccaApiError(res.status, '/api/admin/token', errBody);
      }

      const data = await this.parseResponseJson<{ access_token: string; token_type?: string }>(
        res,
        '/api/admin/token',
        rebeccaTokenResponseSchema
      );
      accessToken = data.access_token;
    } catch (err) {
      if (isAbortLikeError(err)) {
        this.recordFailure();
        throw new RebeccaOriginDownError('/api/admin/token', null, 1, false);
      }
      throw err;
    } finally {
      clearTimeout(timer);
    }

    this.recordSuccess();
    // Live panel settings can change while the token request is in flight. Do
    // not cache or use a token produced from stale credentials against the new
    // connection; transparently join/start auth for the current generation.
    if (this.authGeneration !== generation) return this.getAuthToken(true);

    this.accessToken = accessToken;
    // Parse expiry from JWT; fall back to 24 h (including exp === 0 non-expiring default)
    const exp = jwtExpiry(accessToken);
    this.tokenExpiresAt = exp ?? nowSec + 86_400;
    return accessToken;
  }

  private invalidateToken(failedToken?: string): void {
    // Compare tokens before invalidating so concurrent 401 handlers neither wipe
    // a freshly refreshed token nor cancel an in-flight refresh (when `accessToken`
    // is already null) and trigger a parallel /api/admin/token login storm.
    if (failedToken !== undefined && this.accessToken !== failedToken) {
      return;
    }
    this.accessToken = null;
    this.tokenExpiresAt = 0;
    this.authGeneration += 1;
    this.authTokenRequest = null;
  }

  // ── Core request with retry + 521 resilience ───────────────────────────────

  private async request(
    endpoint: string,
    options: RequestInit = {},
    attempt = 0,
    requestDispatched = false,
    authRefreshed = false
  ): Promise<unknown> {
    const holdsHalfOpenProbe =
      attempt === 0 && !authRefreshed ? this.acquireCircuitPermit(endpoint) : false;

    try {
      // Auth failing — propagate immediately, no retry
      const token = await this.getAuthToken(true);

      const url = `${this.baseUrl}${endpoint}`;
      const headers: Record<string, string> = {
        'Content-Type': 'application/json',
        Accept: 'application/json',
        Authorization: `Bearer ${token}`,
        ...(options.headers as Record<string, string>),
      };

      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), REQUEST_TIMEOUT_MS);
      type Outcome =
        | { kind: 'ok'; data: unknown }
        | { kind: 'auth_retry' }
        | { kind: 'transient_apikey_401_retry' }
        | { kind: 'rate_limited'; retryAfterMs: number }
        | { kind: 'retryable'; status: number | null; err: unknown; dispatched: boolean };
      let outcome: Outcome;

      try {
        let res: Response | null = null;
        try {
          await assertPublicDnsResolutionIfLive(new URL(this.baseUrl).hostname, {
            allowLocalLoopback: this.allowLocalLoopback,
          });
          res = await fetch(url, {
            ...options,
            headers,
            redirect: 'error',
            signal: controller.signal,
          });
        } catch (networkErr: unknown) {
          if (networkErr instanceof SsrfBlockedError) {
            throw networkErr;
          }
          outcome = {
            kind: 'retryable',
            status: null,
            err: networkErr,
            dispatched: requestDispatched || networkFailureMayHaveDispatched(networkErr),
          };
        }

        if (res) {
          const method = (options.method ?? 'GET').toUpperCase();
          if (res.status === 401 && !this.apiKey) {
            if (!authRefreshed) {
              await cancelResponseBody(res);
              outcome = { kind: 'auth_retry' };
            } else {
              const body = await readResponseTextWithLimit(res, MAX_REBECCA_ERROR_BODY_BYTES).catch(
                () => ''
              );
              this.recordConfirmedAuthFailure(endpoint, 401, true);
              throw new RebeccaApiError(res.status, endpoint, body);
            }
          } else if (res.status === 401) {
            // Static API key hit 401: for idempotent GET requests, pause briefly and retry once
            // to absorb momentary panel-restart 401s before declaring a revoked key.
            if (method === 'GET' && !authRefreshed) {
              await cancelResponseBody(res);
              outcome = { kind: 'transient_apikey_401_retry' };
            } else {
              const body = await readResponseTextWithLimit(res, MAX_REBECCA_ERROR_BODY_BYTES).catch(
                () => ''
              );
              this.recordConfirmedAuthFailure(endpoint, 401, authRefreshed);
              throw new RebeccaApiError(res.status, endpoint, body);
            }
          } else if (res.status === 429) {
            // 429 proves the panel is reachable; never trip the origin-down circuit breaker.
            if (this.circuitState === 'HALF_OPEN' || holdsHalfOpenProbe) {
              this.recordSuccess();
            }
            if (method === 'GET' && attempt < MAX_RETRIES) {
              const retryAfterMs = parseRetryAfterMs(res.headers?.get?.('retry-after'));
              await cancelResponseBody(res);
              outcome = { kind: 'rate_limited', retryAfterMs };
            } else {
              const errBody = await readResponseTextWithLimit(
                res,
                MAX_REBECCA_ERROR_BODY_BYTES
              ).catch(() => '');
              logger.warn(
                {
                  status: 429,
                  endpoint: safeEndpointForLogs(endpoint),
                  attempt,
                  errorBodyLength: errBody.length,
                },
                'Rebecca API rate limited (HTTP 429)'
              );
              throw new RebeccaApiError(429, endpoint, errBody);
            }
          } else if (RETRYABLE_5XX.has(res.status)) {
            await cancelResponseBody(res);
            outcome = {
              kind: 'retryable',
              status: res.status,
              err: null,
              dispatched: true,
            };
          } else if (!res.ok) {
            const errBody = await readResponseTextWithLimit(
              res,
              MAX_REBECCA_ERROR_BODY_BYTES
            ).catch(() => '');
            if (
              (this.circuitState === 'HALF_OPEN' || holdsHalfOpenProbe) &&
              (res.status === 404 || res.status === 409)
            ) {
              this.recordSuccess();
            }
            const isRoutineGetUser404 =
              res.status === 404 &&
              method === 'GET' &&
              (endpoint.startsWith('/api/user/') || endpoint.startsWith('/api/users/by-id/'));
            if (isRoutineGetUser404) {
              logger.debug(
                {
                  status: res.status,
                  endpoint: safeEndpointForLogs(endpoint),
                  errorBodyLength: errBody.length,
                },
                'Rebecca API user not found'
              );
            } else {
              logger.error(
                {
                  status: res.status,
                  endpoint: safeEndpointForLogs(endpoint),
                  errorBodyLength: errBody.length,
                },
                'Rebecca API error'
              );
            }
            throw new RebeccaApiError(res.status, endpoint, errBody);
          } else if (res.status === 204) {
            this.recordSuccess();
            outcome = { kind: 'ok', data: undefined };
          } else {
            try {
              const data = await this.readJson(res, endpoint);
              this.recordSuccess();
              outcome = { kind: 'ok', data };
            } catch (readErr: unknown) {
              if (isAbortLikeError(readErr)) {
                outcome = { kind: 'retryable', status: null, err: readErr, dispatched: true };
              } else {
                throw readErr;
              }
            }
          }
        }
      } finally {
        clearTimeout(timer);
      }

      if (outcome!.kind === 'auth_retry') {
        this.invalidateToken(token);
        return await this.request(endpoint, options, attempt, requestDispatched, true);
      }

      if (outcome!.kind === 'transient_apikey_401_retry') {
        logger.warn(
          { endpoint: safeEndpointForLogs(endpoint) },
          'Rebecca API returned HTTP 401 with static API key on GET; retrying once to filter transient restart'
        );
        if (this.transientAuthRetryDelayMs > 0) {
          await new Promise((r) => setTimeout(r, this.transientAuthRetryDelayMs));
        }
        return await this.request(endpoint, options, attempt, requestDispatched, true);
      }

      if (outcome!.kind === 'rate_limited') {
        logger.warn(
          {
            endpoint: safeEndpointForLogs(endpoint),
            attempt,
            retryAfterMs: outcome!.retryAfterMs,
          },
          `Rebecca API rate limited (HTTP 429), retrying GET attempt ${attempt + 1}/${MAX_RETRIES + 1}`
        );
        await new Promise((r) => setTimeout(r, outcome!.retryAfterMs));
        return await this.request(endpoint, options, attempt + 1, requestDispatched, authRefreshed);
      }

      if (outcome!.kind === 'retryable') {
        return await this.handleRetryableFailure(
          endpoint,
          options,
          attempt,
          outcome!.status,
          outcome!.err,
          outcome!.dispatched,
          authRefreshed
        );
      }

      return outcome!.data;
    } finally {
      if (holdsHalfOpenProbe) {
        this.halfOpenProbeInFlight = false;
      }
    }
  }

  private async handleRetryableFailure(
    endpoint: string,
    options: RequestInit,
    attempt: number,
    statusCode: number | null,
    networkErr: unknown,
    requestDispatched: boolean,
    authRefreshed: boolean
  ): Promise<unknown> {
    const label = statusCode != null ? `HTTP ${statusCode}` : 'network error';
    logger.warn(
      {
        endpoint: safeEndpointForLogs(endpoint),
        attempt,
        statusCode,
        networkErrorName: networkErr instanceof Error ? networkErr.name : typeof networkErr,
      },
      `Rebecca API retryable failure (${label}), attempt ${attempt + 1}/${MAX_RETRIES + 1}`
    );

    const method = (options.method ?? 'GET').toUpperCase();
    // POST requests (create, traffic reset, subscription revoke, etc.) are non-idempotent:
    // never blindly retry once the request may have been dispatched to the origin.
    const isDispatchedPost = method === 'POST' && requestDispatched;

    if (attempt >= MAX_RETRIES || (!requestDispatched && attempt >= 1) || isDispatchedPost) {
      this.recordFailure();
      throw new RebeccaOriginDownError(endpoint, statusCode, attempt + 1, requestDispatched);
    }

    const backoff = Math.min(BASE_BACKOFF_MS * 2 ** attempt, MAX_BACKOFF_MS);
    const jitter = Math.random() * 100;
    await new Promise((r) => setTimeout(r, backoff + jitter));

    return this.request(endpoint, options, attempt + 1, requestDispatched, authRefreshed);
  }

  private async readJson(res: Response, endpoint: string): Promise<unknown> {
    try {
      const hasStreamReader =
        res.body !== null &&
        res.body !== undefined &&
        typeof (res.body as { getReader?: unknown }).getReader === 'function';
      if (hasStreamReader) {
        const raw = await readResponseTextWithLimit(res, MAX_REBECCA_RESPONSE_BYTES);
        return JSON.parse(raw) as unknown;
      }
      const declared = Number(res.headers?.get?.('content-length'));
      if (Number.isFinite(declared) && declared > MAX_REBECCA_RESPONSE_BYTES) {
        await cancelResponseBody(res);
        throw new ResponseTooLargeError(MAX_REBECCA_RESPONSE_BYTES);
      }
      if (typeof res.json === 'function') {
        return await res.json();
      }
      const raw = await readResponseTextWithLimit(res, MAX_REBECCA_RESPONSE_BYTES);
      return JSON.parse(raw) as unknown;
    } catch (err) {
      if (isAbortLikeError(err)) throw err;
      throw new RebeccaContractError(endpoint, 1, { cause: err });
    }
  }

  private parseContract<T>(endpoint: string, schema: ZodType<T>, payload: unknown): T {
    const parsed = schema.safeParse(payload);
    if (parsed.success) return parsed.data;

    logger.error(
      {
        endpoint: safeEndpointForLogs(endpoint),
        issueCount: parsed.error.issues.length,
        issues: parsed.error.issues.slice(0, 5).map((issue) => ({
          path: issue.path.join('.'),
          code: issue.code,
        })),
      },
      'Rebecca API response contract mismatch'
    );
    throw new RebeccaContractError(endpoint, parsed.error.issues.length, {
      cause: parsed.error,
    });
  }

  private async parseResponseJson<T>(
    res: Response,
    endpoint: string,
    schema: ZodType<T>
  ): Promise<T> {
    return this.parseContract(endpoint, schema, await this.readJson(res, endpoint));
  }

  // ── Public API methods ─────────────────────────────────────────────────────

  /** GET /api/user/:username → UserDetail */
  async getUser(username: string): Promise<RebeccaUserDetail> {
    const endpoint = `/api/user/${encodeURIComponent(username)}`;
    return this.withAbsoluteSubscriptionUrls(
      this.parseContract<RebeccaUserDetail>(
        endpoint,
        rebeccaUserDetailSchema,
        await this.request(endpoint)
      )
    );
  }

  /** GET /api/users/by-id/:id → UserDetail (409-safe canonical lookup) */
  async getUserById(id: number): Promise<RebeccaUserDetail> {
    const validId = assertValidRemoteUserId(id);
    const endpoint = `/api/users/by-id/${validId}`;
    return this.withAbsoluteSubscriptionUrls(
      this.parseContract<RebeccaUserDetail>(
        endpoint,
        rebeccaUserDetailSchema,
        await this.request(endpoint)
      )
    );
  }

  /** GET /api/user/:username/usage?start&end → UserUsageResponse */
  async getUserUsage(
    username: string,
    options?: RebeccaUserUsageQueryOptions
  ): Promise<RebeccaUserUsageResponse> {
    const suffix = buildUsageQuerySuffix(options);
    const endpoint = `/api/user/${encodeURIComponent(username)}/usage${suffix}`;
    return this.parseContract<RebeccaUserUsageResponse>(
      endpoint,
      rebeccaUserUsageResponseSchema,
      await this.request(endpoint)
    );
  }

  /** GET /api/users/by-id/:id/usage?start&end → UserUsageResponse */
  async getUserUsageById(
    id: number,
    options?: RebeccaUserUsageQueryOptions
  ): Promise<RebeccaUserUsageResponse> {
    const validId = assertValidRemoteUserId(id);
    const suffix = buildUsageQuerySuffix(options);
    const endpoint = `/api/users/by-id/${validId}/usage${suffix}`;
    return this.parseContract<RebeccaUserUsageResponse>(
      endpoint,
      rebeccaUserUsageResponseSchema,
      await this.request(endpoint)
    );
  }

  /**
   * GET /api/users?offset&limit&search&status&service_id&user_id&owner&filter&sort&links
   * Returns {users, total, status_breakdown, usage_total?, online_total?}
   */
  async getUsers(options: RebeccaListUsersQuery): Promise<RebeccaUsersResponse>;
  async getUsers(
    offset?: number,
    limit?: number,
    search?: string,
    status?: UserStatus,
    includeLinks?: boolean,
    extra?: RebeccaListUsersOptions
  ): Promise<RebeccaUsersResponse>;
  async getUsers(
    offsetOrOptions: number | RebeccaListUsersQuery = 0,
    limit = 100,
    search?: string,
    status?: UserStatus,
    includeLinks = false,
    extra?: RebeccaListUsersOptions
  ): Promise<RebeccaUsersResponse> {
    const query: RebeccaListUsersQuery =
      typeof offsetOrOptions === 'object' && offsetOrOptions !== null
        ? offsetOrOptions
        : {
            offset: offsetOrOptions,
            limit,
            search,
            status,
            links: includeLinks ? true : (extra?.links ?? false),
            serviceId: extra?.serviceId,
            userIds: extra?.userIds,
            usernames: extra?.usernames,
            owner: extra?.owner,
            filter: extra?.filter,
            sort: extra?.sort,
          };

    const q = buildUsersListSearchParams(query);
    const endpoint = `/api/users?${q.toString()}`;
    const result = this.parseContract<RebeccaUsersResponse>(
      endpoint,
      rebeccaUsersResponseSchema,
      await this.request(endpoint)
    );
    return {
      ...result,
      users: result.users.map((user) => this.withAbsoluteSubscriptionUrls(user)),
    };
  }

  /** Batch fetch specific users by numeric Rebecca user IDs (`GET /api/users?user_id=...`). */
  async getUsersByIds(ids: number[], includeLinks = false): Promise<RebeccaUsersResponse> {
    const uniqueIds = Array.from(new Set(ids.filter((id) => Number.isSafeInteger(id) && id > 0)));
    if (uniqueIds.length === 0) {
      return { users: [], total: 0, status_breakdown: {} };
    }
    const BATCH_SIZE = 100;
    if (uniqueIds.length <= BATCH_SIZE) {
      return this.getUsers({
        offset: 0,
        limit: uniqueIds.length,
        userIds: uniqueIds,
        links: includeLinks,
      });
    }
    const mergedUsers: RebeccaUserListItem[] = [];
    const seenIds = new Set<number>();
    const statusBreakdown: Record<string, number> = {};
    for (let i = 0; i < uniqueIds.length; i += BATCH_SIZE) {
      const chunk = uniqueIds.slice(i, i + BATCH_SIZE);
      const page = await this.getUsers({
        offset: 0,
        limit: chunk.length,
        userIds: chunk,
        links: includeLinks,
      });
      for (const user of page.users) {
        if (typeof user.id === 'number' && seenIds.has(user.id)) continue;
        if (typeof user.id === 'number') seenIds.add(user.id);
        mergedUsers.push(user);
        statusBreakdown[user.status] = (statusBreakdown[user.status] ?? 0) + 1;
      }
    }
    return {
      users: mergedUsers,
      total: mergedUsers.length,
      status_breakdown: statusBreakdown,
    };
  }

  /** POST /api/user → UserDetail (201 Created) */
  async createUser(payload: RebeccaCreateUserPayload): Promise<RebeccaUserDetail> {
    const body = sanitizeCreateUserPayload(payload);
    return this.withAbsoluteSubscriptionUrls(
      this.parseContract<RebeccaUserDetail>(
        '/api/user',
        rebeccaUserDetailSchema,
        await this.request('/api/user', {
          method: 'POST',
          body: JSON.stringify(body),
        })
      )
    );
  }

  /** PUT /api/user/:username → UserDetail */
  async updateUser(
    username: string,
    payload: RebeccaUpdateUserPayload
  ): Promise<RebeccaUserDetail> {
    const body = sanitizeUpdateUserPayload(payload);
    const endpoint = `/api/user/${encodeURIComponent(username)}`;
    return this.withAbsoluteSubscriptionUrls(
      this.parseContract<RebeccaUserDetail>(
        endpoint,
        rebeccaUserDetailSchema,
        await this.request(endpoint, {
          method: 'PUT',
          body: JSON.stringify(body),
        })
      )
    );
  }

  /** PUT /api/users/by-id/:id → UserDetail */
  async updateUserById(id: number, payload: RebeccaUpdateUserPayload): Promise<RebeccaUserDetail> {
    const validId = assertValidRemoteUserId(id);
    const body = sanitizeUpdateUserPayload(payload);
    const endpoint = `/api/users/by-id/${validId}`;
    return this.withAbsoluteSubscriptionUrls(
      this.parseContract<RebeccaUserDetail>(
        endpoint,
        rebeccaUserDetailSchema,
        await this.request(endpoint, {
          method: 'PUT',
          body: JSON.stringify(body),
        })
      )
    );
  }

  /** PATCH /api/users/by-id/:id → UserDetail (supports safe remote rename via `username`) */
  async patchUserById(id: number, payload: RebeccaPatchUserPayload): Promise<RebeccaUserDetail> {
    const validId = assertValidRemoteUserId(id);
    const body = sanitizeUpdateUserPayload(payload);
    const endpoint = `/api/users/by-id/${validId}`;
    return this.withAbsoluteSubscriptionUrls(
      this.parseContract<RebeccaUserDetail>(
        endpoint,
        rebeccaUserDetailSchema,
        await this.request(endpoint, {
          method: 'PATCH',
          body: JSON.stringify(body),
        })
      )
    );
  }

  /**
   * DELETE /api/user/:username → {username, status}
   * Note: Rebecca returns 200 with a body, not 204.
   */
  async deleteUser(username: string): Promise<RebeccaDeleteResponse> {
    const endpoint = `/api/user/${encodeURIComponent(username)}`;
    return this.parseContract<RebeccaDeleteResponse>(
      endpoint,
      rebeccaDeleteResponseSchema,
      await this.request(endpoint, { method: 'DELETE' })
    );
  }

  /** DELETE /api/users/by-id/:id → {username, status} */
  async deleteUserById(id: number): Promise<RebeccaDeleteResponse> {
    const validId = assertValidRemoteUserId(id);
    const endpoint = `/api/users/by-id/${validId}`;
    return this.parseContract<RebeccaDeleteResponse>(
      endpoint,
      rebeccaDeleteResponseSchema,
      await this.request(endpoint, { method: 'DELETE' })
    );
  }

  /**
   * POST /api/user/:username/reset
   * Resets traffic counter; returns updated UserDetail.
   */
  async resetUserTraffic(username: string): Promise<RebeccaUserDetail> {
    const endpoint = `/api/user/${encodeURIComponent(username)}/reset`;
    return this.withAbsoluteSubscriptionUrls(
      this.parseContract<RebeccaUserDetail>(
        endpoint,
        rebeccaUserDetailSchema,
        await this.request(endpoint, { method: 'POST' })
      )
    );
  }

  /** POST /api/users/by-id/:id/reset → UserDetail */
  async resetUserTrafficById(id: number): Promise<RebeccaUserDetail> {
    const validId = assertValidRemoteUserId(id);
    const endpoint = `/api/users/by-id/${validId}/reset`;
    return this.withAbsoluteSubscriptionUrls(
      this.parseContract<RebeccaUserDetail>(
        endpoint,
        rebeccaUserDetailSchema,
        await this.request(endpoint, { method: 'POST' })
      )
    );
  }

  /**
   * POST /api/user/:username/revoke_sub
   * Rotates the subscription key; returns updated UserDetail.
   */
  async revokeSubscription(username: string): Promise<RebeccaUserDetail> {
    const endpoint = `/api/user/${encodeURIComponent(username)}/revoke_sub`;
    return this.withAbsoluteSubscriptionUrls(
      this.parseContract<RebeccaUserDetail>(
        endpoint,
        rebeccaUserDetailSchema,
        await this.request(endpoint, { method: 'POST' })
      )
    );
  }

  /** POST /api/users/by-id/:id/revoke_sub → UserDetail */
  async revokeSubscriptionById(id: number): Promise<RebeccaUserDetail> {
    const validId = assertValidRemoteUserId(id);
    const endpoint = `/api/users/by-id/${validId}/revoke_sub`;
    return this.withAbsoluteSubscriptionUrls(
      this.parseContract<RebeccaUserDetail>(
        endpoint,
        rebeccaUserDetailSchema,
        await this.request(endpoint, { method: 'POST' })
      )
    );
  }

  /** POST /api/user/:username/active-next → UserDetail */
  async activateNextPlan(username: string): Promise<RebeccaUserDetail> {
    const endpoint = `/api/user/${encodeURIComponent(username)}/active-next`;
    return this.withAbsoluteSubscriptionUrls(
      this.parseContract<RebeccaUserDetail>(
        endpoint,
        rebeccaUserDetailSchema,
        await this.request(endpoint, { method: 'POST' })
      )
    );
  }

  /** POST /api/users/by-id/:id/active-next → UserDetail */
  async activateNextPlanById(id: number): Promise<RebeccaUserDetail> {
    const validId = assertValidRemoteUserId(id);
    const endpoint = `/api/users/by-id/${validId}/active-next`;
    return this.withAbsoluteSubscriptionUrls(
      this.parseContract<RebeccaUserDetail>(
        endpoint,
        rebeccaUserDetailSchema,
        await this.request(endpoint, { method: 'POST' })
      )
    );
  }

  /**
   * Enable/Disable helpers — both use PUT with status field only.
   * enableUser  → status: 'active'
   * disableUser → status: 'disabled'
   */
  async enableUser(username: string): Promise<RebeccaUserDetail> {
    return this.updateUser(username, { status: 'active' });
  }

  async disableUser(username: string): Promise<RebeccaUserDetail> {
    return this.updateUser(username, { status: 'disabled' });
  }

  /** GET /api/admin — current admin profile, role, permissions & service limits. */
  async getCurrentAdmin(): Promise<RebeccaAdminProfile> {
    const endpoint = '/api/admin';
    return this.parseContract<RebeccaAdminProfile>(
      endpoint,
      rebeccaAdminProfileSchema,
      await this.request(endpoint)
    );
  }

  /** GET /api/myaccount — remaining traffic/users quotas & per-service limits. */
  async getMyAccount(): Promise<RebeccaMyAccount> {
    const endpoint = '/api/myaccount';
    return this.parseContract<RebeccaMyAccount>(
      endpoint,
      rebeccaMyAccountSchema,
      await this.request(endpoint)
    );
  }

  /** GET /api/user/:username/ips — legacy alias for live online IPs. */
  async getUserOnlineIps(username: string): Promise<RebeccaUserIpsResponse> {
    const endpoint = `/api/user/${encodeURIComponent(username)}/ips`;
    return this.parseContract<RebeccaUserIpsResponse>(
      endpoint,
      rebeccaUserIpsResponseSchema,
      await this.request(endpoint)
    );
  }

  /** GET /api/users/by-id/:id/ips — official Rebecca v0.3.0 online IPs endpoint. */
  async getUserOnlineIpsById(id: number): Promise<RebeccaUserIpsResponse> {
    const validId = assertValidRemoteUserId(id);
    const endpoint = `/api/users/by-id/${validId}/ips`;
    return this.parseContract<RebeccaUserIpsResponse>(
      endpoint,
      rebeccaUserIpsResponseSchema,
      await this.request(endpoint)
    );
  }

  /** GET /api/v2/services — list services visible to the authenticated admin. */
  async listServices(offset = 0, limit = 100): Promise<RebeccaServicesResponse> {
    const q = new URLSearchParams({
      offset: String(Math.max(0, Math.trunc(offset))),
      limit: String(Math.max(1, Math.min(Math.trunc(limit), 500))),
    });
    const endpoint = `/api/v2/services?${q.toString()}`;
    return this.parseContract<RebeccaServicesResponse>(
      endpoint,
      rebeccaServicesResponseSchema,
      await this.request(endpoint)
    );
  }

  /** GET /api/v2/services/:serviceId — full service metadata, hosts, and admins. */
  async getServiceDetail(serviceId: number): Promise<RebeccaServiceDetail> {
    const validId = assertValidRemoteServiceId(serviceId);
    const endpoint = `/api/v2/services/${validId}`;
    return this.parseContract<RebeccaServiceDetail>(
      endpoint,
      rebeccaServiceDetailSchema,
      await this.request(endpoint)
    );
  }

  /** GET /api/v2/services/:serviceId/users — list users belonging to one service. */
  async listServiceUsers(
    serviceId: number,
    options: RebeccaListUsersQuery = {}
  ): Promise<RebeccaUsersResponse> {
    const validId = assertValidRemoteServiceId(serviceId);
    const q = buildUsersListSearchParams({ ...options, serviceId: undefined });
    const endpoint = `/api/v2/services/${validId}/users?${q.toString()}`;
    const result = this.parseContract<RebeccaUsersResponse>(
      endpoint,
      rebeccaUsersResponseSchema,
      await this.request(endpoint)
    );
    return {
      ...result,
      users: result.users.map((user) => this.withAbsoluteSubscriptionUrls(user)),
    };
  }

  /** GET /api/system — live panel & host system telemetry (CPU/RAM/Disk/Xray/online counts). */
  async getSystemStats(): Promise<RebeccaSystemStats> {
    const endpoint = '/api/system';
    return this.parseContract<RebeccaSystemStats>(
      endpoint,
      rebeccaSystemStatsSchema,
      await this.request(endpoint)
    );
  }

  /** GET /api/nodes — live node fleet summary (private certs & proxy passwords stripped). */
  async listNodes(): Promise<RebeccaNodeSummary[]> {
    const endpoint = '/api/nodes';
    return this.parseContract<RebeccaNodeSummary[]>(
      endpoint,
      rebeccaNodesResponseSchema,
      await this.request(endpoint)
    );
  }

  /** GET /api/myaccount/nodes — reseller-visible node usage summary. */
  async getMyAccountNodes(): Promise<RebeccaAccountNodesResponse> {
    const endpoint = '/api/myaccount/nodes';
    return this.parseContract<RebeccaAccountNodesResponse>(
      endpoint,
      rebeccaAccountNodesResponseSchema,
      await this.request(endpoint)
    );
  }

  /**
   * POST /api/users/actions or POST /api/v2/services/:serviceId/users/actions
   * Typed primitive for bulk user actions.
   */
  async runBulkUserAction(
    payload: RebeccaBulkUserActionPayload,
    serviceId?: number
  ): Promise<RebeccaBulkUserActionResponse> {
    const endpoint =
      serviceId !== undefined
        ? `/api/v2/services/${assertValidRemoteServiceId(serviceId)}/users/actions`
        : '/api/users/actions';
    return this.parseContract<RebeccaBulkUserActionResponse>(
      endpoint,
      rebeccaBulkUserActionResponseSchema,
      await this.request(endpoint, {
        method: 'POST',
        body: JSON.stringify(payload),
      })
    );
  }

  /**
   * Authenticated health probe — verifies origin reachability, valid credentials,
   * and active admin status via lightweight `GET /api/admin` (avoids scanning the
   * entire users table on MySQL). Falls back to `GET /api/users?offset=0&limit=1`
   * only on HTTP 404 from very old Rebecca builds.
   *
   * Does NOT throw; returns `false` on any 401/inactive/4xx/5xx/network failure
   * and triggers the 401 auth alert hook immediately when credentials are rejected.
   */
  async checkHealth(): Promise<boolean> {
    const primaryEndpoint = '/api/admin';
    const fallbackEndpoint = '/api/users?offset=0&limit=1';
    const targetHost = new URL(this.baseUrl).hostname;
    const probe = async (endpoint: string, token: string): Promise<Response> => {
      await assertPublicDnsResolutionIfLive(targetHost, {
        allowLocalLoopback: this.allowLocalLoopback,
      });
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), HEALTH_TIMEOUT_MS);
      return fetch(`${this.baseUrl}${endpoint}`, {
        method: 'GET',
        redirect: 'error',
        headers: {
          Accept: 'application/json',
          Authorization: `Bearer ${token}`,
        },
        signal: controller.signal,
      }).finally(() => clearTimeout(timer));
    };

    try {
      let endpoint = primaryEndpoint;
      let token = await this.getAuthToken(true);
      let res = await probe(endpoint, token);
      if (res.status === 401 && !this.apiKey) {
        await cancelResponseBody(res);
        this.invalidateToken(token);
        token = await this.getAuthToken(true);
        res = await probe(endpoint, token);
      } else if (res.status === 401 && this.apiKey) {
        // Retry once after a short pause to distinguish momentary panel restarts from a revoked key.
        await cancelResponseBody(res);
        if (this.transientAuthRetryDelayMs > 0) {
          await new Promise((r) => setTimeout(r, this.transientAuthRetryDelayMs));
        }
        res = await probe(endpoint, token);
      }
      if (res.status === 404) {
        await cancelResponseBody(res);
        endpoint = fallbackEndpoint;
        res = await probe(endpoint, token);
      }

      if (res.status === 401) {
        await cancelResponseBody(res);
        this.recordConfirmedAuthFailure(endpoint, 401, true);
        return false;
      }
      if (res.ok) {
        this.consecutiveAuthFailures = 0;
        if (endpoint === primaryEndpoint) {
          // Verify admin account isn't disabled/expired when `/api/admin` returns JSON.
          const raw = await readResponseTextWithLimit(res, MAX_REBECCA_ERROR_BODY_BYTES).catch(
            () => ''
          );
          if (raw.trim().startsWith('{')) {
            try {
              const parsed = JSON.parse(raw) as { status?: unknown };
              if (
                typeof parsed.status === 'string' &&
                parsed.status.trim() !== '' &&
                parsed.status.trim().toLowerCase() !== 'active'
              ) {
                return false;
              }
            } catch {
              // Ignore non-JSON body on minimal mocks.
            }
          }
        } else {
          await cancelResponseBody(res);
        }
        this.resetCircuitBreaker();
        return true;
      }
      await cancelResponseBody(res);
      if (res.status >= 500) {
        this.recordFailure();
      }
      return false;
    } catch (err) {
      if (!(err instanceof RebeccaApiError && err.status < 500)) {
        this.recordFailure();
      }
      return false;
    }
  }

  /**
   * Rebecca may return a relative subscription path such as `/sub/<token>`.
   * Telegram recipients need a complete, clickable HTTPS URL, so expand only
   * those relative values against the currently configured panel origin.
   */
  private withAbsoluteSubscriptionUrls<T extends RebeccaSubscriptionCarrier>(user: T): T {
    const subscriptionUrls = user.subscription_urls
      ? Object.fromEntries(
          Object.entries(user.subscription_urls).map(([name, url]) => [
            name,
            this.toAbsoluteSubscriptionUrl(url),
          ])
        )
      : undefined;

    const keySubscriptionUrl =
      typeof user.key_subscription_url === 'string' && user.key_subscription_url.trim().length > 0
        ? this.toAbsoluteSubscriptionUrl(user.key_subscription_url)
        : user.key_subscription_url;

    return {
      ...user,
      subscription_url: this.toAbsoluteSubscriptionUrl(user.subscription_url),
      ...(subscriptionUrls ? { subscription_urls: subscriptionUrls } : {}),
      ...(keySubscriptionUrl !== undefined ? { key_subscription_url: keySubscriptionUrl } : {}),
    };
  }

  private toAbsoluteSubscriptionUrl(value: string): string {
    const trimmed = value.trim();
    if (!trimmed) return trimmed;
    try {
      const resolved = new URL(trimmed, `${this.baseUrl}/`);
      if (resolved.protocol !== 'https:' && resolved.protocol !== 'http:') {
        return '';
      }
      return resolved.toString();
    } catch {
      return '';
    }
  }
}

const PRE_DISPATCH_NETWORK_CODES = new Set([
  'ENOTFOUND',
  'EAI_AGAIN',
  'ECONNREFUSED',
  'ENETUNREACH',
  'EHOSTUNREACH',
  'UND_ERR_CONNECT_TIMEOUT',
]);

/**
 * Node fetch cannot expose an exact "first request byte written" event. Be
 * deliberately conservative: only errors that prove connection setup never
 * completed are treated as pre-dispatch. Timeouts, resets, and unknown network
 * failures may have happened after Rebecca committed the mutation.
 */
function networkFailureMayHaveDispatched(err: unknown): boolean {
  let current: unknown = err;
  for (let depth = 0; depth < 4 && current && typeof current === 'object'; depth += 1) {
    const record = current as { code?: unknown; cause?: unknown; name?: unknown };
    if (typeof record.code === 'string' && PRE_DISPATCH_NETWORK_CODES.has(record.code)) {
      return false;
    }
    if (record.name === 'AbortError') return true;
    current = record.cause;
  }
  return true;
}

/** Subscription credentials can appear in the targeted users-list search. */
function safeEndpointForLogs(endpoint: string): string {
  const [path, query] = endpoint.split('?', 2);
  if (!query) return endpoint;
  const params = new URLSearchParams(query);
  if (!params.has('search')) return endpoint;
  params.set('search', '[REDACTED]');
  return `${path}?${params.toString()}`;
}

function buildUsageQuerySuffix(options?: RebeccaUserUsageQueryOptions): string {
  const query = new URLSearchParams();
  if (options?.start?.trim()) query.set('start', options.start.trim());
  if (options?.end?.trim()) query.set('end', options.end.trim());
  return query.size > 0 ? `?${query.toString()}` : '';
}

function buildUsersListSearchParams(query: RebeccaListUsersQuery): URLSearchParams {
  const q = new URLSearchParams({
    offset: String(Math.max(0, Math.trunc(query.offset ?? 0))),
    limit: String(Math.max(1, Math.min(Math.trunc(query.limit ?? 100), 1_000))),
  });
  if (query.search) q.set('search', query.search);
  if (query.status) q.set('status', query.status);
  if (query.serviceId !== undefined) {
    q.set('service_id', String(assertValidRemoteServiceId(query.serviceId)));
  }
  if (query.owner?.trim()) q.set('owner', query.owner.trim());
  if (query.sort?.trim()) q.set('sort', query.sort.trim());
  if (Array.isArray(query.filter)) {
    for (const item of query.filter) {
      const trimmed = item.trim();
      if (trimmed) q.append('filter', trimmed);
    }
  }
  if (Array.isArray(query.userIds)) {
    for (const id of query.userIds) {
      if (Number.isSafeInteger(id) && id > 0) q.append('user_id', String(id));
    }
  }
  if (Array.isArray(query.usernames)) {
    for (const name of query.usernames) {
      const trimmed = name.trim();
      if (trimmed) q.append('username', trimmed);
    }
  }
  if (query.links === true) q.set('links', 'true');
  else if (query.links === false) q.set('links', 'false');
  return q;
}

function sanitizeCreateUserPayload(payload: RebeccaCreateUserPayload): Record<string, unknown> {
  // Strip legacy Marzban-era `inbounds`/`proxies` fields rejected with 400 by Rebecca v0.3.0.
  const {
    inbounds: _droppedInbounds,
    proxies: _droppedProxies,
    ...clean
  } = payload as RebeccaCreateUserPayload & { inbounds?: unknown; proxies?: unknown };
  void _droppedInbounds;
  void _droppedProxies;

  const status = clean.status ?? 'active';
  return {
    ...clean,
    status,
    data_limit: normalizeDataLimit(clean.data_limit) ?? null,
    expire: status === 'on_hold' ? null : clean.expire === 0 ? null : (clean.expire ?? null),
    ...(clean.on_hold_expire_duration !== undefined
      ? {
          on_hold_expire_duration:
            clean.on_hold_expire_duration === 0 ? null : clean.on_hold_expire_duration,
        }
      : {}),
  };
}

function sanitizeUpdateUserPayload(
  payload: RebeccaUpdateUserPayload | RebeccaPatchUserPayload
): Record<string, unknown> {
  const {
    inbounds: _droppedInbounds,
    proxies: _droppedProxies,
    ...clean
  } = payload as RebeccaPatchUserPayload & { inbounds?: unknown; proxies?: unknown };
  void _droppedInbounds;
  void _droppedProxies;

  return {
    ...clean,
    ...(clean.data_limit !== undefined
      ? { data_limit: normalizeDataLimit(clean.data_limit) ?? null }
      : {}),
    ...(clean.expire !== undefined ? { expire: clean.expire === 0 ? null : clean.expire } : {}),
    ...(clean.on_hold_expire_duration !== undefined
      ? {
          on_hold_expire_duration:
            clean.on_hold_expire_duration === 0 ? null : clean.on_hold_expire_duration,
        }
      : {}),
  };
}
