import type { FastifyInstance } from 'fastify';
import {
  resolveEffectiveCustomPerGbRate,
  resolvePackagePolicyPricing,
} from '../../../../domain/services/PricingService.js';
import {
  resolveBestCatalogDiscount,
  safeListActiveDiscounts,
} from '../../../../domain/services/CatalogDiscountService.js';
import { computePurchaseShortfall } from '../../../../domain/services/WalletSupport.js';
import { computeRolloverPreview } from '../../../../telegram/checkoutRenderer.js';
import { InventoryUnavailableError } from '../../../../domain/services/InventoryService.js';
import { PaymentService } from '../../../../domain/services/PaymentService.js';
import { normalizeDataLimit } from '../../../../domain/services/ConfigLifecycle.js';
import {
  RebeccaApiError,
  RebeccaOriginDownError,
  type RebeccaDataLimitResetStrategy,
} from '../../../../domain/services/RebeccaService.js';
import {
  isValidTelegramUsername,
  normalizeTelegramUsername,
} from '../../../../domain/services/PendingUsernameGrantService.js';
import {
  formatUserGroupDisplayLabel,
  safeGetEffectiveUserPolicy,
} from '../../../../domain/services/UserGroupService.js';
import { PurchaseInProgressError } from '../../../../domain/services/WalletContracts.js';
import {
  customVolumeEnabled,
  renewalRolloverEnabled,
} from '../../../../domain/services/FeatureSettings.js';
import { logger } from '../../../../infra/logger.js';
import {
  sendAdminConfigRenewNotification,
  sendBalanceAdjustmentNotification,
} from '../../../../telegram/features/admin/adminNotifications.js';
import {
  clampPositiveInt,
  resolvePendingGrantService as resolvePendingGrantServiceFor,
  withTimeout,
  type AdjustBalanceBody,
  type AdminRoutesServices,
} from './shared.js';

export function registerAdminUserManagementRoutes(
  adminScope: FastifyInstance,
  services: AdminRoutesServices
): void {
  const resolvePendingGrantService = () => resolvePendingGrantServiceFor(services);

  // GET /api/admin/users
  adminScope.get<{
    Querystring: {
      search?: string;
      page?: string;
      limit?: string;
      filter?: 'all' | 'active_subs' | 'has_balance' | 'negative_balance' | 'banned';
      sort?: 'newest' | 'balance_desc' | 'subs_desc' | 'spend_desc';
    };
  }>('/api/admin/users', async (request, reply) => {
    const { search, page, limit, filter, sort } = request.query;

    const attachUserGroups = async <
      T extends {
        telegramId: number;
        groupId?: string | null;
        groupExpiresAt?: Date | null;
      },
    >(
      rows: T[]
    ) => {
      if (
        rows.length === 0 ||
        typeof services.userGroupService?.resolvePoliciesForUsers !== 'function'
      ) {
        return rows;
      }
      try {
        const policyMap = await services.userGroupService.resolvePoliciesForUsers(rows);
        return rows.map((u) => {
          const p = policyMap.get(u.telegramId);
          return {
            ...u,
            creditLimit: p?.creditLimit ?? 0,
            group: p?.groupId
              ? {
                  id: p.groupId,
                  name: p.groupName ?? '',
                  badge: p.badge,
                  isDefault: p.isDefaultGroup,
                  isAssigned: p.isAssigned,
                  expiresAt: p.expiresAt ? p.expiresAt.toISOString() : null,
                  discountPercent: p.discountPercent,
                  applyDiscountToCustomVolume: p.applyDiscountToCustomVolume,
                  creditLimit: p.creditLimit,
                }
              : null,
          };
        });
      } catch {
        return rows;
      }
    };

    if (search?.trim()) {
      const parsedLimit = clampPositiveInt(limit, 10, 50);
      const parsedPage = clampPositiveInt(page, 1, 1_000_000);
      const needsExpandedFetch =
        (filter && filter !== 'all') || (sort && sort !== 'newest') || parsedPage > 1;
      const fetchCap = needsExpandedFetch ? 200 : parsedLimit;
      let users = await services.userService.searchProfiles(search.trim(), fetchCap);
      if (filter === 'active_subs') {
        users = users.filter((u) => u.activeSubscriptionCount > 0);
      } else if (filter === 'has_balance') {
        users = users.filter((u) => u.balance > 0);
      } else if (filter === 'negative_balance') {
        users = users.filter((u) => u.balance < 0);
      } else if (filter === 'banned') {
        users = users.filter((u) => u.isBanned);
      }
      if (sort === 'balance_desc') {
        users.sort((a, b) => b.balance - a.balance);
      } else if (sort === 'subs_desc') {
        users.sort((a, b) => b.activeSubscriptionCount - a.activeSubscriptionCount);
      } else if (sort === 'spend_desc') {
        users.sort((a, b) => b.totalSpend - a.totalSpend);
      }
      const total = users.length;
      const totalPages = Math.max(1, Math.ceil(total / parsedLimit));
      const safePage = Math.min(parsedPage, totalPages);
      const sliced = users.slice((safePage - 1) * parsedLimit, safePage * parsedLimit);
      return reply.code(200).send({
        users: await attachUserGroups(sliced),
        total,
        page: safePage,
        totalPages,
      });
    }

    const parsedPage = clampPositiveInt(page, 1, 1_000_000);
    const parsedLimit = clampPositiveInt(limit, 10, 50);
    const result = await services.userService.listUsers(parsedPage, parsedLimit, {
      filter,
      sort,
    });
    return reply.code(200).send({
      ...result,
      users: await attachUserGroups(result.users),
    });
  });

  // GET /api/admin/users/:id
  adminScope.get<{
    Params: { id: string };
  }>('/api/admin/users/:id', async (request, reply) => {
    const telegramId = Number(request.params.id);
    if (!Number.isSafeInteger(telegramId) || telegramId <= 0) {
      return reply.code(400).send({ error: 'Invalid user ID' });
    }

    const summary = await services.userService.getUserReportSummary(telegramId);
    if (!summary) {
      return reply.code(404).send({ error: 'User not found' });
    }

    const [ordersRes, receiptsRes, rawConfigs, txRes, auditRes, userPolicy] = await Promise.all([
      services.userService.listOrdersForUser(telegramId, 1, 20),
      services.userService.listReceiptsForUser(telegramId, 1, 20),
      services.configService
        ? services.configService.listConfigsForOwner(telegramId).catch(() => [])
        : Promise.resolve([]),
      services.userService
        .listTransactionsForUser(telegramId, 1, 25)
        .catch(() => ({ transactions: [], total: 0 })),
      typeof services.userService.listAuditLogsForUser === 'function'
        ? services.userService
            .listAuditLogsForUser(telegramId, 1, 25)
            .catch(() => ({ logs: [], total: 0 }))
        : Promise.resolve({ logs: [], total: 0 }),
      safeGetEffectiveUserPolicy(services.userGroupService, telegramId),
    ]);

    const ts = services.translationService;
    const defaultLocale = typeof ts?.getDefaultLocale === 'function' ? ts.getDefaultLocale() : 'fa';
    const resolvedPaymentService =
      services.paymentService ??
      (ts && typeof ts.getSetting === 'function' ? new PaymentService(ts) : undefined);

    const enrichedUserReceipts = receiptsRes.receipts.map((rec) => {
      const extended = rec as typeof rec & {
        source?: 'manual_receipt' | 'forapp_auto' | 'forapp_manual';
        bankName?: string | null;
        forappCode?: string | null;
        matchedOrderId?: string | null;
        rawBody?: string | null;
        cardId?: string | null;
        cardNumber?: string | null;
      };
      const cardSummary =
        extended.cardId || extended.cardNumber
          ? (resolvedPaymentService?.resolveCardDisplayLabel(
              { cardId: extended.cardId, cardNumber: extended.cardNumber },
              defaultLocale === 'en' ? 'en' : 'fa'
            ) ?? null)
          : null;
      return {
        ...rec,
        source: extended.source ?? 'manual_receipt',
        bankName: extended.bankName ?? null,
        forappCode: extended.forappCode ?? null,
        matchedOrderId: extended.matchedOrderId ?? null,
        rawBody: extended.rawBody ?? null,
        cardSummary,
      };
    });

    const isAdmin = Boolean(services.adminService?.isAdmin(telegramId));

    const configs = rawConfigs.map((cfg) => {
      const panel = services.panelRegistry.getPanel(cfg.panelId);
      return {
        id: cfg.id,
        panelId: cfg.panelId,
        panelName: panel?.name || cfg.panelId,
        serviceId: cfg.serviceId,
        configUsername: cfg.configUsername,
        userLabel: cfg.userLabel ?? null,
        subUrl: cfg.subUrl,
        panelStatus: cfg.panelStatus,
        panelDataLimit: cfg.panelDataLimit,
        panelUsedTraffic: cfg.panelUsedTraffic,
        panelExpire: cfg.panelExpire,
        panelOnHoldExpireDuration: cfg.panelOnHoldExpireDuration ?? null,
        autoRenewEnabled: cfg.autoRenewEnabled,
        isClaimed: cfg.isClaimed,
        createdAt: cfg.createdAt,
      };
    });

    return reply.code(200).send({
      summary: {
        ...summary,
        user: {
          ...summary.user,
          isAdmin,
          cardPaymentPolicy:
            (summary.user as { cardPaymentPolicy?: string | null }).cardPaymentPolicy ?? null,
          referralRewardsSuspended: Boolean(
            (summary.user as { referralRewardsSuspended?: boolean }).referralRewardsSuspended
          ),
          creditLimit: userPolicy.creditLimit,
          group: userPolicy.groupId
            ? {
                id: userPolicy.groupId,
                name: userPolicy.groupName ?? '',
                badge: userPolicy.badge,
                isDefault: userPolicy.isDefaultGroup,
                isAssigned: userPolicy.isAssigned,
                expiresAt: userPolicy.expiresAt ? userPolicy.expiresAt.toISOString() : null,
                discountPercent: userPolicy.discountPercent,
                applyDiscountToCustomVolume: userPolicy.applyDiscountToCustomVolume,
                creditLimit: userPolicy.creditLimit,
              }
            : null,
        },
      },
      isAdmin,
      orders: ordersRes.orders,
      receipts: enrichedUserReceipts,
      configs,
      transactions: txRes.transactions,
      auditLogs: auditRes.logs,
      totals: {
        orders: ordersRes.total ?? ordersRes.orders.length,
        receipts: receiptsRes.total ?? enrichedUserReceipts.length,
        transactions:
          'total' in txRes && typeof txRes.total === 'number'
            ? txRes.total
            : txRes.transactions.length,
        auditLogs:
          'total' in auditRes && typeof auditRes.total === 'number'
            ? auditRes.total
            : auditRes.logs.length,
      },
    });
  });

  // POST /api/admin/users/:id/ban
  adminScope.post<{
    Params: { id: string };
    Body: { isBanned: boolean; reason?: string };
  }>(
    '/api/admin/users/:id/ban',
    {
      schema: {
        body: {
          type: 'object',
          required: ['isBanned'],
          properties: {
            isBanned: { type: 'boolean' },
            reason: { type: 'string' },
          },
        },
      },
    },
    async (request, reply) => {
      const telegramId = Number(request.params.id);
      if (!Number.isSafeInteger(telegramId) || telegramId <= 0) {
        return reply.code(400).send({ error: 'Invalid user ID' });
      }

      const { isBanned, reason } = request.body;
      const adminId = request.userSession!.telegramId;

      if (isBanned && services.adminService?.isAdmin(telegramId)) {
        return reply.code(403).send({
          error: 'Cannot ban an administrator',
          code: 'CANNOT_BAN_ADMIN',
        });
      }

      const updated = await services.userService.setBanned(telegramId, isBanned, adminId);
      if (!updated) {
        return reply.code(404).send({ error: 'User not found' });
      }

      if (reason?.trim()) {
        await services.userService.recordAdminAction({
          actorTelegramId: adminId,
          action: isBanned ? 'admin_ban_user_with_reason' : 'admin_unban_user_with_reason',
          entityType: 'telegram_user',
          entityId: String(telegramId),
          targetTelegramId: telegramId,
          metadata: { reason: reason.trim() },
        });
      }

      return reply.code(200).send({ success: true, isBanned });
    }
  );

  // PATCH /api/admin/users/:id/card-policy — Card-to-Card / ForApp allow/block/default policy
  adminScope.patch<{
    Params: { id: string };
    Body: { policy: 'allow' | 'block' | null };
  }>(
    '/api/admin/users/:id/card-policy',
    {
      schema: {
        body: {
          type: 'object',
          required: ['policy'],
          properties: {
            policy: { enum: ['allow', 'block', null] },
          },
        },
      },
    },
    async (request, reply) => {
      const telegramId = Number(request.params.id);
      if (!Number.isSafeInteger(telegramId) || telegramId <= 0) {
        return reply.code(400).send({ error: 'Invalid user ID' });
      }
      const policy = request.body.policy;
      const adminId = request.userSession!.telegramId;
      const updated = await services.userService.setCardPaymentPolicy(telegramId, policy, adminId);
      if (!updated) {
        return reply.code(404).send({ error: 'User not found' });
      }
      return reply.code(200).send({ success: true, cardPaymentPolicy: policy });
    }
  );

  // POST /api/admin/users/:id/message
  adminScope.post<{
    Params: { id: string };
    Body: { message: string };
  }>(
    '/api/admin/users/:id/message',
    {
      schema: {
        body: {
          type: 'object',
          required: ['message'],
          properties: {
            message: { type: 'string', minLength: 1, maxLength: 3800 },
          },
        },
      },
    },
    async (request, reply) => {
      const telegramId = Number(request.params.id);
      if (!Number.isSafeInteger(telegramId) || telegramId <= 0) {
        return reply.code(400).send({ error: 'Invalid user ID' });
      }

      const trimmedMessage = request.body.message?.trim();
      if (!trimmedMessage) {
        return reply.code(400).send({ error: 'Message text is required' });
      }

      if (!services.botApi) {
        return reply.code(503).send({ error: 'Telegram bot API unavailable' });
      }

      const summary = await services.userService.getUserReportSummary(telegramId);
      if (!summary) {
        return reply.code(404).send({ error: 'User not found' });
      }

      try {
        await services.botApi.sendMessage(telegramId, trimmedMessage);
      } catch (err: unknown) {
        const message = err instanceof Error ? err.message : 'Failed to deliver Telegram message';
        return reply.code(502).send({ error: message });
      }

      const adminId = request.userSession!.telegramId;
      await services.userService.recordAdminAction({
        actorTelegramId: adminId,
        action: 'admin_direct_message',
        entityType: 'telegram_user',
        entityId: String(telegramId),
        targetTelegramId: telegramId,
        metadata: { length: trimmedMessage.length },
      });

      return reply.code(200).send({ success: true });
    }
  );

  // POST /api/admin/users/:id/configs/:configUsername/toggle
  adminScope.post<{
    Params: { id: string; configUsername: string };
    Body: { panelId?: string };
  }>('/api/admin/users/:id/configs/:configUsername/toggle', async (request, reply) => {
    const telegramId = Number(request.params.id);
    if (!Number.isSafeInteger(telegramId) || telegramId <= 0) {
      return reply.code(400).send({ error: 'Invalid user ID' });
    }
    const { configUsername } = request.params;
    const rawPanelId = request.body?.panelId;
    const panelId =
      typeof rawPanelId === 'string' && rawPanelId.trim() ? rawPanelId.trim() : undefined;
    if (!services.configService) {
      return reply.code(501).send({ error: 'Config service not configured' });
    }

    const isOwner = await services.configService.isOwnedBy(telegramId, configUsername, panelId);
    if (!isOwner) {
      return reply.code(404).send({ error: 'Config not found or not owned by user' });
    }

    try {
      const status = await services.configService.toggleConfig(configUsername, panelId);
      const adminId = request.userSession!.telegramId;
      await services.userService.recordAdminAction({
        actorTelegramId: adminId,
        action: 'admin_toggle_user_config',
        entityType: 'user_config',
        entityId: configUsername,
        targetTelegramId: telegramId,
        metadata: { status, panelId },
      });
      return reply.code(200).send({ success: true, status });
    } catch (err: unknown) {
      if (err instanceof RebeccaOriginDownError) {
        return reply.code(503).send({ error: 'Panel unavailable', code: 'PANEL_DOWN' });
      }
      const message = err instanceof Error ? err.message : 'Failed to toggle config';
      return reply.code(400).send({ error: message });
    }
  });

  // POST /api/admin/users/:id/configs/:configUsername/reset-usage
  adminScope.post<{
    Params: { id: string; configUsername: string };
    Body: { panelId?: string };
  }>('/api/admin/users/:id/configs/:configUsername/reset-usage', async (request, reply) => {
    const telegramId = Number(request.params.id);
    if (!Number.isSafeInteger(telegramId) || telegramId <= 0) {
      return reply.code(400).send({ error: 'Invalid user ID' });
    }
    const { configUsername } = request.params;
    const rawPanelId = request.body?.panelId;
    const panelId =
      typeof rawPanelId === 'string' && rawPanelId.trim() ? rawPanelId.trim() : undefined;
    if (!services.configService) {
      return reply.code(501).send({ error: 'Config service not configured' });
    }

    const isOwner = await services.configService.isOwnedBy(telegramId, configUsername, panelId);
    if (!isOwner) {
      return reply.code(404).send({ error: 'Config not found or not owned by user' });
    }

    try {
      await services.configService.resetUsage(configUsername, panelId);
      const adminId = request.userSession!.telegramId;
      await services.userService.recordAdminAction({
        actorTelegramId: adminId,
        action: 'admin_reset_user_config_usage',
        entityType: 'user_config',
        entityId: configUsername,
        targetTelegramId: telegramId,
        metadata: { panelId },
      });
      return reply.code(200).send({ success: true });
    } catch (err: unknown) {
      if (err instanceof RebeccaOriginDownError) {
        return reply.code(503).send({ error: 'Panel unavailable', code: 'PANEL_DOWN' });
      }
      const message = err instanceof Error ? err.message : 'Failed to reset usage';
      return reply.code(400).send({ error: message });
    }
  });

  // POST /api/admin/users/:id/configs/:configUsername/revoke
  adminScope.post<{
    Params: { id: string; configUsername: string };
    Body: { panelId?: string };
  }>('/api/admin/users/:id/configs/:configUsername/revoke', async (request, reply) => {
    const telegramId = Number(request.params.id);
    if (!Number.isSafeInteger(telegramId) || telegramId <= 0) {
      return reply.code(400).send({ error: 'Invalid user ID' });
    }
    const { configUsername } = request.params;
    const rawPanelId = request.body?.panelId;
    const panelId =
      typeof rawPanelId === 'string' && rawPanelId.trim() ? rawPanelId.trim() : undefined;
    if (!services.configService) {
      return reply.code(501).send({ error: 'Config service not configured' });
    }

    const isOwner = await services.configService.isOwnedBy(telegramId, configUsername, panelId);
    if (!isOwner) {
      return reply.code(404).send({ error: 'Config not found or not owned by user' });
    }

    try {
      const newSubUrl = await services.configService.revokeSubscription(configUsername, panelId);
      const adminId = request.userSession!.telegramId;
      await services.userService.recordAdminAction({
        actorTelegramId: adminId,
        action: 'admin_revoke_user_config_sub_url',
        entityType: 'user_config',
        entityId: configUsername,
        targetTelegramId: telegramId,
        metadata: { panelId, rotated: Boolean(newSubUrl) },
      });
      return reply.code(200).send({ success: true, subUrl: newSubUrl });
    } catch (err: unknown) {
      if (err instanceof RebeccaOriginDownError) {
        return reply.code(503).send({ error: 'Panel unavailable', code: 'PANEL_DOWN' });
      }
      const message = err instanceof Error ? err.message : 'Failed to revoke subscription';
      return reply.code(400).send({ error: message });
    }
  });

  // POST /api/admin/users/:id/configs/:configUsername/sync
  adminScope.post<{
    Params: { id: string; configUsername: string };
    Body: { panelId?: string };
  }>('/api/admin/users/:id/configs/:configUsername/sync', async (request, reply) => {
    const telegramId = Number(request.params.id);
    if (!Number.isSafeInteger(telegramId) || telegramId <= 0) {
      return reply.code(400).send({ error: 'Invalid user ID' });
    }
    const { configUsername } = request.params;
    const rawPanelId = request.body?.panelId;
    const panelId =
      typeof rawPanelId === 'string' && rawPanelId.trim() ? rawPanelId.trim() : undefined;
    if (!services.configService) {
      return reply.code(501).send({ error: 'Config service not configured' });
    }

    const config = await services.configService.getOwnedConfigByUsername(
      telegramId,
      configUsername,
      panelId
    );
    if (!config) {
      return reply.code(404).send({ error: 'Config not found or not owned by user' });
    }

    try {
      if (typeof services.configService.refreshConfig === 'function' && config.id) {
        const synced = await services.configService.refreshConfig(telegramId, config.id);
        if (!synced) {
          return reply.code(404).send({ error: 'Config not found or not owned by user' });
        }
        return reply.code(200).send({
          success: true,
          detail: {
            username: config.configUsername,
            status: synced.panelStatus,
            data_limit: synced.panelDataLimit,
            used_traffic: synced.panelUsedTraffic,
            expire: synced.panelExpire,
            on_hold_expire_duration: synced.panelOnHoldExpireDuration ?? null,
            lastSyncedAt: synced.lastSyncedAt,
          },
          config: synced,
        });
      }
      const detail = await services.configService.getRemoteConfigDetail(config);
      return reply.code(200).send({ success: true, detail });
    } catch (err: unknown) {
      if (err instanceof RebeccaOriginDownError) {
        return reply.code(503).send({ error: 'Panel unavailable', code: 'PANEL_DOWN' });
      }
      const message = err instanceof Error ? err.message : 'Failed to sync config with panel';
      return reply.code(400).send({ error: message });
    }
  });

  // POST /api/admin/users/:id/balance
  adminScope.post<{
    Params: { id: string };
    Body: AdjustBalanceBody;
  }>(
    '/api/admin/users/:id/balance',
    {
      schema: {
        body: {
          type: 'object',
          required: ['operation', 'amount', 'reason'],
          properties: {
            operation: { type: 'string', enum: ['add', 'deduct', 'set'] },
            amount: { type: 'number', minimum: 0 },
            reason: { type: 'string', minLength: 1 },
          },
        },
      },
    },
    async (request, reply) => {
      const telegramId = Number(request.params.id);
      if (!Number.isSafeInteger(telegramId) || telegramId <= 0) {
        return reply.code(400).send({ error: 'Invalid user ID' });
      }

      const { operation, amount, reason } = request.body;
      if (!reason || !reason.trim()) {
        return reply.code(400).send({ error: 'A non-empty reason is required' });
      }
      if (!Number.isSafeInteger(amount) || amount < 0) {
        return reply.code(400).send({ error: 'Amount must be a non-negative integer' });
      }
      if ((operation === 'add' || operation === 'deduct') && amount === 0) {
        return reply.code(400).send({
          error: 'Amount must be greater than zero for add or deduct',
          code: 'INVALID_AMOUNT',
        });
      }

      const adminId = request.userSession!.telegramId;

      try {
        const previousBalance = await services.walletService.getBalance(telegramId);
        const newBalance = await services.walletService.adjustBalanceAdmin({
          telegramId,
          operation,
          amount,
          adminId,
          description: reason.trim(),
        });

        await services.userService.recordAdminAction({
          actorTelegramId: adminId,
          action: 'admin_balance_adjustment',
          entityType: 'user_wallet',
          entityId: String(telegramId),
          targetTelegramId: telegramId,
          metadata: {
            operation,
            amount,
            previousBalance,
            newBalance,
            reason: reason.trim(),
          },
        });

        if (services.botApi && services.translationService) {
          await sendBalanceAdjustmentNotification(
            services.botApi,
            {
              userService: services.userService,
              translationService: services.translationService,
            },
            {
              telegramId,
              newBalance,
            }
          );
        }

        return reply.code(200).send({ success: true, balance: newBalance });
      } catch (err: unknown) {
        const message = err instanceof Error ? err.message : 'Balance adjustment failed';
        return reply.code(400).send({ error: message });
      }
    }
  );

  // POST /api/admin/users/:id/configs — create a Rebecca config directly and attach to user
  adminScope.post<{
    Params: { id: string };
    Body: {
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
    };
  }>('/api/admin/users/:id/configs', async (request, reply) => {
    const telegramId = Number(request.params.id);
    if (!Number.isSafeInteger(telegramId) || telegramId <= 0) {
      return reply.code(400).send({ error: 'Invalid user ID' });
    }
    if (!services.configService) {
      return reply.code(501).send({ error: 'Config service unavailable' });
    }

    const summary = await services.userService.getUserReportSummary(telegramId);
    if (!summary) {
      return reply.code(404).send({ error: 'User not found' });
    }

    const body = request.body || {};
    const validResetStrategies = new Set(['no_reset', 'day', 'week', 'month', 'year']);
    const parseOptionalBounded = (raw: unknown, max: number): number | null | typeof Number.NaN => {
      if (raw === null || raw === undefined) return null;
      if (typeof raw !== 'number' || !Number.isFinite(raw) || raw < 0 || raw > max) {
        return Number.NaN;
      }
      return raw;
    };
    const gbAmount = parseOptionalBounded(body.gbAmount, 1_000_000);
    const durationDays = parseOptionalBounded(body.durationDays, 3_650);
    const ipLimit =
      body.ipLimit === null || body.ipLimit === undefined
        ? undefined
        : typeof body.ipLimit === 'number' &&
            Number.isSafeInteger(body.ipLimit) &&
            body.ipLimit >= 0 &&
            body.ipLimit <= 1_000
          ? body.ipLimit
          : Number.NaN;
    const speedLimitKbps =
      body.speedLimitKbps === null || body.speedLimitKbps === undefined
        ? undefined
        : typeof body.speedLimitKbps === 'number' &&
            Number.isSafeInteger(body.speedLimitKbps) &&
            body.speedLimitKbps >= 0 &&
            body.speedLimitKbps <= 10_000_000
          ? body.speedLimitKbps
          : Number.NaN;
    const dataLimitResetStrategy =
      body.dataLimitResetStrategy === null || body.dataLimitResetStrategy === undefined
        ? undefined
        : typeof body.dataLimitResetStrategy === 'string' &&
            validResetStrategies.has(body.dataLimitResetStrategy)
          ? (body.dataLimitResetStrategy as RebeccaDataLimitResetStrategy)
          : null;
    if (
      Number.isNaN(gbAmount) ||
      Number.isNaN(durationDays) ||
      Number.isNaN(ipLimit) ||
      Number.isNaN(speedLimitKbps) ||
      dataLimitResetStrategy === null ||
      (body.serviceId !== undefined &&
        (typeof body.serviceId !== 'number' ||
          !Number.isSafeInteger(body.serviceId) ||
          body.serviceId <= 0 ||
          body.serviceId > 2_147_483_647)) ||
      (body.status !== undefined && body.status !== 'active' && body.status !== 'on_hold')
    ) {
      return reply.code(400).send({
        error: 'Invalid traffic, duration, IP/speed limit, reset strategy, or status values',
      });
    }
    if (body.status === 'on_hold' && (!durationDays || durationDays <= 0)) {
      return reply.code(400).send({
        error: 'On-hold configs require a positive duration',
        code: 'INVALID_ON_HOLD_DURATION',
      });
    }

    try {
      const created = await services.configService.adminCreateConfig({
        telegramId,
        panelId:
          typeof body.panelId === 'string' && body.panelId.trim() ? body.panelId.trim() : undefined,
        serviceId: body.serviceId,
        configUsername: typeof body.configUsername === 'string' ? body.configUsername : undefined,
        gbAmount,
        durationDays,
        ipLimit,
        speedLimitKbps,
        dataLimitResetStrategy,
        status: body.status === 'on_hold' ? 'on_hold' : 'active',
        note: typeof body.note === 'string' ? body.note : undefined,
        actorTelegramId: request.userSession!.telegramId,
      });
      return reply.code(201).send({
        success: true,
        config: created.config,
        remote: {
          id: created.remote.id ?? null,
          username: created.remote.username,
          status: created.remote.status,
          subscriptionUrl: created.remote.subscription_url,
        },
      });
    } catch (err: unknown) {
      if (err instanceof RebeccaOriginDownError) {
        return reply.code(503).send({ error: 'Panel unavailable', code: 'PANEL_DOWN' });
      }
      if (err instanceof RebeccaApiError) {
        const status =
          err.status === 403 ? 403 : err.status === 409 ? 409 : err.status === 429 ? 429 : 400;
        return reply.code(status).send({ error: err.detail ?? err.message, code: err.code });
      }
      const message = err instanceof Error ? err.message : 'Failed to create config';
      return reply.code(400).send({ error: message });
    }
  });

  // PATCH /api/admin/users/:id/configs/:configUsername — directly edit config on Rebecca
  adminScope.patch<{
    Params: { id: string; configUsername: string };
    Body: {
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
    };
  }>('/api/admin/users/:id/configs/:configUsername', async (request, reply) => {
    const telegramId = Number(request.params.id);
    if (!Number.isSafeInteger(telegramId) || telegramId <= 0) {
      return reply.code(400).send({ error: 'Invalid user ID' });
    }
    if (!services.configService) {
      return reply.code(501).send({ error: 'Config service unavailable' });
    }

    const body = request.body || {};
    const validResetStrategies = new Set(['no_reset', 'day', 'week', 'month', 'year']);
    if (
      (body.serviceId !== undefined &&
        body.serviceId !== null &&
        (typeof body.serviceId !== 'number' ||
          !Number.isSafeInteger(body.serviceId) ||
          body.serviceId <= 0 ||
          body.serviceId > 2_147_483_647)) ||
      (body.newUsername !== undefined &&
        body.newUsername !== null &&
        (typeof body.newUsername !== 'string' ||
          !/^[A-Za-z0-9._@-]{3,32}$/u.test(body.newUsername.trim()))) ||
      (body.dataLimitGb !== undefined &&
        body.dataLimitGb !== null &&
        (typeof body.dataLimitGb !== 'number' ||
          !Number.isFinite(body.dataLimitGb) ||
          body.dataLimitGb < 0 ||
          body.dataLimitGb > 1_000_000)) ||
      (body.dataLimitResetStrategy !== undefined &&
        body.dataLimitResetStrategy !== null &&
        (typeof body.dataLimitResetStrategy !== 'string' ||
          !validResetStrategies.has(body.dataLimitResetStrategy))) ||
      (body.expireTimestamp !== undefined &&
        body.expireTimestamp !== null &&
        (typeof body.expireTimestamp !== 'number' ||
          !Number.isSafeInteger(body.expireTimestamp) ||
          body.expireTimestamp < 0 ||
          body.expireTimestamp > 4_102_444_800)) ||
      (body.extendDays !== undefined &&
        body.extendDays !== null &&
        (typeof body.extendDays !== 'number' ||
          !Number.isInteger(body.extendDays) ||
          Math.abs(body.extendDays) > 3_650)) ||
      (body.ipLimit !== undefined &&
        body.ipLimit !== null &&
        (typeof body.ipLimit !== 'number' ||
          !Number.isSafeInteger(body.ipLimit) ||
          body.ipLimit < 0 ||
          body.ipLimit > 1_000)) ||
      (body.speedLimitKbps !== undefined &&
        body.speedLimitKbps !== null &&
        (typeof body.speedLimitKbps !== 'number' ||
          !Number.isSafeInteger(body.speedLimitKbps) ||
          body.speedLimitKbps < 0 ||
          body.speedLimitKbps > 10_000_000)) ||
      (body.status !== undefined &&
        body.status !== 'active' &&
        body.status !== 'disabled' &&
        body.status !== 'on_hold') ||
      (body.note !== undefined && body.note !== null && typeof body.note !== 'string')
    ) {
      return reply.code(400).send({ error: 'Invalid config update parameters' });
    }

    try {
      const updated = await services.configService.adminUpdateConfig({
        telegramId,
        configUsername: request.params.configUsername,
        panelId:
          typeof body.panelId === 'string' && body.panelId.trim() ? body.panelId.trim() : undefined,
        serviceId: body.serviceId,
        newUsername: typeof body.newUsername === 'string' ? body.newUsername.trim() : undefined,
        dataLimitGb: body.dataLimitGb,
        dataLimitResetStrategy: body.dataLimitResetStrategy,
        expireTimestamp: body.expireTimestamp,
        extendDays: body.extendDays,
        ipLimit: body.ipLimit,
        speedLimitKbps: body.speedLimitKbps,
        status: body.status,
        note: body.note,
        actorTelegramId: request.userSession!.telegramId,
      });
      return reply.code(200).send({
        success: true,
        remote: {
          id: updated.id ?? null,
          username: updated.username,
          serviceId: updated.service_id,
          status: updated.status,
          dataLimit: updated.data_limit,
          dataLimitResetStrategy: updated.data_limit_reset_strategy ?? 'no_reset',
          usedTraffic: updated.used_traffic,
          expire: updated.expire,
          ipLimit: updated.ip_limit,
          speedLimitKbps: updated.speed_limit_kbps ?? 0,
          note: updated.note,
        },
      });
    } catch (err: unknown) {
      if (err instanceof RebeccaOriginDownError) {
        return reply.code(503).send({ error: 'Panel unavailable', code: 'PANEL_DOWN' });
      }
      if (err instanceof RebeccaApiError) {
        const status =
          err.status === 404
            ? 404
            : err.status === 403
              ? 403
              : err.status === 409
                ? 409
                : err.status === 429
                  ? 429
                  : 400;
        return reply.code(status).send({ error: err.detail ?? err.message, code: err.code });
      }
      const message = err instanceof Error ? err.message : 'Failed to update config';
      const status =
        message === 'CONFIG_NOT_FOUND' || message === 'SERVICE_NOT_FOUND'
          ? 404
          : message === 'CONFIG_USERNAME_TAKEN' || message === 'CONFIG_HAS_ACTIVE_INTENTS'
            ? 409
            : 400;
      return reply.code(status).send({ error: message });
    }
  });

  // GET /api/admin/users/:id/configs/:configUsername/renewal-options
  // Returns package/custom paid renewal options priced against the TARGET user's group & wallet.
  adminScope.get<{
    Params: { id: string; configUsername: string };
    Querystring: { panelId?: string; customGb?: string };
  }>('/api/admin/users/:id/configs/:configUsername/renewal-options', async (request, reply) => {
    const telegramId = Number(request.params.id);
    if (!Number.isSafeInteger(telegramId) || telegramId <= 0) {
      return reply.code(400).send({ error: 'Invalid user ID' });
    }
    if (!services.configService || !services.pricingService) {
      return reply.code(503).send({ error: 'Renewal services unavailable' });
    }

    const ownedConfigs = await services.configService.listConfigsForOwner(telegramId);
    const requestedPanelId = request.query?.panelId?.trim();
    const hasCustomGbParam = Boolean(request.query?.customGb?.trim());
    const matching = ownedConfigs.filter(
      (c) =>
        c.configUsername === request.params.configUsername &&
        (!requestedPanelId || c.panelId === requestedPanelId)
    );
    if (matching.length === 0) {
      return reply.code(404).send({ error: 'Config not found', code: 'CONFIG_NOT_FOUND' });
    }
    if (matching.length > 1) {
      return reply.code(409).send({
        error: 'Multiple configs share this username; specify panelId',
        code: 'AMBIGUOUS_CONFIG_USERNAME',
      });
    }
    const config = matching[0]!;
    const ts = services.translationService;
    const now = new Date();
    const rolloverDefault = ts ? renewalRolloverEnabled(ts) : true;
    const cvEnabled = ts ? customVolumeEnabled(ts) : false;

    const [userPolicy, activeDiscounts, availableBalance, liveRemote] = await Promise.all([
      safeGetEffectiveUserPolicy(services.userGroupService, telegramId),
      safeListActiveDiscounts(services.catalogDiscountService),
      typeof services.walletService.getAvailableBalance === 'function'
        ? services.walletService.getAvailableBalance(telegramId)
        : services.walletService.getBalance(telegramId),
      !hasCustomGbParam && typeof services.configService.getRemoteConfigDetail === 'function'
        ? withTimeout(services.configService.getRemoteConfigDetail(config), 3_000).catch(
            () => undefined
          )
        : Promise.resolve(undefined),
    ]);

    const effectiveStatus = liveRemote?.status ?? config.panelStatus;
    const effectiveDataLimit = liveRemote?.data_limit ?? config.panelDataLimit;
    const effectiveUsedTraffic = liveRemote?.used_traffic ?? config.panelUsedTraffic;
    const effectiveExpire = liveRemote?.expire ?? config.panelExpire;
    const effectiveOnHoldExpireDuration =
      liveRemote?.on_hold_expire_duration ?? config.panelOnHoldExpireDuration ?? null;

    const eligibleDiscounts = userPolicy.allowCatalogDiscounts ? activeDiscounts : [];
    const rawPackages = services.pricingService
      .getPackages(config.panelId, config.serviceId, false)
      .filter((p) => p.enabled !== false && p.forRenewal !== false);
    const needsUsdRate = rawPackages.some((p) => p.priceCurrency === 'USDT');
    const [availabilityMap, liveUsdRate] = await Promise.all([
      services.inventoryService
        ? services.inventoryService
            .getPackagesAvailabilityMap(rawPackages, { telegramId, now })
            .catch(() => null)
        : Promise.resolve(null),
      needsUsdRate && typeof services.pricingService.getLiveUsdRate === 'function'
        ? services.pricingService.getLiveUsdRate().catch(() => null)
        : Promise.resolve(null),
    ]);

    const pricingService = services.pricingService;
    const packages = rawPackages.map((pkg) => {
      const resolved =
        typeof pricingService.resolvePackagePrice === 'function'
          ? pricingService.resolvePackagePrice(pkg, eligibleDiscounts, now, userPolicy, {
              isRenewal: true,
              liveUsdRate,
            })
          : resolvePackagePolicyPricing(pkg, eligibleDiscounts, userPolicy, now, {
              isRenewal: true,
              liveUsdRate,
            });
      const effectivePrice = resolved.effectivePrice;
      const avail = availabilityMap?.get(pkg.id);
      const rolloverEnabled = pkg.rolloverQuota ?? rolloverDefault;
      const rollover = computeRolloverPreview({
        enabled: rolloverEnabled,
        addedGb: pkg.gbAmount,
        addedDays: pkg.durationDays,
        ...(pkg.durationHours !== undefined ? { addedHours: pkg.durationHours } : {}),
        dataLimitBytes: effectiveDataLimit,
        usedTrafficBytes: effectiveUsedTraffic,
        expireTimestampSec: effectiveExpire,
        status: effectiveStatus,
        onHoldExpireDurationSec: effectiveOnHoldExpireDuration,
      });
      const shortfall = computePurchaseShortfall(
        effectivePrice,
        availableBalance,
        userPolicy.creditLimit
      );
      const currencyUnavailable = Boolean(resolved.currencyUnavailable);
      const activeDiscountTitle =
        'catalogDiscount' in resolved
          ? resolved.catalogDiscount.activeDiscountTitle
          : resolved.activeDiscountTitle;
      return {
        id: pkg.id,
        name: pkg.name,
        gbAmount: pkg.gbAmount,
        durationDays: pkg.durationDays,
        ...(pkg.durationHours !== undefined ? { durationHours: pkg.durationHours } : {}),
        originalPrice: resolved.originalPrice,
        effectivePrice,
        discountAmount: Math.max(0, resolved.originalPrice - effectivePrice),
        groupDiscountPercent: resolved.groupDiscountPercent ?? 0,
        activeDiscountTitle: activeDiscountTitle ?? null,
        rolloverEnabled,
        projectedTotalGb: rollover.projectedTotalGb ?? null,
        projectedTotalDays: rollover.projectedTotalDays ?? null,
        available: !currencyUnavailable && (avail?.renewalAvailable ?? true),
        remainingStock: avail ? avail.renewalRemaining : null,
        unavailableReason: currencyUnavailable
          ? 'currency_rate_unavailable'
          : (avail?.renewalUnavailableReason ?? null),
        canAfford: !currencyUnavailable && shortfall === 0,
        shortfall,
      };
    });

    const basePricePerGb =
      typeof ts?.getSettingNum === 'function' ? ts.getSettingNum('price_per_gb', 5_000) : 5_000;
    const basePricePerDay =
      typeof ts?.getSettingNum === 'function' ? ts.getSettingNum('price_per_day', 0) : 0;
    const effectivePricePerGb = resolveEffectiveCustomPerGbRate(basePricePerGb, userPolicy);
    const minGb =
      typeof ts?.getSettingNum === 'function'
        ? Math.max(1, ts.getSettingNum('custom_min_gb', 5))
        : 5;
    const maxGb =
      typeof ts?.getSettingNum === 'function'
        ? Math.max(minGb, ts.getSettingNum('custom_max_gb', 500))
        : 500;
    const defaultDays =
      typeof ts?.getSettingNum === 'function'
        ? Math.max(1, ts.getSettingNum('custom_default_days', 30))
        : 30;
    const parsedRequestedGb = hasCustomGbParam ? Number(request.query.customGb?.trim()) : NaN;
    const quoteGb =
      Number.isSafeInteger(parsedRequestedGb) &&
      parsedRequestedGb >= minGb &&
      parsedRequestedGb <= maxGb
        ? parsedRequestedGb
        : Math.max(minGb, Math.min(30, maxGb));

    let customPricePerGb = effectivePricePerGb;
    let customPricePerDay =
      userPolicy.customPricePerDay !== null && userPolicy.customPricePerDay !== undefined
        ? Math.max(0, userPolicy.customPricePerDay)
        : Math.max(0, basePricePerDay);
    let customQuotePayload: {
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
    } | null = null;

    if (cvEnabled) {
      try {
        let originalPrice: number;
        let effectivePrice: number;
        let groupDiscountPercent = 0;
        let activeDiscountTitle: string | null = null;
        let resolvedPerGb = effectivePricePerGb;
        let resolvedPerDay = customPricePerDay;

        if (typeof services.pricingService.resolveCustomPriceWithDiscount === 'function') {
          const priced = services.pricingService.resolveCustomPriceWithDiscount(
            quoteGb,
            defaultDays,
            activeDiscounts,
            now,
            userPolicy
          );
          originalPrice = priced.originalPrice;
          effectivePrice = priced.effectivePrice;
          groupDiscountPercent = priced.groupDiscountPercent ?? 0;
          activeDiscountTitle = priced.activeDiscountTitle ?? null;
          resolvedPerGb = priced.pricePerGb;
          resolvedPerDay = priced.pricePerDay;
        } else {
          const quote = services.pricingService.getCustomPriceQuote(
            quoteGb,
            defaultDays,
            userPolicy
          );
          const discount = userPolicy.allowCatalogDiscounts
            ? resolveBestCatalogDiscount(
                eligibleDiscounts,
                {
                  packageId: `custom_${quoteGb}gb_${defaultDays}d`,
                  categoryId: null,
                  originalPrice: quote.totalPrice,
                },
                now
              )
            : {
                originalPrice: quote.totalPrice,
                effectivePrice: quote.totalPrice,
                discountAmount: 0,
                activeDiscountTitle: null,
              };
          originalPrice = quote.originalPrice ?? discount.originalPrice;
          effectivePrice = discount.effectivePrice;
          groupDiscountPercent = quote.groupDiscountPercent ?? 0;
          activeDiscountTitle = discount.activeDiscountTitle ?? null;
          resolvedPerGb = quote.pricePerGb;
          resolvedPerDay = quote.pricePerDay;
        }

        customPricePerGb = resolvedPerGb;
        customPricePerDay = resolvedPerDay;
        const customRollover = computeRolloverPreview({
          enabled: rolloverDefault,
          addedGb: quoteGb,
          addedDays: defaultDays,
          dataLimitBytes: effectiveDataLimit,
          usedTrafficBytes: effectiveUsedTraffic,
          expireTimestampSec: effectiveExpire,
          status: effectiveStatus,
          onHoldExpireDurationSec: effectiveOnHoldExpireDuration,
        });
        const customShortfall = computePurchaseShortfall(
          effectivePrice,
          availableBalance,
          userPolicy.creditLimit
        );
        customQuotePayload = {
          gbAmount: quoteGb,
          durationDays: defaultDays,
          originalPrice,
          effectivePrice,
          discountAmount: Math.max(0, originalPrice - effectivePrice),
          groupDiscountPercent,
          activeDiscountTitle,
          pricePerGb: resolvedPerGb,
          pricePerDay: resolvedPerDay,
          rolloverEnabled: rolloverDefault,
          projectedTotalGb: customRollover.projectedTotalGb ?? null,
          projectedTotalDays: customRollover.projectedTotalDays ?? null,
          canAfford: customShortfall === 0,
          shortfall: customShortfall,
        };
      } catch {
        customQuotePayload = null;
      }
    }

    const panel = services.panelRegistry.getPanel(config.panelId);

    return reply.code(200).send({
      config: {
        id: config.id,
        panelId: config.panelId,
        panelName: panel?.name || config.panelId,
        serviceId: config.serviceId,
        configUsername: config.configUsername,
        userLabel: config.userLabel ?? null,
        panelStatus: effectiveStatus,
        panelDataLimit: effectiveDataLimit,
        panelUsedTraffic: effectiveUsedTraffic,
        panelExpire: effectiveExpire,
        panelOnHoldExpireDuration: effectiveOnHoldExpireDuration,
      },
      wallet: {
        availableBalance,
        creditLimit: userPolicy.creditLimit,
        purchasingPower: Math.max(0, availableBalance + userPolicy.creditLimit),
      },
      userGroup: {
        label: formatUserGroupDisplayLabel(userPolicy),
        discountPercent: userPolicy.discountPercent,
        applyDiscountToCustomVolume: userPolicy.applyDiscountToCustomVolume,
      },
      rolloverDefault,
      packages,
      customVolume: {
        enabled: cvEnabled,
        pricePerGb: customPricePerGb,
        pricePerDay: customPricePerDay,
        minGb,
        maxGb,
        defaultDays,
        quote: customQuotePayload,
      },
    });
  });

  // POST /api/admin/users/:id/configs/:configUsername/renew
  // Paid renewal billed atomically from the TARGET user's wallet (parity with Telegram admin renew).
  adminScope.post<{
    Params: { id: string; configUsername: string };
    Body: {
      panelId?: string;
      mode?: 'package' | 'custom';
      packageId?: string;
      gbAmount?: number;
      notifyUser?: boolean;
    };
  }>('/api/admin/users/:id/configs/:configUsername/renew', async (request, reply) => {
    const telegramId = Number(request.params.id);
    if (!Number.isSafeInteger(telegramId) || telegramId <= 0) {
      return reply.code(400).send({ error: 'Invalid user ID' });
    }
    if (!services.configService || !services.pricingService) {
      return reply.code(503).send({ error: 'Renewal services unavailable' });
    }
    const adminId = request.userSession!.telegramId;
    const body = request.body || {};
    const mode: 'package' | 'custom' = body.mode === 'custom' ? 'custom' : 'package';

    const ownedConfigs = await services.configService.listConfigsForOwner(telegramId);
    const requestedPanelId = typeof body.panelId === 'string' ? body.panelId.trim() : '';
    const matching = ownedConfigs.filter(
      (c) =>
        c.configUsername === request.params.configUsername &&
        (!requestedPanelId || c.panelId === requestedPanelId)
    );
    if (matching.length === 0) {
      return reply.code(404).send({ error: 'Config not found', code: 'CONFIG_NOT_FOUND' });
    }
    if (matching.length > 1) {
      return reply.code(409).send({
        error: 'Multiple configs share this username; specify panelId',
        code: 'AMBIGUOUS_CONFIG_USERNAME',
      });
    }
    const config = matching[0]!;
    const ts = services.translationService;
    const now = new Date();
    const [userPolicy, activeDiscounts, availableBalance] = await Promise.all([
      safeGetEffectiveUserPolicy(services.userGroupService, telegramId),
      safeListActiveDiscounts(services.catalogDiscountService),
      typeof services.walletService.getAvailableBalance === 'function'
        ? services.walletService.getAvailableBalance(telegramId)
        : services.walletService.getBalance(telegramId),
    ]);
    const eligibleDiscounts = userPolicy.allowCatalogDiscounts ? activeDiscounts : [];

    let packageId: string;
    let packageName: string;
    let gbAmount: number;
    let durationDays: number;
    let finalAmount: number;
    let targetServiceId = config.serviceId;
    let rolloverQuota: boolean | undefined;
    let durationHours: number | undefined;
    let selectedPackage:
      | {
          ipLimit?: number;
          speedLimitKbps?: number;
          dataLimitResetStrategy?: 'no_reset' | 'day' | 'week' | 'month' | 'year';
        }
      | undefined;

    if (mode === 'package') {
      const reqPkgId = typeof body.packageId === 'string' ? body.packageId.trim() : '';
      if (!reqPkgId) {
        return reply.code(400).send({ error: 'packageId is required', code: 'INVALID_PACKAGE' });
      }
      const compatible = services.pricingService
        .getPackages(config.panelId, config.serviceId, false)
        .filter((p) => p.enabled !== false && p.forRenewal !== false);
      const pkg = compatible.find((p) => p.id === reqPkgId);
      if (!pkg) {
        return reply
          .code(404)
          .send({ error: 'Compatible renewal package not found', code: 'PACKAGE_NOT_FOUND' });
      }
      const liveUsdRate =
        pkg.priceCurrency === 'USDT' && typeof services.pricingService.getLiveUsdRate === 'function'
          ? await services.pricingService.getLiveUsdRate().catch(() => null)
          : null;
      const resolved =
        typeof services.pricingService.resolvePackagePrice === 'function'
          ? services.pricingService.resolvePackagePrice(pkg, eligibleDiscounts, now, userPolicy, {
              isRenewal: true,
              liveUsdRate,
            })
          : resolvePackagePolicyPricing(pkg, eligibleDiscounts, userPolicy, now, {
              isRenewal: true,
              liveUsdRate,
            });
      if (resolved.currencyUnavailable) {
        return reply.code(503).send({
          error: 'Live currency exchange rate is currently unavailable',
          code: 'CURRENCY_RATE_UNAVAILABLE',
        });
      }
      packageId = pkg.id;
      packageName = pkg.name;
      gbAmount = pkg.gbAmount;
      durationDays = pkg.durationDays;
      durationHours = pkg.durationHours;
      finalAmount = resolved.effectivePrice;
      targetServiceId = pkg.serviceId ?? config.serviceId;
      rolloverQuota = pkg.rolloverQuota;
      selectedPackage = pkg;
    } else {
      if (ts && !customVolumeEnabled(ts)) {
        return reply
          .code(400)
          .send({ error: 'Custom volume renewal is disabled', code: 'CUSTOM_VOLUME_DISABLED' });
      }
      const minGb =
        typeof ts?.getSettingNum === 'function'
          ? Math.max(1, ts.getSettingNum('custom_min_gb', 5))
          : 5;
      const maxGb =
        typeof ts?.getSettingNum === 'function'
          ? Math.max(minGb, ts.getSettingNum('custom_max_gb', 500))
          : 500;
      const defaultDays =
        typeof ts?.getSettingNum === 'function'
          ? Math.max(1, ts.getSettingNum('custom_default_days', 30))
          : 30;
      const requestedGb = Number(body.gbAmount);
      if (!Number.isSafeInteger(requestedGb) || requestedGb < minGb || requestedGb > maxGb) {
        return reply.code(400).send({
          error: `gbAmount must be an integer between ${minGb} and ${maxGb}`,
          code: 'INVALID_GB_AMOUNT',
        });
      }
      const customPkgId = `custom_${requestedGb}gb_${defaultDays}d`;
      let resolvedCustomPrice: number;
      if (typeof services.pricingService.resolveCustomPriceWithDiscount === 'function') {
        resolvedCustomPrice = services.pricingService.resolveCustomPriceWithDiscount(
          requestedGb,
          defaultDays,
          activeDiscounts,
          now,
          userPolicy
        ).effectivePrice;
      } else {
        const customQuote = services.pricingService.getCustomPriceQuote(
          requestedGb,
          defaultDays,
          userPolicy
        );
        const catalogDiscount = userPolicy.allowCatalogDiscounts
          ? resolveBestCatalogDiscount(
              eligibleDiscounts,
              {
                packageId: customPkgId,
                categoryId: null,
                originalPrice: customQuote.totalPrice,
              },
              now
            )
          : { effectivePrice: customQuote.totalPrice };
        resolvedCustomPrice = catalogDiscount.effectivePrice;
      }
      packageId = customPkgId;
      packageName = `${requestedGb} GB · ${defaultDays}d`;
      gbAmount = requestedGb;
      durationDays = defaultDays;
      finalAmount = resolvedCustomPrice;
    }

    const shortfall = computePurchaseShortfall(
      finalAmount,
      availableBalance,
      userPolicy.creditLimit
    );
    if (shortfall > 0) {
      return reply.code(400).send({
        error: 'User has insufficient wallet balance for renewal',
        code: 'INSUFFICIENT_BALANCE',
        shortfall,
        requiredAmount: finalAmount,
        availableBalance,
        creditLimit: userPolicy.creditLimit,
      });
    }

    const useNextPlan =
      (request.body as { useNextPlan?: boolean } | undefined)?.useNextPlan === true;
    let checkoutId: string | undefined;
    if (services.purchaseCheckoutService) {
      let createdCheckoutId: string | undefined;
      try {
        const created = await services.purchaseCheckoutService.create({
          telegramId,
          kind: 'renew_config',
          configId: config.id,
          pkg: {
            id: packageId,
            name: packageName,
            gbAmount,
            durationDays,
            ...(durationHours !== undefined ? { durationHours } : {}),
            price: finalAmount,
          },
          panelId: config.panelId,
          serviceId: targetServiceId,
          quotedAmount: finalAmount,
          ...(useNextPlan ? { useNextPlan: true } : {}),
        });
        createdCheckoutId = created.id;
        await services.purchaseCheckoutService.claim(created.id, adminId, {
          allowAdminOverride: true,
          expectedKind: 'renew_config',
        });
        checkoutId = created.id;
      } catch (err: unknown) {
        if (createdCheckoutId) {
          await services.purchaseCheckoutService.fail(createdCheckoutId).catch(() => undefined);
        }
        if (err instanceof InventoryUnavailableError) {
          return reply.code(409).send({ error: err.message, code: 'INVENTORY_UNAVAILABLE' });
        }
        throw err;
      }
    }

    try {
      const result = await services.walletService.executePurchaseSaga({
        telegramId,
        amount: finalAmount,
        maxAmount: finalAmount,
        type: 'renew_config',
        configUsername: config.configUsername,
        gbAmount,
        durationDays,
        ...(durationHours !== undefined ? { durationHours } : {}),
        panelId: config.panelId,
        serviceId: targetServiceId,
        packageId,
        packageName,
        ...(checkoutId ? { checkoutId } : {}),
        ...(rolloverQuota !== undefined ? { rolloverQuota } : {}),
        ...(selectedPackage?.ipLimit !== undefined ? { ipLimit: selectedPackage.ipLimit } : {}),
        ...(selectedPackage?.speedLimitKbps !== undefined
          ? { speedLimitKbps: selectedPackage.speedLimitKbps }
          : {}),
        ...(selectedPackage?.dataLimitResetStrategy !== undefined
          ? { dataLimitResetStrategy: selectedPackage.dataLimitResetStrategy }
          : {}),
        ...(useNextPlan ? { useNextPlan: true } : {}),
        allowAdminOverride: true,
      });

      if (checkoutId && services.purchaseCheckoutService) {
        await services.purchaseCheckoutService.complete(checkoutId).catch(() => undefined);
      }

      if (services.reportGroupService?.isConfigured?.()) {
        void services.reportGroupService
          .notifyRenewalOrAddon({
            telegramId,
            configUsername: config.configUsername,
            kind: 'renew_config',
            packageName,
            amount: finalAmount,
            gbAmount,
            durationDays,
            ...(durationHours !== undefined ? { durationHours } : {}),
            queuedAsNextPlan: Boolean(result.queuedAsNextPlan),
            source: 'webapp',
          })
          .catch(() => undefined);
      }

      const balanceAfter =
        typeof services.walletService.getAvailableBalance === 'function'
          ? await services.walletService
              .getAvailableBalance(telegramId)
              .catch(() => availableBalance - finalAmount)
          : availableBalance - finalAmount;

      if (typeof services.userService.recordAdminAction === 'function') {
        await services.userService
          .recordAdminAction({
            actorTelegramId: adminId,
            action: 'admin_config_renewed',
            entityType: 'user_config',
            entityId: config.id,
            targetTelegramId: telegramId,
            metadata: {
              configUsername: config.configUsername,
              panelId: config.panelId,
              packageId,
              packageName,
              gbAmount,
              durationDays,
              amount: finalAmount,
              source: 'webapp',
              billedFromUserWallet: true,
            },
          })
          .catch((auditErr) => {
            logger.warn(
              { err: auditErr, configId: config.id, adminId },
              'Failed to record WebApp admin renewal audit log'
            );
          });
      }

      if (body.notifyUser !== false && services.botApi && services.translationService) {
        await sendAdminConfigRenewNotification(
          services.botApi,
          {
            userService: services.userService,
            translationService: services.translationService,
          },
          {
            telegramId,
            configId: config.id,
            configUsername: config.configUsername,
            userLabel: config.userLabel ?? null,
            packageName,
            gbAmount,
            durationDays,
            isCustom: mode === 'custom',
            amount: finalAmount,
            balanceAfter,
          }
        );
      }

      return reply.code(200).send({
        success: true,
        configUsername: result.configUsername,
        amount: finalAmount,
        packageName,
        gbAmount,
        durationDays,
        balanceAfter,
        queuedAsNextPlan: Boolean(result.queuedAsNextPlan),
        nextPlansCount: result.nextPlansCount ?? null,
      });
    } catch (err: unknown) {
      const code =
        typeof (err as { code?: unknown })?.code === 'string'
          ? String((err as { code?: unknown }).code)
          : undefined;
      const isOutcomePending =
        err instanceof Error &&
        (err.name === 'PurchaseOutcomePendingError' || code === 'PURCHASE_OUTCOME_PENDING');
      if (isOutcomePending) {
        return reply.code(202).send({
          error: 'being verified, funds stay reserved',
          message: 'being verified, funds stay reserved',
          code: 'PURCHASE_OUTCOME_PENDING',
        });
      }
      if (checkoutId && services.purchaseCheckoutService) {
        await services.purchaseCheckoutService.fail(checkoutId).catch(() => undefined);
      }
      if (err instanceof PurchaseInProgressError) {
        return reply.code(409).send({ error: err.message, code: 'PURCHASE_IN_PROGRESS' });
      }
      if (err instanceof RebeccaOriginDownError) {
        return reply.code(503).send({ error: 'Panel unavailable', code: 'PANEL_DOWN' });
      }
      if (err instanceof InventoryUnavailableError) {
        return reply.code(409).send({ error: err.message, code: 'INVENTORY_UNAVAILABLE' });
      }
      const message = err instanceof Error ? err.message : 'Renewal failed';
      if (message === 'USER_BANNED') {
        return reply.code(403).send({ error: 'User is banned', code: 'USER_BANNED' });
      }
      return reply.code(400).send({ error: message, ...(code ? { code } : {}) });
    }
  });

  // GET /api/admin/users/:id/configs/:configUsername/usage — live online IPs, per-node usage & next_plans
  adminScope.get<{
    Params: { id: string; configUsername: string };
    Querystring: { panelId?: string };
  }>('/api/admin/users/:id/configs/:configUsername/usage', async (request, reply) => {
    const telegramId = Number(request.params.id);
    if (!Number.isSafeInteger(telegramId) || telegramId <= 0) {
      return reply.code(400).send({ error: 'Invalid user ID' });
    }
    if (!services.configService) {
      return reply
        .code(503)
        .send({ error: 'Config service unavailable', code: 'SERVICE_UNAVAILABLE' });
    }
    const configUsername = (request.params.configUsername || '').trim();
    const panelId = request.query?.panelId?.trim() || undefined;
    const config = await services.configService.getOwnedConfigByUsername(
      telegramId,
      configUsername,
      panelId
    );
    if (!config) {
      return reply.code(404).send({ error: 'Config not found', code: 'CONFIG_NOT_FOUND' });
    }

    try {
      let originDownError: RebeccaOriginDownError | null = null;
      const captureOptional = <T>(p: Promise<T>): Promise<T | null> =>
        withTimeout(p, 5_000).catch((err) => {
          if (err instanceof RebeccaOriginDownError) {
            originDownError = err;
          }
          return null;
        });

      const [usageRes, detailRes, ipsRes] = await Promise.all([
        typeof services.configService.getRemoteConfigUsage === 'function'
          ? captureOptional(services.configService.getRemoteConfigUsage(config))
          : Promise.resolve(null),
        typeof services.configService.getRemoteConfigDetail === 'function'
          ? captureOptional(services.configService.getRemoteConfigDetail(config))
          : Promise.resolve(null),
        typeof services.configService.getRemoteConfigOnlineIps === 'function'
          ? captureOptional(services.configService.getRemoteConfigOnlineIps(config))
          : Promise.resolve(null),
      ]);

      if (!usageRes && !detailRes && !ipsRes && originDownError) {
        throw originDownError;
      }

      const nodes = (usageRes?.usages ?? []).map((u) => ({
        nodeId: u.node_id ?? null,
        nodeName: u.node_name || 'Master',
        usedTraffic: Number(u.used_traffic ?? 0),
      }));
      const onlineIps = Array.isArray(ipsRes?.ips) ? ipsRes.ips : [];
      const onlineAtMs = detailRes?.online_at ? Date.parse(detailRes.online_at) : Number.NaN;
      const isRecentlyOnline = Number.isFinite(onlineAtMs) && Date.now() - onlineAtMs <= 90_000;
      const isOnline =
        typeof detailRes?.is_online === 'boolean'
          ? detailRes.is_online
          : onlineIps.length > 0 || isRecentlyOnline;
      const nextPlans = Array.isArray(detailRes?.next_plans)
        ? detailRes.next_plans.map((plan) => ({
            id: plan.id ?? null,
            dataLimit: normalizeDataLimit(plan.data_limit) ?? null,
            expire: plan.expire ?? null,
            onHoldExpireDuration: plan.on_hold_expire_duration ?? null,
            duration: plan.duration ?? null,
            addRemainingTraffic: Boolean(plan.add_remaining_traffic),
            addRemainingTime: Boolean(plan.add_remaining_time),
          }))
        : [];

      return reply.code(200).send({
        configId: config.id,
        configUsername: config.configUsername,
        panelId: config.panelId,
        onlineAt: detailRes?.online_at ?? null,
        isOnline,
        subUpdatedAt: detailRes?.sub_updated_at ?? null,
        subLastUserAgent: detailRes?.sub_last_user_agent ?? null,
        ipLimit: detailRes?.ip_limit ?? 0,
        speedLimitKbps: detailRes?.speed_limit_kbps ?? 0,
        dataLimitResetStrategy: detailRes?.data_limit_reset_strategy ?? 'no_reset',
        lifetimeUsedTraffic: detailRes?.lifetime_used_traffic ?? null,
        onlineIps,
        nodes,
        nextPlans,
      });
    } catch (err) {
      if (err instanceof RebeccaOriginDownError) {
        return reply.code(503).send({ error: 'Panel unavailable', code: 'PANEL_DOWN' });
      }
      throw err;
    }
  });

  // POST /api/admin/users/:id/configs/:configUsername/transfer — admin ownership transfer
  adminScope.post<{
    Params: { id: string; configUsername: string };
    Body: { toTelegramId?: number | string; recipient?: string; panelId?: string };
  }>('/api/admin/users/:id/configs/:configUsername/transfer', async (request, reply) => {
    const fromTelegramId = Number(request.params.id);
    if (!Number.isSafeInteger(fromTelegramId) || fromTelegramId <= 0) {
      return reply.code(400).send({ error: 'Invalid user ID' });
    }
    if (!services.configService || !services.configTransferService) {
      return reply
        .code(503)
        .send({ error: 'Transfer service unavailable', code: 'SERVICE_UNAVAILABLE' });
    }
    let toTelegramId: number | undefined;
    const rawTarget = request.body?.toTelegramId;
    if (rawTarget !== undefined && rawTarget !== null && String(rawTarget).trim() !== '') {
      const parsed =
        typeof rawTarget === 'number' ? Math.trunc(rawTarget) : Number(String(rawTarget).trim());
      if (Number.isSafeInteger(parsed) && parsed > 0) {
        toTelegramId = parsed;
      }
    }
    if (!toTelegramId && typeof request.body?.recipient === 'string') {
      const rawRecipient = request.body.recipient.trim();
      if (rawRecipient) {
        if (typeof services.userService.findTransferRecipient === 'function') {
          const target = await services.userService.findTransferRecipient(rawRecipient);
          if (!target) {
            return reply
              .code(404)
              .send({ error: 'Recipient user not found', code: 'TRANSFER_TARGET_NOT_FOUND' });
          }
          toTelegramId = target.telegramId;
        } else if (/^\d{5,20}$/u.test(rawRecipient)) {
          toTelegramId = Number(rawRecipient);
        }
      }
    }
    if (!toTelegramId || !Number.isSafeInteger(toTelegramId) || toTelegramId <= 0) {
      return reply.code(400).send({
        error: 'Valid recipient Telegram ID or username is required',
        code: 'INVALID_RECIPIENT',
      });
    }
    if (toTelegramId === fromTelegramId) {
      return reply
        .code(400)
        .send({ error: 'Cannot transfer to the same user', code: 'TRANSFER_TO_SELF' });
    }
    const configUsername = (request.params.configUsername || '').trim();
    const panelId = request.body?.panelId?.trim() || undefined;
    const config = await services.configService.getOwnedConfigByUsername(
      fromTelegramId,
      configUsername,
      panelId
    );
    if (!config) {
      return reply.code(404).send({ error: 'Config not found', code: 'CONFIG_NOT_FOUND' });
    }

    try {
      const result = await services.configTransferService.transfer({
        configId: config.id,
        fromTelegramId,
        toTelegramId,
        actorTelegramId: request.userSession!.telegramId,
        allowAdminOverride: true,
      });
      return reply.code(200).send({
        success: true,
        configId: config.id,
        configUsername: result.configUsername,
        panelId: config.panelId,
        fromTelegramId: result.fromTelegramId,
        toTelegramId: result.toTelegramId,
      });
    } catch (err: unknown) {
      if (err instanceof RebeccaOriginDownError) {
        return reply.code(503).send({ error: 'Panel unavailable', code: 'PANEL_DOWN' });
      }
      const code = err instanceof Error ? err.message : 'TRANSFER_FAILED';
      const status =
        code === 'TRANSFER_TARGET_NOT_FOUND' || code === 'CONFIG_NOT_FOUND'
          ? 404
          : code === 'TRANSFER_TARGET_BANNED' || code === 'TRANSFER_SENDER_BANNED'
            ? 403
            : code === 'CONFIG_TRANSFER_ACTIVE_OPERATION' || code === 'TRANSFER_CONFLICT'
              ? 409
              : 400;
      return reply.code(status).send({ error: code, code });
    }
  });

  // POST /api/admin/users/:id/configs/:configUsername/activate-next-plan
  adminScope.post<{
    Params: { id: string; configUsername: string };
    Body?: { panelId?: string };
  }>('/api/admin/users/:id/configs/:configUsername/activate-next-plan', async (request, reply) => {
    const telegramId = Number(request.params.id);
    if (!Number.isSafeInteger(telegramId) || telegramId <= 0) {
      return reply.code(400).send({ error: 'Invalid user ID' });
    }
    if (typeof services.configService?.activateNextPlan !== 'function') {
      return reply
        .code(503)
        .send({ error: 'Next plan activation unavailable', code: 'SERVICE_UNAVAILABLE' });
    }
    const configUsername = (request.params.configUsername || '').trim();
    const panelId = request.body?.panelId?.trim() || undefined;
    const config = await services.configService.getOwnedConfigByUsername(
      telegramId,
      configUsername,
      panelId
    );
    if (!config) {
      return reply.code(404).send({ error: 'Config not found', code: 'CONFIG_NOT_FOUND' });
    }
    try {
      const updated = await services.configService.activateNextPlan(
        config.configUsername,
        config.panelId,
        { actor: 'admin' }
      );
      if (typeof services.userService.recordAdminAction === 'function') {
        await services.userService
          .recordAdminAction({
            actorTelegramId: request.userSession!.telegramId,
            action: 'admin_activate_next_plan',
            entityType: 'user_config',
            entityId: config.id,
            targetTelegramId: telegramId,
            metadata: { configUsername: config.configUsername, panelId: config.panelId },
          })
          .catch(() => undefined);
      }
      const normalizedDataLimit = normalizeDataLimit(updated.data_limit) ?? null;
      const mappedNextPlans = Array.isArray(updated.next_plans)
        ? updated.next_plans.map((plan) => ({
            id: plan.id ?? null,
            dataLimit: normalizeDataLimit(plan.data_limit) ?? null,
            expire: plan.expire ?? null,
            onHoldExpireDuration: plan.on_hold_expire_duration ?? null,
            duration: plan.duration ?? null,
            addRemainingTraffic: Boolean(plan.add_remaining_traffic),
            addRemainingTime: Boolean(plan.add_remaining_time),
          }))
        : [];
      return reply.code(200).send({
        success: true,
        configUsername: updated.username,
        status: updated.status,
        expire: updated.expire ?? null,
        dataLimit: normalizedDataLimit,
        nextPlansCount: mappedNextPlans.length,
        config: {
          panelStatus: updated.status ?? null,
          panelDataLimit: normalizedDataLimit,
          panelUsedTraffic: Number(updated.used_traffic ?? 0),
          panelExpire: updated.expire ?? null,
          nextPlans: mappedNextPlans,
        },
      });
    } catch (err: unknown) {
      if (err instanceof RebeccaOriginDownError) {
        return reply.code(503).send({ error: 'Panel unavailable', code: 'PANEL_DOWN' });
      }
      const code = err instanceof Error ? err.message : 'ACTIVATE_NEXT_PLAN_FAILED';
      const status = code === 'NO_NEXT_PLAN_QUEUED' ? 409 : 400;
      return reply.code(status).send({ error: code, code });
    }
  });

  // GET /api/admin/users/pending-grants
  adminScope.get<{
    Querystring: { includeClaimed?: string };
  }>('/api/admin/users/pending-grants', async (request, reply) => {
    const includeClaimed = request.query?.includeClaimed === '1';
    const grants = await resolvePendingGrantService().listGrants({ includeClaimed });
    return reply.code(200).send({ grants });
  });

  // POST /api/admin/users/pending-grants (or smart resolve-or-grant by @username / Telegram ID)
  adminScope.post<{
    Body: {
      identifier?: string;
      username?: string;
      initialBalance?: number;
      groupId?: string | null;
      groupDurationDays?: number | null;
      assignedConfigPanelId?: string | null;
      assignedConfigUsername?: string | null;
      note?: string | null;
    };
  }>('/api/admin/users/pending-grants', async (request, reply) => {
    const body = request.body || {};
    const rawIdentifier =
      typeof (body.identifier ?? body.username) === 'string'
        ? String(body.identifier ?? body.username).trim()
        : '';
    if (!rawIdentifier) {
      return reply.code(400).send({ error: 'Username or Telegram ID is required' });
    }

    // Validate initialBalance, groupDurationDays, and groupId upfront before any mutation
    const initialBalance =
      body.initialBalance === undefined || body.initialBalance === null
        ? 0
        : typeof body.initialBalance === 'number' &&
            Number.isSafeInteger(body.initialBalance) &&
            body.initialBalance >= 0
          ? body.initialBalance
          : Number.NaN;
    if (Number.isNaN(initialBalance)) {
      return reply
        .code(400)
        .send({ error: 'Invalid initial balance', code: 'INVALID_INITIAL_BALANCE' });
    }

    const groupId =
      typeof body.groupId === 'string' && body.groupId.trim() ? body.groupId.trim() : null;
    const groupDurationDays =
      body.groupDurationDays === undefined || body.groupDurationDays === null
        ? null
        : typeof body.groupDurationDays === 'number' &&
            Number.isSafeInteger(body.groupDurationDays) &&
            body.groupDurationDays >= 1 &&
            body.groupDurationDays <= 3_650
          ? body.groupDurationDays
          : Number.NaN;
    if (Number.isNaN(groupDurationDays)) {
      return reply
        .code(400)
        .send({ error: 'Invalid group duration days (1-3650)', code: 'INVALID_GROUP_DURATION' });
    }

    if (groupId && services.userGroupService) {
      const allGroups = await services.userGroupService.listGroups();
      if (!allGroups.some((g) => g.id === groupId)) {
        return reply
          .code(404)
          .send({ error: 'User group not found', code: 'USER_GROUP_NOT_FOUND' });
      }
    }

    const actorId = request.userSession!.telegramId;
    const numericId = /^\d{4,16}$/u.test(rawIdentifier) ? Number(rawIdentifier) : null;
    const note = typeof body.note === 'string' && body.note.trim() ? body.note.trim() : null;

    // 1. Strictly check if user already exists by exact Telegram ID or exact @username
    //    (never fuzzy omnisearch, which could credit an unrelated user!)
    const existingProfile =
      typeof services.userService.findExactProfileByIdentifier === 'function'
        ? await services.userService.findExactProfileByIdentifier(rawIdentifier)
        : null;
    if (existingProfile) {
      const applied: { balanceAdded?: number; groupAssigned?: string } = {};
      if (initialBalance > 0) {
        await services.walletService.adjustBalanceAdmin({
          telegramId: existingProfile.telegramId,
          operation: 'add',
          amount: initialBalance,
          adminId: actorId,
          description: note || 'Admin quick user grant',
        });
        applied.balanceAdded = initialBalance;
      }
      if (groupId && services.userGroupService) {
        const expiresAt =
          groupDurationDays && groupDurationDays > 0
            ? new Date(Date.now() + groupDurationDays * 86_400_000)
            : null;
        await services.userGroupService.assignUserGroup({
          telegramId: existingProfile.telegramId,
          groupId,
          expiresAt,
          actorAdminId: actorId,
        });
        applied.groupAssigned = groupId;
      }
      return reply.code(200).send({
        mode: 'existing_user',
        user: existingProfile,
        applied,
      });
    }

    // 2. If numeric Telegram ID was passed and not in DB, pre-create user row cleanly
    if (numericId !== null && Number.isSafeInteger(numericId) && numericId > 0) {
      const createdUser = await services.walletService.getOrCreateUser(
        numericId,
        null,
        null,
        null,
        undefined,
        undefined,
        'admin_webapp'
      );
      const applied: { balanceAdded?: number; groupAssigned?: string } = {};
      if (initialBalance > 0) {
        await services.walletService.adjustBalanceAdmin({
          telegramId: createdUser.telegramId,
          operation: 'add',
          amount: initialBalance,
          adminId: actorId,
          description: note || 'Admin initial balance',
        });
        applied.balanceAdded = initialBalance;
      }
      if (groupId && services.userGroupService) {
        const expiresAt =
          groupDurationDays && groupDurationDays > 0
            ? new Date(Date.now() + groupDurationDays * 86_400_000)
            : null;
        await services.userGroupService.assignUserGroup({
          telegramId: createdUser.telegramId,
          groupId,
          expiresAt,
          actorAdminId: actorId,
        });
        applied.groupAssigned = groupId;
      }
      return reply.code(201).send({
        mode: 'created_by_id',
        user: createdUser,
        applied,
      });
    }

    // 3. Otherwise, pre-register a pending @username grant to be auto-claimed on /start
    const normalizedUsername = normalizeTelegramUsername(rawIdentifier);
    if (!isValidTelegramUsername(normalizedUsername)) {
      return reply.code(400).send({
        error: 'Invalid Telegram @username or numeric Telegram ID',
        code: 'INVALID_TELEGRAM_USERNAME',
      });
    }

    try {
      const grant = await resolvePendingGrantService().upsertGrant({
        username: normalizedUsername,
        initialBalance,
        groupId,
        groupDurationDays,
        assignedConfigPanelId:
          typeof body.assignedConfigPanelId === 'string' && body.assignedConfigPanelId.trim()
            ? body.assignedConfigPanelId.trim()
            : null,
        assignedConfigUsername:
          typeof body.assignedConfigUsername === 'string' && body.assignedConfigUsername.trim()
            ? body.assignedConfigUsername.trim()
            : null,
        note,
        actorTelegramId: actorId,
      });

      return reply.code(201).send({
        mode: 'pending_username_grant',
        grant,
      });
    } catch (err: unknown) {
      const rawCode = err instanceof Error ? err.message : '';
      if (rawCode === 'INVALID_TELEGRAM_USERNAME' || rawCode === 'INVALID_INITIAL_BALANCE') {
        return reply.code(400).send({ error: rawCode, code: rawCode });
      }
      logger.warn({ err, actorId }, 'Failed to upsert pending username grant');
      return reply
        .code(400)
        .send({ error: 'Failed to save pending grant', code: 'PENDING_GRANT_FAILED' });
    }
  });

  // DELETE /api/admin/users/pending-grants/:id
  adminScope.delete<{
    Params: { id: string };
  }>('/api/admin/users/pending-grants/:id', async (request, reply) => {
    const deleted = await resolvePendingGrantService().deleteGrant(
      request.params.id,
      request.userSession!.telegramId
    );
    if (!deleted) {
      return reply.code(404).send({ error: 'Pending grant not found' });
    }
    return reply.code(200).send({ success: true, deletedId: request.params.id });
  });
}
