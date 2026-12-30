import type { FastifyInstance } from 'fastify';
import { adminGuardWithCheck } from '../../middleware/adminGuard.js';
import type { AdminService } from '../../../../domain/services/AdminService.js';
import type { AutomatedPaymentService } from '../../../../domain/services/AutomatedPaymentService.js';
import type { BroadcastService } from '../../../../domain/services/BroadcastService.js';
import type { BulkGiftService } from '../../../../domain/services/BulkGiftService.js';
import type { CatalogDiscountService } from '../../../../domain/services/CatalogDiscountService.js';
import type { ChannelPostService } from '../../../../domain/services/ChannelPostService.js';
import type { CleanupService } from '../../../../domain/services/CleanupService.js';
import {
  receiptDuplicatePolicy,
  uniqueTopupAmountEnabled,
} from '../../../../domain/services/FeatureSettings.js';
import type { ForcedJoinService } from '../../../../domain/services/ForcedJoinService.js';
import {
  parseBankCardsJson,
  type PaymentService,
} from '../../../../domain/services/PaymentService.js';
import type { PromoService } from '../../../../domain/services/PromoService.js';
import type { PurchaseGiftService } from '../../../../domain/services/PurchaseGiftService.js';
import type { ReferralFraudService } from '../../../../domain/services/ReferralFraudService.js';
import { ReportGroupService } from '../../../../domain/services/ReportGroupService.js';
import { TutorialService } from '../../../../domain/services/TutorialService.js';
import { countTranslationKeysByBucket } from '../../../../domain/services/TranslationTextCatalog.js';
import type { TranslationService } from '../../../../domain/services/TranslationService.js';
import type { UserGroupService } from '../../../../domain/services/UserGroupService.js';
import { referralAntiFraudEnabled } from '../../../../domain/services/FeatureSettings.js';

export interface AdminModulesSummaryRouteOptions {
  adminService?: Pick<AdminService, 'isAdmin'>;
  translationService?: TranslationService;
  paymentService?: PaymentService;
  automatedPaymentService?: AutomatedPaymentService;
  forcedJoinService?: ForcedJoinService;
  bulkGiftService?: BulkGiftService;
  userGroupService?: UserGroupService;
  broadcastService?: BroadcastService;
  channelPostService?: ChannelPostService;
  cleanupService?: CleanupService;
  promoService?: PromoService;
  catalogDiscountService?: CatalogDiscountService;
  purchaseGiftService?: PurchaseGiftService;
  referralFraudService?: ReferralFraudService;
  reportGroupService?: ReportGroupService;
  tutorialService?: TutorialService;
}

export function registerAdminModulesSummaryRoute(
  app: FastifyInstance,
  options: AdminModulesSummaryRouteOptions
): void {
  app.register(async (adminScope) => {
    adminScope.addHook('preHandler', (request, reply) =>
      adminGuardWithCheck(
        request,
        reply,
        options.adminService ? (id) => options.adminService!.isAdmin(id) : undefined
      )
    );

    // GET /api/admin/modules/summary — consolidates live status badges for all
    // ModulesTab tools into a single lightweight request (replaces 9 parallel requests).
    adminScope.get('/api/admin/modules/summary', async (_request, reply) => {
      const ts = options.translationService;
      const now = new Date();

      // Synchronous settings-backed summaries (0 DB queries)
      const parsedCards =
        typeof options.paymentService?.getConfiguredBankCards === 'function'
          ? options.paymentService.getConfiguredBankCards()
          : ts
            ? parseBankCardsJson(ts.getSetting('bank_cards_json', '[]'))
            : [];
      const bankCards = {
        totalCount: parsedCards.length,
        activeCount: parsedCards.filter((c) => c.enabled).length,
        uniqueTopupAmountEnabled: ts ? uniqueTopupAmountEnabled(ts) : false,
      };

      const receiptSettings = {
        enabled: ts ? ts.getSettingBool('receipt_notify_enabled', true) : true,
        duplicatePolicy: ts ? receiptDuplicatePolicy(ts) : ('warn' as const),
      };

      const fjChannels =
        typeof options.forcedJoinService?.listChannels === 'function'
          ? options.forcedJoinService.listChannels()
          : [];
      const forcedJoin = {
        scope:
          typeof options.forcedJoinService?.getScope === 'function'
            ? options.forcedJoinService.getScope()
            : ('off' as const),
        activeCount: fjChannels.filter((c) => c.enabled).length,
      };

      // Concurrent DB-backed lightweight summaries (isolated per module so one error never breaks the tab).
      // Avoid calling `getNowPaymentsAdminConfig()` when lightweight `isNowPaymentsEnabled()` is available
      // so ModulesTab never stalls on an external USD/Toman exchange-rate HTTP fetch.
      const hasLightForApp =
        typeof options.automatedPaymentService?.isForAppEnabled === 'function' &&
        typeof options.automatedPaymentService?.getForAppUnmatchedCount === 'function';
      const hasLightNowPayments =
        typeof options.automatedPaymentService?.isNowPaymentsEnabled === 'function';

      const [
        forappLightUnmatched,
        forappCfg,
        nowpaymentsCfg,
        bulkGiftList,
        groupsList,
        broadcastList,
        channelsList,
        manualReviewList,
        orphanSummary,
        promoSummary,
        discountsList,
        purchaseGiftsList,
        referralFraudOpenCount,
      ] = await Promise.all([
        hasLightForApp
          ? options.automatedPaymentService!.getForAppUnmatchedCount().catch(() => 0)
          : Promise.resolve(null),
        !hasLightForApp &&
        typeof options.automatedPaymentService?.getForAppAdminConfig === 'function'
          ? options.automatedPaymentService.getForAppAdminConfig().catch(() => null)
          : Promise.resolve(null),
        !hasLightNowPayments &&
        typeof options.automatedPaymentService?.getNowPaymentsAdminConfig === 'function'
          ? options.automatedPaymentService.getNowPaymentsAdminConfig().catch(() => null)
          : Promise.resolve(null),
        typeof options.bulkGiftService?.listRecentJobs === 'function'
          ? options.bulkGiftService.listRecentJobs(1, 10).catch(() => null)
          : Promise.resolve(null),
        typeof options.userGroupService?.listGroups === 'function'
          ? options.userGroupService.listGroups().catch(() => null)
          : Promise.resolve(null),
        typeof options.broadcastService?.listRecentJobs === 'function'
          ? options.broadcastService.listRecentJobs(1, 20).catch(() => null)
          : Promise.resolve(null),
        typeof options.channelPostService?.listChannels === 'function'
          ? options.channelPostService.listChannels().catch(() => null)
          : Promise.resolve(null),
        typeof options.cleanupService?.listManualReview === 'function'
          ? options.cleanupService.listManualReview().catch(() => null)
          : Promise.resolve(null),
        typeof options.cleanupService?.getOrphanSummary === 'function'
          ? options.cleanupService.getOrphanSummary().catch(() => null)
          : Promise.resolve(null),
        typeof options.promoService?.getPromoSummaryStats === 'function'
          ? options.promoService.getPromoSummaryStats(now).catch(() => null)
          : Promise.resolve(null),
        typeof options.catalogDiscountService?.listDiscounts === 'function'
          ? options.catalogDiscountService.listDiscounts().catch(() => null)
          : Promise.resolve(null),
        typeof options.purchaseGiftService?.listGifts === 'function'
          ? options.purchaseGiftService.listGifts(true).catch(() => null)
          : Promise.resolve(null),
        typeof options.referralFraudService?.countOpenFlags === 'function'
          ? options.referralFraudService.countOpenFlags().catch(() => 0)
          : Promise.resolve(0),
      ]);

      const gateways = {
        forappEnabled: hasLightForApp
          ? Boolean(options.automatedPaymentService!.isForAppEnabled())
          : Boolean(forappCfg?.enabled),
        forappUnmatchedCount: hasLightForApp
          ? Number(forappLightUnmatched ?? 0)
          : Number(forappCfg?.unmatchedCount ?? 0),
        nowpaymentsEnabled: hasLightNowPayments
          ? Boolean(options.automatedPaymentService!.isNowPaymentsEnabled())
          : Boolean(nowpaymentsCfg?.enabled),
      };

      const bulkGiftItems = bulkGiftList?.items ?? [];
      const bulkGift = {
        activeCount:
          typeof bulkGiftList?.activeCount === 'number'
            ? bulkGiftList.activeCount
            : bulkGiftItems.filter((j) =>
                ['queued', 'running', 'cancel_requested'].includes(j.status)
              ).length,
      };

      const groups = groupsList ?? [];
      const defaultGroup = groups.find((g) => g.isDefault);
      const userGroups = {
        totalCount: groups.length,
        defaultGroupName: defaultGroup?.name ?? null,
        creditVipCount: groups.filter((g) => g.creditLimit > 0).length,
      };

      const jobs = broadcastList?.items ?? [];
      const scheduledCount = jobs.filter(
        (j) => j.status === 'queued' && Boolean(j.scheduledAt)
      ).length;
      const inProgressCount = jobs.filter(
        (j) => j.status === 'running' || (j.status === 'queued' && !j.scheduledAt)
      ).length;
      const broadcasts = {
        runningCount:
          typeof broadcastList?.activeCount === 'number'
            ? broadcastList.activeCount
            : jobs.filter((j) => ['running', 'queued'].includes(j.status)).length,
        inProgressCount,
        scheduledCount,
      };

      const managedChannels = channelsList ?? [];
      const channels = {
        totalCount: managedChannels.length,
        readyCount: managedChannels.filter((c) => c.canPost).length,
      };

      const cleanup = {
        manualReviewPendingCount: manualReviewList?.length ?? 0,
        openOrphansCount: orphanSummary?.openTotal ?? 0,
      };

      const promos = {
        totalCount: promoSummary?.totalCount ?? 0,
        activeCount: promoSummary?.activeCount ?? 0,
        totalRedemptions: promoSummary?.totalRedemptions ?? 0,
      };

      const nowMs = now.getTime();
      const allDiscounts = discountsList ?? [];
      let activeDiscounts = 0;
      let scheduledDiscounts = 0;
      for (const disc of allDiscounts) {
        if (!disc.active) continue;
        const startMs =
          disc.startsAt instanceof Date
            ? disc.startsAt.getTime()
            : new Date(disc.startsAt).getTime();
        const expMs =
          disc.expiresAt == null
            ? Number.POSITIVE_INFINITY
            : disc.expiresAt instanceof Date
              ? disc.expiresAt.getTime()
              : new Date(disc.expiresAt).getTime();
        if (startMs > nowMs) {
          scheduledDiscounts += 1;
        } else if (expMs > nowMs) {
          activeDiscounts += 1;
        }
      }
      const discounts = {
        totalCount: allDiscounts.length,
        activeCount: activeDiscounts,
        scheduledCount: scheduledDiscounts,
      };

      const allGifts = purchaseGiftsList ?? [];
      const purchaseGifts = {
        totalCount: allGifts.length,
        activeCount: allGifts.filter((g) => g.active).length,
      };
      const referralFraud = {
        enabled: ts ? referralAntiFraudEnabled(ts) : false,
        openCount: Number(referralFraudOpenCount ?? 0),
      };

      const resolvedReportGroup =
        options.reportGroupService ?? (ts ? new ReportGroupService(ts) : null);
      const rgCfg = resolvedReportGroup?.getConfig();
      const reportGroup = {
        enabled: Boolean(rgCfg?.enabled),
        configured: Boolean(rgCfg?.chatId),
        dailyReportEnabled: Boolean(rgCfg?.dailyReportEnabled),
        backupEnabled: Boolean(rgCfg?.backup.enabled),
        backupIntervalHours: rgCfg?.backup.intervalHours ?? 24,
        mode: rgCfg?.mode ?? 'unconfigured',
      };

      const resolvedTutorials = options.tutorialService ?? (ts ? new TutorialService(ts) : null);
      const allTutorials = resolvedTutorials
        ? resolvedTutorials.listTutorials({ includeDisabled: true })
        : [];
      const activeTutorials = resolvedTutorials
        ? resolvedTutorials.listTutorials({ includeDisabled: false })
        : [];
      const tutorials = {
        enabled: resolvedTutorials ? resolvedTutorials.isEnabled() : true,
        totalCount: allTutorials.length,
        enabledCount: activeTutorials.length,
      };

      const allTextKeys =
        typeof ts?.getTranslationKeys === 'function' ? ts.getTranslationKeys() : [];
      const faCustomSet = new Set(
        typeof ts?.getCustomizedKeys === 'function' ? ts.getCustomizedKeys('fa') : []
      );
      const enCustomSet = new Set(
        typeof ts?.getCustomizedKeys === 'function' ? ts.getCustomizedKeys('en') : []
      );
      const faBuckets = countTranslationKeysByBucket(allTextKeys, faCustomSet);
      const botTexts = {
        totalKeys: allTextKeys.length,
        customizedFaCount: faCustomSet.size,
        customizedEnCount: enCustomSet.size,
        customizedTotalCount: faCustomSet.size + enCustomSet.size,
        messageCount: faBuckets.messageUser + faBuckets.messageAdmin,
        buttonCount: faBuckets.buttonUser + faBuckets.buttonAdmin,
      };

      return reply.code(200).send({
        bankCards,
        gateways,
        receiptSettings,
        forcedJoin,
        bulkGift,
        userGroups,
        broadcasts,
        channels,
        cleanup,
        promos,
        discounts,
        purchaseGifts,
        referralFraud,
        reportGroup,
        tutorials,
        botTexts,
      });
    });
  });
}
