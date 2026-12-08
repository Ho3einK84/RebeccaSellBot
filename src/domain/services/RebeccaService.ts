/**
 * RebeccaService — domain-layer facade over RebeccaApiClient.
 *
 * Rules:
 *  - This is the ONLY module in the codebase that calls RebeccaApiClient.
 *  - It adds structured logging, domain-level error classification, and
 *    an admin-alert hook so callers can distinguish "panel is down" from
 *    any other failure without importing infra types.
 *  - It re-exports the error types so upper layers can catch them without
 *    a direct import from infra/.
 *
 * Error taxonomy surfaced to callers:
 *   RebeccaOriginDownError  — panel unreachable; inspect requestDispatched before rollback
 *   RebeccaApiError         — panel returned a 4xx/5xx; may need inspection
 *   RebeccaContractError    — panel returned 2xx with an invalid response shape
 *   Error                   — unexpected / programming error
 */

import type {
  RebeccaAdminProfile,
  RebeccaAdminServiceLimit,
  RebeccaAdminUserPermissions,
  RebeccaApiClient,
  RebeccaMyAccount,
  RebeccaUserDetail,
  RebeccaUserIpsResponse,
  RebeccaUsersResponse,
  RebeccaUserUsagePoint,
  RebeccaUserUsageQueryOptions,
  RebeccaUserUsageResponse,
  RebeccaCreateUserPayload,
  RebeccaUpdateUserPayload,
  RebeccaDeleteResponse,
  RebeccaConnectionOptions,
  UserStatus,
} from '../../infra/RebeccaApiClient.js';
import {
  RebeccaApiError,
  RebeccaContractError,
  RebeccaOriginDownError,
} from '../../infra/RebeccaApiClient.js';
import { logger } from '../../infra/logger.js';

// Re-export so callers don't need to reach into infra/
export { RebeccaApiError, RebeccaContractError, RebeccaOriginDownError };
export type {
  RebeccaAdminProfile,
  RebeccaAdminServiceLimit,
  RebeccaAdminUserPermissions,
  RebeccaMyAccount,
  RebeccaUserDetail,
  RebeccaUserIpsResponse,
  RebeccaUsersResponse,
  RebeccaUserUsagePoint,
  RebeccaUserUsageQueryOptions,
  RebeccaUserUsageResponse,
  RebeccaCreateUserPayload,
  RebeccaUpdateUserPayload,
  RebeccaDeleteResponse,
  UserStatus,
};

export interface RebeccaAdminLimitsSnapshot {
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
  allowedServices: number[];
  userPermissions: RebeccaAdminUserPermissions | null;
  serviceLimits: Array<{
    serviceId: number;
    serviceName: string | null;
    dataLimit: number | null;
    usedTraffic: number;
    remainingData: number | null;
    usersLimit: number | null;
    currentUsersCount: number;
    remainingUsers: number | null;
    trafficBasis: string | null;
  }>;
}

const ADMIN_LIMITS_CACHE_TTL_MS = 60_000;

// Optional callback the bot can register to fire an admin Telegram alert
// when the panel goes down. The domain emits structured, locale-neutral data;
// Telegram renders it through TranslationService without creating a circular
// dependency on the delivery layer.
export type RebeccaOutageAlert =
  | {
      kind: 'rebecca_origin_down';
      panelId?: string;
      panelName?: string;
      endpoint: string;
      attempts: number;
    }
  | {
      kind: 'rebecca_auth_failed';
      panelId?: string;
      panelName?: string;
      endpoint: string;
      status: number;
    };

type AdminAlertFn = (alert: RebeccaOutageAlert) => Promise<void>;
let _adminAlert: AdminAlertFn | null = null;
const OUTAGE_ALERT_COOLDOWN_MS = 10 * 60 * 1000;
const lastOutageAlertAt = new Map<string, number>();

export function registerAdminAlertHook(fn: AdminAlertFn): void {
  _adminAlert = fn;
}

async function fireAdminAlert(alert: RebeccaOutageAlert): Promise<void> {
  if (!_adminAlert) return;
  const now = Date.now();
  const key = `${alert.panelId ?? 'legacy'}:${alert.kind}`;
  if (now - (lastOutageAlertAt.get(key) ?? 0) < OUTAGE_ALERT_COOLDOWN_MS) return;
  lastOutageAlertAt.set(key, now);
  try {
    await _adminAlert(alert);
  } catch (err) {
    logger.error({ err }, 'Failed to fire admin alert');
  }
}

function markPanelHealthy(panelId = 'legacy'): void {
  // A later outage or auth failure after any confirmed successful request is a new
  // incident and should alert immediately instead of waiting for the old cooldown.
  lastOutageAlertAt.delete(`${panelId}:rebecca_origin_down`);
  lastOutageAlertAt.delete(`${panelId}:rebecca_auth_failed`);
}

function safeRebeccaError(err: unknown): Record<string, unknown> {
  if (err instanceof RebeccaOriginDownError) {
    return {
      name: err.name,
      endpoint: redactEndpoint(err.endpoint),
      lastStatus: err.lastStatus,
      attempts: err.attempts,
      requestDispatched: err.requestDispatched,
    };
  }
  if (err instanceof RebeccaApiError) {
    return { name: err.name, endpoint: redactEndpoint(err.endpoint), status: err.status };
  }
  if (err instanceof RebeccaContractError) {
    return { name: err.name, endpoint: redactEndpoint(err.endpoint), issueCount: err.issueCount };
  }
  return { name: err instanceof Error ? err.name : typeof err };
}

function redactEndpoint(endpoint: string): string {
  const question = endpoint.indexOf('?');
  return question === -1 ? endpoint : `${endpoint.slice(0, question)}?…`;
}

export class RebeccaService {
  private adminLimitsCache: { snapshot: RebeccaAdminLimitsSnapshot; expiresAt: number } | null =
    null;

  constructor(
    private readonly client: RebeccaApiClient,
    private readonly panel: { panelId?: string; panelName?: string } = {}
  ) {
    if (typeof this.client.setAuthFailureHook === 'function') {
      this.client.setAuthFailureHook(({ endpoint, status }) => {
        void fireAdminAlert({
          kind: 'rebecca_auth_failed',
          ...(this.panel.panelId ? { panelId: this.panel.panelId } : {}),
          ...(this.panel.panelName ? { panelName: this.panel.panelName } : {}),
          endpoint,
          status,
        });
      });
    }
  }

  private outageAlert(endpoint: string, attempts: number): RebeccaOutageAlert {
    return {
      kind: 'rebecca_origin_down',
      ...(this.panel.panelId ? { panelId: this.panel.panelId } : {}),
      ...(this.panel.panelName ? { panelName: this.panel.panelName } : {}),
      endpoint,
      attempts,
    };
  }

  private markHealthy(): void {
    markPanelHealthy(this.panel.panelId);
    this.client.resetCircuitBreaker();
  }

  resetCircuitBreaker(): void {
    this.client.resetCircuitBreaker();
    markPanelHealthy(this.panel.panelId);
  }

  isCircuitOpen(): boolean {
    return this.client.isCircuitOpen();
  }

  getCircuitState(): 'CLOSED' | 'OPEN' | 'HALF_OPEN' {
    return typeof this.client.getCircuitState === 'function'
      ? this.client.getCircuitState()
      : this.client.isCircuitOpen()
        ? 'OPEN'
        : 'CLOSED';
  }

  // ── Read operations ────────────────────────────────────────────────────────

  async getUser(username: string): Promise<RebeccaUserDetail> {
    try {
      const result = await this.client.getUser(username);
      this.markHealthy();
      return result;
    } catch (err) {
      if (err instanceof RebeccaOriginDownError) {
        void fireAdminAlert(this.outageAlert(`GET /api/user/${username}`, err.attempts));
      }
      throw err;
    }
  }

  async getUserUsage(
    username: string,
    options?: RebeccaUserUsageQueryOptions
  ): Promise<RebeccaUserUsageResponse> {
    try {
      const result = await this.client.getUserUsage(username, options);
      this.markHealthy();
      return result;
    } catch (err) {
      if (err instanceof RebeccaOriginDownError) {
        void fireAdminAlert(this.outageAlert(`GET /api/user/${username}/usage`, err.attempts));
      }
      throw err;
    }
  }

  async getUserOnlineIps(username: string): Promise<RebeccaUserIpsResponse> {
    try {
      const result = await this.client.getUserOnlineIps(username);
      this.markHealthy();
      return result;
    } catch (err) {
      if (err instanceof RebeccaOriginDownError) {
        void fireAdminAlert(this.outageAlert(`GET /api/user/${username}/ips`, err.attempts));
      }
      throw err;
    }
  }

  async getCurrentAdmin(): Promise<RebeccaAdminProfile> {
    try {
      const result = await this.client.getCurrentAdmin();
      this.markHealthy();
      return result;
    } catch (err) {
      if (err instanceof RebeccaOriginDownError) {
        void fireAdminAlert(this.outageAlert('GET /api/admin', err.attempts));
      }
      throw err;
    }
  }

  async getMyAccount(): Promise<RebeccaMyAccount> {
    try {
      const result = await this.client.getMyAccount();
      this.markHealthy();
      return result;
    } catch (err) {
      if (err instanceof RebeccaOriginDownError) {
        void fireAdminAlert(this.outageAlert('GET /api/myaccount', err.attempts));
      }
      throw err;
    }
  }

  /**
   * Combined, 60-second cached snapshot of the connected Rebecca admin's role,
   * user-creation permissions, global traffic/user limits, and per-service quotas.
   */
  async getAdminLimitsSnapshot(
    options: { forceRefresh?: boolean } = {}
  ): Promise<RebeccaAdminLimitsSnapshot> {
    const now = Date.now();
    if (!options.forceRefresh && this.adminLimitsCache && now < this.adminLimitsCache.expiresAt) {
      return this.adminLimitsCache.snapshot;
    }

    const [adminProfile, myAccount] = await Promise.all([
      this.getCurrentAdmin(),
      this.getMyAccount().catch(() => null),
    ]);

    const myAccountServiceMap = new Map<number, RebeccaAdminServiceLimit>();
    for (const sl of myAccount?.service_limits ?? []) {
      myAccountServiceMap.set(sl.service_id, sl);
    }

    const combinedServiceIds = new Set<number>([
      ...adminProfile.service_limits.map((s) => s.service_id),
      ...(myAccount?.service_limits ?? []).map((s) => s.service_id),
    ]);

    const serviceLimits = Array.from(combinedServiceIds)
      .sort((a, b) => a - b)
      .map((serviceId) => {
        const fromAdmin = adminProfile.service_limits.find((s) => s.service_id === serviceId);
        const fromAccount = myAccountServiceMap.get(serviceId);
        const trafficBasis =
          fromAccount?.traffic_basis ??
          fromAdmin?.traffic_limit_mode ??
          fromAdmin?.traffic_basis ??
          null;
        const dataLimit = fromAccount?.data_limit ?? fromAdmin?.data_limit ?? null;
        const usedTraffic =
          fromAccount?.used_traffic ??
          (trafficBasis === 'created_traffic'
            ? (fromAdmin?.created_traffic ?? fromAdmin?.used_traffic ?? 0)
            : (fromAdmin?.used_traffic ?? 0));
        const remainingData =
          fromAccount?.remaining_data ??
          (dataLimit !== null ? Math.max(0, dataLimit - usedTraffic) : null);
        const usersLimit = fromAccount?.users_limit ?? fromAdmin?.users_limit ?? null;
        const currentUsersCount =
          fromAccount?.current_users_count ?? fromAdmin?.current_users_count ?? 0;
        const remainingUsers =
          fromAccount?.remaining_users ??
          (usersLimit !== null ? Math.max(0, usersLimit - currentUsersCount) : null);
        return {
          serviceId,
          serviceName: fromAccount?.service_name ?? fromAdmin?.service_name ?? null,
          dataLimit,
          usedTraffic,
          remainingData,
          usersLimit,
          currentUsersCount,
          remainingUsers,
          trafficBasis,
        };
      });

    const trafficBasis = myAccount?.traffic_basis ?? adminProfile.traffic_limit_mode ?? null;
    const dataLimit = myAccount?.data_limit ?? adminProfile.data_limit ?? null;
    const usedTraffic =
      myAccount?.used_traffic ??
      (trafficBasis === 'created_traffic'
        ? (adminProfile.created_traffic ?? adminProfile.users_usage ?? 0)
        : (adminProfile.users_usage ?? 0));
    const remainingData =
      myAccount?.remaining_data ??
      (dataLimit !== null ? Math.max(0, dataLimit - usedTraffic) : null);
    const usersLimit = myAccount?.users_limit ?? adminProfile.users_limit ?? null;
    const currentUsersCount = myAccount?.current_users_count ?? adminProfile.users_count ?? 0;
    const remainingUsers =
      myAccount?.remaining_users ??
      (usersLimit !== null ? Math.max(0, usersLimit - currentUsersCount) : null);

    const snapshot: RebeccaAdminLimitsSnapshot = {
      fetchedAt: new Date(now).toISOString(),
      username: adminProfile.username,
      role: adminProfile.role,
      status: adminProfile.status,
      expire: myAccount?.expire ?? adminProfile.expire ?? null,
      trafficBasis: myAccount?.traffic_basis ?? adminProfile.traffic_limit_mode ?? null,
      dataLimit,
      usedTraffic,
      remainingData,
      usersLimit,
      currentUsersCount,
      remainingUsers,
      useServiceTrafficLimits:
        myAccount?.use_service_traffic_limits ?? adminProfile.use_service_traffic_limits ?? false,
      allowedServices: adminProfile.services ?? [],
      userPermissions: adminProfile.permissions?.users ?? null,
      serviceLimits,
    };

    this.adminLimitsCache = {
      snapshot,
      expiresAt: now + ADMIN_LIMITS_CACHE_TTL_MS,
    };
    return snapshot;
  }

  invalidateAdminLimitsCache(): void {
    this.adminLimitsCache = null;
  }

  async getUsers(
    offset = 0,
    limit = 100,
    search?: string,
    status?: UserStatus,
    includeLinks = false
  ): Promise<RebeccaUsersResponse> {
    try {
      const result = await this.client.getUsers(offset, limit, search, status, includeLinks);
      this.markHealthy();
      return result;
    } catch (err) {
      if (err instanceof RebeccaOriginDownError) {
        void fireAdminAlert(this.outageAlert('GET /api/users', err.attempts));
      }
      throw err;
    }
  }

  configureConnection(options: Partial<RebeccaConnectionOptions>): void {
    this.client.configure(options);
    this.invalidateAdminLimitsCache();
    logger.info(
      {
        baseUrlChanged: options.baseUrl !== undefined,
        apiKeyChanged: options.apiKey !== undefined,
      },
      'Rebecca API connection settings updated'
    );
  }

  // ── Write operations ───────────────────────────────────────────────────────

  async createUser(payload: RebeccaCreateUserPayload): Promise<RebeccaUserDetail> {
    logger.info({ username: payload.username }, 'RebeccaService: creating user on panel');
    try {
      const result = await this.client.createUser(payload);
      this.markHealthy();
      logger.info(
        { username: result.username, status: result.status },
        'RebeccaService: user created'
      );
      return result;
    } catch (err) {
      if (err instanceof RebeccaOriginDownError) {
        void fireAdminAlert(this.outageAlert(`POST /api/user/${payload.username}`, err.attempts));
      }
      logger.error(
        { error: safeRebeccaError(err), username: payload.username },
        'RebeccaService: createUser failed'
      );
      throw err;
    }
  }

  async updateUser(
    username: string,
    payload: RebeccaUpdateUserPayload
  ): Promise<RebeccaUserDetail> {
    logger.info(
      { username, fields: Object.keys(payload) },
      'RebeccaService: updating user on panel'
    );
    try {
      const result = await this.client.updateUser(username, payload);
      this.markHealthy();
      logger.info({ username, status: result.status }, 'RebeccaService: user updated');
      return result;
    } catch (err) {
      if (err instanceof RebeccaOriginDownError) {
        void fireAdminAlert(this.outageAlert(`PUT /api/user/${username}`, err.attempts));
      }
      logger.error({ error: safeRebeccaError(err), username }, 'RebeccaService: updateUser failed');
      throw err;
    }
  }

  async deleteUser(username: string): Promise<RebeccaDeleteResponse> {
    logger.info({ username }, 'RebeccaService: deleting user from panel');
    try {
      const result = await this.client.deleteUser(username);
      this.markHealthy();
      logger.info({ username, status: result.status }, 'RebeccaService: user deleted');
      return result;
    } catch (err) {
      if (err instanceof RebeccaOriginDownError) {
        void fireAdminAlert(this.outageAlert(`DELETE /api/user/${username}`, err.attempts));
      }
      logger.error({ error: safeRebeccaError(err), username }, 'RebeccaService: deleteUser failed');
      throw err;
    }
  }

  async resetUserTraffic(username: string): Promise<RebeccaUserDetail> {
    logger.info({ username }, 'RebeccaService: resetting user traffic');
    try {
      const result = await this.client.resetUserTraffic(username);
      this.markHealthy();
      return result;
    } catch (err) {
      if (err instanceof RebeccaOriginDownError) {
        void fireAdminAlert(this.outageAlert(`POST /api/user/${username}/reset`, err.attempts));
      }
      throw err;
    }
  }

  async revokeSubscription(username: string): Promise<RebeccaUserDetail> {
    logger.info({ username }, 'RebeccaService: revoking subscription key');
    try {
      const result = await this.client.revokeSubscription(username);
      this.markHealthy();
      return result;
    } catch (err) {
      if (err instanceof RebeccaOriginDownError) {
        void fireAdminAlert(
          this.outageAlert(`POST /api/user/${username}/revoke_sub`, err.attempts)
        );
      }
      throw err;
    }
  }

  async enableUser(username: string): Promise<RebeccaUserDetail> {
    logger.info({ username }, 'RebeccaService: enabling user');
    return this.updateUser(username, { status: 'active' });
  }

  async disableUser(username: string): Promise<RebeccaUserDetail> {
    logger.info({ username }, 'RebeccaService: disabling user');
    return this.updateUser(username, { status: 'disabled' });
  }

  // ── Health ─────────────────────────────────────────────────────────────────

  async checkHealth(): Promise<boolean> {
    const healthy = await this.client.checkHealth();
    if (healthy) this.markHealthy();
    return healthy;
  }

  // ── Naming counter sync helper ─────────────────────────────────────────────

  /**
   * Scans all usernames on the panel matching a given prefix pattern and returns
   * the highest plausible sequential numeric suffix found. Ignores suffixes
   * >= 9 digits (e.g. Telegram IDs) or exceeding int4 MAX_COUNTER to prevent
   * counter poisoning.
   *
   * Example: prefix="shop" matches "shop_0042", "shop_0137" → returns 137
   */
  async getHighestCounterForPrefix(prefix: string): Promise<number> {
    let highest = 0;
    let offset = 0;
    const limit = 200;
    const pattern = new RegExp(`^${escapeRegExp(prefix)}_?(\\d+)$`, 'i');

    for (;;) {
      const res = await this.getUsers(offset, limit, prefix);
      for (const u of res.users) {
        const m = u.username.match(pattern);
        if (m && m[1]) {
          const parsed = parsePlausibleCounter(m[1]);
          if (parsed !== null && parsed > highest) highest = parsed;
        }
      }
      offset += limit;
      if (offset >= res.total) break;
    }

    return highest;
  }

  async getHighestCounters(
    patterns: Readonly<Record<string, RegExp>>
  ): Promise<Record<string, number>> {
    const entries = Object.entries(patterns);
    const highest = Object.fromEntries(entries.map(([name]) => [name, 0])) as Record<
      string,
      number
    >;
    let offset = 0;
    const limit = 200;

    for (;;) {
      const res = await this.getUsers(offset, limit);
      for (const user of res.users) {
        for (const [name, pattern] of entries) {
          const match = user.username.match(pattern);
          const counter = match?.groups?.counter;
          if (!counter) continue;
          const parsed = parsePlausibleCounter(counter);
          if (parsed !== null && parsed > (highest[name] ?? 0)) {
            highest[name] = parsed;
          }
        }
      }
      offset += limit;
      if (offset >= res.total) return highest;
    }
  }

  async getHighestCounter(pattern: RegExp): Promise<number> {
    const result = await this.getHighestCounters({ counter: pattern });
    return result.counter ?? 0;
  }
}

const MAX_REBECCA_COUNTER = 2_147_483_647;
/** Ignore implausibly large non-sequential numeric suffixes (>= 9 digits, e.g. Telegram IDs). */
const MAX_COUNTER_DIGITS = 8;

function parsePlausibleCounter(rawDigits: string): number | null {
  const canonical = rawDigits.replace(/^0+(?=\d)/u, '');
  if (canonical.length === 0 || canonical.length > MAX_COUNTER_DIGITS) {
    return null;
  }
  const parsed = Number.parseInt(canonical, 10);
  if (!Number.isSafeInteger(parsed) || parsed < 0 || parsed > MAX_REBECCA_COUNTER) {
    return null;
  }
  return parsed;
}

function escapeRegExp(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}
