import type {
  AuthResponse,
  BotInfoResponse,
  StatsResponse,
  ReceiptsResponse,
  ReceiptActionPayload,
  UsersResponse,
  UserDossierResponse,
  AdjustBalancePayload,
  AdjustBalanceResponse,
  PanelsResponse,
  TestPanelResponse,
  CreatePanelPayload,
  CreatePanelResponse,
  UpdatePanelPayload,
  TogglePanelResponse,
  AddPanelServicePayload,
  UpdatePanelServicePayload,
  TestAllPanelsResponse,
  SupportedLocale,
  ApiErrorResponse,
  BanUserPayload,
  BanUserResponse,
  SendUserMessagePayload,
  SendUserMessageResponse,
  ToggleConfigResponse,
  RevokeSubUrlResponse,
  BatchReceiptActionPayload,
} from '@/shared/types/api.js';
import type {
  UserFilterType,
  UserSortType,
  ReceiptSettings,
  AdminPackagesResponse,
  CreateAdminPackagePayload,
  UpdateAdminPackagePayload,
  AdminPackageMutationResponse,
  AdminPackageReorderResponse,
  AdminPackageDeleteResponse,
  AdminPackagePoliciesDto,
  AdminCategoriesResponse,
  AdminCategoryDto,
  CreateAdminCategoryPayload,
  UpdateAdminCategoryPayload,
  AdminCategoryMutationResponse,
  AdminCategoryDeleteResponse,
  AdminCustomPricingResponse,
  CustomPricingSettingsDto,
  UpdateCustomPricingSettingsPayload,
  CreateVolumeTierPayload,
  UpdateVolumeTierPayload,
  VolumeTierMutationResponse,
  VolumePricingTierDto,
  CreatePriceOverridePayload,
  UpdatePriceOverridePayload,
  PriceOverrideMutationResponse,
  CustomPriceOverrideDto,
  AdminPricingQuoteResponse,
  AdminBankCardsResponse,
  CreateAdminBankCardPayload,
  UpdateAdminBankCardPayload,
  UpdateAdminBankCardSettingsPayload,
  AdminPaymentGatewaysResponse,
  AdminForAppConfigDto,
  AdminNowPaymentsConfigDto,
  UpdateAdminForAppPayload,
  AdminRotateForAppKeyResponse,
  AdminForAppDepositsResponse,
  UpdateAdminNowPaymentsPayload,
  TestNowPaymentsResponse,
  AdminForcedJoinScope,
  AdminForcedJoinConfigResponse,
  AdminForcedJoinTestResponse,
  CreateAdminForcedJoinChannelPayload,
  UpdateAdminForcedJoinChannelPayload,
  AdminBulkGiftJobsResponse,
  AdminBulkGiftJobDto,
  BulkGiftPreviewPayload,
  BulkGiftPreviewResponse,
  CreateBulkGiftJobPayload,
  AdminUserGroupDto,
  AdminUserGroupsResponse,
  CreateAdminUserGroupPayload,
  UpdateAdminUserGroupPayload,
  AssignUserGroupPayload,
  DeleteAdminUserGroupResponse,
  PanelLimitsResponse,
  PanelTelemetryResponse,
  RemotePanelServicesResponse,
  SyncPanelServicesResponse,
  PendingUsernameGrantDto,
  CreateOrGrantUserPayload,
  AdminCreateConfigPayload,
  AdminUpdateConfigPayload,
  AdminConfigRenewalOptionsResponse,
  AdminRenewConfigPayload,
  AdminRenewConfigResponse,
  AdminBroadcastJobDto,
  ManagedChannelDto,
  ChannelPostDto,
  AdminAnalyticsResponse,
  CleanupExpiredCandidateDto,
  ManualReviewIntentDto,
  OrphanIssueDto,
  OrphanQueueSummaryDto,
  OrphanUserSummaryDto,
  RemoteOrphanSnapshotDto,
  RichInlineButtonDto,
  AdminModulesSummaryResponse,
  AdminPromosResponse,
  AdminPromoDto,
  CreateAdminPromoPayload,
  CreateAdminPromoResponse,
  UpdateAdminPromoPayload,
  AdminPromoRedemptionsResponse,
  AdminCatalogDiscountsResponse,
  AdminCatalogDiscountDto,
  CreateAdminCatalogDiscountPayload,
  UpdateAdminCatalogDiscountPayload,
  GlobalAuditLogsResponse,
  AdminConfigUsageResponse,
  AdminTransferConfigResponse,
  AdminActivateNextPlanResponse,
  AdminPurchaseGiftsResponse,
  AdminPurchaseGiftDto,
  CreateAdminPurchaseGiftPayload,
  UpdateAdminPurchaseGiftPayload,
  AdminReferralFraudResponse,
  AdminReferralFraudSettingsDto,
  AdminReportGroupConfigDto,
  AdminReportGroupAutoCreateResult,
  AdminReportTopicKey,
  AdminSendBackupNowResult,
  UpdateAdminReportGroupPayload,
  DeviceTutorialAppDto,
  AdminTutorialsResponse,
  UpdateAdminTutorialsPayload,
  AdminBotTextsQueryParams,
  AdminBotTextsResponse,
  BotTextItemDto,
} from '@/shared/types/admin.js';
import type {
  UserBootstrapResponse,
  UserProfileResponse,
  ForcedJoinCheckResponse,
  UserConfigsResponse,
  UserPackagesResponse,
  UserTransactionsResponse,
  TransactionFilterType,
  UserReceiptsResponse,
  PrepareTopupResponse,
  SubmitTopupReceiptResponse,
  CreateForAppOrderResponse,
  CreateNowPaymentsOrderResponse,
  CheckPaymentOrderStatusResponse,
  CancelPaymentOrderResponse,
  WalletTransferPreviewResponse,
  WalletTransferResponse,
  CustomVolumeQuoteResponse,
  CreateCheckoutPayload,
  UserCheckoutResponse,
  UserConfirmCheckoutResponse,
  ToggleAutoRenewResponse,
  ToggleConfigStatusResponse,
  RevokeConfigResponse,
  UpdateConfigLabelResponse,
  RefreshConfigResponse,
  SyncAllConfigsResponse,
  ClaimSubLinkResponse,
  UserConfigUsageResponse,
  ActivateNextPlanResponse,
  ConfigRefundQuoteResponse,
  ConfigDeleteResponse,
  ConfigTransferPreviewResponse,
  ConfigTransferResponse,
  UserRenewalOptionsResponse,
  UserAddonOptionsResponse,
  PromoQuoteResponse,
  PromoRedeemResponse,
  UserTrialStatus,
  TrialClaimResponse,
  LuckyWheelStatusResponse,
  LuckyWheelSpinResponse,
  UserTutorialsResponse,
} from '@/shared/types/userPortal.js';

import { withBasePath } from './basePath.js';

export class ApiClientError extends Error {
  status: number;
  code?: string;
  data?: unknown;
  constructor(message: string, status: number, code?: string, data?: unknown) {
    super(message);
    this.name = 'ApiClientError';
    this.status = status;
    this.code = code;
    this.data = data;
  }
}

const DEFAULT_REQUEST_TIMEOUT_MS = 20_000;

let inMemoryToken: string | null = null;
let refreshInFlight: Promise<void> | null = null;
const sessionExpiredListeners = new Set<() => void>();

export function setAuthToken(token: string | null): void {
  inMemoryToken = token;
}

export function getAuthToken(): string | null {
  return inMemoryToken;
}

/**
 * Subscribe to unrecoverable 401 session-expiration events (fired after
 * single-flight Telegram re-auth fails or no initData is available).
 * Returns an unsubscribe function.
 */
export function onSessionExpired(listener: () => void): () => void {
  sessionExpiredListeners.add(listener);
  return () => {
    sessionExpiredListeners.delete(listener);
  };
}

function notifySessionExpired(): void {
  for (const listener of sessionExpiredListeners) {
    try {
      listener();
    } catch {
      // Never let a UI subscriber break request error flow
    }
  }
}

function createRequestSignal(
  callerSignal?: AbortSignal | null,
  timeoutMs = DEFAULT_REQUEST_TIMEOUT_MS
): { signal: AbortSignal; cleanup: () => void } {
  const controller = new AbortController();

  const onCallerAbort = () => {
    controller.abort(callerSignal?.reason);
  };

  if (callerSignal) {
    if (callerSignal.aborted) {
      controller.abort(callerSignal.reason);
      return { signal: controller.signal, cleanup: () => undefined };
    }
    callerSignal.addEventListener('abort', onCallerAbort, { once: true });
  }

  const timer = setTimeout(() => {
    controller.abort(new DOMException('Request timed out', 'TimeoutError'));
  }, timeoutMs);

  return {
    signal: controller.signal,
    cleanup: () => {
      clearTimeout(timer);
      if (callerSignal) {
        callerSignal.removeEventListener('abort', onCallerAbort);
      }
    },
  };
}

export const WEBAPP_CSRF_HEADER = 'X-Requested-With';
export const WEBAPP_CSRF_HEADER_VALUE = 'RebeccaWebApp';

type RequestOptions = RequestInit & { timeoutMs?: number };

async function fetchWithAuth(
  url: string,
  options: RequestOptions = {},
  isRetry = false
): Promise<Response> {
  const { timeoutMs, ...fetchInit } = options;
  const headers = new Headers(fetchInit.headers || {});
  if (!headers.has(WEBAPP_CSRF_HEADER)) {
    headers.set(WEBAPP_CSRF_HEADER, WEBAPP_CSRF_HEADER_VALUE);
  }
  if (!headers.has('Content-Type') && fetchInit.body) {
    headers.set('Content-Type', 'application/json');
  }
  if (!headers.has('Authorization') && inMemoryToken) {
    headers.set('Authorization', `Bearer ${inMemoryToken}`);
  }

  const requestUrl = withBasePath(url);
  const { signal, cleanup } = createRequestSignal(fetchInit.signal, timeoutMs);
  let response: Response;
  try {
    response = await fetch(requestUrl, {
      ...fetchInit,
      signal,
      // Same-origin is the production topology (Fastify serves /api + static),
      // but the default must be explicit so the session cookie is also sent
      // through the vite dev proxy and any same-site deployment.
      credentials: fetchInit.credentials ?? 'same-origin',
      headers,
    });
  } catch (err) {
    if (err instanceof DOMException && err.name === 'TimeoutError') {
      throw new ApiClientError('Request timed out', 408, 'REQUEST_TIMEOUT');
    }
    throw err;
  } finally {
    cleanup();
  }

  if (response.status === 401 && !isRetry && !url.includes('/api/auth/')) {
    const initData = typeof window !== 'undefined' ? window.Telegram?.WebApp?.initData : undefined;
    if (initData) {
      try {
        if (!refreshInFlight) {
          refreshInFlight = api
            .validateTelegramAuth(initData, true)
            .then(() => undefined)
            .finally(() => {
              refreshInFlight = null;
            });
        }
        await refreshInFlight;
        return await fetchWithAuth(url, options, true);
      } catch {
        // Refresh failed; drop stale in-memory token before notifying listeners
        inMemoryToken = null;
        notifySessionExpired();
      }
    } else {
      inMemoryToken = null;
      notifySessionExpired();
    }
  } else if (response.status === 401 && isRetry && !url.includes('/api/auth/')) {
    inMemoryToken = null;
    notifySessionExpired();
  }

  return response;
}

async function parseErrorResponse(response: Response): Promise<ApiClientError> {
  let errorMessage = `HTTP ${response.status}: ${response.statusText}`;
  let errorCode: string | undefined;
  let errBody: unknown;
  try {
    errBody = await response.json();
    const errData = errBody as ApiErrorResponse & { code?: string };
    if (errData.error || errData.message) {
      errorMessage = errData.error || errData.message || errorMessage;
    }
    if (errData.code) {
      errorCode = errData.code;
    }
  } catch {
    // Body was not JSON
  }
  return new ApiClientError(errorMessage, response.status, errorCode, errBody);
}

async function request<T>(url: string, options: RequestOptions = {}): Promise<T> {
  const response = await fetchWithAuth(url, options);
  if (!response.ok) {
    throw await parseErrorResponse(response);
  }
  if (response.status === 204) {
    return undefined as T;
  }
  let data: T;
  try {
    data = (await response.json()) as T;
  } catch {
    throw new ApiClientError('Invalid server response', response.status, 'INVALID_RESPONSE');
  }
  // HTTP 202 with pending-outcome code (e.g. PURCHASE_OUTCOME_PENDING / REFUND_OUTCOME_PENDING)
  // has response.ok === true; surface it as ApiClientError(202) so callers transition cleanly
  // to the verification/reconciliation state instead of hanging in processing.
  if (
    response.status === 202 &&
    data &&
    typeof data === 'object' &&
    (data as { success?: unknown }).success !== true
  ) {
    const body = data as { error?: string; message?: string; code?: string };
    throw new ApiClientError(
      body.error || body.message || 'Operation pending verification',
      202,
      body.code,
      data
    );
  }
  return data;
}

async function requestBlob(url: string, options: RequestOptions = {}): Promise<Blob> {
  const response = await fetchWithAuth(url, options);
  if (!response.ok) {
    throw await parseErrorResponse(response);
  }
  return response.blob();
}

export const api = {
  setAuthToken,
  getAuthToken,

  getBotInfo: (): Promise<BotInfoResponse> => request<BotInfoResponse>('/api/auth/bot-info'),

  validateTelegramAuth: async (initData: string, silentRefresh = false): Promise<AuthResponse> => {
    const res = await request<AuthResponse>('/api/auth/telegram-validate', {
      method: 'POST',
      body: JSON.stringify(silentRefresh ? { initData, silentRefresh: true } : { initData }),
    });
    if (res.token) {
      inMemoryToken = res.token;
    }
    return res;
  },

  updateUserLocale: async (locale: SupportedLocale): Promise<boolean> => {
    try {
      await request('/api/user/locale', {
        method: 'POST',
        body: JSON.stringify({ locale }),
      });
      return true;
    } catch {
      return false;
    }
  },

  fetchBlob: (url: string, options: RequestOptions = {}): Promise<Blob> =>
    requestBlob(url, options),

  getAdminStats: (options?: { refresh?: boolean }): Promise<StatsResponse> =>
    request<StatsResponse>(options?.refresh ? '/api/admin/stats?refresh=1' : '/api/admin/stats'),

  getAdminModulesSummary: (): Promise<AdminModulesSummaryResponse> =>
    request<AdminModulesSummaryResponse>('/api/admin/modules/summary'),

  getAdminReceipts: (
    params: {
      page?: number;
      limit?: number;
      status?: 'pending' | 'approved' | 'rejected' | 'voided' | 'all';
      source?: 'all' | 'manual_receipt' | 'forapp';
      search?: string;
    } = {}
  ): Promise<ReceiptsResponse> => {
    const searchParams = new URLSearchParams();
    if (params.page) searchParams.set('page', String(params.page));
    if (params.limit) searchParams.set('limit', String(params.limit));
    if (params.status) searchParams.set('status', params.status);
    if (params.source && params.source !== 'all') searchParams.set('source', params.source);
    if (params.search) searchParams.set('search', params.search);
    const qs = searchParams.toString();
    return request<ReceiptsResponse>(`/api/admin/receipts${qs ? `?${qs}` : ''}`);
  },

  performReceiptAction: (
    receiptId: string,
    payload: ReceiptActionPayload
  ): Promise<{ success: boolean; result?: unknown }> =>
    request<{ success: boolean; result?: unknown }>(
      `/api/admin/receipts/${encodeURIComponent(receiptId)}/action`,
      {
        method: 'POST',
        body: JSON.stringify(payload),
      }
    ),

  performBatchReceiptAction: (
    payload: BatchReceiptActionPayload
  ): Promise<{ success: boolean; approvedCount: number }> =>
    request<{ success: boolean; approvedCount: number }>('/api/admin/receipts/batch-action', {
      method: 'POST',
      body: JSON.stringify(payload),
    }),

  getReceiptSettings: (): Promise<ReceiptSettings> =>
    request<ReceiptSettings>('/api/admin/receipts/settings'),

  updateReceiptSettings: (payload: {
    enabled?: boolean;
    mode?: 'full' | 'simple';
    duplicatePolicy?: 'warn' | 'block';
    admins?: number[];
  }): Promise<{ success: boolean }> =>
    request<{ success: boolean }>('/api/admin/receipts/settings', {
      method: 'PUT',
      body: JSON.stringify(payload),
    }),

  // Admin Bank Cards API
  getAdminBankCards: (): Promise<AdminBankCardsResponse> =>
    request<AdminBankCardsResponse>('/api/admin/bank-cards'),

  createAdminBankCard: (payload: CreateAdminBankCardPayload): Promise<AdminBankCardsResponse> =>
    request<AdminBankCardsResponse>('/api/admin/bank-cards', {
      method: 'POST',
      body: JSON.stringify(payload),
    }),

  updateAdminBankCard: (
    id: string,
    payload: UpdateAdminBankCardPayload
  ): Promise<AdminBankCardsResponse> =>
    request<AdminBankCardsResponse>(`/api/admin/bank-cards/${encodeURIComponent(id)}`, {
      method: 'PATCH',
      body: JSON.stringify(payload),
    }),

  toggleAdminBankCard: (id: string, enabled?: boolean): Promise<AdminBankCardsResponse> =>
    request<AdminBankCardsResponse>(`/api/admin/bank-cards/${encodeURIComponent(id)}/toggle`, {
      method: 'POST',
      body: JSON.stringify(enabled === undefined ? {} : { enabled }),
    }),

  reorderAdminBankCards: (orderedIds: string[]): Promise<AdminBankCardsResponse> =>
    request<AdminBankCardsResponse>('/api/admin/bank-cards/reorder', {
      method: 'POST',
      body: JSON.stringify({ orderedIds }),
    }),

  importLegacyAdminBankCard: (): Promise<AdminBankCardsResponse> =>
    request<AdminBankCardsResponse>('/api/admin/bank-cards/import-legacy', {
      method: 'POST',
    }),

  updateAdminBankCardSettings: (
    payload: UpdateAdminBankCardSettingsPayload
  ): Promise<AdminBankCardsResponse> =>
    request<AdminBankCardsResponse>('/api/admin/bank-cards/settings', {
      method: 'PUT',
      body: JSON.stringify(payload),
    }),

  deleteAdminBankCard: (id: string): Promise<AdminBankCardsResponse> =>
    request<AdminBankCardsResponse>(`/api/admin/bank-cards/${encodeURIComponent(id)}`, {
      method: 'DELETE',
    }),

  // Admin Automated Payment Gateways (ForApp & NOWPayments)
  getAdminPaymentGateways: (): Promise<AdminPaymentGatewaysResponse> =>
    request<AdminPaymentGatewaysResponse>('/api/admin/payment-gateways'),

  updateAdminForAppConfig: (
    payload: UpdateAdminForAppPayload
  ): Promise<{ success: boolean; forapp: AdminForAppConfigDto }> =>
    request<{ success: boolean; forapp: AdminForAppConfigDto }>(
      '/api/admin/payment-gateways/forapp',
      {
        method: 'PUT',
        body: JSON.stringify(payload),
      }
    ),

  rotateAdminForAppKey: (): Promise<AdminRotateForAppKeyResponse> =>
    request<AdminRotateForAppKeyResponse>('/api/admin/payment-gateways/forapp/rotate-key', {
      method: 'POST',
    }),

  getAdminForAppDeposits: (
    params: { page?: number; limit?: number; status?: string; search?: string } = {}
  ): Promise<AdminForAppDepositsResponse> => {
    const sp = new URLSearchParams();
    if (params.page) sp.set('page', String(params.page));
    if (params.limit) sp.set('limit', String(params.limit));
    if (params.status) sp.set('status', params.status);
    if (params.search && params.search.trim()) sp.set('search', params.search.trim());
    const qs = sp.toString();
    return request<AdminForAppDepositsResponse>(
      `/api/admin/payment-gateways/forapp/deposits${qs ? `?${qs}` : ''}`
    );
  },

  matchAdminForAppDeposit: (
    id: string,
    payload: {
      target?: string;
      targetTelegramId?: number;
      relatedOrderId?: string;
      overrideAmountToman?: number;
      note?: string;
    }
  ): Promise<{ success: boolean }> =>
    request<{ success: boolean }>(
      `/api/admin/payment-gateways/forapp/deposits/${encodeURIComponent(id)}/match`,
      {
        method: 'POST',
        body: JSON.stringify(payload),
      }
    ),

  dismissAdminForAppDeposit: (id: string, note?: string): Promise<{ success: boolean }> =>
    request<{ success: boolean }>(
      `/api/admin/payment-gateways/forapp/deposits/${encodeURIComponent(id)}/dismiss`,
      {
        method: 'POST',
        body: JSON.stringify(note ? { note } : {}),
      }
    ),

  updateAdminNowPaymentsConfig: (
    payload: UpdateAdminNowPaymentsPayload
  ): Promise<{ success: boolean; nowpayments: AdminNowPaymentsConfigDto }> =>
    request<{ success: boolean; nowpayments: AdminNowPaymentsConfigDto }>(
      '/api/admin/payment-gateways/nowpayments',
      {
        method: 'PUT',
        body: JSON.stringify(payload),
      }
    ),

  testAdminNowPayments: (): Promise<TestNowPaymentsResponse> =>
    request<TestNowPaymentsResponse>('/api/admin/payment-gateways/nowpayments/test', {
      method: 'POST',
    }),

  // Admin Forced Channel Join API
  getAdminForcedJoin: (): Promise<AdminForcedJoinConfigResponse> =>
    request<AdminForcedJoinConfigResponse>('/api/admin/forced-join'),

  updateAdminForcedJoinScope: (
    scope: AdminForcedJoinScope
  ): Promise<AdminForcedJoinConfigResponse> =>
    request<AdminForcedJoinConfigResponse>('/api/admin/forced-join/scope', {
      method: 'PUT',
      body: JSON.stringify({ scope }),
    }),

  createAdminForcedJoinChannel: (
    payload: CreateAdminForcedJoinChannelPayload
  ): Promise<AdminForcedJoinConfigResponse> =>
    request<AdminForcedJoinConfigResponse>('/api/admin/forced-join/channels', {
      method: 'POST',
      body: JSON.stringify(payload),
    }),

  updateAdminForcedJoinChannel: (
    id: string,
    payload: UpdateAdminForcedJoinChannelPayload
  ): Promise<AdminForcedJoinConfigResponse> =>
    request<AdminForcedJoinConfigResponse>(
      `/api/admin/forced-join/channels/${encodeURIComponent(id)}`,
      {
        method: 'PATCH',
        body: JSON.stringify(payload),
      }
    ),

  toggleAdminForcedJoinChannel: (
    id: string,
    enabled?: boolean
  ): Promise<AdminForcedJoinConfigResponse> =>
    request<AdminForcedJoinConfigResponse>(
      `/api/admin/forced-join/channels/${encodeURIComponent(id)}/toggle`,
      {
        method: 'POST',
        body: JSON.stringify(enabled === undefined ? {} : { enabled }),
      }
    ),

  deleteAdminForcedJoinChannel: (id: string): Promise<AdminForcedJoinConfigResponse> =>
    request<AdminForcedJoinConfigResponse>(
      `/api/admin/forced-join/channels/${encodeURIComponent(id)}`,
      {
        method: 'DELETE',
      }
    ),

  testAdminForcedJoinChannel: (channelId: string): Promise<AdminForcedJoinTestResponse> =>
    request<AdminForcedJoinTestResponse>('/api/admin/forced-join/test', {
      method: 'POST',
      body: JSON.stringify({ channelId }),
    }),

  // Admin Bulk Gift Campaigns API
  getAdminBulkGiftJobs: (page = 1, limit = 10): Promise<AdminBulkGiftJobsResponse> =>
    request<AdminBulkGiftJobsResponse>(`/api/admin/bulk-gift/jobs?page=${page}&limit=${limit}`),

  getAdminBulkGiftJob: (id: string): Promise<{ job: AdminBulkGiftJobDto }> =>
    request<{ job: AdminBulkGiftJobDto }>(`/api/admin/bulk-gift/jobs/${encodeURIComponent(id)}`),

  previewAdminBulkGift: (payload: BulkGiftPreviewPayload): Promise<BulkGiftPreviewResponse> =>
    request<BulkGiftPreviewResponse>('/api/admin/bulk-gift/preview', {
      method: 'POST',
      body: JSON.stringify(payload),
    }),

  createAdminBulkGiftJob: (
    payload: CreateBulkGiftJobPayload
  ): Promise<{ success: boolean; job: AdminBulkGiftJobDto }> =>
    request<{ success: boolean; job: AdminBulkGiftJobDto }>('/api/admin/bulk-gift/jobs', {
      method: 'POST',
      body: JSON.stringify(payload),
    }),

  cancelAdminBulkGiftJob: (
    id: string
  ): Promise<{ success: boolean; requested: boolean; job: AdminBulkGiftJobDto }> =>
    request<{ success: boolean; requested: boolean; job: AdminBulkGiftJobDto }>(
      `/api/admin/bulk-gift/jobs/${encodeURIComponent(id)}/cancel`,
      {
        method: 'POST',
      }
    ),

  getAdminUsers: (
    params: {
      page?: number;
      limit?: number;
      search?: string;
      filter?: UserFilterType;
      sort?: UserSortType;
    } = {}
  ): Promise<UsersResponse> => {
    const searchParams = new URLSearchParams();
    if (params.page) searchParams.set('page', String(params.page));
    if (params.limit) searchParams.set('limit', String(params.limit));
    if (params.search?.trim()) searchParams.set('search', params.search.trim());
    if (params.filter && params.filter !== 'all') searchParams.set('filter', params.filter);
    if (params.sort && params.sort !== 'newest') searchParams.set('sort', params.sort);
    const qs = searchParams.toString();
    return request<UsersResponse>(`/api/admin/users${qs ? `?${qs}` : ''}`);
  },

  getAdminUserDossier: (telegramId: number): Promise<UserDossierResponse> =>
    request<UserDossierResponse>(`/api/admin/users/${telegramId}`),

  adjustUserBalance: (
    telegramId: number,
    payload: AdjustBalancePayload
  ): Promise<AdjustBalanceResponse> =>
    request<AdjustBalanceResponse>(`/api/admin/users/${telegramId}/balance`, {
      method: 'POST',
      body: JSON.stringify(payload),
    }),

  banUser: (telegramId: number, payload: BanUserPayload): Promise<BanUserResponse> =>
    request<BanUserResponse>(`/api/admin/users/${telegramId}/ban`, {
      method: 'POST',
      body: JSON.stringify(payload),
    }),

  sendAdminUserMessage: (
    telegramId: number,
    payload: SendUserMessagePayload
  ): Promise<SendUserMessageResponse> =>
    request<SendUserMessageResponse>(`/api/admin/users/${telegramId}/message`, {
      method: 'POST',
      body: JSON.stringify(payload),
    }),

  // Admin User Groups & VIP Credit Limit API
  getAdminUserGroups: (): Promise<AdminUserGroupsResponse> =>
    request<AdminUserGroupsResponse>('/api/admin/groups'),

  createAdminUserGroup: (
    payload: CreateAdminUserGroupPayload
  ): Promise<{ group: AdminUserGroupDto }> =>
    request<{ group: AdminUserGroupDto }>('/api/admin/groups', {
      method: 'POST',
      body: JSON.stringify(payload),
    }),

  updateAdminUserGroup: (
    id: string,
    payload: UpdateAdminUserGroupPayload
  ): Promise<{ group: AdminUserGroupDto }> =>
    request<{ group: AdminUserGroupDto }>(`/api/admin/groups/${encodeURIComponent(id)}`, {
      method: 'PATCH',
      body: JSON.stringify(payload),
    }),

  deleteAdminUserGroup: (
    id: string,
    transferToGroupId?: string | null
  ): Promise<DeleteAdminUserGroupResponse> =>
    request<DeleteAdminUserGroupResponse>(`/api/admin/groups/${encodeURIComponent(id)}`, {
      method: 'DELETE',
      body: JSON.stringify(transferToGroupId === undefined ? {} : { transferToGroupId }),
    }),

  assignAdminUserGroup: (
    telegramId: number,
    payload: AssignUserGroupPayload
  ): Promise<{ success: boolean; groupId: string | null; expiresAt: string | null }> =>
    request<{ success: boolean; groupId: string | null; expiresAt: string | null }>(
      `/api/admin/users/${telegramId}/group`,
      {
        method: 'POST',
        body: JSON.stringify(payload),
      }
    ),

  toggleUserConfig: (
    telegramId: number,
    configUsername: string,
    panelId?: string
  ): Promise<ToggleConfigResponse> =>
    request<ToggleConfigResponse>(
      `/api/admin/users/${telegramId}/configs/${encodeURIComponent(configUsername)}/toggle`,
      {
        method: 'POST',
        body: JSON.stringify({ panelId }),
      }
    ),

  resetUserConfigUsage: (
    telegramId: number,
    configUsername: string,
    panelId?: string
  ): Promise<{ success: boolean }> =>
    request<{ success: boolean }>(
      `/api/admin/users/${telegramId}/configs/${encodeURIComponent(configUsername)}/reset-usage`,
      {
        method: 'POST',
        body: JSON.stringify({ panelId }),
      }
    ),

  revokeUserConfigSubUrl: (
    telegramId: number,
    configUsername: string,
    panelId?: string
  ): Promise<RevokeSubUrlResponse> =>
    request<RevokeSubUrlResponse>(
      `/api/admin/users/${telegramId}/configs/${encodeURIComponent(configUsername)}/revoke`,
      {
        method: 'POST',
        body: JSON.stringify({ panelId }),
      }
    ),

  syncUserConfig: (
    telegramId: number,
    configUsername: string,
    panelId?: string
  ): Promise<{ success: boolean; detail?: unknown }> =>
    request<{ success: boolean; detail?: unknown }>(
      `/api/admin/users/${telegramId}/configs/${encodeURIComponent(configUsername)}/sync`,
      {
        method: 'POST',
        body: JSON.stringify({ panelId }),
      }
    ),

  getAdminConfigUsage: (
    telegramId: number,
    configUsername: string,
    panelId?: string
  ): Promise<AdminConfigUsageResponse> => {
    const qs = panelId ? `?panelId=${encodeURIComponent(panelId)}` : '';
    return request<AdminConfigUsageResponse>(
      `/api/admin/users/${telegramId}/configs/${encodeURIComponent(configUsername)}/usage${qs}`
    );
  },

  transferAdminUserConfig: (
    telegramId: number,
    configUsername: string,
    payload: { recipient?: string; toTelegramId?: number; panelId?: string }
  ): Promise<AdminTransferConfigResponse> =>
    request<AdminTransferConfigResponse>(
      `/api/admin/users/${telegramId}/configs/${encodeURIComponent(configUsername)}/transfer`,
      {
        method: 'POST',
        body: JSON.stringify(payload),
      }
    ),

  activateAdminConfigNextPlan: (
    telegramId: number,
    configUsername: string,
    panelId?: string
  ): Promise<AdminActivateNextPlanResponse> =>
    request<AdminActivateNextPlanResponse>(
      `/api/admin/users/${telegramId}/configs/${encodeURIComponent(configUsername)}/activate-next-plan`,
      {
        method: 'POST',
        body: JSON.stringify(panelId ? { panelId } : {}),
      }
    ),

  getAdminAuditLogs: (params?: {
    actorTelegramId?: number;
    targetTelegramId?: number;
    action?: string;
    category?: string;
    search?: string;
    from?: string;
    to?: string;
    page?: number;
    limit?: number;
  }): Promise<GlobalAuditLogsResponse> => {
    const qs = new URLSearchParams();
    if (params?.actorTelegramId !== undefined)
      qs.set('actorTelegramId', String(params.actorTelegramId));
    if (params?.targetTelegramId !== undefined)
      qs.set('targetTelegramId', String(params.targetTelegramId));
    if (params?.action?.trim()) qs.set('action', params.action.trim());
    if (params?.category?.trim()) qs.set('category', params.category.trim());
    if (params?.search?.trim()) qs.set('search', params.search.trim());
    if (params?.from?.trim()) qs.set('from', params.from.trim());
    if (params?.to?.trim()) qs.set('to', params.to.trim());
    if (params?.page) qs.set('page', String(params.page));
    if (params?.limit) qs.set('limit', String(params.limit));
    const query = qs.toString();
    return request<GlobalAuditLogsResponse>(`/api/admin/audit-logs${query ? `?${query}` : ''}`);
  },

  getAdminPanels: (options?: { includeHealth?: boolean }): Promise<PanelsResponse> =>
    request<PanelsResponse>(
      options?.includeHealth === false ? '/api/admin/panels?includeHealth=0' : '/api/admin/panels'
    ),

  getAdminPanelLimits: (panelId: string, forceRefresh = false): Promise<PanelLimitsResponse> =>
    request<PanelLimitsResponse>(
      `/api/admin/panels/${encodeURIComponent(panelId)}/limits${forceRefresh ? '?refresh=1' : ''}`
    ),

  getAdminPanelRemoteServices: (
    panelId: string,
    forceRefresh = false
  ): Promise<RemotePanelServicesResponse> =>
    request<RemotePanelServicesResponse>(
      `/api/admin/panels/${encodeURIComponent(panelId)}/remote-services${forceRefresh ? '?refresh=1' : ''}`
    ),

  syncAdminPanelServices: (
    panelId: string,
    options?: { updateExistingNames?: boolean }
  ): Promise<SyncPanelServicesResponse> =>
    request<SyncPanelServicesResponse>(
      `/api/admin/panels/${encodeURIComponent(panelId)}/services/sync`,
      {
        method: 'POST',
        body: JSON.stringify(options ?? {}),
      }
    ),

  getAdminPanelTelemetry: (
    panelId: string,
    forceRefresh = false
  ): Promise<PanelTelemetryResponse> =>
    request<PanelTelemetryResponse>(
      `/api/admin/panels/${encodeURIComponent(panelId)}/telemetry${forceRefresh ? '?refresh=1' : ''}`
    ),

  adminCreateUserConfig: (
    telegramId: number,
    payload: AdminCreateConfigPayload
  ): Promise<{
    success: boolean;
    config: unknown;
    remote?: { username: string; status: string; subscriptionUrl?: string };
  }> =>
    request(`/api/admin/users/${telegramId}/configs`, {
      method: 'POST',
      body: JSON.stringify(payload),
    }),

  adminUpdateUserConfig: (
    telegramId: number,
    configUsername: string,
    payload: AdminUpdateConfigPayload
  ): Promise<{ success: boolean; remote: unknown }> =>
    request<{ success: boolean; remote: unknown }>(
      `/api/admin/users/${telegramId}/configs/${encodeURIComponent(configUsername)}`,
      {
        method: 'PATCH',
        body: JSON.stringify(payload),
      }
    ),

  adminGetConfigRenewalOptions: (
    telegramId: number,
    configUsername: string,
    panelId?: string,
    customGb?: number
  ): Promise<AdminConfigRenewalOptionsResponse> => {
    const searchParams = new URLSearchParams();
    if (panelId) searchParams.set('panelId', panelId);
    if (typeof customGb === 'number' && Number.isSafeInteger(customGb) && customGb > 0) {
      searchParams.set('customGb', String(customGb));
    }
    const qs = searchParams.toString();
    return request<AdminConfigRenewalOptionsResponse>(
      `/api/admin/users/${telegramId}/configs/${encodeURIComponent(configUsername)}/renewal-options${qs ? `?${qs}` : ''}`
    );
  },

  adminRenewUserConfig: (
    telegramId: number,
    configUsername: string,
    payload: AdminRenewConfigPayload
  ): Promise<AdminRenewConfigResponse> =>
    request<AdminRenewConfigResponse>(
      `/api/admin/users/${telegramId}/configs/${encodeURIComponent(configUsername)}/renew`,
      {
        method: 'POST',
        body: JSON.stringify(payload),
      }
    ),

  getPendingUsernameGrants: (
    includeClaimed = false
  ): Promise<{ grants: PendingUsernameGrantDto[] }> =>
    request<{ grants: PendingUsernameGrantDto[] }>(
      `/api/admin/users/pending-grants${includeClaimed ? '?includeClaimed=1' : ''}`
    ),

  createOrGrantUser: (
    payload: CreateOrGrantUserPayload
  ): Promise<{
    mode: 'existing_user' | 'created_by_id' | 'pending_username_grant';
    user?: { telegramId: number; username?: string | null; firstName?: string | null };
    grant?: PendingUsernameGrantDto;
    applied?: { balanceAdded?: number; groupAssigned?: string };
  }> =>
    request('/api/admin/users/pending-grants', {
      method: 'POST',
      body: JSON.stringify(payload),
    }),

  deletePendingUsernameGrant: (id: string): Promise<{ success: boolean; deletedId: string }> =>
    request<{ success: boolean; deletedId: string }>(
      `/api/admin/users/pending-grants/${encodeURIComponent(id)}`,
      { method: 'DELETE' }
    ),

  // ── Broadcast v2 ──
  getAdminBroadcastJobs: (): Promise<{ jobs: AdminBroadcastJobDto[] }> =>
    request<{ jobs: AdminBroadcastJobDto[] }>('/api/admin/broadcasts'),

  previewAdminBroadcastAudience: (payload: {
    audience: string;
    groupId?: string | null;
    panelId?: string | null;
    localeFilter?: string | null;
  }): Promise<{ count: number }> =>
    request<{ count: number }>('/api/admin/broadcasts/preview-audience', {
      method: 'POST',
      body: JSON.stringify(payload),
    }),

  testAdminBroadcast: (payload: {
    message: string;
    parseMode?: 'HTML' | 'Markdown' | 'plain';
    mediaType?: 'none' | 'photo' | 'video';
    mediaFileId?: string | null;
    buttons?: RichInlineButtonDto[][];
  }): Promise<{ success: boolean }> =>
    request<{ success: boolean }>('/api/admin/broadcasts/test', {
      method: 'POST',
      body: JSON.stringify(payload),
    }),

  createAdminBroadcast: (payload: {
    audience: string;
    groupId?: string | null;
    panelId?: string | null;
    localeFilter?: string | null;
    message: string;
    parseMode?: 'HTML' | 'Markdown' | 'plain';
    mediaType?: 'none' | 'photo' | 'video';
    mediaFileId?: string | null;
    buttons?: RichInlineButtonDto[][];
    disableNotification?: boolean;
    pinMessage?: boolean;
    scheduledAt?: string | null;
    idempotencyKey?: string;
  }): Promise<{ job: AdminBroadcastJobDto }> =>
    request<{ job: AdminBroadcastJobDto }>('/api/admin/broadcasts', {
      method: 'POST',
      body: JSON.stringify(payload),
    }),

  cancelAdminBroadcast: (id: string): Promise<{ success: boolean }> =>
    request<{ success: boolean }>(`/api/admin/broadcasts/${encodeURIComponent(id)}/cancel`, {
      method: 'POST',
    }),

  // ── Managed Channels & Posts ──
  getAdminChannels: (): Promise<{ channels: ManagedChannelDto[] }> =>
    request<{ channels: ManagedChannelDto[] }>('/api/admin/channels'),

  addAdminChannel: (payload: {
    chatId: string;
    title?: string;
    inviteLink?: string;
  }): Promise<{ channel: ManagedChannelDto }> =>
    request<{ channel: ManagedChannelDto }>('/api/admin/channels', {
      method: 'POST',
      body: JSON.stringify(payload),
    }),

  importForcedJoinChannels: (): Promise<{ imported: number; channels: ManagedChannelDto[] }> =>
    request<{ imported: number; channels: ManagedChannelDto[] }>(
      '/api/admin/channels/import-forced-join',
      { method: 'POST' }
    ),

  testAdminChannel: (
    id: string
  ): Promise<{ ok: boolean; canPost: boolean; title?: string; error?: string }> =>
    request(`/api/admin/channels/${encodeURIComponent(id)}/test`, { method: 'POST' }),

  deleteAdminChannel: (id: string): Promise<{ success: boolean }> =>
    request(`/api/admin/channels/${encodeURIComponent(id)}`, { method: 'DELETE' }),

  getAdminChannelPosts: (channelId?: string): Promise<{ posts: ChannelPostDto[] }> =>
    request<{ posts: ChannelPostDto[] }>(
      `/api/admin/channel-posts${channelId ? `?channelId=${encodeURIComponent(channelId)}` : ''}`
    ),

  createAdminChannelPost: (payload: {
    channelId: string;
    title?: string;
    text: string;
    parseMode?: 'HTML' | 'Markdown' | 'plain';
    mediaType?: 'none' | 'photo' | 'video';
    mediaFileId?: string | null;
    buttons?: RichInlineButtonDto[][];
    disableNotification?: boolean;
    pinMessage?: boolean;
    publishNow?: boolean;
    scheduledAt?: string | null;
  }): Promise<{ post: ChannelPostDto; delivered?: boolean; error?: string }> =>
    request<{ post: ChannelPostDto; delivered?: boolean; error?: string }>(
      '/api/admin/channel-posts',
      {
        method: 'POST',
        body: JSON.stringify(payload),
      }
    ),

  publishAdminChannelPost: (
    id: string
  ): Promise<{ post: ChannelPostDto; delivered?: boolean; error?: string }> =>
    request<{ post: ChannelPostDto; delivered?: boolean; error?: string }>(
      `/api/admin/channel-posts/${encodeURIComponent(id)}/publish`,
      { method: 'POST' }
    ),

  editAdminChannelPost: (
    id: string,
    payload: { text: string; buttons?: RichInlineButtonDto[][] }
  ): Promise<{ post: ChannelPostDto }> =>
    request<{ post: ChannelPostDto }>(`/api/admin/channel-posts/${encodeURIComponent(id)}`, {
      method: 'PATCH',
      body: JSON.stringify(payload),
    }),

  deleteAdminChannelPost: (id: string, deleteFromTelegram = true): Promise<{ success: boolean }> =>
    request<{ success: boolean }>(
      `/api/admin/channel-posts/${encodeURIComponent(id)}?deleteFromTelegram=${deleteFromTelegram ? '1' : '0'}`,
      { method: 'DELETE' }
    ),

  // ── Analytics ──
  getAdminAnalytics: (range: '7d' | '30d' | '90d' = '30d'): Promise<AdminAnalyticsResponse> =>
    request<AdminAnalyticsResponse>(`/api/admin/analytics?range=${range}`),

  // ── Native Promos & Gift Codes ──
  getAdminPromos: (params?: {
    page?: number;
    limit?: number;
    status?: string;
    type?: string;
    search?: string;
  }): Promise<AdminPromosResponse> => {
    const qs = new URLSearchParams();
    if (params?.page) qs.set('page', String(params.page));
    if (params?.limit) qs.set('limit', String(params.limit));
    if (params?.status && params.status !== 'all') qs.set('status', params.status);
    if (params?.type && params.type !== 'all') qs.set('type', params.type);
    if (params?.search?.trim()) qs.set('search', params.search.trim());
    const query = qs.toString();
    return request<AdminPromosResponse>(`/api/admin/promos${query ? `?${query}` : ''}`);
  },

  createAdminPromo: (payload: CreateAdminPromoPayload): Promise<CreateAdminPromoResponse> =>
    request<CreateAdminPromoResponse>('/api/admin/promos', {
      method: 'POST',
      body: JSON.stringify(payload),
    }),

  updateAdminPromo: (
    id: string,
    payload: UpdateAdminPromoPayload
  ): Promise<{ success: boolean; promo: AdminPromoDto }> =>
    request<{ success: boolean; promo: AdminPromoDto }>(
      `/api/admin/promos/${encodeURIComponent(id)}`,
      {
        method: 'PATCH',
        body: JSON.stringify(payload),
      }
    ),

  deleteAdminPromo: (id: string): Promise<{ success: boolean; deletedId: string; code: string }> =>
    request<{ success: boolean; deletedId: string; code: string }>(
      `/api/admin/promos/${encodeURIComponent(id)}`,
      { method: 'DELETE' }
    ),

  getAdminPromoRedemptions: (
    id: string,
    page = 1,
    limit = 15
  ): Promise<AdminPromoRedemptionsResponse> =>
    request<AdminPromoRedemptionsResponse>(
      `/api/admin/promos/${encodeURIComponent(id)}/redemptions?page=${page}&limit=${limit}`
    ),

  // ── Native Seasonal / Catalog Discounts ──
  getAdminDiscounts: (): Promise<AdminCatalogDiscountsResponse> =>
    request<AdminCatalogDiscountsResponse>('/api/admin/discounts'),

  createAdminDiscount: (
    payload: CreateAdminCatalogDiscountPayload
  ): Promise<{ success: boolean; discount: AdminCatalogDiscountDto }> =>
    request<{ success: boolean; discount: AdminCatalogDiscountDto }>('/api/admin/discounts', {
      method: 'POST',
      body: JSON.stringify(payload),
    }),

  updateAdminDiscount: (
    id: string,
    payload: UpdateAdminCatalogDiscountPayload
  ): Promise<{ success: boolean; discount: AdminCatalogDiscountDto }> =>
    request<{ success: boolean; discount: AdminCatalogDiscountDto }>(
      `/api/admin/discounts/${encodeURIComponent(id)}`,
      {
        method: 'PATCH',
        body: JSON.stringify(payload),
      }
    ),

  deleteAdminDiscount: (id: string): Promise<{ success: boolean; deletedId: string }> =>
    request<{ success: boolean; deletedId: string }>(
      `/api/admin/discounts/${encodeURIComponent(id)}`,
      { method: 'DELETE' }
    ),

  // ── Cleanup Center ──
  getCleanupPreview: (params: {
    statuses?: string;
    minDaysExpired?: number;
    panelId?: string;
    excludeVipGroups?: boolean;
  }): Promise<{
    candidates: CleanupExpiredCandidateDto[];
    totalBytesFreed: number;
    settings: Record<string, string>;
  }> => {
    const qs = new URLSearchParams();
    if (params.statuses) qs.set('statuses', params.statuses);
    if (params.minDaysExpired !== undefined)
      qs.set('minDaysExpired', String(params.minDaysExpired));
    if (params.panelId) qs.set('panelId', params.panelId);
    if (params.excludeVipGroups) qs.set('excludeVipGroups', '1');
    const query = qs.toString();
    return request(`/api/admin/cleanup/expired-preview${query ? `?${query}` : ''}`);
  },

  executeCleanupExpired: (payload: {
    configIds: string[];
    verifyLivePanel?: boolean;
  }): Promise<{ deleted: number; skipped: number; failed: number }> =>
    request('/api/admin/cleanup/expired-execute', {
      method: 'POST',
      body: JSON.stringify(payload),
      timeoutMs: 120_000,
    }),

  updateCleanupSettings: (payload: Record<string, string>): Promise<{ success: boolean }> =>
    request('/api/admin/cleanup/settings', {
      method: 'PATCH',
      body: JSON.stringify(payload),
    }),

  getCleanupOrphans: (
    status = 'open'
  ): Promise<{ issues: OrphanIssueDto[]; summary?: OrphanQueueSummaryDto }> =>
    request(`/api/admin/cleanup/orphans?status=${encodeURIComponent(status)}`),

  getCleanupOrphanSnapshot: (
    id: string
  ): Promise<{
    snapshot: RemoteOrphanSnapshotDto | null;
    noteSuggestedOwner: OrphanUserSummaryDto | null;
  }> => request(`/api/admin/cleanup/orphans/${encodeURIComponent(id)}/snapshot`),

  scanCleanupOrphans: (): Promise<{
    scanned: number;
    issues: OrphanIssueDto[];
    summary?: OrphanQueueSummaryDto;
    failedPanels?: string[];
  }> => request('/api/admin/cleanup/orphans/scan', { method: 'POST', timeoutMs: 90_000 }),

  resolveCleanupOrphan: (
    id: string,
    payload: { action: 'bind' | 'ignore' | 'reopen' | 'delete'; targetTelegramId?: number }
  ): Promise<{ success: boolean }> =>
    request(`/api/admin/cleanup/orphans/${encodeURIComponent(id)}/resolve`, {
      method: 'POST',
      body: JSON.stringify(payload),
    }),

  bulkResolveCleanupOrphans: (payload: {
    ids: string[];
    action: 'ignore' | 'reopen' | 'delete';
  }): Promise<{ succeeded: number; skipped: number; failed: number }> =>
    request('/api/admin/cleanup/orphans/bulk-resolve', {
      method: 'POST',
      body: JSON.stringify(payload),
      timeoutMs: 90_000,
    }),

  establishCleanupOrphanBaseline: (): Promise<{
    remoteTotal: number;
    alreadyBound: number;
    ignoredUnbound: number;
  }> => request('/api/admin/cleanup/orphans/baseline', { method: 'POST', timeoutMs: 90_000 }),

  cleanAllLocalMissingOrphans: (): Promise<{
    removed: number;
    reappeared: number;
    failed: number;
  }> =>
    request('/api/admin/cleanup/orphans/clean-local-missing', {
      method: 'POST',
      timeoutMs: 90_000,
    }),

  getCleanupManualReview: (): Promise<{ intents: ManualReviewIntentDto[] }> =>
    request('/api/admin/cleanup/manual-review'),

  resolveCleanupManualReview: (
    intentId: string,
    payload: { resolution: 'complete' | 'refund_release'; note?: string }
  ): Promise<{ success: boolean; result?: unknown }> =>
    request(`/api/admin/cleanup/manual-review/${encodeURIComponent(intentId)}/resolve`, {
      method: 'POST',
      body: JSON.stringify(payload),
    }),

  runCleanupDataPrune: (): Promise<{
    success: boolean;
    summary: Record<string, number>;
    totalDeleted: number;
  }> => request('/api/admin/cleanup/prune', { method: 'POST', timeoutMs: 90_000 }),

  createAdminPanel: (payload: CreatePanelPayload): Promise<CreatePanelResponse> =>
    request<CreatePanelResponse>('/api/admin/panels', {
      method: 'POST',
      body: JSON.stringify(payload),
    }),

  updateAdminPanel: (panelId: string, payload: UpdatePanelPayload): Promise<{ success: boolean }> =>
    request<{ success: boolean }>(`/api/admin/panels/${encodeURIComponent(panelId)}`, {
      method: 'PATCH',
      body: JSON.stringify(payload),
    }),

  toggleAdminPanel: (panelId: string, enabled: boolean): Promise<TogglePanelResponse> =>
    request<TogglePanelResponse>(`/api/admin/panels/${encodeURIComponent(panelId)}/toggle`, {
      method: 'POST',
      body: JSON.stringify({ enabled }),
    }),

  setDefaultAdminPanel: (panelId: string): Promise<{ success: boolean }> =>
    request<{ success: boolean }>(`/api/admin/panels/${encodeURIComponent(panelId)}/default`, {
      method: 'POST',
    }),

  deleteAdminPanel: (panelId: string): Promise<{ success: boolean }> =>
    request<{ success: boolean }>(`/api/admin/panels/${encodeURIComponent(panelId)}`, {
      method: 'DELETE',
    }),

  testAdminPanel: (panelId: string): Promise<TestPanelResponse> =>
    request<TestPanelResponse>(`/api/admin/panels/${encodeURIComponent(panelId)}/test`, {
      method: 'POST',
    }),

  testAllAdminPanels: (): Promise<TestAllPanelsResponse> =>
    request<TestAllPanelsResponse>('/api/admin/panels/test-all', {
      method: 'POST',
    }),

  addAdminPanelService: (
    panelId: string,
    payload: AddPanelServicePayload
  ): Promise<{ success: boolean }> =>
    request<{ success: boolean }>(`/api/admin/panels/${encodeURIComponent(panelId)}/services`, {
      method: 'POST',
      body: JSON.stringify(payload),
    }),

  updateAdminPanelService: (
    panelId: string,
    serviceId: number,
    payload: UpdatePanelServicePayload
  ): Promise<{ success: boolean }> =>
    request<{ success: boolean }>(
      `/api/admin/panels/${encodeURIComponent(panelId)}/services/${serviceId}`,
      {
        method: 'PATCH',
        body: JSON.stringify(payload),
      }
    ),

  setDefaultAdminPanelService: (
    panelId: string,
    serviceId: number
  ): Promise<{ success: boolean }> =>
    request<{ success: boolean }>(
      `/api/admin/panels/${encodeURIComponent(panelId)}/services/${serviceId}/default`,
      {
        method: 'POST',
      }
    ),

  setCustomTargetAdminPanelService: (
    panelId: string,
    serviceId: number
  ): Promise<{ success: boolean }> =>
    request<{ success: boolean }>(
      `/api/admin/panels/${encodeURIComponent(panelId)}/services/${serviceId}/custom-target`,
      {
        method: 'POST',
      }
    ),

  deleteAdminPanelService: (panelId: string, serviceId: number): Promise<{ success: boolean }> =>
    request<{ success: boolean }>(
      `/api/admin/panels/${encodeURIComponent(panelId)}/services/${serviceId}`,
      {
        method: 'DELETE',
      }
    ),

  // Admin Packages, Categories & Custom Pricing API
  getAdminPackages: (params?: {
    includeDisabled?: boolean;
    categoryId?: string;
    panelId?: string;
  }): Promise<AdminPackagesResponse> => {
    const search = new URLSearchParams();
    if (params?.includeDisabled !== undefined) {
      search.set('includeDisabled', String(params.includeDisabled));
    }
    if (params?.categoryId) {
      search.set('categoryId', params.categoryId);
    }
    if (params?.panelId) {
      search.set('panelId', params.panelId);
    }
    const qs = search.toString();
    return request<AdminPackagesResponse>(`/api/admin/packages${qs ? `?${qs}` : ''}`);
  },

  createAdminPackage: (payload: CreateAdminPackagePayload): Promise<AdminPackageMutationResponse> =>
    request<AdminPackageMutationResponse>('/api/admin/packages', {
      method: 'POST',
      body: JSON.stringify(payload),
    }),

  updateAdminPackage: (
    id: string,
    payload: UpdateAdminPackagePayload
  ): Promise<AdminPackageMutationResponse> =>
    request<AdminPackageMutationResponse>(`/api/admin/packages/${encodeURIComponent(id)}`, {
      method: 'PATCH',
      body: JSON.stringify(payload),
    }),

  toggleAdminPackage: (id: string, enabled?: boolean): Promise<AdminPackageMutationResponse> =>
    request<AdminPackageMutationResponse>(`/api/admin/packages/${encodeURIComponent(id)}/toggle`, {
      method: 'POST',
      body: JSON.stringify(enabled === undefined ? {} : { enabled }),
    }),

  cloneAdminPackage: (id: string, name?: string): Promise<AdminPackageMutationResponse> =>
    request<AdminPackageMutationResponse>(`/api/admin/packages/${encodeURIComponent(id)}/clone`, {
      method: 'POST',
      body: JSON.stringify(name ? { name } : {}),
    }),

  reorderAdminPackages: (orderedIds: string[]): Promise<AdminPackageReorderResponse> =>
    request<AdminPackageReorderResponse>('/api/admin/packages/reorder', {
      method: 'POST',
      body: JSON.stringify({ orderedIds }),
    }),

  deleteAdminPackage: (id: string): Promise<AdminPackageDeleteResponse> =>
    request<AdminPackageDeleteResponse>(`/api/admin/packages/${encodeURIComponent(id)}`, {
      method: 'DELETE',
    }),

  updateAdminPackagePolicies: (
    payload: Partial<AdminPackagePoliciesDto>
  ): Promise<{ policies: AdminPackagePoliciesDto }> =>
    request<{ policies: AdminPackagePoliciesDto }>('/api/admin/packages/policies', {
      method: 'PUT',
      body: JSON.stringify(payload),
    }),

  getAdminCategories: (includeDisabled = true): Promise<AdminCategoriesResponse> =>
    request<AdminCategoriesResponse>(
      `/api/admin/categories?includeDisabled=${String(includeDisabled)}`
    ),

  createAdminCategory: (
    payload: CreateAdminCategoryPayload
  ): Promise<AdminCategoryMutationResponse> =>
    request<AdminCategoryMutationResponse>('/api/admin/categories', {
      method: 'POST',
      body: JSON.stringify(payload),
    }),

  updateAdminCategory: (
    id: string,
    payload: UpdateAdminCategoryPayload
  ): Promise<AdminCategoryMutationResponse> =>
    request<AdminCategoryMutationResponse>(`/api/admin/categories/${encodeURIComponent(id)}`, {
      method: 'PATCH',
      body: JSON.stringify(payload),
    }),

  toggleAdminCategory: (id: string, enabled?: boolean): Promise<AdminCategoryMutationResponse> =>
    request<AdminCategoryMutationResponse>(
      `/api/admin/categories/${encodeURIComponent(id)}/toggle`,
      {
        method: 'POST',
        body: JSON.stringify(enabled === undefined ? {} : { enabled }),
      }
    ),

  reorderAdminCategories: (orderedIds: string[]): Promise<{ categories: AdminCategoryDto[] }> =>
    request<{ categories: AdminCategoryDto[] }>('/api/admin/categories/reorder', {
      method: 'POST',
      body: JSON.stringify({ orderedIds }),
    }),

  deleteAdminCategory: (id: string): Promise<AdminCategoryDeleteResponse> =>
    request<AdminCategoryDeleteResponse>(`/api/admin/categories/${encodeURIComponent(id)}`, {
      method: 'DELETE',
    }),

  getAdminCustomPricing: (): Promise<AdminCustomPricingResponse> =>
    request<AdminCustomPricingResponse>('/api/admin/pricing/custom'),

  updateAdminCustomPricingSettings: (
    payload: UpdateCustomPricingSettingsPayload
  ): Promise<{ settings: CustomPricingSettingsDto }> =>
    request<{ settings: CustomPricingSettingsDto }>('/api/admin/pricing/custom/settings', {
      method: 'PUT',
      body: JSON.stringify(payload),
    }),

  createAdminVolumeTier: (payload: CreateVolumeTierPayload): Promise<VolumeTierMutationResponse> =>
    request<VolumeTierMutationResponse>('/api/admin/pricing/custom/tiers', {
      method: 'POST',
      body: JSON.stringify(payload),
    }),

  updateAdminVolumeTier: (
    id: string,
    payload: UpdateVolumeTierPayload
  ): Promise<VolumeTierMutationResponse> =>
    request<VolumeTierMutationResponse>(
      `/api/admin/pricing/custom/tiers/${encodeURIComponent(id)}`,
      {
        method: 'PATCH',
        body: JSON.stringify(payload),
      }
    ),

  deleteAdminVolumeTier: (
    id: string
  ): Promise<{ deletedId: string; tiers: VolumePricingTierDto[] }> =>
    request<{ deletedId: string; tiers: VolumePricingTierDto[] }>(
      `/api/admin/pricing/custom/tiers/${encodeURIComponent(id)}`,
      {
        method: 'DELETE',
      }
    ),

  createAdminPriceOverride: (
    payload: CreatePriceOverridePayload
  ): Promise<PriceOverrideMutationResponse> =>
    request<PriceOverrideMutationResponse>('/api/admin/pricing/custom/overrides', {
      method: 'POST',
      body: JSON.stringify(payload),
    }),

  reorderAdminPriceOverrides: (
    orderedIds: string[]
  ): Promise<{ overrides: CustomPriceOverrideDto[] }> =>
    request<{ overrides: CustomPriceOverrideDto[] }>(
      '/api/admin/pricing/custom/overrides/reorder',
      {
        method: 'POST',
        body: JSON.stringify({ orderedIds }),
      }
    ),

  updateAdminPriceOverride: (
    id: string,
    payload: UpdatePriceOverridePayload
  ): Promise<PriceOverrideMutationResponse> =>
    request<PriceOverrideMutationResponse>(
      `/api/admin/pricing/custom/overrides/${encodeURIComponent(id)}`,
      {
        method: 'PATCH',
        body: JSON.stringify(payload),
      }
    ),

  deleteAdminPriceOverride: (
    id: string
  ): Promise<{ deletedId: string; overrides: CustomPriceOverrideDto[] }> =>
    request<{ deletedId: string; overrides: CustomPriceOverrideDto[] }>(
      `/api/admin/pricing/custom/overrides/${encodeURIComponent(id)}`,
      {
        method: 'DELETE',
      }
    ),

  simulateAdminCustomQuote: (
    gbAmount: number,
    durationDays: number
  ): Promise<AdminPricingQuoteResponse> =>
    request<AdminPricingQuoteResponse>('/api/admin/pricing/custom/quote', {
      method: 'POST',
      body: JSON.stringify({ gbAmount, durationDays }),
    }),

  // Purchase Gifts & Early-Renewal Incentives
  getAdminPurchaseGifts: (): Promise<AdminPurchaseGiftsResponse> =>
    request<AdminPurchaseGiftsResponse>('/api/admin/purchase-gifts'),

  createAdminPurchaseGift: (
    payload: CreateAdminPurchaseGiftPayload
  ): Promise<{ gift: AdminPurchaseGiftDto }> =>
    request<{ gift: AdminPurchaseGiftDto }>('/api/admin/purchase-gifts', {
      method: 'POST',
      body: JSON.stringify(payload),
    }),

  updateAdminPurchaseGift: (
    id: string,
    payload: UpdateAdminPurchaseGiftPayload
  ): Promise<{ gift: AdminPurchaseGiftDto }> =>
    request<{ gift: AdminPurchaseGiftDto }>(`/api/admin/purchase-gifts/${encodeURIComponent(id)}`, {
      method: 'PATCH',
      body: JSON.stringify(payload),
    }),

  deleteAdminPurchaseGift: (id: string): Promise<{ success: boolean; deletedId: string }> =>
    request<{ success: boolean; deletedId: string }>(
      `/api/admin/purchase-gifts/${encodeURIComponent(id)}`,
      { method: 'DELETE' }
    ),

  // Referral Anti-Fraud Queue & Settings
  getAdminReferralFraud: (params?: {
    status?: string;
    page?: number;
    limit?: number;
  }): Promise<AdminReferralFraudResponse> => {
    const sp = new URLSearchParams();
    if (params?.status) sp.set('status', params.status);
    if (params?.page) sp.set('page', String(params.page));
    if (params?.limit) sp.set('limit', String(params.limit));
    const qs = sp.toString();
    return request<AdminReferralFraudResponse>(`/api/admin/referral-fraud${qs ? `?${qs}` : ''}`);
  },

  updateAdminReferralFraudSettings: (
    payload: Partial<AdminReferralFraudSettingsDto>
  ): Promise<{ settings: AdminReferralFraudSettingsDto }> =>
    request<{ settings: AdminReferralFraudSettingsDto }>('/api/admin/referral-fraud/settings', {
      method: 'PUT',
      body: JSON.stringify(payload),
    }),

  approveAdminReferralFraudFlag: (
    id: string,
    unsuspendReferrer = true
  ): Promise<{ success: boolean; approved: boolean; creditedAmount: number }> =>
    request<{ success: boolean; approved: boolean; creditedAmount: number }>(
      `/api/admin/referral-fraud/${encodeURIComponent(id)}/approve`,
      {
        method: 'POST',
        body: JSON.stringify({ unsuspendReferrer }),
      }
    ),

  rejectAdminReferralFraudFlag: (id: string): Promise<{ success: boolean; rejected: boolean }> =>
    request<{ success: boolean; rejected: boolean }>(
      `/api/admin/referral-fraud/${encodeURIComponent(id)}/reject`,
      { method: 'POST' }
    ),

  setAdminUserCardPolicy: (
    telegramId: number,
    policy: 'allow' | 'block' | null
  ): Promise<{ success: boolean; cardPaymentPolicy: 'allow' | 'block' | null }> =>
    request<{ success: boolean; cardPaymentPolicy: 'allow' | 'block' | null }>(
      `/api/admin/users/${telegramId}/card-policy`,
      {
        method: 'PATCH',
        body: JSON.stringify({ policy }),
      }
    ),

  // User Portal API
  getUserProfile: (): Promise<UserProfileResponse> =>
    request<UserProfileResponse>('/api/user/profile'),

  checkUserForcedJoin: (
    action: 'any' | 'trial' | 'purchase' = 'any'
  ): Promise<ForcedJoinCheckResponse> =>
    request<ForcedJoinCheckResponse>('/api/user/forced-join/check', {
      method: 'POST',
      body: JSON.stringify({ action }),
    }),

  getUserBootstrap: (): Promise<UserBootstrapResponse> =>
    request<UserBootstrapResponse>('/api/user/bootstrap'),

  getUserConfigs: (): Promise<UserConfigsResponse> =>
    request<UserConfigsResponse>('/api/user/configs'),

  getUserPackages: (): Promise<UserPackagesResponse> =>
    request<UserPackagesResponse>('/api/user/packages'),

  getUserTransactions: (
    page = 1,
    limit = 10,
    filter: TransactionFilterType = 'all'
  ): Promise<UserTransactionsResponse> => {
    const params = new URLSearchParams({ page: String(page), limit: String(limit) });
    if (filter && filter !== 'all') {
      params.set('type', filter);
    }
    return request<UserTransactionsResponse>(`/api/user/transactions?${params.toString()}`);
  },

  getUserReceipts: (page = 1, limit = 10): Promise<UserReceiptsResponse> =>
    request<UserReceiptsResponse>(`/api/user/receipts?page=${page}&limit=${limit}`),

  prepareUserTopup: (amount: number): Promise<PrepareTopupResponse> =>
    request<PrepareTopupResponse>('/api/user/topup/prepare', {
      method: 'POST',
      body: JSON.stringify({ amount }),
    }),

  submitUserTopupReceipt: (payload: {
    amount: number;
    cardId?: string;
    cardNumber?: string;
    paymentOrderId?: string;
    fileBase64: string;
    fileName?: string;
  }): Promise<SubmitTopupReceiptResponse> =>
    request<SubmitTopupReceiptResponse>('/api/user/topup/receipt', {
      method: 'POST',
      body: JSON.stringify(payload),
      timeoutMs: 90_000,
    }),

  createUserForAppOrder: (amount: number): Promise<CreateForAppOrderResponse> =>
    request<CreateForAppOrderResponse>('/api/user/topup/forapp-order', {
      method: 'POST',
      body: JSON.stringify({ amount }),
    }),

  createUserNowPaymentsOrder: (amount: number): Promise<CreateNowPaymentsOrderResponse> =>
    request<CreateNowPaymentsOrderResponse>('/api/user/topup/nowpayments-order', {
      method: 'POST',
      body: JSON.stringify({ amount }),
    }),

  checkUserPaymentOrderStatus: (
    orderId: string,
    options?: { npPaymentId?: string }
  ): Promise<CheckPaymentOrderStatusResponse> => {
    const qs = options?.npPaymentId
      ? `?npPaymentId=${encodeURIComponent(options.npPaymentId)}`
      : '';
    return request<CheckPaymentOrderStatusResponse>(
      `/api/user/topup/orders/${encodeURIComponent(orderId)}/status${qs}`
    );
  },

  cancelUserPaymentOrder: (orderId: string): Promise<CancelPaymentOrderResponse> =>
    request<CancelPaymentOrderResponse>(
      `/api/user/topup/orders/${encodeURIComponent(orderId)}/cancel`,
      {
        method: 'POST',
      }
    ),

  previewWalletTransfer: (recipient: string): Promise<WalletTransferPreviewResponse> =>
    request<WalletTransferPreviewResponse>('/api/user/wallet/transfer/preview', {
      method: 'POST',
      body: JSON.stringify({ recipient }),
    }),

  executeWalletTransfer: (payload: {
    recipient?: string;
    toTelegramId?: number;
    amount: number;
    note?: string;
  }): Promise<WalletTransferResponse> =>
    request<WalletTransferResponse>('/api/user/wallet/transfer', {
      method: 'POST',
      body: JSON.stringify(payload),
    }),

  getUserTrialStatus: (): Promise<UserTrialStatus> =>
    request<UserTrialStatus>('/api/user/trial/status'),

  claimUserTrial: (): Promise<TrialClaimResponse> =>
    request<TrialClaimResponse>('/api/user/trial/claim', {
      method: 'POST',
    }),

  getUserWheelStatus: (): Promise<LuckyWheelStatusResponse> =>
    request<LuckyWheelStatusResponse>('/api/user/wheel/status'),

  spinUserWheel: (): Promise<LuckyWheelSpinResponse> =>
    request<LuckyWheelSpinResponse>('/api/user/wheel/spin', {
      method: 'POST',
    }),

  getUserQuote: (gb: number, days: number): Promise<CustomVolumeQuoteResponse> =>
    request<CustomVolumeQuoteResponse>(`/api/user/quote?gb=${gb}&days=${days}`),

  createCheckout: (payload: CreateCheckoutPayload): Promise<UserCheckoutResponse> =>
    request<UserCheckoutResponse>('/api/user/checkout', {
      method: 'POST',
      body: JSON.stringify(payload),
    }),

  confirmCheckout: (checkoutId: string): Promise<UserConfirmCheckoutResponse> =>
    request<UserConfirmCheckoutResponse>(
      `/api/user/checkout/${encodeURIComponent(checkoutId)}/confirm`,
      {
        method: 'POST',
      }
    ),

  toggleAutoRenew: (
    configId: string,
    enabled: boolean,
    packageId?: string,
    price?: number,
    custom?: { gb: number; days: number }
  ): Promise<ToggleAutoRenewResponse> =>
    request<ToggleAutoRenewResponse>(
      `/api/user/configs/${encodeURIComponent(configId)}/auto-renew`,
      {
        method: 'POST',
        body: JSON.stringify({ enabled, packageId, price, ...(custom ? { custom } : {}) }),
      }
    ),

  toggleConfigStatus: (
    configId: string,
    status?: 'active' | 'disabled'
  ): Promise<ToggleConfigStatusResponse> =>
    request<ToggleConfigStatusResponse>(
      `/api/user/configs/${encodeURIComponent(configId)}/toggle-status`,
      {
        method: 'POST',
        body: JSON.stringify({ status }),
      }
    ),

  revokeConfigLink: (configId: string): Promise<RevokeConfigResponse> =>
    request<RevokeConfigResponse>(`/api/user/configs/${encodeURIComponent(configId)}/revoke`, {
      method: 'POST',
    }),

  updateConfigLabel: (configId: string, label: string | null): Promise<UpdateConfigLabelResponse> =>
    request<UpdateConfigLabelResponse>(`/api/user/configs/${encodeURIComponent(configId)}/label`, {
      method: 'PATCH',
      body: JSON.stringify({ label }),
    }),

  refreshConfigStats: (configId: string): Promise<RefreshConfigResponse> =>
    request<RefreshConfigResponse>(`/api/user/configs/${encodeURIComponent(configId)}/refresh`, {
      method: 'POST',
    }),

  syncAllUserConfigs: (): Promise<SyncAllConfigsResponse> =>
    request<SyncAllConfigsResponse>('/api/user/configs/sync-all', {
      method: 'POST',
    }),

  claimUserSubLink: (subUrl: string): Promise<ClaimSubLinkResponse> =>
    request<ClaimSubLinkResponse>('/api/user/configs/claim', {
      method: 'POST',
      body: JSON.stringify({ subUrl }),
    }),

  getUserConfigUsage: (configId: string): Promise<UserConfigUsageResponse> =>
    request<UserConfigUsageResponse>(`/api/user/configs/${encodeURIComponent(configId)}/usage`),

  activateUserConfigNextPlan: (configId: string): Promise<ActivateNextPlanResponse> =>
    request<ActivateNextPlanResponse>(
      `/api/user/configs/${encodeURIComponent(configId)}/activate-next-plan`,
      { method: 'POST' }
    ),

  getUserConfigRefundQuote: (configId: string): Promise<ConfigRefundQuoteResponse> =>
    request<ConfigRefundQuoteResponse>(
      `/api/user/configs/${encodeURIComponent(configId)}/refund-quote`
    ),

  deleteUserConfig: (configId: string, withRefund = false): Promise<ConfigDeleteResponse> =>
    request<ConfigDeleteResponse>(`/api/user/configs/${encodeURIComponent(configId)}/delete`, {
      method: 'POST',
      body: JSON.stringify({ withRefund }),
    }),

  previewUserConfigTransfer: (
    configId: string,
    recipient: string
  ): Promise<ConfigTransferPreviewResponse> =>
    request<ConfigTransferPreviewResponse>(
      `/api/user/configs/${encodeURIComponent(configId)}/transfer/preview`,
      {
        method: 'POST',
        body: JSON.stringify({ recipient }),
      }
    ),

  transferUserConfig: (
    configId: string,
    payload: { recipient?: string; toTelegramId?: number }
  ): Promise<ConfigTransferResponse> =>
    request<ConfigTransferResponse>(`/api/user/configs/${encodeURIComponent(configId)}/transfer`, {
      method: 'POST',
      body: JSON.stringify(payload),
    }),

  getRenewalOptions: (configId: string): Promise<UserRenewalOptionsResponse> =>
    request<UserRenewalOptionsResponse>(
      `/api/user/configs/${encodeURIComponent(configId)}/renewal-options`
    ),

  getUserAddonOptions: (configId: string): Promise<UserAddonOptionsResponse> =>
    request<UserAddonOptionsResponse>(
      `/api/user/configs/${encodeURIComponent(configId)}/addon-options`
    ),

  quotePromo: (payload: {
    code: string;
    packageId?: string;
    isRenewal?: boolean;
    custom?: { gb: number; days: number };
  }): Promise<PromoQuoteResponse> =>
    request<PromoQuoteResponse>('/api/user/promo/quote', {
      method: 'POST',
      body: JSON.stringify(payload),
    }),

  redeemGiftPromo: (code: string): Promise<PromoRedeemResponse> =>
    request<PromoRedeemResponse>('/api/user/promo/redeem', {
      method: 'POST',
      body: JSON.stringify({ code }),
    }),

  // ── Unified Telegram Report Group, Daily Report & Auto Backup ──
  getAdminReportGroup: (): Promise<{
    config: AdminReportGroupConfigDto;
    canSendBackupNow?: boolean;
  }> =>
    request<{ config: AdminReportGroupConfigDto; canSendBackupNow?: boolean }>(
      '/api/admin/report-group'
    ),

  updateAdminReportGroup: (
    payload: UpdateAdminReportGroupPayload
  ): Promise<{
    config: AdminReportGroupConfigDto;
    autoCreate?: Omit<AdminReportGroupAutoCreateResult, 'config'>;
  }> =>
    request<{
      config: AdminReportGroupConfigDto;
      autoCreate?: Omit<AdminReportGroupAutoCreateResult, 'config'>;
    }>('/api/admin/report-group', {
      method: 'PUT',
      body: JSON.stringify(payload),
    }),

  autoCreateAdminReportGroupTopics: (
    payload: { forceRecreate?: boolean; locale?: 'fa' | 'en' } = {}
  ): Promise<AdminReportGroupAutoCreateResult> =>
    request<AdminReportGroupAutoCreateResult>('/api/admin/report-group/auto-create-topics', {
      method: 'POST',
      body: JSON.stringify(payload),
      timeoutMs: 30_000,
    }),

  testAdminReportGroupTopic: (
    topic: AdminReportTopicKey | 'connection',
    locale?: 'fa' | 'en'
  ): Promise<{ ok: boolean; error?: string }> =>
    request<{ ok: boolean; error?: string }>('/api/admin/report-group/test', {
      method: 'POST',
      body: JSON.stringify({ topic, ...(locale ? { locale } : {}) }),
    }),

  sendAdminDailyReportNow: (): Promise<{ sent: boolean; metrics: unknown }> =>
    request<{ sent: boolean; metrics: unknown }>('/api/admin/report-group/send-daily-now', {
      method: 'POST',
      timeoutMs: 45_000,
    }),

  sendAdminBackupNow: (locale?: 'fa' | 'en'): Promise<AdminSendBackupNowResult> =>
    request<AdminSendBackupNowResult>('/api/admin/report-group/send-backup-now', {
      method: 'POST',
      body: JSON.stringify(locale ? { locale } : {}),
      timeoutMs: 150_000,
    }),

  getAdminTutorials: (): Promise<AdminTutorialsResponse> =>
    request<AdminTutorialsResponse>('/api/admin/tutorials'),

  updateAdminTutorials: (
    payload: DeviceTutorialAppDto[] | UpdateAdminTutorialsPayload
  ): Promise<AdminTutorialsResponse> =>
    request<AdminTutorialsResponse>('/api/admin/tutorials', {
      method: 'PUT',
      body: JSON.stringify(Array.isArray(payload) ? { tutorials: payload } : payload),
    }),

  resetAdminTutorials: (): Promise<AdminTutorialsResponse> =>
    request<AdminTutorialsResponse>('/api/admin/tutorials/reset', {
      method: 'POST',
    }),

  getUserTutorials: (): Promise<UserTutorialsResponse> =>
    request<UserTutorialsResponse>('/api/user/tutorials'),

  // ── v0.9.6 Bot Texts & Buttons Editor ──
  getAdminBotTexts: (params: AdminBotTextsQueryParams = {}): Promise<AdminBotTextsResponse> => {
    const qs = new URLSearchParams();
    if (params.locale) qs.set('locale', params.locale);
    if (params.kind) qs.set('kind', params.kind);
    if (params.audience) qs.set('audience', params.audience);
    if (params.category) qs.set('category', params.category);
    if (params.filter) qs.set('filter', params.filter);
    if (params.search?.trim()) qs.set('search', params.search.trim());
    if (params.page && params.page > 1) qs.set('page', String(params.page));
    if (params.limit) qs.set('limit', String(params.limit));
    const query = qs.toString();
    return request<AdminBotTextsResponse>(`/api/admin/bot-texts${query ? `?${query}` : ''}`);
  },

  getAdminBotTextItem: (
    key: string,
    locale: 'fa' | 'en'
  ): Promise<{ ok: boolean; item: BotTextItemDto }> =>
    request<{ ok: boolean; item: BotTextItemDto }>(
      `/api/admin/bot-texts/${encodeURIComponent(key)}?locale=${encodeURIComponent(locale)}`
    ),

  updateAdminBotText: (
    key: string,
    payload: { locale: 'fa' | 'en'; value: string }
  ): Promise<{ ok: boolean; item: BotTextItemDto }> =>
    request<{ ok: boolean; item: BotTextItemDto }>(
      `/api/admin/bot-texts/${encodeURIComponent(key)}`,
      {
        method: 'PUT',
        body: JSON.stringify(payload),
      }
    ),

  resetAdminBotText: (
    key: string,
    locale: 'fa' | 'en'
  ): Promise<{ ok: boolean; item: BotTextItemDto }> =>
    request<{ ok: boolean; item: BotTextItemDto }>(
      `/api/admin/bot-texts/${encodeURIComponent(key)}?locale=${encodeURIComponent(locale)}`,
      {
        method: 'DELETE',
      }
    ),
};
