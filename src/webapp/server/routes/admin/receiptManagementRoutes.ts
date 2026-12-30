import type { FastifyInstance } from 'fastify';
import { PaymentService } from '../../../../domain/services/PaymentService.js';
import { TopupVoidError } from '../../../../domain/services/WalletContracts.js';
import { receiptDuplicatePolicy } from '../../../../domain/services/FeatureSettings.js';
import { logger } from '../../../../infra/logger.js';
import { downloadTelegramFile, extensionForContentType } from '../../../../infra/telegramFiles.js';
import {
  formatDuplicateReceiptBanner,
  sendReceiptApprovalNotification,
  sendReceiptRejectionNotification,
  sendReceiptVoidedNotification,
} from '../../../../telegram/features/admin/adminNotifications.js';
import { formatReceiptShortId } from '../../../../telegram/features/admin/receiptRoutes.js';
import { clampPositiveInt, type AdminRoutesServices, type ReceiptActionBody } from './shared.js';

export function registerAdminReceiptManagementRoutes(
  adminScope: FastifyInstance,
  services: AdminRoutesServices
): void {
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
    const page = clampPositiveInt(request.query.page, 1, 10_000);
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
    const defaultLocale = typeof ts?.getDefaultLocale === 'function' ? ts.getDefaultLocale() : 'fa';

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
    const mode = ts ? (ts.getSetting('receipt_notify_mode', 'full') as 'full' | 'simple') : 'full';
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
    const batchMap =
      allAdmins.length > 0 && typeof services.userService.findBasicProfilesByIds === 'function'
        ? await services.userService.findBasicProfilesByIds(allAdmins).catch(() => null)
        : null;
    const adminProfiles = batchMap
      ? allAdmins.map((id) => {
          const profile = batchMap.get(id);
          return {
            telegramId: id,
            username: profile?.username ?? null,
            firstName: profile?.firstName ?? null,
            lastName: profile?.lastName ?? null,
          };
        })
      : await Promise.all(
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

      const updatedKeys: string[] = [];
      if (typeof enabled === 'boolean') updatedKeys.push('receipt_notify_enabled');
      if (mode === 'full' || mode === 'simple') updatedKeys.push('receipt_notify_mode');
      if (duplicatePolicy === 'warn' || duplicatePolicy === 'block') {
        updatedKeys.push('receipt_duplicate_policy');
      }
      if (Array.isArray(admins)) updatedKeys.push('receipt_notify_admins');
      if (updatedKeys.length > 0 && typeof services.userService.recordAdminAction === 'function') {
        await services.userService
          .recordAdminAction({
            actorTelegramId: request.userSession!.telegramId,
            action: 'admin_update_receipt_settings',
            entityType: 'setting',
            entityId: 'receipt_settings',
            metadata: { keys: updatedKeys },
          })
          .catch(() => undefined);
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
        let skippedCount = 0;
        const failedIds: string[] = [];
        for (const receiptId of cleanedIds) {
          if (receiptId.toLowerCase().startsWith('fad_')) {
            skippedCount += 1;
            continue;
          }
          try {
            const result = await services.walletService.approveTopup(receiptId, adminId);
            if (!result) {
              skippedCount += 1;
              continue;
            }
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
            failedIds.push(receiptId);
            logger.error({ err, receiptId }, 'Batch receipt approval error');
          }
        }

        return reply.code(200).send({
          success: true,
          approvedCount,
          skippedCount,
          failedIds,
        });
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
}
