export const queryKeys = {
  stats: ['admin', 'stats'] as const,
  modulesSummary: ['admin', 'modules', 'summary'] as const,
  receipts: (
    params?:
      | {
          page?: number;
          limit?: number;
          status?: string;
          source?: string;
          search?: string;
        }
      | number
  ) => ['admin', 'receipts', params] as const,
  receiptSettings: ['admin', 'receipts', 'settings'] as const,
  bankCards: ['admin', 'bankCards'] as const,
  paymentGateways: ['admin', 'paymentGateways'] as const,
  forcedJoin: ['admin', 'forcedJoin'] as const,
  userGroups: ['admin', 'userGroups'] as const,
  bulkGiftJobs: (page?: number) => ['admin', 'bulkGiftJobs', page ?? 1] as const,
  forappDeposits: (params?: { page?: number; status?: string; search?: string }) =>
    ['admin', 'forappDeposits', params ?? { page: 1, status: 'unmatched' }] as const,
  users: (page?: number, search?: string, filter?: string, sort?: string) =>
    ['admin', 'users', { page, search, filter, sort }] as const,
  userDossier: (telegramId: number) => ['admin', 'userDossier', telegramId] as const,
  adminConfigUsage: (telegramId: number, configUsername: string, panelId?: string) =>
    ['admin', 'configUsage', telegramId, configUsername, panelId ?? ''] as const,
  auditLogs: (params?: Record<string, unknown>) => ['admin', 'auditLogs', params ?? {}] as const,
  adminConfigRenewalOptions: (
    telegramId: number,
    configUsername: string,
    panelId?: string,
    customGb?: number
  ) =>
    [
      'admin',
      'configRenewalOptions',
      telegramId,
      configUsername,
      panelId ?? '',
      customGb ?? null,
    ] as const,
  panels: ['admin', 'panels'] as const,
  panelsLite: ['admin', 'panels', 'lite'] as const,
  panelLimits: (panelId: string) => ['admin', 'panelLimits', panelId] as const,
  panelRemoteServices: (panelId: string) => ['admin', 'panelRemoteServices', panelId] as const,
  panelTelemetry: (panelId: string) => ['admin', 'panelTelemetry', panelId] as const,
  pendingGrants: ['admin', 'pendingGrants'] as const,
  packages: (filters?: { includeDisabled?: boolean; categoryId?: string; panelId?: string }) =>
    filters ? (['admin', 'packages', filters] as const) : (['admin', 'packages'] as const),
  categories: (includeDisabled = true) => ['admin', 'categories', { includeDisabled }] as const,
  customPricing: ['admin', 'pricing', 'custom'] as const,
  broadcasts: ['admin', 'broadcasts'] as const,
  channels: ['admin', 'channels'] as const,
  channelPosts: (channelId?: string) => ['admin', 'channelPosts', channelId ?? 'all'] as const,
  analytics: (range: '7d' | '30d' | '90d') => ['admin', 'analytics', range] as const,
  cleanupExpired: (params: Record<string, unknown>) =>
    ['admin', 'cleanup', 'expired', params] as const,
  cleanupOrphans: (status: string) => ['admin', 'cleanup', 'orphans', status] as const,
  cleanupManualReview: ['admin', 'cleanup', 'manualReview'] as const,
  promos: (params?: { page?: number; status?: string; type?: string; search?: string }) =>
    ['admin', 'promos', params ?? {}] as const,
  promoRedemptions: (promoId: string, page?: number) =>
    ['admin', 'promos', promoId, 'redemptions', page ?? 1] as const,
  discounts: ['admin', 'discounts'] as const,
  purchaseGifts: ['admin', 'purchaseGifts'] as const,
  referralFraud: (status?: string, page?: number) =>
    ['admin', 'referralFraud', { status: status ?? 'open', page: page ?? 1 }] as const,
  reportGroup: ['admin', 'reportGroup'] as const,
  adminTutorials: ['admin', 'tutorials'] as const,
  adminBotTexts: (params?: Record<string, unknown>) => ['admin', 'botTexts', params ?? {}] as const,
  user: {
    // Dedicated top-level key so `invalidateQueries({ queryKey: ['user'] })`
    // never double-fetches `/api/user/bootstrap` concurrently alongside
    // active `profile`, `configs`, and `transactions` queries.
    bootstrap: ['user-bootstrap'] as const,
    profile: ['user', 'profile'] as const,
    configs: ['user', 'configs'] as const,
    configUsage: (configId: string) => ['user', 'configs', 'usage', configId] as const,
    packages: ['user', 'packages'] as const,
    transactions: (page?: number, filter?: string) =>
      filter && filter !== 'all'
        ? (['user', 'transactions', page, filter] as const)
        : (['user', 'transactions', page] as const),
    receipts: (page?: number) => ['user', 'receipts', page] as const,
    wheel: ['user', 'wheel'] as const,
    trial: ['user', 'trial'] as const,
    tutorials: ['user', 'tutorials'] as const,
  },
};
