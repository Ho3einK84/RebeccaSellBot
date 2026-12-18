import type { FastifyInstance } from 'fastify';
import type { Api } from 'grammy';
import { adminGuardWithCheck } from '../middleware/adminGuard.js';
import type { WalletService } from '../../../domain/services/WalletService.js';
import type { UserService } from '../../../domain/services/UserService.js';
import type { ConfigService } from '../../../domain/services/ConfigService.js';
import {
  resolveEffectiveCustomPerGbRate,
  resolvePackagePolicyPricing,
  type PricingService,
} from '../../../domain/services/PricingService.js';
import {
  resolveBestCatalogDiscount,
  safeListActiveDiscounts,
  type CatalogDiscountService,
} from '../../../domain/services/CatalogDiscountService.js';
import type { PurchaseCheckoutService } from '../../../domain/services/PurchaseCheckoutService.js';
import { computePurchaseShortfall } from '../../../domain/services/WalletSupport.js';
import { computeRolloverPreview } from '../../../telegram/checkoutRenderer.js';
import {
  detectIranianBankName,
  generateBankCardId,
  hasDuplicateCardNumber,
  isValidBankCardNumber,
  MAX_BANK_CARDS,
  normalizeCardNumber,
  PaymentService,
  type BankCardConfig,
} from '../../../domain/services/PaymentService.js';
import {
  type RebeccaPanelRegistry,
  RebeccaPanelInUseError,
} from '../../../domain/services/RebeccaPanelRegistry.js';
import {
  InventoryUnavailableError,
  MAX_INVENTORY_VALUE,
  type InventoryService,
} from '../../../domain/services/InventoryService.js';
import {
  getCachedPanelHealth,
  invalidatePanelHealthCache,
} from '../../../domain/services/PanelHealthCache.js';
import {
  RebeccaApiError,
  RebeccaOriginDownError,
  type RebeccaDataLimitResetStrategy,
} from '../../../domain/services/RebeccaService.js';
import {
  isValidTelegramUsername,
  normalizeTelegramUsername,
  PendingUsernameGrantService,
} from '../../../domain/services/PendingUsernameGrantService.js';
import type { AdminService } from '../../../domain/services/AdminService.js';
import type { TranslationService } from '../../../domain/services/TranslationService.js';
import {
  formatUserGroupDisplayLabel,
  safeGetEffectiveUserPolicy,
  type UserGroupService,
} from '../../../domain/services/UserGroupService.js';
import {
  PurchaseInProgressError,
  TopupVoidError,
  type AdminBalanceOperation,
} from '../../../domain/services/WalletContracts.js';
import {
  customVolumeEnabled,
  receiptDuplicatePolicy,
  renewalRolloverEnabled,
  uniqueTopupAmountEnabled,
} from '../../../domain/services/FeatureSettings.js';
import { validateRebeccaBaseUrl } from '../../../infra/rebeccaBaseUrl.js';
import { getAppVersionInfo } from '../../../infra/appVersion.js';
import { logger } from '../../../infra/logger.js';
import { downloadTelegramFile, extensionForContentType } from '../../../infra/telegramFiles.js';
import {
  formatDuplicateReceiptBanner,
  sendAdminConfigRenewNotification,
  sendReceiptApprovalNotification,
  sendReceiptRejectionNotification,
  sendReceiptVoidedNotification,
  sendBalanceAdjustmentNotification,
} from '../../../telegram/features/admin/adminNotifications.js';
import { formatReceiptShortId } from '../../../telegram/features/admin/receiptRoutes.js';

interface ReceiptActionBody {
  action: 'approve' | 'reject' | 'void';
  reason?: string;
  disablePurchasedConfigs?: boolean;
}

interface AdjustBalanceBody {
  operation: AdminBalanceOperation;
  amount: number;
  reason: string;
}

export function registerAdminRoutes(
  app: FastifyInstance,
  services: {
    walletService: WalletService;
    userService: UserService;
    configService?: ConfigService;
    pricingService?: PricingService;
    paymentService?: PaymentService;
    panelRegistry: RebeccaPanelRegistry;
    inventoryService?: InventoryService;
    catalogDiscountService?: CatalogDiscountService;
    purchaseCheckoutService?: PurchaseCheckoutService;
    botToken?: string;
    adminService?: Pick<AdminService, 'isAdmin'> & { adminIds?: number[] };
    adminIds?: number[];
    botApi?: Api;
    translationService?: TranslationService;
    userGroupService?: UserGroupService;
    pendingUsernameGrantService?: PendingUsernameGrantService;
  }
): void {
  const resolvePendingGrantService = () =>
    services.pendingUsernameGrantService ?? new PendingUsernameGrantService(services.panelRegistry);
  app.register(async (adminScope) => {
    // Re-validate the admin registry on every request: a JWT signed before
    // an admin was removed must stop working immediately, not after 12h.
    adminScope.addHook('preHandler', (request, reply) =>
      adminGuardWithCheck(
        request,
        reply,
        services.adminService ? (id) => services.adminService!.isAdmin(id) : undefined
      )
    );

    // GET /api/admin/stats
    adminScope.get<{
      Querystring: { refresh?: string };
    }>('/api/admin/stats', async (request, reply) => {
      const forceRefresh = request.query?.refresh === '1' || request.query?.refresh === 'true';
      const dbStartedAt = performance.now();
      const [stats, cachedPanelHealth, fleetSnapshot] = await Promise.all([
        services.walletService.getDashboardStats().catch(() => null),
        getCachedPanelHealth(services.panelRegistry, {
          timeoutMs: 2_500,
          useCache: !forceRefresh,
        }),
        services.inventoryService
          ? services.inventoryService.getFleetCapacitySnapshot().catch(() => null)
          : Promise.resolve(null),
      ]);
      const dbLatencyMs = Math.max(0, Math.round(performance.now() - dbStartedAt));
      const panelHealth = cachedPanelHealth
        ? {
            configured: cachedPanelHealth.configured,
            healthy: cachedPanelHealth.healthy,
            allHealthy: cachedPanelHealth.allHealthy,
            latencyMs: cachedPanelHealth.latencyMs,
          }
        : { configured: 0, healthy: 0, allHealthy: false, latencyMs: 0 };

      return reply.code(200).send({
        stats,
        panelHealth,
        fleetCapacity: fleetSnapshot?.summary ?? null,
        dbLatencyMs,
        appVersion: getAppVersionInfo(),
      });
    });

    // GET /api/admin/receipts
    adminScope.get<{
      Querystring: {
        page?: string;
        limit?: string;
        status?: 'pending' | 'approved' | 'rejected' | 'voided' | 'all';
        source?: 'all' | 'manual_receipt' | 'forapp';
        search?: string;
      };
    }>('/api/admin/receipts', async (request, reply) => {
      const page = clampPositiveInt(request.query.page, 1, 1_000_000);
      const limit = clampPositiveInt(request.query.limit, 10, 50);
      const status = request.query.status ?? 'pending';
      const rawSource = request.query.source;
      const source: 'all' | 'manual_receipt' | 'forapp' =
        rawSource === 'manual_receipt' || rawSource === 'forapp' ? rawSource : 'all';
      const search = request.query.search;
      const rawResult =
        typeof services.walletService.listTopupsPage === 'function'
          ? await services.walletService.listTopupsPage({
              page,
              pageSize: limit,
              status,
              source,
              search,
            })
          : await services.walletService.listPendingTopupsPage(page, limit);

      const ts = services.translationService;
      const defaultLocale =
        typeof ts?.getDefaultLocale === 'function' ? ts.getDefaultLocale() : 'fa';

      const enrichedItems = rawResult.items.map((item) => {
        const record = item as typeof item & {
          fileUniqueId?: string | null;
          fileSha256?: string | null;
          duplicateOfReceiptId?: string | null;
          cardId?: string | null;
          cardNumber?: string | null;
          voidedAt?: Date | string | null;
          voidedBy?: number | null;
          voidReason?: string | null;
          source?: 'manual_receipt' | 'forapp_auto' | 'forapp_manual';
          bankName?: string | null;
          forappCode?: string | null;
          matchedOrderId?: string | null;
          rawBody?: string | null;
        };
        const duplicateOfReceiptId = record.duplicateOfReceiptId ?? null;
        let duplicateWarning: string | null = null;
        if (duplicateOfReceiptId) {
          const shortId = formatReceiptShortId(duplicateOfReceiptId);
          const translated =
            ts && typeof ts.get === 'function'
              ? formatDuplicateReceiptBanner(
                  ts,
                  defaultLocale,
                  duplicateOfReceiptId,
                  formatReceiptShortId
                )
              : null;
          duplicateWarning =
            translated && translated !== 'admin_receipt_duplicate_warning'
              ? translated
              : `⚠️ هشدار رسید تکراری (مشابه رسید #${shortId})`;
        }

        const resolvedPaymentService =
          services.paymentService ??
          (ts && typeof ts.getSetting === 'function' ? new PaymentService(ts) : undefined);
        const cardSummary =
          record.cardId || record.cardNumber
            ? (resolvedPaymentService?.resolveCardDisplayLabel(
                { cardId: record.cardId, cardNumber: record.cardNumber },
                defaultLocale === 'en' ? 'en' : 'fa'
              ) ?? null)
            : null;

        return {
          ...item,
          fileUniqueId: record.fileUniqueId ?? null,
          fileSha256: record.fileSha256 ?? null,
          duplicateOfReceiptId,
          cardId: record.cardId ?? null,
          cardNumber: record.cardNumber ?? null,
          cardSummary,
          voidedAt: record.voidedAt ?? null,
          voidedBy: record.voidedBy ?? null,
          voidReason: record.voidReason ?? null,
          duplicateWarning,
          source: record.source ?? 'manual_receipt',
          bankName: record.bankName ?? null,
          forappCode: record.forappCode ?? null,
          matchedOrderId: record.matchedOrderId ?? null,
          rawBody: record.rawBody ?? null,
        };
      });

      return reply.code(200).send({
        ...rawResult,
        items: enrichedItems,
      });
    });

    // GET /api/admin/receipts/settings
    adminScope.get('/api/admin/receipts/settings', async (_request, reply) => {
      const ts = services.translationService;
      const enabled = ts ? ts.getSettingBool('receipt_notify_enabled', true) : true;
      const mode = ts
        ? (ts.getSetting('receipt_notify_mode', 'full') as 'full' | 'simple')
        : 'full';
      const duplicatePolicy = ts ? receiptDuplicatePolicy(ts) : 'warn';
      const adminsRaw = ts ? ts.getSetting('receipt_notify_admins', '').trim() : '';
      const selectedAdmins =
        !adminsRaw || adminsRaw === 'all'
          ? []
          : adminsRaw
              .split(',')
              .map((s) => Number(s.trim()))
              .filter((n) => Number.isSafeInteger(n) && n > 0);

      const allAdmins = services.adminService?.adminIds ?? services.adminIds ?? [];
      const adminProfiles = await Promise.all(
        allAdmins.map(async (id) => {
          const profile =
            typeof services.userService.findProfile === 'function'
              ? await services.userService.findProfile(String(id)).catch(() => null)
              : null;
          return {
            telegramId: id,
            username: profile?.username ?? null,
            firstName: profile?.firstName ?? null,
            lastName: profile?.lastName ?? null,
          };
        })
      );

      return reply.code(200).send({
        enabled,
        mode,
        duplicatePolicy,
        admins: selectedAdmins,
        allAdmins,
        adminProfiles,
      });
    });

    // PUT /api/admin/receipts/settings
    adminScope.put<{
      Body: {
        enabled?: boolean;
        mode?: 'full' | 'simple';
        duplicatePolicy?: 'warn' | 'block';
        admins?: number[];
      };
    }>(
      '/api/admin/receipts/settings',
      {
        schema: {
          body: {
            type: 'object',
            properties: {
              enabled: { type: 'boolean' },
              mode: { type: 'string', enum: ['full', 'simple'] },
              duplicatePolicy: { type: 'string', enum: ['warn', 'block'] },
              admins: { type: 'array', items: { type: 'number' } },
            },
          },
        },
      },
      async (request, reply) => {
        const { enabled, mode, duplicatePolicy, admins } = request.body;
        const ts = services.translationService;
        if (!ts) {
          return reply.code(500).send({ error: 'Translation service unavailable' });
        }

        if (typeof enabled === 'boolean') {
          await ts.updateSetting('receipt_notify_enabled', String(enabled));
        }

        if (mode === 'full' || mode === 'simple') {
          await ts.updateSetting('receipt_notify_mode', mode);
        }

        if (duplicatePolicy === 'warn' || duplicatePolicy === 'block') {
          await ts.updateSetting('receipt_duplicate_policy', duplicatePolicy);
        }

        if (Array.isArray(admins)) {
          if (admins.length > 50) {
            return reply.code(400).send({ error: 'Too many notification admin IDs (max 50)' });
          }
          const isActiveAdmin = (candidateId: number): boolean => {
            if (typeof services.adminService?.isAdmin === 'function') {
              return services.adminService.isAdmin(candidateId);
            }
            return Boolean(services.adminIds?.includes(candidateId));
          };
          const validIds: number[] = [];
          for (const id of admins) {
            if (!Number.isSafeInteger(id) || id <= 0) {
              return reply.code(400).send({ error: 'Invalid admin ID in receipt_notify_admins' });
            }
            if (!isActiveAdmin(id)) {
              return reply.code(400).send({
                error: `Telegram ID ${id} is not an active administrator`,
                code: 'NON_ADMIN_RECIPIENT',
              });
            }
            if (!validIds.includes(id)) {
              validIds.push(id);
            }
          }
          const val = validIds.length === 0 ? '' : validIds.join(',');
          await ts.updateSetting('receipt_notify_admins', val);
        }

        return reply.code(200).send({ success: true });
      }
    );

    // POST /api/admin/receipts/batch-action
    adminScope.post<{
      Body: { ids: string[]; action: 'approve' };
    }>(
      '/api/admin/receipts/batch-action',
      {
        schema: {
          body: {
            type: 'object',
            required: ['ids', 'action'],
            properties: {
              ids: { type: 'array', items: { type: 'string' } },
              action: { type: 'string', enum: ['approve'] },
            },
          },
        },
      },
      async (request, reply) => {
        const { ids, action } = request.body;
        const adminId = request.userSession!.telegramId;
        const cleanedIds = Array.isArray(ids)
          ? Array.from(new Set(ids.map((v) => v.trim()).filter(Boolean)))
          : [];
        if (cleanedIds.length === 0) {
          return reply.code(400).send({ error: 'No receipt IDs provided' });
        }
        if (cleanedIds.length > 100) {
          return reply
            .code(400)
            .send({ error: 'Cannot process more than 100 receipts in a single batch' });
        }

        if (action === 'approve') {
          let approvedCount = 0;
          for (const receiptId of cleanedIds) {
            if (receiptId.toLowerCase().startsWith('fad_')) continue;
            try {
              const result = await services.walletService.approveTopup(receiptId, adminId);
              if (!result) continue;
              approvedCount += 1;

              if (services.botApi && services.translationService) {
                await sendReceiptApprovalNotification(
                  services.botApi,
                  {
                    userService: services.userService,
                    translationService: services.translationService,
                  },
                  {
                    telegramId: result.telegramId,
                    amount: result.amount,
                    receiptId,
                  }
                );
              }
            } catch (err) {
              logger.error({ err, receiptId }, 'Batch receipt approval error');
            }
          }

          return reply.code(200).send({ success: true, approvedCount });
        }

        return reply.code(400).send({ error: 'Unsupported batch action' });
      }
    );

    // GET /api/admin/receipts/:id/photo — securely proxy Telegram-hosted
    // receipt images through the backend without ever exposing BOT_TOKEN.
    adminScope.get<{
      Params: { id: string };
      Querystring: { download?: string };
    }>('/api/admin/receipts/:id/photo', async (request, reply) => {
      const { id } = request.params;
      const receipt =
        typeof services.walletService.getTopupById === 'function'
          ? await services.walletService.getTopupById(id)
          : await services.walletService.getPendingTopup(id);
      if (!receipt) {
        return reply.code(404).send({ error: 'Receipt not found' });
      }
      if (!services.botToken) {
        return reply.code(404).send({ error: 'Receipt photo unavailable' });
      }

      const downloaded = await downloadTelegramFile(services.botToken, receipt.photoFileId);
      if (!downloaded.ok) {
        return reply.code(502).send({ error: downloaded.error });
      }

      const safeId = id.replace(/[^a-zA-Z0-9._-]/g, '_');
      const ext = extensionForContentType(downloaded.contentType);
      const forceAttachment =
        Boolean(request.query?.download) || downloaded.contentType === 'application/pdf';
      const disposition = forceAttachment
        ? `attachment; filename="receipt-${safeId}${ext}"`
        : `inline; filename="receipt-${safeId}${ext}"`;

      return reply
        .header('Content-Type', downloaded.contentType)
        .header('Content-Disposition', disposition)
        .header('Cache-Control', 'private, no-store')
        .header('Content-Security-Policy', "default-src 'none'; sandbox")
        .header('X-Content-Type-Options', 'nosniff')
        .send(downloaded.buffer);
    });

    // POST /api/admin/receipts/:id/action
    adminScope.post<{
      Params: { id: string };
      Body: ReceiptActionBody;
    }>(
      '/api/admin/receipts/:id/action',
      {
        schema: {
          body: {
            type: 'object',
            required: ['action'],
            properties: {
              action: { type: 'string', enum: ['approve', 'reject', 'void'] },
              reason: { type: 'string' },
              disablePurchasedConfigs: { type: 'boolean' },
            },
          },
        },
      },
      async (request, reply) => {
        const { id } = request.params;
        const { action, reason, disablePurchasedConfigs } = request.body;
        const adminId = request.userSession!.telegramId;

        if (id.trim().toLowerCase().startsWith('fad_')) {
          return reply.code(400).send({
            error: 'Automated ForApp deposits cannot be modified via manual receipt actions',
            code: 'FORAPP_DEPOSIT_IMMUTABLE',
          });
        }

        if (action === 'approve') {
          try {
            const result = await services.walletService.approveTopup(id, adminId);
            if (!result) {
              return reply.code(404).send({ error: 'Receipt not found or already processed' });
            }

            if (services.botApi && services.translationService) {
              await sendReceiptApprovalNotification(
                services.botApi,
                {
                  userService: services.userService,
                  translationService: services.translationService,
                },
                {
                  telegramId: result.telegramId,
                  amount: result.amount,
                  receiptId: id,
                }
              );
            }

            return reply.code(200).send({ success: true, result });
          } catch (err: unknown) {
            if (err instanceof Error && err.message === 'USER_NOT_FOUND') {
              return reply.code(404).send({ error: 'Receipt owner not found' });
            }
            throw err;
          }
        }

        if (action === 'void') {
          try {
            const result = await services.walletService.voidApprovedTopup({
              receiptId: id,
              adminId,
              reason: reason?.trim() || undefined,
              disablePurchasedConfigs: Boolean(disablePurchasedConfigs),
              disableConfig: services.configService
                ? (username, panelId) =>
                    services.configService!.disableConfig(username, panelId, {
                      actor: 'void_receipt',
                    })
                : undefined,
            });

            if (!result.alreadyVoided && services.botApi && services.translationService) {
              try {
                await sendReceiptVoidedNotification(
                  services.botApi,
                  {
                    userService: services.userService,
                    translationService: services.translationService,
                  },
                  {
                    telegramId: result.telegramId,
                    receiptId: id,
                    amount: result.originalAmount,
                    deductedAmount: result.deductedAmount,
                    disabledConfigsCount: result.disabledConfigs.length,
                    shortId: formatReceiptShortId(id),
                  }
                );
              } catch (notifyErr) {
                logger.warn(
                  { err: notifyErr, receiptId: id },
                  'Failed to send receipt void notification'
                );
              }
            }

            return reply.code(200).send({ success: true, result });
          } catch (err: unknown) {
            if (err instanceof TopupVoidError) {
              if (err.reason === 'not_found') {
                return reply.code(404).send({ error: 'Receipt not found', code: 'not_found' });
              }
              return reply
                .code(400)
                .send({ error: 'Only approved receipts can be voided', code: 'not_approved' });
            }
            if (err instanceof Error && err.message === 'TOPUP_VOID_PURCHASE_IN_PROGRESS') {
              return reply.code(409).send({
                error: 'User has an in-flight purchase reserving these funds; retry shortly',
                code: 'TOPUP_VOID_PURCHASE_IN_PROGRESS',
              });
            }
            if (err instanceof Error && err.message === 'USER_NOT_FOUND') {
              return reply.code(404).send({ error: 'Receipt owner not found' });
            }
            throw err;
          }
        }

        if (!reason?.trim()) {
          return reply.code(400).send({ error: 'A rejection reason is required' });
        }

        const trimmedReason = reason.trim();
        let result;
        try {
          result = await services.walletService.rejectTopup(id, adminId, trimmedReason);
        } catch (err: unknown) {
          if (err instanceof Error && err.message === 'USER_NOT_FOUND') {
            return reply.code(404).send({ error: 'Receipt owner not found' });
          }
          throw err;
        }
        if (!result) {
          return reply.code(404).send({ error: 'Receipt not found or already processed' });
        }

        if (services.botApi && services.translationService) {
          try {
            await sendReceiptRejectionNotification(
              services.botApi,
              {
                userService: services.userService,
                translationService: services.translationService,
              },
              {
                telegramId: result.telegramId,
                receiptId: id,
                reason: trimmedReason,
              }
            );
          } catch (notifyErr) {
            logger.warn(
              { err: notifyErr, receiptId: id },
              'Failed to send receipt rejection notification'
            );
          }
        }

        return reply.code(200).send({ success: true });
      }
    );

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
      const defaultLocale =
        typeof ts?.getDefaultLocale === 'function' ? ts.getDefaultLocale() : 'fa';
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

    const parseOptionalNullableInventoryLimit = (
      raw: unknown,
      fieldName: string
    ): { ok: true; value: number | null | undefined } | { ok: false; error: string } => {
      if (raw === undefined) return { ok: true, value: undefined };
      if (raw === null || raw === '') return { ok: true, value: null };
      const parsed = typeof raw === 'number' ? raw : typeof raw === 'string' ? Number(raw) : NaN;
      if (!Number.isSafeInteger(parsed) || parsed < 0 || parsed > MAX_INVENTORY_VALUE) {
        return {
          ok: false,
          error: `${fieldName} must be null or an integer between 0 and ${MAX_INVENTORY_VALUE}`,
        };
      }
      return { ok: true, value: parsed };
    };

    // GET /api/admin/panels
    adminScope.get('/api/admin/panels', async (_request, reply) => {
      const panels = services.panelRegistry.listPanels();
      const customTarget = services.pricingService?.getCustomVolumeTarget();
      const fleetSnapshot = services.inventoryService
        ? await services.inventoryService.getFleetCapacitySnapshot().catch(() => null)
        : null;
      const panelSnapById = new Map(
        (fleetSnapshot?.panels ?? []).map((snap) => [snap.panelId, snap])
      );

      const enrichedPanels = await Promise.all(
        panels.map(async (panel) => {
          const panelSnap = panelSnapById.get(panel.id);
          let activeConfigsCount = panelSnap?.activeConfigsCount ?? 0;
          let healthy = panel.enabled;
          let latencyMs: number | undefined;

          if (!panelSnap) {
            try {
              if (typeof services.panelRegistry.getPanelUsage === 'function') {
                const countRes = await services.panelRegistry.getPanelUsage(panel.id);
                activeConfigsCount = countRes.activeConfigsCount;
              }
            } catch {
              // default to 0
            }
          }

          try {
            if (panel.enabled && typeof services.panelRegistry.testConnection === 'function') {
              const testRes = await withTimeout(
                services.panelRegistry.testConnection(panel.id),
                3_500
              );
              healthy = testRes.ok;
              latencyMs = testRes.latencyMs;
            } else if (panel.enabled && typeof services.panelRegistry.getService === 'function') {
              const service = services.panelRegistry.getService(panel.id);
              const start = Date.now();
              healthy = await withTimeout(service.checkHealth(), 3_500);
              latencyMs = Date.now() - start;
            } else if (!panel.enabled) {
              healthy = false;
            }
          } catch {
            healthy = false;
          }

          const packagesCount = services.pricingService
            ? services.pricingService.getPackages(panel.id, undefined, true).length
            : 0;

          const svcSnapById = new Map(
            (panelSnap?.services ?? []).map((svc) => [svc.serviceId, svc])
          );
          const servicesWithCustom = panel.services.map((s) => {
            const svcSnap = svcSnapById.get(s.serviceId);
            return {
              ...s,
              enabled: svcSnap?.enabled ?? s.enabled ?? true,
              maxConfigs: svcSnap?.maxConfigs ?? s.maxConfigs ?? null,
              stockRemaining: svcSnap?.stockRemaining ?? s.stockRemaining ?? null,
              dailyCreateLimit: svcSnap?.dailyCreateLimit ?? s.dailyCreateLimit ?? null,
              activeConfigsCount: svcSnap?.activeConfigsCount ?? 0,
              reservedCount: svcSnap?.reservedCount ?? 0,
              todayCreatedCount: svcSnap?.todayCreatedCount ?? 0,
              remainingCapacity: svcSnap?.remainingCapacity ?? null,
              utilizationPercent: svcSnap?.utilizationPercent ?? null,
              isAvailableForCreate:
                svcSnap?.isAvailableForCreate ??
                ((panelSnap?.isAvailableForCreate ?? panel.enabled) && (s.enabled ?? true)),
              unavailableReason: svcSnap?.unavailableReason ?? null,
              isCustomTarget:
                customTarget?.panelId === panel.id && customTarget?.serviceId === s.serviceId,
            };
          });

          return {
            ...panel,
            maxConfigs: panelSnap?.maxConfigs ?? panel.maxConfigs ?? null,
            stockRemaining: panelSnap?.stockRemaining ?? panel.stockRemaining ?? null,
            dailyCreateLimit: panelSnap?.dailyCreateLimit ?? panel.dailyCreateLimit ?? null,
            reservedCount: panelSnap?.reservedCount ?? 0,
            todayCreatedCount: panelSnap?.todayCreatedCount ?? 0,
            remainingCapacity: panelSnap?.remainingCapacity ?? null,
            utilizationPercent: panelSnap?.utilizationPercent ?? null,
            isAvailableForCreate: panelSnap?.isAvailableForCreate ?? panel.enabled,
            unavailableReason: panelSnap?.unavailableReason ?? null,
            services: servicesWithCustom,
            packagesCount,
            activeConfigsCount,
            healthy,
            latencyMs,
          };
        })
      );

      const totalPanels = enrichedPanels.length;
      const enabledPanels = enrichedPanels.filter((p) => p.enabled);
      const healthyPanels = enrichedPanels.filter((p) => p.enabled && p.healthy).length;
      const disabledPanels = enrichedPanels.filter((p) => !p.enabled).length;
      const unhealthyPanels = enrichedPanels.filter((p) => p.enabled && !p.healthy).length;
      const totalActiveConfigs = enrichedPanels.reduce(
        (acc, p) => acc + (p.activeConfigsCount ?? 0),
        0
      );
      const totalServices = enrichedPanels.reduce((acc, p) => acc + p.services.length, 0);
      const allHealthy = totalPanels > 0 && enabledPanels.length > 0 && unhealthyPanels === 0;
      const fullPanelsCount =
        fleetSnapshot?.summary.fullPanelsCount ??
        enrichedPanels.filter((p) => p.enabled && !p.isAvailableForCreate).length;
      const lowCapacityPanelsCount = fleetSnapshot?.summary.lowCapacityPanelsCount ?? 0;
      const pausedServicesCount =
        fleetSnapshot?.summary.pausedServicesCount ??
        enrichedPanels.reduce(
          (acc, p) => acc + p.services.filter((s) => s.enabled === false).length,
          0
        );
      const fullServicesCount =
        fleetSnapshot?.summary.fullServicesCount ??
        enrichedPanels.reduce(
          (acc, p) =>
            acc + p.services.filter((s) => s.enabled !== false && !s.isAvailableForCreate).length,
          0
        );

      return reply.code(200).send({
        panels: enrichedPanels,
        fleetSummary: {
          totalPanels,
          healthyPanels,
          disabledPanels,
          unhealthyPanels,
          totalActiveConfigs,
          totalServices,
          allHealthy,
          fullPanelsCount,
          lowCapacityPanelsCount,
          pausedServicesCount,
          fullServicesCount,
        },
      });
    });

    // POST /api/admin/panels
    adminScope.post<{
      Body: {
        name: string;
        baseUrl: string;
        apiKey?: string;
        serviceId?: number;
        serviceName?: string;
        maxConfigs?: number | null;
        stockRemaining?: number | null;
        dailyCreateLimit?: number | null;
      };
    }>('/api/admin/panels', async (request, reply) => {
      const {
        name,
        baseUrl,
        apiKey,
        serviceId,
        serviceName,
        maxConfigs,
        stockRemaining,
        dailyCreateLimit,
      } = request.body || {};
      if (!name || typeof name !== 'string' || !name.trim() || name.trim().length > 80) {
        return reply.code(400).send({ error: 'Panel name must be between 1 and 80 characters' });
      }
      if (!baseUrl || typeof baseUrl !== 'string') {
        return reply.code(400).send({ error: 'Panel URL is required' });
      }
      let validatedUrl: string;
      try {
        validatedUrl = validateRebeccaBaseUrl(baseUrl);
      } catch (err: unknown) {
        return reply
          .code(400)
          .send({ error: err instanceof Error ? err.message : 'Invalid panel URL' });
      }
      if (apiKey !== undefined && typeof apiKey !== 'string') {
        return reply.code(400).send({ error: 'Invalid API key' });
      }
      if (serviceName !== undefined && typeof serviceName !== 'string') {
        return reply.code(400).send({ error: 'Invalid service name' });
      }
      const rawServiceId: unknown = serviceId;
      const parsedServiceId =
        rawServiceId === undefined
          ? 1
          : typeof rawServiceId === 'number' ||
              (typeof rawServiceId === 'string' && rawServiceId.trim().length > 0)
            ? Number(rawServiceId)
            : NaN;
      if (
        !Number.isSafeInteger(parsedServiceId) ||
        parsedServiceId <= 0 ||
        parsedServiceId > 2_147_483_647
      ) {
        return reply.code(400).send({ error: 'Invalid service ID' });
      }

      const parsedMaxConfigs = parseOptionalNullableInventoryLimit(maxConfigs, 'maxConfigs');
      if (!parsedMaxConfigs.ok) return reply.code(400).send({ error: parsedMaxConfigs.error });
      const parsedStock = parseOptionalNullableInventoryLimit(stockRemaining, 'stockRemaining');
      if (!parsedStock.ok) return reply.code(400).send({ error: parsedStock.error });
      const parsedDaily = parseOptionalNullableInventoryLimit(dailyCreateLimit, 'dailyCreateLimit');
      if (!parsedDaily.ok) return reply.code(400).send({ error: parsedDaily.error });

      const adminId = request.userSession!.telegramId;
      try {
        const newPanel = await services.panelRegistry.createPanel({
          name: name.trim(),
          baseUrl: validatedUrl,
          apiKey: apiKey?.trim() || undefined,
          serviceId: parsedServiceId,
          serviceName: serviceName?.trim() || 'سرویس اصلی',
          ...(parsedMaxConfigs.value !== undefined ? { maxConfigs: parsedMaxConfigs.value } : {}),
          ...(parsedStock.value !== undefined ? { stockRemaining: parsedStock.value } : {}),
          ...(parsedDaily.value !== undefined ? { dailyCreateLimit: parsedDaily.value } : {}),
        });
        invalidatePanelHealthCache(services.panelRegistry);

        await services.userService.recordAdminAction({
          actorTelegramId: adminId,
          action: 'admin_create_panel',
          entityType: 'rebecca_panel',
          entityId: newPanel.id,
          metadata: {
            name: newPanel.name,
            baseUrl: newPanel.baseUrl,
            ...(parsedMaxConfigs.value !== undefined ? { maxConfigs: parsedMaxConfigs.value } : {}),
            ...(parsedStock.value !== undefined ? { stockRemaining: parsedStock.value } : {}),
            ...(parsedDaily.value !== undefined ? { dailyCreateLimit: parsedDaily.value } : {}),
          },
        });

        return reply.code(201).send({ success: true, panel: newPanel });
      } catch (err: unknown) {
        const message = err instanceof Error ? err.message : 'Failed to create panel';
        return reply.code(400).send({ error: message });
      }
    });

    // PATCH /api/admin/panels/:id
    adminScope.patch<{
      Params: { id: string };
      Body: {
        name?: string;
        baseUrl?: string;
        apiKey?: string | null;
        maxConfigs?: number | null;
        stockRemaining?: number | null;
        dailyCreateLimit?: number | null;
      };
    }>('/api/admin/panels/:id', async (request, reply) => {
      const { id } = request.params;
      const { name, baseUrl, apiKey, maxConfigs, stockRemaining, dailyCreateLimit } =
        request.body || {};
      const changes: {
        name?: string;
        baseUrl?: string;
        apiKey?: string | null;
        maxConfigs?: number | null;
        stockRemaining?: number | null;
        dailyCreateLimit?: number | null;
      } = {};

      if (name !== undefined) {
        if (typeof name !== 'string' || !name.trim() || name.trim().length > 80) {
          return reply.code(400).send({ error: 'Panel name must be between 1 and 80 characters' });
        }
        changes.name = name.trim();
      }

      if (baseUrl !== undefined) {
        if (typeof baseUrl !== 'string') {
          return reply.code(400).send({ error: 'Invalid panel URL' });
        }
        const existingPanel =
          typeof services.panelRegistry.getPanel === 'function'
            ? services.panelRegistry.getPanel(id)
            : undefined;
        const trimmedBaseUrl = baseUrl.trim();
        const isUnchangedExistingUrl =
          Boolean(existingPanel?.baseUrl) &&
          trimmedBaseUrl.replace(/\/+$/u, '') === existingPanel!.baseUrl!.replace(/\/+$/u, '');
        if (!isUnchangedExistingUrl) {
          try {
            changes.baseUrl = validateRebeccaBaseUrl(trimmedBaseUrl);
          } catch (err: unknown) {
            return reply
              .code(400)
              .send({ error: err instanceof Error ? err.message : 'Invalid panel URL' });
          }
        }
      }

      if (apiKey !== undefined) {
        if (apiKey !== null && typeof apiKey !== 'string') {
          return reply.code(400).send({ error: 'Invalid API key' });
        }
        changes.apiKey = typeof apiKey === 'string' ? apiKey.trim() || null : null;
      }

      const parsedMaxConfigs = parseOptionalNullableInventoryLimit(maxConfigs, 'maxConfigs');
      if (!parsedMaxConfigs.ok) return reply.code(400).send({ error: parsedMaxConfigs.error });
      if (parsedMaxConfigs.value !== undefined) changes.maxConfigs = parsedMaxConfigs.value;

      const parsedStock = parseOptionalNullableInventoryLimit(stockRemaining, 'stockRemaining');
      if (!parsedStock.ok) return reply.code(400).send({ error: parsedStock.error });
      if (parsedStock.value !== undefined) changes.stockRemaining = parsedStock.value;

      const parsedDaily = parseOptionalNullableInventoryLimit(dailyCreateLimit, 'dailyCreateLimit');
      if (!parsedDaily.ok) return reply.code(400).send({ error: parsedDaily.error });
      if (parsedDaily.value !== undefined) changes.dailyCreateLimit = parsedDaily.value;

      const adminId = request.userSession!.telegramId;
      try {
        await services.panelRegistry.updatePanel(id, changes);
        invalidatePanelHealthCache(services.panelRegistry);
        const auditMetadata: Record<string, unknown> = { ...changes };
        if ('apiKey' in auditMetadata) {
          auditMetadata.apiKey = changes.apiKey === null ? '[CLEARED]' : '[REDACTED]';
        }
        await services.userService.recordAdminAction({
          actorTelegramId: adminId,
          action: 'admin_update_panel',
          entityType: 'rebecca_panel',
          entityId: id,
          metadata: auditMetadata,
        });
        return reply.code(200).send({ success: true });
      } catch (err: unknown) {
        const message = err instanceof Error ? err.message : 'Failed to update panel';
        return reply.code(400).send({ error: message });
      }
    });

    // POST /api/admin/panels/:id/toggle
    adminScope.post<{
      Params: { id: string };
      Body: { enabled: boolean };
    }>('/api/admin/panels/:id/toggle', async (request, reply) => {
      const { id } = request.params;
      const { enabled } = request.body || {};
      if (typeof enabled !== 'boolean') {
        return reply.code(400).send({ error: 'Field "enabled" must be a boolean' });
      }
      const adminId = request.userSession!.telegramId;
      try {
        await services.panelRegistry.setPanelEnabled(id, enabled);
        invalidatePanelHealthCache(services.panelRegistry);
        await services.userService.recordAdminAction({
          actorTelegramId: adminId,
          action: 'admin_toggle_panel',
          entityType: 'rebecca_panel',
          entityId: id,
          metadata: { enabled },
        });
        return reply.code(200).send({ success: true, enabled });
      } catch (err: unknown) {
        const message = err instanceof Error ? err.message : 'Failed to toggle panel status';
        return reply.code(400).send({ error: message });
      }
    });

    // POST /api/admin/panels/:id/default
    adminScope.post<{
      Params: { id: string };
    }>('/api/admin/panels/:id/default', async (request, reply) => {
      const { id } = request.params;
      const adminId = request.userSession!.telegramId;
      try {
        await services.panelRegistry.setDefaultPanel(id);
        await services.userService.recordAdminAction({
          actorTelegramId: adminId,
          action: 'admin_set_default_panel',
          entityType: 'rebecca_panel',
          entityId: id,
        });
        return reply.code(200).send({ success: true });
      } catch (err: unknown) {
        const message = err instanceof Error ? err.message : 'Failed to set default panel';
        return reply.code(400).send({ error: message });
      }
    });

    // DELETE /api/admin/panels/:id
    adminScope.delete<{
      Params: { id: string };
    }>('/api/admin/panels/:id', async (request, reply) => {
      const { id } = request.params;
      if (services.panelRegistry.listPanels().length <= 1) {
        return reply.code(400).send({ error: 'Cannot delete the only configured panel' });
      }
      const adminId = request.userSession!.telegramId;
      try {
        await services.panelRegistry.deletePanel(id);
        invalidatePanelHealthCache(services.panelRegistry);
        await services.userService.recordAdminAction({
          actorTelegramId: adminId,
          action: 'admin_delete_panel',
          entityType: 'rebecca_panel',
          entityId: id,
        });
        return reply.code(200).send({ success: true });
      } catch (err: unknown) {
        if (err instanceof RebeccaPanelInUseError) {
          return reply.code(400).send({ error: 'Panel is currently in use or is default panel' });
        }
        const message = err instanceof Error ? err.message : 'Failed to delete panel';
        return reply.code(400).send({ error: message });
      }
    });

    // POST /api/admin/panels/:id/test
    adminScope.post<{
      Params: { id: string };
    }>('/api/admin/panels/:id/test', async (request, reply) => {
      const { id } = request.params;
      invalidatePanelHealthCache(services.panelRegistry);
      try {
        if (typeof services.panelRegistry.testConnection === 'function') {
          const testRes = await services.panelRegistry.testConnection(id);
          return reply.code(200).send({
            success: true,
            healthy: testRes.ok,
            latencyMs: testRes.latencyMs,
            ...(testRes.adminUsername ? { adminUsername: testRes.adminUsername } : {}),
            ...(testRes.role ? { role: testRes.role } : {}),
            ...(testRes.adminStatus ? { adminStatus: testRes.adminStatus } : {}),
            ...(testRes.legacyPasswordAuth !== undefined
              ? { legacyPasswordAuth: testRes.legacyPasswordAuth }
              : {}),
          });
        }
        if (typeof services.panelRegistry.getService === 'function') {
          const service = services.panelRegistry.getService(id);
          const start = Date.now();
          const healthy = await service.checkHealth();
          const latencyMs = Date.now() - start;
          return reply.code(200).send({
            success: true,
            healthy,
            latencyMs,
          });
        }
        return reply
          .code(400)
          .send({ success: false, healthy: false, error: 'Registry service unavailable' });
      } catch (err: unknown) {
        const message = err instanceof Error ? err.message : 'Connection test failed';
        return reply.code(200).send({
          success: false,
          healthy: false,
          error: message,
        });
      }
    });

    // POST /api/admin/panels/test-all
    adminScope.post('/api/admin/panels/test-all', async (_request, reply) => {
      invalidatePanelHealthCache(services.panelRegistry);
      const panels = services.panelRegistry.listPanels();
      const results: Record<
        string,
        { healthy: boolean; latencyMs?: number; legacyPasswordAuth?: boolean; error?: string }
      > = {};

      await Promise.all(
        panels.map(async (panel) => {
          if (!panel.enabled) {
            results[panel.id] = { healthy: false, error: 'Panel is disabled' };
            return;
          }
          try {
            if (typeof services.panelRegistry.testConnection === 'function') {
              const testRes = await services.panelRegistry.testConnection(panel.id);
              results[panel.id] = {
                healthy: testRes.ok,
                latencyMs: testRes.latencyMs,
                ...(testRes.legacyPasswordAuth !== undefined
                  ? { legacyPasswordAuth: testRes.legacyPasswordAuth }
                  : {}),
              };
            } else if (typeof services.panelRegistry.getService === 'function') {
              const service = services.panelRegistry.getService(panel.id);
              const start = Date.now();
              const healthy = await service.checkHealth();
              results[panel.id] = { healthy, latencyMs: Date.now() - start };
            } else {
              results[panel.id] = { healthy: false, error: 'Test service unavailable' };
            }
          } catch (err: unknown) {
            results[panel.id] = {
              healthy: false,
              error: err instanceof Error ? err.message : 'Connection test failed',
            };
          }
        })
      );

      return reply.code(200).send({ success: true, results });
    });

    // POST /api/admin/panels/:id/services
    adminScope.post<{
      Params: { id: string };
      Body: {
        serviceId: number;
        name: string;
        enabled?: boolean;
        maxConfigs?: number | null;
        stockRemaining?: number | null;
        dailyCreateLimit?: number | null;
      };
    }>('/api/admin/panels/:id/services', async (request, reply) => {
      const { id } = request.params;
      const { serviceId, name, enabled, maxConfigs, stockRemaining, dailyCreateLimit } =
        request.body || {};
      const parsedServiceId = Number(serviceId);
      if (
        !Number.isSafeInteger(parsedServiceId) ||
        parsedServiceId <= 0 ||
        parsedServiceId > 2_147_483_647
      ) {
        return reply.code(400).send({ error: 'Service ID must be a positive integer' });
      }
      if (!name || typeof name !== 'string' || !name.trim() || name.trim().length > 80) {
        return reply.code(400).send({ error: 'Service name must be between 1 and 80 characters' });
      }
      if (enabled !== undefined && typeof enabled !== 'boolean') {
        return reply.code(400).send({ error: 'Field "enabled" must be a boolean' });
      }
      const parsedMaxConfigs = parseOptionalNullableInventoryLimit(maxConfigs, 'maxConfigs');
      if (!parsedMaxConfigs.ok) return reply.code(400).send({ error: parsedMaxConfigs.error });
      const parsedStock = parseOptionalNullableInventoryLimit(stockRemaining, 'stockRemaining');
      if (!parsedStock.ok) return reply.code(400).send({ error: parsedStock.error });
      const parsedDaily = parseOptionalNullableInventoryLimit(dailyCreateLimit, 'dailyCreateLimit');
      if (!parsedDaily.ok) return reply.code(400).send({ error: parsedDaily.error });

      const adminId = request.userSession!.telegramId;
      try {
        const hasInventoryOptions =
          enabled !== undefined ||
          parsedMaxConfigs.value !== undefined ||
          parsedStock.value !== undefined ||
          parsedDaily.value !== undefined;
        if (hasInventoryOptions) {
          await services.panelRegistry.addService(id, parsedServiceId, name.trim(), {
            ...(enabled !== undefined ? { enabled } : {}),
            ...(parsedMaxConfigs.value !== undefined ? { maxConfigs: parsedMaxConfigs.value } : {}),
            ...(parsedStock.value !== undefined ? { stockRemaining: parsedStock.value } : {}),
            ...(parsedDaily.value !== undefined ? { dailyCreateLimit: parsedDaily.value } : {}),
          });
        } else {
          await services.panelRegistry.addService(id, parsedServiceId, name.trim());
        }
        await services.userService.recordAdminAction({
          actorTelegramId: adminId,
          action: 'admin_add_panel_service',
          entityType: 'rebecca_panel_service',
          entityId: `${id}:${parsedServiceId}`,
          metadata: {
            serviceId: parsedServiceId,
            name: name.trim(),
            ...(enabled !== undefined ? { enabled } : {}),
            ...(parsedMaxConfigs.value !== undefined ? { maxConfigs: parsedMaxConfigs.value } : {}),
            ...(parsedStock.value !== undefined ? { stockRemaining: parsedStock.value } : {}),
            ...(parsedDaily.value !== undefined ? { dailyCreateLimit: parsedDaily.value } : {}),
          },
        });
        return reply.code(200).send({ success: true });
      } catch (err: unknown) {
        const message = err instanceof Error ? err.message : 'Failed to add service';
        return reply.code(400).send({ error: message });
      }
    });

    // PATCH /api/admin/panels/:id/services/:serviceId
    adminScope.patch<{
      Params: { id: string; serviceId: string };
      Body: {
        name?: string;
        enabled?: boolean;
        maxConfigs?: number | null;
        stockRemaining?: number | null;
        dailyCreateLimit?: number | null;
      };
    }>('/api/admin/panels/:id/services/:serviceId', async (request, reply) => {
      const { id, serviceId } = request.params;
      const parsedServiceId = Number(serviceId);
      if (
        !Number.isSafeInteger(parsedServiceId) ||
        parsedServiceId <= 0 ||
        parsedServiceId > 2_147_483_647
      ) {
        return reply.code(400).send({ error: 'Invalid service ID' });
      }

      const { name, enabled, maxConfigs, stockRemaining, dailyCreateLimit } = request.body || {};
      const changes: {
        name?: string;
        enabled?: boolean;
        maxConfigs?: number | null;
        stockRemaining?: number | null;
        dailyCreateLimit?: number | null;
      } = {};

      if (name !== undefined) {
        if (typeof name !== 'string' || !name.trim() || name.trim().length > 80) {
          return reply
            .code(400)
            .send({ error: 'Service name must be between 1 and 80 characters' });
        }
        changes.name = name.trim();
      }
      if (enabled !== undefined) {
        if (typeof enabled !== 'boolean') {
          return reply.code(400).send({ error: 'Field "enabled" must be a boolean' });
        }
        changes.enabled = enabled;
      }

      const parsedMaxConfigs = parseOptionalNullableInventoryLimit(maxConfigs, 'maxConfigs');
      if (!parsedMaxConfigs.ok) return reply.code(400).send({ error: parsedMaxConfigs.error });
      if (parsedMaxConfigs.value !== undefined) changes.maxConfigs = parsedMaxConfigs.value;

      const parsedStock = parseOptionalNullableInventoryLimit(stockRemaining, 'stockRemaining');
      if (!parsedStock.ok) return reply.code(400).send({ error: parsedStock.error });
      if (parsedStock.value !== undefined) changes.stockRemaining = parsedStock.value;

      const parsedDaily = parseOptionalNullableInventoryLimit(dailyCreateLimit, 'dailyCreateLimit');
      if (!parsedDaily.ok) return reply.code(400).send({ error: parsedDaily.error });
      if (parsedDaily.value !== undefined) changes.dailyCreateLimit = parsedDaily.value;

      if (Object.keys(changes).length === 0) {
        return reply.code(400).send({ error: 'Provide at least one service field to update' });
      }

      const adminId = request.userSession!.telegramId;
      try {
        await services.panelRegistry.updateService(id, parsedServiceId, changes);
        await services.userService.recordAdminAction({
          actorTelegramId: adminId,
          action: 'admin_update_panel_service',
          entityType: 'rebecca_panel_service',
          entityId: `${id}:${parsedServiceId}`,
          metadata: changes,
        });
        return reply.code(200).send({ success: true });
      } catch (err: unknown) {
        const message = err instanceof Error ? err.message : 'Failed to update service';
        return reply.code(400).send({ error: message });
      }
    });

    // POST /api/admin/panels/:id/services/:serviceId/default
    adminScope.post<{
      Params: { id: string; serviceId: string };
    }>('/api/admin/panels/:id/services/:serviceId/default', async (request, reply) => {
      const { id, serviceId } = request.params;
      const parsedServiceId = Number(serviceId);
      if (!Number.isSafeInteger(parsedServiceId) || parsedServiceId <= 0) {
        return reply.code(400).send({ error: 'Invalid service ID' });
      }
      const adminId = request.userSession!.telegramId;
      try {
        await services.panelRegistry.setDefaultService(id, parsedServiceId);
        await services.userService.recordAdminAction({
          actorTelegramId: adminId,
          action: 'admin_set_default_panel_service',
          entityType: 'rebecca_panel_service',
          entityId: `${id}:${parsedServiceId}`,
        });
        return reply.code(200).send({ success: true });
      } catch (err: unknown) {
        const message = err instanceof Error ? err.message : 'Failed to set default service';
        return reply.code(400).send({ error: message });
      }
    });

    // POST /api/admin/panels/:id/services/:serviceId/custom-target
    adminScope.post<{
      Params: { id: string; serviceId: string };
    }>('/api/admin/panels/:id/services/:serviceId/custom-target', async (request, reply) => {
      const { id, serviceId } = request.params;
      const parsedServiceId = Number(serviceId);
      if (!Number.isSafeInteger(parsedServiceId) || parsedServiceId <= 0) {
        return reply.code(400).send({ error: 'Invalid service ID' });
      }
      const adminId = request.userSession!.telegramId;
      try {
        await services.panelRegistry.resolveTarget(id, parsedServiceId);
        if (services.translationService) {
          await services.translationService.updateSettings({
            custom_volume_target_json: JSON.stringify({
              panelId: id,
              serviceId: parsedServiceId,
            }),
            custom_volume_panel_id: '',
            custom_volume_service_id: '',
          });
        }
        await services.userService.recordAdminAction({
          actorTelegramId: adminId,
          action: 'admin_set_custom_volume_target_service',
          entityType: 'rebecca_panel_service',
          entityId: `${id}:${parsedServiceId}`,
        });
        return reply.code(200).send({ success: true });
      } catch (err: unknown) {
        const message = err instanceof Error ? err.message : 'Failed to set custom volume target';
        return reply.code(400).send({ error: message });
      }
    });

    // DELETE /api/admin/panels/:id/services/:serviceId
    adminScope.delete<{
      Params: { id: string; serviceId: string };
    }>('/api/admin/panels/:id/services/:serviceId', async (request, reply) => {
      const { id, serviceId } = request.params;
      const parsedServiceId = Number(serviceId);
      if (!Number.isSafeInteger(parsedServiceId) || parsedServiceId <= 0) {
        return reply.code(400).send({ error: 'Invalid service ID' });
      }
      const adminId = request.userSession!.telegramId;
      try {
        await services.panelRegistry.deleteService(id, parsedServiceId);
        await services.userService.recordAdminAction({
          actorTelegramId: adminId,
          action: 'admin_delete_panel_service',
          entityType: 'rebecca_panel_service',
          entityId: `${id}:${parsedServiceId}`,
        });
        return reply.code(200).send({ success: true });
      } catch (err: unknown) {
        if (err instanceof RebeccaPanelInUseError) {
          return reply.code(400).send({ error: 'Service is in use or is default service' });
        }
        const message = err instanceof Error ? err.message : 'Failed to delete service';
        return reply.code(400).send({ error: message });
      }
    });

    // ── Bank Cards Management API ──────────────────────────────────────────────

    const resolvePaymentService = (): PaymentService | null => {
      if (services.paymentService) return services.paymentService;
      if (services.translationService) {
        return new PaymentService(services.translationService);
      }
      return null;
    };

    const buildBankCardsPayload = async (ps: PaymentService) => {
      const ts = services.translationService;
      const defaultLocale =
        typeof ts?.getDefaultLocale === 'function' && ts.getDefaultLocale() === 'en' ? 'en' : 'fa';
      const cards = await ps.getBankCardsWithDailyUsage(new Date(), defaultLocale);
      const legacyCard = ps.getLegacyDefaultCard(defaultLocale);
      const activeCount = cards.filter((card) => card.enabled).length;
      return {
        cards,
        legacyCard,
        activeCount,
        rotationActive: activeCount >= 2,
        uniqueTopupAmountEnabled: ts ? uniqueTopupAmountEnabled(ts) : false,
        bounds: { maxCards: MAX_BANK_CARDS },
      };
    };

    // GET /api/admin/bank-cards
    adminScope.get('/api/admin/bank-cards', async (_request, reply) => {
      const ps = resolvePaymentService();
      if (!ps) {
        return reply.code(500).send({ error: 'Payment service unavailable' });
      }
      return reply.code(200).send(await buildBankCardsPayload(ps));
    });

    // POST /api/admin/bank-cards
    adminScope.post<{
      Body: {
        cardNumber: string;
        cardHolder: string;
        bankName?: string | null;
        dailyCapToman?: number | null;
        enabled?: boolean;
      };
    }>(
      '/api/admin/bank-cards',
      {
        schema: {
          body: {
            type: 'object',
            required: ['cardNumber', 'cardHolder'],
            properties: {
              cardNumber: { type: 'string', minLength: 12, maxLength: 40 },
              cardHolder: { type: 'string', minLength: 1, maxLength: 120 },
              bankName: { type: ['string', 'null'], maxLength: 60 },
              dailyCapToman: { type: ['number', 'null'] },
              enabled: { type: 'boolean' },
            },
          },
        },
      },
      async (request, reply) => {
        const ps = resolvePaymentService();
        if (!ps) return reply.code(500).send({ error: 'Payment service unavailable' });

        const existing = ps.getConfiguredBankCards();
        if (existing.length >= MAX_BANK_CARDS) {
          return reply
            .code(400)
            .send({ error: `Maximum bank cards (${MAX_BANK_CARDS}) reached`, code: 'MAX_CARDS' });
        }

        const normalizedNum = normalizeCardNumber(request.body.cardNumber);
        if (!isValidBankCardNumber(normalizedNum)) {
          return reply
            .code(400)
            .send({ error: 'Card number must contain 12-24 digits', code: 'INVALID_CARD_NUMBER' });
        }
        if (hasDuplicateCardNumber(existing, normalizedNum)) {
          return reply
            .code(409)
            .send({ error: 'Card number already exists', code: 'DUPLICATE_CARD_NUMBER' });
        }

        const holder = request.body.cardHolder.trim();
        if (!holder || holder.length > 120) {
          return reply.code(400).send({ error: 'Invalid card holder name' });
        }

        let dailyCapToman: number | null = null;
        if (request.body.dailyCapToman !== undefined && request.body.dailyCapToman !== null) {
          const cap = Math.trunc(request.body.dailyCapToman);
          if (!Number.isSafeInteger(cap) || cap < 0) {
            return reply.code(400).send({ error: 'Invalid daily cap amount' });
          }
          dailyCapToman = cap > 0 ? cap : null;
        }

        const rawBank = request.body.bankName?.trim();
        const bankName = rawBank || detectIranianBankName(normalizedNum, 'fa');

        const created: BankCardConfig = {
          id: generateBankCardId(existing),
          cardNumber: normalizedNum,
          cardHolder: holder,
          enabled: request.body.enabled ?? true,
          dailyCapToman,
          ...(bankName ? { bankName } : {}),
        };

        await ps.updateBankCards([...existing, created]);
        await services.userService.recordAdminAction({
          actorTelegramId: request.userSession!.telegramId,
          action: 'admin_add_bank_card',
          entityType: 'bank_card',
          entityId: created.id,
        });

        const payload = await buildBankCardsPayload(ps);
        const createdStatus = payload.cards.find((c) => c.id === created.id) ?? created;
        return reply.code(201).send({ card: createdStatus, ...payload });
      }
    );

    // PATCH /api/admin/bank-cards/:id
    adminScope.patch<{
      Params: { id: string };
      Body: {
        cardNumber?: string;
        cardHolder?: string;
        bankName?: string | null;
        dailyCapToman?: number | null;
        enabled?: boolean;
      };
    }>(
      '/api/admin/bank-cards/:id',
      {
        schema: {
          body: {
            type: 'object',
            properties: {
              cardNumber: { type: 'string', minLength: 12, maxLength: 40 },
              cardHolder: { type: 'string', minLength: 1, maxLength: 120 },
              bankName: { type: ['string', 'null'], maxLength: 60 },
              dailyCapToman: { type: ['number', 'null'] },
              enabled: { type: 'boolean' },
            },
          },
        },
      },
      async (request, reply) => {
        const ps = resolvePaymentService();
        if (!ps) return reply.code(500).send({ error: 'Payment service unavailable' });

        const existing = ps.getConfiguredBankCards();
        const index = existing.findIndex((c) => c.id === request.params.id);
        if (index === -1) {
          return reply.code(404).send({ error: 'Bank card not found' });
        }

        const current = existing[index]!;
        let nextNumber = current.cardNumber;
        if (request.body.cardNumber !== undefined) {
          const normalizedNum = normalizeCardNumber(request.body.cardNumber);
          if (!isValidBankCardNumber(normalizedNum)) {
            return reply.code(400).send({
              error: 'Card number must contain 12-24 digits',
              code: 'INVALID_CARD_NUMBER',
            });
          }
          if (hasDuplicateCardNumber(existing, normalizedNum, current.id)) {
            return reply
              .code(409)
              .send({ error: 'Card number already exists', code: 'DUPLICATE_CARD_NUMBER' });
          }
          nextNumber = normalizedNum;
        }

        let nextHolder = current.cardHolder;
        if (request.body.cardHolder !== undefined) {
          const trimmed = request.body.cardHolder.trim();
          if (!trimmed || trimmed.length > 120) {
            return reply.code(400).send({ error: 'Invalid card holder name' });
          }
          nextHolder = trimmed;
        }

        let nextBankName = current.bankName;
        if (request.body.bankName !== undefined) {
          const trimmed = request.body.bankName?.trim();
          nextBankName = trimmed || undefined;
        }

        let nextCap = current.dailyCapToman ?? null;
        if (request.body.dailyCapToman !== undefined) {
          if (request.body.dailyCapToman === null) {
            nextCap = null;
          } else {
            const cap = Math.trunc(request.body.dailyCapToman);
            if (!Number.isSafeInteger(cap) || cap < 0) {
              return reply.code(400).send({ error: 'Invalid daily cap amount' });
            }
            nextCap = cap > 0 ? cap : null;
          }
        }

        const nextEnabled =
          request.body.enabled !== undefined ? Boolean(request.body.enabled) : current.enabled;

        const updated: BankCardConfig = {
          id: current.id,
          cardNumber: nextNumber,
          cardHolder: nextHolder,
          enabled: nextEnabled,
          dailyCapToman: nextCap,
          ...(nextBankName ? { bankName: nextBankName } : {}),
        };

        const nextCards = existing.map((c, i) => (i === index ? updated : c));
        await ps.updateBankCards(nextCards);
        await services.userService.recordAdminAction({
          actorTelegramId: request.userSession!.telegramId,
          action: 'admin_update_bank_card',
          entityType: 'bank_card',
          entityId: current.id,
        });

        const payload = await buildBankCardsPayload(ps);
        const updatedStatus = payload.cards.find((c) => c.id === current.id) ?? updated;
        return reply.code(200).send({ card: updatedStatus, ...payload });
      }
    );

    // POST /api/admin/bank-cards/:id/toggle
    adminScope.post<{
      Params: { id: string };
      Body?: { enabled?: boolean };
    }>('/api/admin/bank-cards/:id/toggle', async (request, reply) => {
      const ps = resolvePaymentService();
      if (!ps) return reply.code(500).send({ error: 'Payment service unavailable' });

      const existing = ps.getConfiguredBankCards();
      const target = existing.find((c) => c.id === request.params.id);
      if (!target) {
        return reply.code(404).send({ error: 'Bank card not found' });
      }

      const nextEnabled =
        typeof request.body?.enabled === 'boolean' ? request.body.enabled : !target.enabled;
      const nextCards = existing.map((c) =>
        c.id === target.id ? { ...c, enabled: nextEnabled } : c
      );
      await ps.updateBankCards(nextCards);
      await services.userService.recordAdminAction({
        actorTelegramId: request.userSession!.telegramId,
        action: nextEnabled ? 'admin_enable_bank_card' : 'admin_disable_bank_card',
        entityType: 'bank_card',
        entityId: target.id,
      });

      return reply.code(200).send(await buildBankCardsPayload(ps));
    });

    // POST /api/admin/bank-cards/reorder
    adminScope.post<{
      Body: { orderedIds: string[] };
    }>(
      '/api/admin/bank-cards/reorder',
      {
        schema: {
          body: {
            type: 'object',
            required: ['orderedIds'],
            properties: {
              orderedIds: { type: 'array', items: { type: 'string' } },
            },
          },
        },
      },
      async (request, reply) => {
        const ps = resolvePaymentService();
        if (!ps) return reply.code(500).send({ error: 'Payment service unavailable' });

        const existing = ps.getConfiguredBankCards();
        const byId = new Map(existing.map((card) => [card.id, card]));
        const reordered: BankCardConfig[] = [];
        const seen = new Set<string>();

        for (const id of request.body.orderedIds) {
          const card = byId.get(id);
          if (card && !seen.has(id)) {
            reordered.push(card);
            seen.add(id);
          }
        }
        for (const card of existing) {
          if (!seen.has(card.id)) {
            reordered.push(card);
          }
        }

        await ps.updateBankCards(reordered);
        return reply.code(200).send(await buildBankCardsPayload(ps));
      }
    );

    // POST /api/admin/bank-cards/import-legacy
    adminScope.post('/api/admin/bank-cards/import-legacy', async (request, reply) => {
      const ps = resolvePaymentService();
      if (!ps) return reply.code(500).send({ error: 'Payment service unavailable' });

      const existing = ps.getConfiguredBankCards();
      const legacy = ps.getLegacyDefaultCard('fa');
      if (!legacy) {
        return reply.code(400).send({ error: 'No legacy default card configured' });
      }
      if (hasDuplicateCardNumber(existing, legacy.cardNumber)) {
        return reply.code(200).send(await buildBankCardsPayload(ps));
      }
      if (existing.length >= MAX_BANK_CARDS) {
        return reply.code(400).send({ error: `Maximum bank cards (${MAX_BANK_CARDS}) reached` });
      }

      const imported: BankCardConfig = {
        id: generateBankCardId(existing),
        cardNumber: legacy.cardNumber,
        cardHolder: legacy.cardHolder || '—',
        enabled: true,
        dailyCapToman: null,
        ...(legacy.bankName ? { bankName: legacy.bankName } : {}),
      };

      await ps.updateBankCards([...existing, imported]);
      await services.userService.recordAdminAction({
        actorTelegramId: request.userSession!.telegramId,
        action: 'admin_import_legacy_bank_card',
        entityType: 'bank_card',
        entityId: imported.id,
      });

      return reply.code(200).send(await buildBankCardsPayload(ps));
    });

    // PUT /api/admin/bank-cards/settings
    adminScope.put<{
      Body: {
        uniqueTopupAmountEnabled?: boolean;
        cardNumber?: string;
        cardHolder?: string;
      };
    }>(
      '/api/admin/bank-cards/settings',
      {
        schema: {
          body: {
            type: 'object',
            properties: {
              uniqueTopupAmountEnabled: { type: 'boolean' },
              cardNumber: { type: 'string', maxLength: 40 },
              cardHolder: { type: 'string', maxLength: 120 },
            },
          },
        },
      },
      async (request, reply) => {
        const ps = resolvePaymentService();
        const ts = services.translationService;
        if (!ps || !ts) return reply.code(500).send({ error: 'Payment service unavailable' });

        const updates: Record<string, string> = {};
        if (typeof request.body.uniqueTopupAmountEnabled === 'boolean') {
          updates.unique_topup_amount_enabled = String(request.body.uniqueTopupAmountEnabled);
        }
        if (request.body.cardNumber !== undefined) {
          const normalized = normalizeCardNumber(request.body.cardNumber);
          if (normalized && !isValidBankCardNumber(normalized)) {
            return reply.code(400).send({ error: 'Card number must contain 12-24 digits' });
          }
          updates.card_number = normalized;
        }
        if (request.body.cardHolder !== undefined) {
          updates.card_holder = request.body.cardHolder.trim();
        }
        if (Object.keys(updates).length > 0) {
          await ts.updateSettings(updates);
        }

        return reply.code(200).send(await buildBankCardsPayload(ps));
      }
    );

    // DELETE /api/admin/bank-cards/:id
    adminScope.delete<{
      Params: { id: string };
    }>('/api/admin/bank-cards/:id', async (request, reply) => {
      const ps = resolvePaymentService();
      if (!ps) return reply.code(500).send({ error: 'Payment service unavailable' });

      const existing = ps.getConfiguredBankCards();
      const target = existing.find((c) => c.id === request.params.id);
      if (!target) {
        return reply.code(404).send({ error: 'Bank card not found' });
      }

      const nextCards = existing.filter((c) => c.id !== target.id);
      await ps.updateBankCards(nextCards);
      await services.userService.recordAdminAction({
        actorTelegramId: request.userSession!.telegramId,
        action: 'admin_delete_bank_card',
        entityType: 'bank_card',
        entityId: target.id,
      });

      return reply.code(200).send({ deletedId: target.id, ...(await buildBankCardsPayload(ps)) });
    });

    // ── v0.5.5 Rebecca Panel Role Limits, Direct Config Create/Edit, & Username Grants ──

    // GET /api/admin/panels/:id/limits — Rebecca /api/admin + /api/myaccount limits + package warnings
    adminScope.get<{
      Params: { id: string };
      Querystring: { refresh?: string };
    }>(
      '/api/admin/panels/:id/limits',
      { config: { rateLimit: { max: 30, timeWindow: '1 minute' } } },
      async (request, reply) => {
        const panel = services.panelRegistry.getPanel(request.params.id);
        if (!panel) {
          return reply.code(404).send({ error: 'Panel not found' });
        }
        const forceRefresh = request.query?.refresh === '1' || request.query?.refresh === 'true';
        try {
          const rebeccaService = services.panelRegistry.getService(panel.id);
          const limits = await rebeccaService.getAdminLimitsSnapshot({ forceRefresh });

          // Compute smart compatibility warnings against active packages bound to this panel
          const warnings: Array<{
            packageId: string;
            packageName: string;
            reason: string;
          }> = [];
          const panelPackages = services.pricingService
            ? services.pricingService
                .getPackages(panel.id, undefined, false)
                .filter((p) => p.enabled !== false)
            : [];
          const perms = limits.userPermissions;
          const allowedServiceSet = new Set(limits.allowedServices);
          const nowSec = Math.floor(Date.now() / 1000);
          const adminExpired = limits.expire !== null && limits.expire <= nowSec;

          if (panel.credentialMode === 'password') {
            warnings.push({
              packageId: '__panel__',
              packageName: panel.name,
              reason: 'legacy_password_auth',
            });
          }

          if (limits.status !== 'active' || adminExpired) {
            warnings.push({
              packageId: '__panel__',
              packageName: panel.name,
              reason: adminExpired ? 'admin_expired' : `admin_status:${limits.status}`,
            });
          }
          if (perms?.create === false) {
            warnings.push({
              packageId: '__panel__',
              packageName: panel.name,
              reason: 'create_not_allowed',
            });
          }

          // Inspect live remote service health (broken / no_hosts) best-effort so admins
          // are alerted before users hit provisioning failures on broken services.
          if (typeof services.panelRegistry.listRemotePanelServices === 'function') {
            const remoteServices = await services.panelRegistry
              .listRemotePanelServices(panel.id, { forceRefresh })
              .catch(() => []);
            const configuredServiceIds = new Set(panel.services.map((s) => s.serviceId));
            for (const remoteSvc of remoteServices) {
              if (!configuredServiceIds.has(remoteSvc.id)) continue;
              if (remoteSvc.broken) {
                warnings.push({
                  packageId: '__panel__',
                  packageName: remoteSvc.name || `#${remoteSvc.id}`,
                  reason: `service_broken:${remoteSvc.id}`,
                });
              } else if (!remoteSvc.has_hosts) {
                warnings.push({
                  packageId: '__panel__',
                  packageName: remoteSvc.name || `#${remoteSvc.id}`,
                  reason: `service_no_hosts:${remoteSvc.id}`,
                });
              }
            }
          }

          const defaultPanelServiceId =
            panel.services.find((s) => s.isDefault)?.serviceId ?? panel.services[0]?.serviceId;
          for (const pkg of panelPackages) {
            const pkgBytes = pkg.gbAmount * 1024 * 1024 * 1024;
            const effectiveServiceId = pkg.serviceId ?? defaultPanelServiceId;
            if (
              effectiveServiceId &&
              allowedServiceSet.size > 0 &&
              !allowedServiceSet.has(effectiveServiceId)
            ) {
              warnings.push({
                packageId: pkg.id,
                packageName: pkg.name,
                reason: `service_not_allowed:${effectiveServiceId}`,
              });
            }
            if (
              perms?.max_data_limit_per_user &&
              perms.max_data_limit_per_user > 0 &&
              pkgBytes > perms.max_data_limit_per_user
            ) {
              const maxGb = Number((perms.max_data_limit_per_user / 1024 ** 3).toFixed(1));
              warnings.push({
                packageId: pkg.id,
                packageName: pkg.name,
                reason: `exceeds_max_per_user_gb:${maxGb}`,
              });
            }
            if (
              perms?.min_data_limit_per_user &&
              perms.min_data_limit_per_user > 0 &&
              pkgBytes > 0 &&
              pkgBytes < perms.min_data_limit_per_user
            ) {
              const minGb = Number((perms.min_data_limit_per_user / 1024 ** 3).toFixed(1));
              warnings.push({
                packageId: pkg.id,
                packageName: pkg.name,
                reason: `below_min_per_user_gb:${minGb}`,
              });
            }
            if (perms?.allow_unlimited_data === false && pkg.gbAmount <= 0) {
              warnings.push({
                packageId: pkg.id,
                packageName: pkg.name,
                reason: 'unlimited_data_not_allowed',
              });
            }
            if (perms?.create_on_hold === false && pkg.startOnFirstUse === true) {
              warnings.push({
                packageId: pkg.id,
                packageName: pkg.name,
                reason: 'on_hold_not_allowed',
              });
            }
          }

          return reply.code(200).send({
            panelId: panel.id,
            panelName: panel.name,
            limits,
            warnings,
          });
        } catch (err: unknown) {
          if (err instanceof RebeccaOriginDownError) {
            return reply.code(503).send({ error: 'Panel unavailable', code: 'PANEL_DOWN' });
          }
          request.log.warn({ err, panelId: panel.id }, 'Failed to load panel role limits');
          return reply
            .code(502)
            .send({ error: 'Failed to load panel limits', code: 'PANEL_LIMITS_FAILED' });
        }
      }
    );

    // GET /api/admin/panels/:id/remote-services — discover Rebecca v2 services & health
    adminScope.get<{
      Params: { id: string };
      Querystring: { refresh?: string };
    }>(
      '/api/admin/panels/:id/remote-services',
      { config: { rateLimit: { max: 30, timeWindow: '1 minute' } } },
      async (request, reply) => {
        const panel = services.panelRegistry.getPanel(request.params.id);
        if (!panel) {
          return reply.code(404).send({ error: 'Panel not found' });
        }
        if (typeof services.panelRegistry.listRemotePanelServices !== 'function') {
          return reply.code(501).send({ error: 'Remote service discovery unavailable' });
        }
        const forceRefresh = request.query?.refresh === '1' || request.query?.refresh === 'true';
        try {
          const remoteServices = await services.panelRegistry.listRemotePanelServices(panel.id, {
            forceRefresh,
          });
          return reply.code(200).send({
            panelId: panel.id,
            panelName: panel.name,
            services: remoteServices,
          });
        } catch (err: unknown) {
          if (err instanceof RebeccaOriginDownError) {
            return reply.code(503).send({ error: 'Panel unavailable', code: 'PANEL_DOWN' });
          }
          if (err instanceof RebeccaApiError) {
            return reply.code(err.status === 403 ? 403 : 502).send({
              error: err.detail ?? 'Failed to load remote services',
              code: err.code,
            });
          }
          request.log.warn({ err, panelId: panel.id }, 'Failed to load remote Rebecca services');
          return reply.code(502).send({
            error: 'Failed to load remote services',
            code: 'REMOTE_SERVICES_FAILED',
          });
        }
      }
    );

    // POST /api/admin/panels/:id/services/sync — import/sync services from Rebecca GET /api/v2/services
    adminScope.post<{
      Params: { id: string };
      Body?: { updateExistingNames?: boolean };
    }>(
      '/api/admin/panels/:id/services/sync',
      { config: { rateLimit: { max: 15, timeWindow: '1 minute' } } },
      async (request, reply) => {
        const panel = services.panelRegistry.getPanel(request.params.id);
        if (!panel) {
          return reply.code(404).send({ error: 'Panel not found' });
        }
        if (typeof services.panelRegistry.syncPanelServicesFromRemote !== 'function') {
          return reply.code(501).send({ error: 'Remote service sync unavailable' });
        }
        try {
          const result = await services.panelRegistry.syncPanelServicesFromRemote(panel.id, {
            updateExistingNames: Boolean(request.body?.updateExistingNames),
            actorTelegramId: request.userSession?.telegramId,
          });
          invalidatePanelHealthCache(services.panelRegistry);
          return reply.code(200).send({
            success: true,
            panelId: panel.id,
            ...result,
          });
        } catch (err: unknown) {
          if (err instanceof RebeccaOriginDownError) {
            return reply.code(503).send({ error: 'Panel unavailable', code: 'PANEL_DOWN' });
          }
          if (err instanceof RebeccaApiError) {
            return reply.code(err.status === 403 ? 403 : 502).send({
              error: err.detail ?? 'Failed to sync remote services',
              code: err.code,
            });
          }
          const message = err instanceof Error ? err.message : 'Failed to sync remote services';
          return reply.code(502).send({ error: message, code: 'REMOTE_SERVICES_SYNC_FAILED' });
        }
      }
    );

    // GET /api/admin/panels/:id/telemetry — live /api/system + /api/nodes (or /api/myaccount/nodes)
    adminScope.get<{
      Params: { id: string };
      Querystring: { refresh?: string };
    }>(
      '/api/admin/panels/:id/telemetry',
      { config: { rateLimit: { max: 30, timeWindow: '1 minute' } } },
      async (request, reply) => {
        const panel = services.panelRegistry.getPanel(request.params.id);
        if (!panel) {
          return reply.code(404).send({ error: 'Panel not found' });
        }
        if (typeof services.panelRegistry.getPanelTelemetry !== 'function') {
          return reply.code(501).send({ error: 'Panel telemetry unavailable' });
        }
        const forceRefresh = request.query?.refresh === '1' || request.query?.refresh === 'true';
        try {
          const telemetry = await services.panelRegistry.getPanelTelemetry(panel.id, {
            forceRefresh,
          });
          return reply.code(200).send(telemetry);
        } catch (err: unknown) {
          if (err instanceof RebeccaOriginDownError) {
            return reply.code(503).send({ error: 'Panel unavailable', code: 'PANEL_DOWN' });
          }
          if (err instanceof RebeccaApiError) {
            return reply.code(err.status === 403 ? 403 : 502).send({
              error: err.detail ?? 'Failed to load panel telemetry',
              code: err.code,
            });
          }
          request.log.warn({ err, panelId: panel.id }, 'Failed to load Rebecca panel telemetry');
          return reply.code(502).send({
            error: 'Failed to load panel telemetry',
            code: 'PANEL_TELEMETRY_FAILED',
          });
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
      const parseOptionalBounded = (
        raw: unknown,
        max: number
      ): number | null | typeof Number.NaN => {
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
            typeof body.panelId === 'string' && body.panelId.trim()
              ? body.panelId.trim()
              : undefined,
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
            typeof body.panelId === 'string' && body.panelId.trim()
              ? body.panelId.trim()
              : undefined,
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
        .filter((p) => p.enabled !== false);
      const availabilityMap = services.inventoryService
        ? await services.inventoryService
            .getPackagesAvailabilityMap(rawPackages, { telegramId, now })
            .catch(() => null)
        : null;

      const packages = rawPackages.map((pkg) => {
        const resolved = resolvePackagePolicyPricing(pkg, eligibleDiscounts, userPolicy, now);
        const effectivePrice = resolved.effectivePrice;
        const avail = availabilityMap?.get(pkg.id);
        const rolloverEnabled = pkg.rolloverQuota ?? rolloverDefault;
        const rollover = computeRolloverPreview({
          enabled: rolloverEnabled,
          addedGb: pkg.gbAmount,
          addedDays: pkg.durationDays,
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
        return {
          id: pkg.id,
          name: pkg.name,
          gbAmount: pkg.gbAmount,
          durationDays: pkg.durationDays,
          originalPrice: resolved.originalPrice,
          effectivePrice,
          discountAmount: Math.max(0, pkg.price - effectivePrice),
          groupDiscountPercent: resolved.groupDiscountPercent,
          activeDiscountTitle: resolved.catalogDiscount.activeDiscountTitle ?? null,
          rolloverEnabled,
          projectedTotalGb: rollover.projectedTotalGb ?? null,
          projectedTotalDays: rollover.projectedTotalDays ?? null,
          available: avail?.renewalAvailable ?? true,
          remainingStock: avail ? avail.renewalRemaining : null,
          unavailableReason: avail?.renewalUnavailableReason ?? null,
          canAfford: shortfall === 0,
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

      if (mode === 'package') {
        const reqPkgId = typeof body.packageId === 'string' ? body.packageId.trim() : '';
        if (!reqPkgId) {
          return reply.code(400).send({ error: 'packageId is required', code: 'INVALID_PACKAGE' });
        }
        const compatible = services.pricingService
          .getPackages(config.panelId, config.serviceId, false)
          .filter((p) => p.enabled !== false);
        const pkg = compatible.find((p) => p.id === reqPkgId);
        if (!pkg) {
          return reply
            .code(404)
            .send({ error: 'Compatible renewal package not found', code: 'PACKAGE_NOT_FOUND' });
        }
        const resolved = resolvePackagePolicyPricing(pkg, eligibleDiscounts, userPolicy, now);
        packageId = pkg.id;
        packageName = pkg.name;
        gbAmount = pkg.gbAmount;
        durationDays = pkg.durationDays;
        finalAmount = resolved.effectivePrice;
        targetServiceId = pkg.serviceId ?? config.serviceId;
        rolloverQuota = pkg.rolloverQuota;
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
              price: finalAmount,
            },
            panelId: config.panelId,
            serviceId: targetServiceId,
            quotedAmount: finalAmount,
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
          panelId: config.panelId,
          serviceId: targetServiceId,
          packageId,
          packageName,
          ...(checkoutId ? { checkoutId } : {}),
          ...(rolloverQuota !== undefined ? { rolloverQuota } : {}),
          allowAdminOverride: true,
        });

        if (checkoutId && services.purchaseCheckoutService) {
          await services.purchaseCheckoutService.complete(checkoutId).catch(() => undefined);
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
        request.log.warn({ err, actorId }, 'Failed to upsert pending username grant');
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
  });
}

/**
 * Clamp a raw querystring integer into [1, max]. Rejects NaN, negatives,
 * and huge values that previously caused Drizzle errors / full scans.
 */
function clampPositiveInt(raw: string | undefined, fallback: number, max: number): number {
  if (raw === undefined || raw === '') return fallback;
  const parsed = Number(raw);
  const truncated = Math.trunc(parsed);
  if (!Number.isSafeInteger(truncated) || truncated < 1) return fallback;
  return Math.min(truncated, max);
}

async function withTimeout<T>(promise: Promise<T>, timeoutMs: number): Promise<T> {
  let timeoutId: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      promise,
      new Promise<never>((_, reject) => {
        timeoutId = setTimeout(() => reject(new Error('PANEL_HEALTH_TIMEOUT')), timeoutMs);
      }),
    ]);
  } finally {
    if (timeoutId !== undefined) clearTimeout(timeoutId);
  }
}
