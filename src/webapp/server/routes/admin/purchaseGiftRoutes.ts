import type { FastifyInstance } from 'fastify';
import {
  PurchaseGiftService,
  type CreatePurchaseGiftInput,
  type UpdatePurchaseGiftInput,
} from '../../../../domain/services/PurchaseGiftService.js';
import { ReferralFraudService } from '../../../../domain/services/ReferralFraudService.js';
import type {
  PurchaseGiftRewardType,
  PurchaseGiftTriggerType,
  ReferralFraudStatus,
} from '../../../../infra/schema.js';
import { clampPositiveInt, type AdminRoutesServices } from './shared.js';

function parseOptionalDate(raw: unknown, field: 'startsAt' | 'expiresAt'): Date | null | undefined {
  if (raw === undefined) return undefined;
  if (raw === null || raw === '') return null;
  if (typeof raw !== 'string') {
    throw new Error(field === 'startsAt' ? 'INVALID_STARTS_AT' : 'INVALID_EXPIRES_AT');
  }
  const d = new Date(raw);
  if (Number.isNaN(d.getTime())) {
    throw new Error(field === 'startsAt' ? 'INVALID_STARTS_AT' : 'INVALID_EXPIRES_AT');
  }
  return d;
}

export function registerAdminPurchaseGiftAndFraudRoutes(
  adminScope: FastifyInstance,
  services: AdminRoutesServices
): void {
  const resolveGiftService = (): PurchaseGiftService =>
    services.purchaseGiftService ?? new PurchaseGiftService(services.panelRegistry);

  const resolveFraudService = (): ReferralFraudService | null => {
    if (services.referralFraudService) return services.referralFraudService;
    if (services.translationService) {
      return new ReferralFraudService(services.translationService);
    }
    return null;
  };

  // ── Purchase Gifts & Early-Renewal Incentives ─────────────────────────────

  adminScope.get('/api/admin/purchase-gifts', async (_request, reply) => {
    const svc = resolveGiftService();
    const [gifts, recentGrants] = await Promise.all([
      svc.listGifts(true),
      svc.listRecentGrants(25).catch(() => []),
    ]);
    return reply.code(200).send({
      gifts: gifts.map((g) => ({
        ...g,
        startsAt: g.startsAt ? g.startsAt.toISOString() : null,
        expiresAt: g.expiresAt ? g.expiresAt.toISOString() : null,
        createdAt: g.createdAt.toISOString(),
        updatedAt: g.updatedAt.toISOString(),
      })),
      recentGrants: recentGrants.map((gr) => ({
        ...gr,
        clawedBackAt: gr.clawedBackAt ? gr.clawedBackAt.toISOString() : null,
        createdAt: gr.createdAt.toISOString(),
      })),
    });
  });

  adminScope.post<{
    Body: {
      title: string;
      triggerType: PurchaseGiftTriggerType;
      targetId?: string | null;
      minEarlyDays?: number | null;
      rewardType: PurchaseGiftRewardType;
      rewardValue: number;
      promoDiscountType?: 'discount_percent' | 'discount_fixed' | null;
      promoValidDays?: number | null;
      maxUsesPerUser?: number | null;
      startsAt?: string | null;
      expiresAt?: string | null;
      active?: boolean;
    };
  }>('/api/admin/purchase-gifts', async (request, reply) => {
    const svc = resolveGiftService();
    const b = request.body;
    if (!b || typeof b !== 'object') {
      return reply.code(400).send({ error: 'Invalid request body' });
    }
    try {
      const payload: CreatePurchaseGiftInput = {
        title: b.title,
        triggerType: b.triggerType,
        targetId: b.targetId ?? null,
        minEarlyDays: b.minEarlyDays ?? null,
        rewardType: b.rewardType,
        rewardValue: Math.trunc(Number(b.rewardValue)),
        promoDiscountType: b.promoDiscountType ?? null,
        promoValidDays: b.promoValidDays ?? null,
        maxUsesPerUser: b.maxUsesPerUser ?? null,
        startsAt: parseOptionalDate(b.startsAt, 'startsAt') ?? null,
        expiresAt: parseOptionalDate(b.expiresAt, 'expiresAt') ?? null,
        active: b.active ?? true,
      };
      const created = await svc.createGift(payload);
      await services.userService
        .recordAdminAction({
          actorTelegramId: request.userSession!.telegramId,
          action: 'admin_create_purchase_gift',
          entityType: 'purchase_gift',
          entityId: created.id,
          metadata: {
            title: created.title,
            triggerType: created.triggerType,
            rewardType: created.rewardType,
            rewardValue: created.rewardValue,
          },
        })
        .catch(() => undefined);
      return reply.code(201).send({
        gift: {
          ...created,
          startsAt: created.startsAt ? created.startsAt.toISOString() : null,
          expiresAt: created.expiresAt ? created.expiresAt.toISOString() : null,
          createdAt: created.createdAt.toISOString(),
          updatedAt: created.updatedAt.toISOString(),
        },
      });
    } catch (err) {
      const code = err instanceof Error ? err.message : 'INVALID_PURCHASE_GIFT';
      return reply.code(400).send({ error: code, code });
    }
  });

  adminScope.patch<{
    Params: { id: string };
    Body: {
      title?: string;
      triggerType?: PurchaseGiftTriggerType;
      targetId?: string | null;
      minEarlyDays?: number | null;
      rewardType?: PurchaseGiftRewardType;
      rewardValue?: number;
      promoDiscountType?: 'discount_percent' | 'discount_fixed' | null;
      promoValidDays?: number | null;
      maxUsesPerUser?: number | null;
      startsAt?: string | null;
      expiresAt?: string | null;
      active?: boolean;
    };
  }>('/api/admin/purchase-gifts/:id', async (request, reply) => {
    const svc = resolveGiftService();
    const b = request.body ?? {};
    try {
      const patch: UpdatePurchaseGiftInput = {
        ...(b.title !== undefined ? { title: b.title } : {}),
        ...(b.triggerType !== undefined ? { triggerType: b.triggerType } : {}),
        ...(b.targetId !== undefined ? { targetId: b.targetId } : {}),
        ...(b.minEarlyDays !== undefined ? { minEarlyDays: b.minEarlyDays } : {}),
        ...(b.rewardType !== undefined ? { rewardType: b.rewardType } : {}),
        ...(b.rewardValue !== undefined ? { rewardValue: Math.trunc(Number(b.rewardValue)) } : {}),
        ...(b.promoDiscountType !== undefined ? { promoDiscountType: b.promoDiscountType } : {}),
        ...(b.promoValidDays !== undefined ? { promoValidDays: b.promoValidDays } : {}),
        ...(b.maxUsesPerUser !== undefined ? { maxUsesPerUser: b.maxUsesPerUser } : {}),
        ...(b.startsAt !== undefined
          ? { startsAt: parseOptionalDate(b.startsAt, 'startsAt') ?? null }
          : {}),
        ...(b.expiresAt !== undefined
          ? { expiresAt: parseOptionalDate(b.expiresAt, 'expiresAt') ?? null }
          : {}),
        ...(b.active !== undefined ? { active: Boolean(b.active) } : {}),
      };
      const updated = await svc.updateGift(request.params.id, patch);
      if (!updated) {
        return reply.code(404).send({ error: 'Purchase gift not found' });
      }
      await services.userService
        .recordAdminAction({
          actorTelegramId: request.userSession!.telegramId,
          action: 'admin_update_purchase_gift',
          entityType: 'purchase_gift',
          entityId: updated.id,
        })
        .catch(() => undefined);
      return reply.code(200).send({
        gift: {
          ...updated,
          startsAt: updated.startsAt ? updated.startsAt.toISOString() : null,
          expiresAt: updated.expiresAt ? updated.expiresAt.toISOString() : null,
          createdAt: updated.createdAt.toISOString(),
          updatedAt: updated.updatedAt.toISOString(),
        },
      });
    } catch (err) {
      const code = err instanceof Error ? err.message : 'INVALID_PURCHASE_GIFT';
      return reply.code(400).send({ error: code, code });
    }
  });

  adminScope.delete<{ Params: { id: string } }>(
    '/api/admin/purchase-gifts/:id',
    async (request, reply) => {
      const svc = resolveGiftService();
      const deleted = await svc.deleteGift(request.params.id);
      if (!deleted) {
        return reply.code(404).send({ error: 'Purchase gift not found' });
      }
      await services.userService.recordAdminAction({
        actorTelegramId: request.userSession!.telegramId,
        action: 'admin_delete_purchase_gift',
        entityType: 'purchase_gift',
        entityId: request.params.id,
      });
      return reply.code(200).send({ success: true, deletedId: request.params.id });
    }
  );

  // ── Referral Anti-Fraud Queue & Settings ──────────────────────────────────

  adminScope.get<{
    Querystring: { status?: string; page?: string; limit?: string };
  }>('/api/admin/referral-fraud', async (request, reply) => {
    const svc = resolveFraudService();
    if (!svc) {
      return reply.code(503).send({ error: 'Referral anti-fraud service unavailable' });
    }
    const rawStatus = request.query.status?.trim();
    const status: ReferralFraudStatus | 'all' =
      rawStatus === 'open' || rawStatus === 'approved' || rawStatus === 'rejected'
        ? rawStatus
        : 'all';
    const page = clampPositiveInt(request.query.page, 1, 10_000);
    const limit = clampPositiveInt(request.query.limit, 20, 50);

    const [result, settings] = await Promise.all([
      svc.listFlags({ status, page, limit }),
      Promise.resolve(svc.getSettings()),
    ]);

    return reply.code(200).send({
      items: result.items.map((item) => ({
        ...item,
        reviewedAt: item.reviewedAt ? item.reviewedAt.toISOString() : null,
        createdAt: item.createdAt.toISOString(),
        updatedAt: item.updatedAt.toISOString(),
      })),
      total: result.total,
      openCount: result.openCount,
      page: result.page,
      totalPages: result.totalPages,
      settings,
    });
  });

  adminScope.put<{
    Body: {
      enabled?: boolean;
      burstMaxSignups?: number;
      burstWindowMinutes?: number;
      idleMinInvited?: number;
    };
  }>('/api/admin/referral-fraud/settings', async (request, reply) => {
    const svc = resolveFraudService();
    if (!svc) {
      return reply.code(503).send({ error: 'Referral anti-fraud service unavailable' });
    }
    try {
      const updated = await svc.updateSettings(request.body ?? {});
      await services.userService.recordAdminAction({
        actorTelegramId: request.userSession!.telegramId,
        action: 'admin_update_referral_fraud_settings',
        entityType: 'setting',
        entityId: 'referral_antifraud',
        metadata: updated as unknown as Record<string, unknown>,
      });
      return reply.code(200).send({ settings: updated });
    } catch (err) {
      const code = err instanceof Error ? err.message : 'INVALID_SETTINGS';
      return reply.code(400).send({ error: code, code });
    }
  });

  adminScope.post<{
    Params: { id: string };
    Body?: { unsuspendReferrer?: boolean };
  }>('/api/admin/referral-fraud/:id/approve', async (request, reply) => {
    const svc = resolveFraudService();
    if (!svc) {
      return reply.code(503).send({ error: 'Referral anti-fraud service unavailable' });
    }
    const res = await svc.approveFlag(request.params.id, request.userSession!.telegramId, {
      unsuspendReferrer: request.body?.unsuspendReferrer !== false,
    });
    if (!res) {
      return reply.code(404).send({ error: 'Referral fraud flag not found' });
    }
    return reply.code(200).send({
      success: true,
      approved: res.approved,
      creditedAmount: res.creditedAmount,
    });
  });

  adminScope.post<{
    Params: { id: string };
  }>('/api/admin/referral-fraud/:id/reject', async (request, reply) => {
    const svc = resolveFraudService();
    if (!svc) {
      return reply.code(503).send({ error: 'Referral anti-fraud service unavailable' });
    }
    const res = await svc.rejectFlag(request.params.id, request.userSession!.telegramId);
    if (!res) {
      return reply.code(404).send({ error: 'Referral fraud flag not found' });
    }
    return reply.code(200).send({
      success: true,
      rejected: res.rejected,
    });
  });
}
