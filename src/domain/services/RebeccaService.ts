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
  RebeccaAccountNodesResponse,
  RebeccaAdminProfile,
  RebeccaAdminServiceLimit,
  RebeccaAdminUserPermissions,
  RebeccaApiClient,
  RebeccaApiErrorCode,
  RebeccaBulkUserActionPayload,
  RebeccaBulkUserActionResponse,
  RebeccaConnectionOptions,
  RebeccaCreateUserPayload,
  RebeccaDataLimitResetStrategy,
  RebeccaDeleteResponse,
  RebeccaListUsersOptions,
  RebeccaListUsersQuery,
  RebeccaMyAccount,
  RebeccaNextPlan,
  RebeccaNextPlanInput,
  RebeccaNodeSummary,
  RebeccaPatchUserPayload,
  RebeccaResourceUsage,
  RebeccaServiceDetail,
  RebeccaServiceHost,
  RebeccaServiceSummary,
  RebeccaServicesResponse,
  RebeccaSystemStats,
  RebeccaUpdateUserPayload,
  RebeccaUserDetail,
  RebeccaUserIpsResponse,
  RebeccaUserListItem,
  RebeccaUsersResponse,
  RebeccaUserUsagePoint,
  RebeccaUserUsageQueryOptions,
  RebeccaUserUsageResponse,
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
  RebeccaAccountNodesResponse,
  RebeccaAdminProfile,
  RebeccaAdminServiceLimit,
  RebeccaAdminUserPermissions,
  RebeccaApiErrorCode,
  RebeccaBulkUserActionPayload,
  RebeccaBulkUserActionResponse,
  RebeccaCreateUserPayload,
  RebeccaDataLimitResetStrategy,
  RebeccaDeleteResponse,
  RebeccaListUsersOptions,
  RebeccaListUsersQuery,
  RebeccaMyAccount,
  RebeccaNextPlan,
  RebeccaNextPlanInput,
  RebeccaNodeSummary,
  RebeccaPatchUserPayload,
  RebeccaResourceUsage,
  RebeccaServiceDetail,
  RebeccaServiceHost,
  RebeccaServiceSummary,
  RebeccaServicesResponse,
  RebeccaSystemStats,
  RebeccaUpdateUserPayload,
  RebeccaUserDetail,
  RebeccaUserIpsResponse,
  RebeccaUserListItem,
  RebeccaUsersResponse,
  RebeccaUserUsagePoint,
  RebeccaUserUsageQueryOptions,
  RebeccaUserUsageResponse,
  UserStatus,
};

export interface RebeccaUserRef {
  username: string;
  remoteUserId?: number | null;
}

export function hasValidRemoteUserId(id: number | null | undefined): id is number {
  return typeof id === 'number' && Number.isSafeInteger(id) && id > 0;
}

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
  userSpeedLimitEnabled?: boolean;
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
const SERVICES_CACHE_TTL_MS = 30_000;
const SYSTEM_STATS_CACHE_TTL_MS = 15_000;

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
  private servicesCache: { response: RebeccaServicesResponse; expiresAt: number } | null = null;
  private systemStatsCache: { stats: RebeccaSystemStats; expiresAt: number } | null = null;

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

  async getUserById(id: number): Promise<RebeccaUserDetail> {
    try {
      const result = await this.client.getUserById(id);
      this.markHealthy();
      return result;
    } catch (err) {
      if (err instanceof RebeccaOriginDownError) {
        void fireAdminAlert(this.outageAlert(`GET /api/users/by-id/${id}`, err.attempts));
      }
      throw err;
    }
  }

  async getUserRef(ref: RebeccaUserRef): Promise<RebeccaUserDetail> {
    if (hasValidRemoteUserId(ref.remoteUserId) && typeof this.client.getUserById === 'function') {
      return this.getUserById(ref.remoteUserId);
    }
    return this.getUser(ref.username);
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

  async getUserUsageById(
    id: number,
    options?: RebeccaUserUsageQueryOptions
  ): Promise<RebeccaUserUsageResponse> {
    try {
      const result = await this.client.getUserUsageById(id, options);
      this.markHealthy();
      return result;
    } catch (err) {
      if (err instanceof RebeccaOriginDownError) {
        void fireAdminAlert(this.outageAlert(`GET /api/users/by-id/${id}/usage`, err.attempts));
      }
      throw err;
    }
  }

  async getUserUsageRef(
    ref: RebeccaUserRef,
    options?: RebeccaUserUsageQueryOptions
  ): Promise<RebeccaUserUsageResponse> {
    if (
      hasValidRemoteUserId(ref.remoteUserId) &&
      typeof this.client.getUserUsageById === 'function'
    ) {
      return this.getUserUsageById(ref.remoteUserId, options);
    }
    return this.getUserUsage(ref.username, options);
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

  async getUserOnlineIpsById(id: number): Promise<RebeccaUserIpsResponse> {
    try {
      const result = await this.client.getUserOnlineIpsById(id);
      this.markHealthy();
      return result;
    } catch (err) {
      if (err instanceof RebeccaOriginDownError) {
        void fireAdminAlert(this.outageAlert(`GET /api/users/by-id/${id}/ips`, err.attempts));
      }
      throw err;
    }
  }

  async getUserOnlineIpsRef(ref: RebeccaUserRef): Promise<RebeccaUserIpsResponse> {
    if (
      hasValidRemoteUserId(ref.remoteUserId) &&
      typeof this.client.getUserOnlineIpsById === 'function'
    ) {
      return this.getUserOnlineIpsById(ref.remoteUserId);
    }
    return this.getUserOnlineIps(ref.username);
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

  async listServices(
    options: { offset?: number; limit?: number; forceRefresh?: boolean } = {}
  ): Promise<RebeccaServicesResponse> {
    const offset = options.offset ?? 0;
    const limit = options.limit ?? 200;
    const useCache = offset === 0 && limit >= 100 && !options.forceRefresh;
    const now = Date.now();
    if (useCache && this.servicesCache && now < this.servicesCache.expiresAt) {
      return this.servicesCache.response;
    }
    try {
      const result = await this.client.listServices(offset, limit);
      this.markHealthy();
      if (offset === 0 && limit >= 100) {
        this.servicesCache = { response: result, expiresAt: now + SERVICES_CACHE_TTL_MS };
      }
      return result;
    } catch (err) {
      if (err instanceof RebeccaOriginDownError) {
        void fireAdminAlert(this.outageAlert('GET /api/v2/services', err.attempts));
      }
      throw err;
    }
  }

  async getServiceDetail(serviceId: number): Promise<RebeccaServiceDetail> {
    try {
      const result = await this.client.getServiceDetail(serviceId);
      this.markHealthy();
      return result;
    } catch (err) {
      if (err instanceof RebeccaOriginDownError) {
        void fireAdminAlert(this.outageAlert(`GET /api/v2/services/${serviceId}`, err.attempts));
      }
      throw err;
    }
  }

  async listServiceUsers(
    serviceId: number,
    options?: RebeccaListUsersQuery
  ): Promise<RebeccaUsersResponse> {
    try {
      const result = await this.client.listServiceUsers(serviceId, options);
      this.markHealthy();
      return result;
    } catch (err) {
      if (err instanceof RebeccaOriginDownError) {
        void fireAdminAlert(
          this.outageAlert(`GET /api/v2/services/${serviceId}/users`, err.attempts)
        );
      }
      throw err;
    }
  }

  async getSystemStats(options: { forceRefresh?: boolean } = {}): Promise<RebeccaSystemStats> {
    const now = Date.now();
    if (!options.forceRefresh && this.systemStatsCache && now < this.systemStatsCache.expiresAt) {
      return this.systemStatsCache.stats;
    }
    try {
      const result = await this.client.getSystemStats();
      this.markHealthy();
      this.systemStatsCache = { stats: result, expiresAt: now + SYSTEM_STATS_CACHE_TTL_MS };
      return result;
    } catch (err) {
      if (err instanceof RebeccaOriginDownError) {
        void fireAdminAlert(this.outageAlert('GET /api/system', err.attempts));
      }
      throw err;
    }
  }

  async listNodes(): Promise<RebeccaNodeSummary[]> {
    try {
      const result = await this.client.listNodes();
      this.markHealthy();
      return result;
    } catch (err) {
      if (err instanceof RebeccaOriginDownError) {
        void fireAdminAlert(this.outageAlert('GET /api/nodes', err.attempts));
      }
      throw err;
    }
  }

  async getMyAccountNodes(): Promise<RebeccaAccountNodesResponse> {
    try {
      const result = await this.client.getMyAccountNodes();
      this.markHealthy();
      return result;
    } catch (err) {
      if (err instanceof RebeccaOriginDownError) {
        void fireAdminAlert(this.outageAlert('GET /api/myaccount/nodes', err.attempts));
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
      ...(adminProfile.user_speed_limit_enabled !== undefined
        ? { userSpeedLimitEnabled: adminProfile.user_speed_limit_enabled }
        : {}),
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
    this.servicesCache = null;
    this.systemStatsCache = null;
  }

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
    try {
      const result =
        typeof offsetOrOptions === 'object' && offsetOrOptions !== null
          ? await this.client.getUsers(offsetOrOptions)
          : extra !== undefined
            ? await this.client.getUsers(
                offsetOrOptions,
                limit,
                search,
                status,
                includeLinks,
                extra
              )
            : await this.client.getUsers(offsetOrOptions, limit, search, status, includeLinks);
      this.markHealthy();
      return result;
    } catch (err) {
      if (err instanceof RebeccaOriginDownError) {
        void fireAdminAlert(this.outageAlert('GET /api/users', err.attempts));
      }
      throw err;
    }
  }

  async getUsersByIds(ids: number[], includeLinks = false): Promise<RebeccaUsersResponse> {
    try {
      const result = await this.client.getUsersByIds(ids, includeLinks);
      this.markHealthy();
      return result;
    } catch (err) {
      if (err instanceof RebeccaOriginDownError) {
        void fireAdminAlert(this.outageAlert('GET /api/users', err.attempts));
      }
      throw err;
    }
  }

  /**
   * Recover candidate users when Rebecca returns HTTP 409 on username-based
   * lookup (multiple accounts share a username or historical case-insensitive
   * conflict exists). Prefers Rebecca v0.3.0's exact case-insensitive
   * `username` query filter (immune to substring pagination truncation on large
   * panels), falling back to `search` when zero matches return or when Rebecca
   * responds with HTTP 409 for a reassigned exact `username` filter.
   */
  async resolveAmbiguousUsernameBySearch(username: string): Promise<RebeccaUserListItem[]> {
    const lowered = username.toLowerCase();
    try {
      const byExactFilter = await this.getUsers({
        offset: 0,
        limit: 100,
        usernames: [username],
        links: false,
      });
      const exactMatches = byExactFilter.users.filter(
        (user) => user.username.toLowerCase() === lowered
      );
      if (exactMatches.length > 0) return exactMatches;
    } catch (err) {
      if (!(err instanceof RebeccaApiError && err.status === 409)) {
        throw err;
      }
    }

    const bySearch = await this.getUsers({
      offset: 0,
      limit: 100,
      search: username,
      links: false,
    });
    return bySearch.users.filter((user) => user.username.toLowerCase() === lowered);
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
        { username: result.username, remoteUserId: result.id, status: result.status },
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

  async updateUserById(id: number, payload: RebeccaUpdateUserPayload): Promise<RebeccaUserDetail> {
    logger.info(
      { remoteUserId: id, fields: Object.keys(payload) },
      'RebeccaService: updating user by id on panel'
    );
    try {
      const result = await this.client.updateUserById(id, payload);
      this.markHealthy();
      logger.info(
        { remoteUserId: id, username: result.username, status: result.status },
        'RebeccaService: user updated by id'
      );
      return result;
    } catch (err) {
      if (err instanceof RebeccaOriginDownError) {
        void fireAdminAlert(this.outageAlert(`PUT /api/users/by-id/${id}`, err.attempts));
      }
      logger.error(
        { error: safeRebeccaError(err), remoteUserId: id },
        'RebeccaService: updateUserById failed'
      );
      throw err;
    }
  }

  async updateUserRef(
    ref: RebeccaUserRef,
    payload: RebeccaUpdateUserPayload
  ): Promise<RebeccaUserDetail> {
    if (
      hasValidRemoteUserId(ref.remoteUserId) &&
      typeof this.client.updateUserById === 'function'
    ) {
      return this.updateUserById(ref.remoteUserId, payload);
    }
    return this.updateUser(ref.username, payload);
  }

  async patchUserById(id: number, payload: RebeccaPatchUserPayload): Promise<RebeccaUserDetail> {
    logger.info(
      { remoteUserId: id, fields: Object.keys(payload) },
      'RebeccaService: patching user by id on panel'
    );
    try {
      const result = await this.client.patchUserById(id, payload);
      this.markHealthy();
      logger.info(
        { remoteUserId: id, username: result.username, status: result.status },
        'RebeccaService: user patched by id'
      );
      return result;
    } catch (err) {
      if (err instanceof RebeccaOriginDownError) {
        void fireAdminAlert(this.outageAlert(`PATCH /api/users/by-id/${id}`, err.attempts));
      }
      logger.error(
        { error: safeRebeccaError(err), remoteUserId: id },
        'RebeccaService: patchUserById failed'
      );
      throw err;
    }
  }

  async patchUserRef(
    ref: RebeccaUserRef,
    payload: RebeccaPatchUserPayload
  ): Promise<RebeccaUserDetail> {
    if (hasValidRemoteUserId(ref.remoteUserId) && typeof this.client.patchUserById === 'function') {
      return this.patchUserById(ref.remoteUserId, payload);
    }
    if (payload.username !== undefined) {
      throw new Error('REMOTE_USER_ID_REQUIRED_FOR_RENAME');
    }
    return this.updateUser(ref.username, payload);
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

  async deleteUserById(id: number): Promise<RebeccaDeleteResponse> {
    logger.info({ remoteUserId: id }, 'RebeccaService: deleting user by id from panel');
    try {
      const result = await this.client.deleteUserById(id);
      this.markHealthy();
      logger.info(
        { remoteUserId: id, username: result.username, status: result.status },
        'RebeccaService: user deleted by id'
      );
      return result;
    } catch (err) {
      if (err instanceof RebeccaOriginDownError) {
        void fireAdminAlert(this.outageAlert(`DELETE /api/users/by-id/${id}`, err.attempts));
      }
      logger.error(
        { error: safeRebeccaError(err), remoteUserId: id },
        'RebeccaService: deleteUserById failed'
      );
      throw err;
    }
  }

  async deleteUserRef(ref: RebeccaUserRef): Promise<RebeccaDeleteResponse> {
    if (
      hasValidRemoteUserId(ref.remoteUserId) &&
      typeof this.client.deleteUserById === 'function'
    ) {
      return this.deleteUserById(ref.remoteUserId);
    }
    return this.deleteUser(ref.username);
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

  async resetUserTrafficById(id: number): Promise<RebeccaUserDetail> {
    logger.info({ remoteUserId: id }, 'RebeccaService: resetting user traffic by id');
    try {
      const result = await this.client.resetUserTrafficById(id);
      this.markHealthy();
      return result;
    } catch (err) {
      if (err instanceof RebeccaOriginDownError) {
        void fireAdminAlert(this.outageAlert(`POST /api/users/by-id/${id}/reset`, err.attempts));
      }
      throw err;
    }
  }

  async resetUserTrafficRef(ref: RebeccaUserRef): Promise<RebeccaUserDetail> {
    if (
      hasValidRemoteUserId(ref.remoteUserId) &&
      typeof this.client.resetUserTrafficById === 'function'
    ) {
      return this.resetUserTrafficById(ref.remoteUserId);
    }
    return this.resetUserTraffic(ref.username);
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

  async revokeSubscriptionById(id: number): Promise<RebeccaUserDetail> {
    logger.info({ remoteUserId: id }, 'RebeccaService: revoking subscription key by id');
    try {
      const result = await this.client.revokeSubscriptionById(id);
      this.markHealthy();
      return result;
    } catch (err) {
      if (err instanceof RebeccaOriginDownError) {
        void fireAdminAlert(
          this.outageAlert(`POST /api/users/by-id/${id}/revoke_sub`, err.attempts)
        );
      }
      throw err;
    }
  }

  async revokeSubscriptionRef(ref: RebeccaUserRef): Promise<RebeccaUserDetail> {
    if (
      hasValidRemoteUserId(ref.remoteUserId) &&
      typeof this.client.revokeSubscriptionById === 'function'
    ) {
      return this.revokeSubscriptionById(ref.remoteUserId);
    }
    return this.revokeSubscription(ref.username);
  }

  async activateNextPlan(username: string): Promise<RebeccaUserDetail> {
    logger.info({ username }, 'RebeccaService: activating next plan');
    try {
      const result = await this.client.activateNextPlan(username);
      this.markHealthy();
      return result;
    } catch (err) {
      if (err instanceof RebeccaOriginDownError) {
        void fireAdminAlert(
          this.outageAlert(`POST /api/user/${username}/active-next`, err.attempts)
        );
      }
      throw err;
    }
  }

  async activateNextPlanById(id: number): Promise<RebeccaUserDetail> {
    logger.info({ remoteUserId: id }, 'RebeccaService: activating next plan by id');
    try {
      const result = await this.client.activateNextPlanById(id);
      this.markHealthy();
      return result;
    } catch (err) {
      if (err instanceof RebeccaOriginDownError) {
        void fireAdminAlert(
          this.outageAlert(`POST /api/users/by-id/${id}/active-next`, err.attempts)
        );
      }
      throw err;
    }
  }

  async activateNextPlanRef(ref: RebeccaUserRef): Promise<RebeccaUserDetail> {
    if (
      hasValidRemoteUserId(ref.remoteUserId) &&
      typeof this.client.activateNextPlanById === 'function'
    ) {
      return this.activateNextPlanById(ref.remoteUserId);
    }
    return this.activateNextPlan(ref.username);
  }

  async runBulkUserAction(
    payload: RebeccaBulkUserActionPayload,
    serviceId?: number
  ): Promise<RebeccaBulkUserActionResponse> {
    logger.info(
      { action: payload.action, serviceId: serviceId ?? payload.service_id },
      'RebeccaService: running bulk user action'
    );
    try {
      const result = await this.client.runBulkUserAction(payload, serviceId);
      this.markHealthy();
      return result;
    } catch (err) {
      if (err instanceof RebeccaOriginDownError) {
        void fireAdminAlert(
          this.outageAlert(
            serviceId !== undefined
              ? `POST /api/v2/services/${serviceId}/users/actions`
              : 'POST /api/users/actions',
            err.attempts
          )
        );
      }
      logger.error(
        { error: safeRebeccaError(err), action: payload.action },
        'RebeccaService: runBulkUserAction failed'
      );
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

  async enableUserRef(ref: RebeccaUserRef): Promise<RebeccaUserDetail> {
    logger.info(
      { username: ref.username, remoteUserId: ref.remoteUserId },
      'RebeccaService: enabling user'
    );
    return this.updateUserRef(ref, { status: 'active' });
  }

  async disableUserRef(ref: RebeccaUserRef): Promise<RebeccaUserDetail> {
    logger.info(
      { username: ref.username, remoteUserId: ref.remoteUserId },
      'RebeccaService: disabling user'
    );
    return this.updateUserRef(ref, { status: 'disabled' });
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
      offset += res.users.length;
      if (res.users.length === 0 || offset >= res.total) break;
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
      offset += res.users.length;
      if (res.users.length === 0 || offset >= res.total) return highest;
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

// ── Mock-safe ID-first dispatch helpers ─────────────────────────────────────
// Prefer `/api/users/by-id/{id}` whenever a valid numeric remoteUserId is known,
// while degrading seamlessly on minimal unit-test stubs that only implement
// legacy username methods.

export async function rebeccaGetUser(
  service: Pick<RebeccaService, 'getUser'> &
    Partial<Pick<RebeccaService, 'getUserRef' | 'getUserById'>>,
  ref: RebeccaUserRef
): Promise<RebeccaUserDetail> {
  if (typeof service.getUserRef === 'function') return service.getUserRef(ref);
  if (hasValidRemoteUserId(ref.remoteUserId) && typeof service.getUserById === 'function') {
    return service.getUserById(ref.remoteUserId);
  }
  return service.getUser(ref.username);
}

export async function rebeccaUpdateUser(
  service: Pick<RebeccaService, 'updateUser'> &
    Partial<Pick<RebeccaService, 'updateUserRef' | 'updateUserById'>>,
  ref: RebeccaUserRef,
  payload: RebeccaUpdateUserPayload
): Promise<RebeccaUserDetail> {
  if (typeof service.updateUserRef === 'function') return service.updateUserRef(ref, payload);
  if (hasValidRemoteUserId(ref.remoteUserId) && typeof service.updateUserById === 'function') {
    return service.updateUserById(ref.remoteUserId, payload);
  }
  return service.updateUser(ref.username, payload);
}

export async function rebeccaPatchUser(
  service: Pick<RebeccaService, 'updateUser'> &
    Partial<Pick<RebeccaService, 'patchUserRef' | 'patchUserById'>>,
  ref: RebeccaUserRef,
  payload: RebeccaPatchUserPayload
): Promise<RebeccaUserDetail> {
  if (typeof service.patchUserRef === 'function') return service.patchUserRef(ref, payload);
  if (hasValidRemoteUserId(ref.remoteUserId) && typeof service.patchUserById === 'function') {
    return service.patchUserById(ref.remoteUserId, payload);
  }
  if (payload.username !== undefined) {
    throw new Error('REMOTE_USER_ID_REQUIRED_FOR_RENAME');
  }
  return service.updateUser(ref.username, payload);
}

export async function rebeccaDeleteUser(
  service: Pick<RebeccaService, 'deleteUser'> &
    Partial<Pick<RebeccaService, 'deleteUserRef' | 'deleteUserById'>>,
  ref: RebeccaUserRef
): Promise<RebeccaDeleteResponse> {
  if (typeof service.deleteUserRef === 'function') return service.deleteUserRef(ref);
  if (hasValidRemoteUserId(ref.remoteUserId) && typeof service.deleteUserById === 'function') {
    return service.deleteUserById(ref.remoteUserId);
  }
  return service.deleteUser(ref.username);
}

export async function rebeccaResetUserTraffic(
  service: Pick<RebeccaService, 'resetUserTraffic'> &
    Partial<Pick<RebeccaService, 'resetUserTrafficRef' | 'resetUserTrafficById'>>,
  ref: RebeccaUserRef
): Promise<RebeccaUserDetail> {
  if (typeof service.resetUserTrafficRef === 'function') return service.resetUserTrafficRef(ref);
  if (
    hasValidRemoteUserId(ref.remoteUserId) &&
    typeof service.resetUserTrafficById === 'function'
  ) {
    return service.resetUserTrafficById(ref.remoteUserId);
  }
  return service.resetUserTraffic(ref.username);
}

export async function rebeccaRevokeSubscription(
  service: Pick<RebeccaService, 'revokeSubscription'> &
    Partial<Pick<RebeccaService, 'revokeSubscriptionRef' | 'revokeSubscriptionById'>>,
  ref: RebeccaUserRef
): Promise<RebeccaUserDetail> {
  if (typeof service.revokeSubscriptionRef === 'function') {
    return service.revokeSubscriptionRef(ref);
  }
  if (
    hasValidRemoteUserId(ref.remoteUserId) &&
    typeof service.revokeSubscriptionById === 'function'
  ) {
    return service.revokeSubscriptionById(ref.remoteUserId);
  }
  return service.revokeSubscription(ref.username);
}

export async function rebeccaGetUserUsage(
  service: Pick<RebeccaService, 'getUserUsage'> &
    Partial<Pick<RebeccaService, 'getUserUsageRef' | 'getUserUsageById'>>,
  ref: RebeccaUserRef,
  options?: RebeccaUserUsageQueryOptions
): Promise<RebeccaUserUsageResponse> {
  if (typeof service.getUserUsageRef === 'function') return service.getUserUsageRef(ref, options);
  if (hasValidRemoteUserId(ref.remoteUserId) && typeof service.getUserUsageById === 'function') {
    return service.getUserUsageById(ref.remoteUserId, options);
  }
  return service.getUserUsage(ref.username, options);
}

export async function rebeccaGetUserOnlineIps(
  service: Pick<RebeccaService, 'getUserOnlineIps'> &
    Partial<Pick<RebeccaService, 'getUserOnlineIpsRef' | 'getUserOnlineIpsById'>>,
  ref: RebeccaUserRef
): Promise<RebeccaUserIpsResponse> {
  if (typeof service.getUserOnlineIpsRef === 'function') return service.getUserOnlineIpsRef(ref);
  if (
    hasValidRemoteUserId(ref.remoteUserId) &&
    typeof service.getUserOnlineIpsById === 'function'
  ) {
    return service.getUserOnlineIpsById(ref.remoteUserId);
  }
  return service.getUserOnlineIps(ref.username);
}

export async function rebeccaEnableUser(
  service: Pick<RebeccaService, 'enableUser'> &
    Partial<Pick<RebeccaService, 'enableUserRef' | 'updateUserById'>>,
  ref: RebeccaUserRef
): Promise<RebeccaUserDetail> {
  if (typeof service.enableUserRef === 'function') return service.enableUserRef(ref);
  if (hasValidRemoteUserId(ref.remoteUserId) && typeof service.updateUserById === 'function') {
    return service.updateUserById(ref.remoteUserId, { status: 'active' });
  }
  return service.enableUser(ref.username);
}

export async function rebeccaDisableUser(
  service: Pick<RebeccaService, 'disableUser'> &
    Partial<Pick<RebeccaService, 'disableUserRef' | 'updateUserById'>>,
  ref: RebeccaUserRef
): Promise<RebeccaUserDetail> {
  if (typeof service.disableUserRef === 'function') return service.disableUserRef(ref);
  if (hasValidRemoteUserId(ref.remoteUserId) && typeof service.updateUserById === 'function') {
    return service.updateUserById(ref.remoteUserId, { status: 'disabled' });
  }
  return service.disableUser(ref.username);
}

export async function rebeccaResolveAmbiguousUsername(
  service: Partial<Pick<RebeccaService, 'resolveAmbiguousUsernameBySearch' | 'getUsers'>>,
  username: string
): Promise<RebeccaUserListItem[]> {
  if (typeof service.resolveAmbiguousUsernameBySearch === 'function') {
    return service.resolveAmbiguousUsernameBySearch(username);
  }
  if (typeof service.getUsers === 'function') {
    const response = await service.getUsers(0, 100, username, undefined, false);
    const lowered = username.toLowerCase();
    return response.users.filter((user) => user.username.toLowerCase() === lowered);
  }
  return [];
}
