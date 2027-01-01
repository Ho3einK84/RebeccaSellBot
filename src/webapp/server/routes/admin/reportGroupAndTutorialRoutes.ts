import type { FastifyInstance } from 'fastify';
import {
  ReportGroupService,
  type ReportTopicKey,
} from '../../../../domain/services/ReportGroupService.js';
import { TutorialService } from '../../../../domain/services/TutorialService.js';
import type { AdminRoutesServices } from './shared.js';

const VALID_TOPICS = new Set<ReportTopicKey>([
  'purchases',
  'renewals',
  'receipts',
  'errors',
  'backups',
  'daily_report',
]);

export function registerAdminReportGroupAndTutorialRoutes(
  adminScope: FastifyInstance,
  services: AdminRoutesServices
): void {
  const resolveReportGroup = (): ReportGroupService | null => {
    if (services.reportGroupService) return services.reportGroupService;
    if (services.translationService) {
      return new ReportGroupService(services.translationService);
    }
    return null;
  };

  const resolveTutorialService = (): TutorialService | null => {
    if (services.tutorialService) return services.tutorialService;
    if (services.translationService) {
      return new TutorialService(services.translationService);
    }
    return null;
  };

  // ── Unified Report Group, Daily Report & Auto Backup ──────────────────────

  adminScope.get('/api/admin/report-group', async (_request, reply) => {
    const svc = resolveReportGroup();
    if (!svc) {
      return reply.code(503).send({ error: 'Report group service unavailable' });
    }
    return reply.code(200).send({
      config: svc.getConfig(),
      canSendBackupNow: Boolean(services.backupService && services.botApi),
    });
  });

  adminScope.put<{
    Body: {
      enabled?: boolean;
      chatId?: string | null;
      topics?: Partial<Record<ReportTopicKey, number | null>>;
      dailyReportEnabled?: boolean;
      dailyReportTime?: string;
      backup?: {
        enabled?: boolean;
        intervalHours?: number;
        includeEnv?: boolean;
      };
      autoCreateTopics?: boolean;
      locale?: 'fa' | 'en';
    };
  }>('/api/admin/report-group', async (request, reply) => {
    const svc = resolveReportGroup();
    if (!svc) {
      return reply.code(503).send({ error: 'Report group service unavailable' });
    }
    try {
      const body = request.body ?? {};
      const before = svc.getConfig();
      const updated = await svc.updateConfig(body);

      let finalConfig = updated;
      let autoCreate:
        | {
            ok: boolean;
            error?: string;
            created: Partial<Record<ReportTopicKey, number>>;
            skipped: ReportTopicKey[];
            failed: Array<{ topic: ReportTopicKey; error: string }>;
          }
        | undefined;

      const hasExplicitTopicIds =
        body.topics !== null &&
        body.topics !== undefined &&
        typeof body.topics === 'object' &&
        Object.values(body.topics).some((v) => typeof v === 'number' && v > 0);
      const hasAnyTopicConfigured = Object.values(updated.topics).some((v) => v !== null);
      const chatChangedToNewGroup = Boolean(updated.chatId) && updated.chatId !== before.chatId;
      // Only auto-create the 6 Forum topics automatically when live event reporting is enabled
      // (or explicitly requested), so Backup-Only setups on regular groups/channels never fail.
      const shouldAutoCreate =
        Boolean(updated.chatId) &&
        (body.autoCreateTopics === true ||
          (body.autoCreateTopics !== false &&
            updated.enabled &&
            chatChangedToNewGroup &&
            !hasAnyTopicConfigured &&
            !hasExplicitTopicIds &&
            svc.canAutoCreateTopics()));

      if (shouldAutoCreate) {
        const autoLocale = body.locale === 'en' ? 'en' : body.locale === 'fa' ? 'fa' : undefined;
        const res = await svc.autoCreateTopics(autoLocale ? { locale: autoLocale } : {});
        finalConfig = res.config;
        autoCreate = {
          ok: res.ok,
          ...(res.error ? { error: res.error } : {}),
          created: res.created,
          skipped: res.skipped,
          failed: res.failed,
        };
      }

      await services.userService.recordAdminAction({
        actorTelegramId: request.userSession!.telegramId,
        action: 'admin_update_report_group',
        entityType: 'report_group',
        entityId: finalConfig.chatId || 'disabled',
        metadata: {
          mode: finalConfig.mode,
          enabled: finalConfig.enabled,
          configured: Boolean(finalConfig.chatId),
          dailyReportEnabled: finalConfig.dailyReportEnabled,
          dailyReportTime: finalConfig.dailyReportTime,
          backupEnabled: finalConfig.backup.enabled,
          backupIntervalHours: finalConfig.backup.intervalHours,
          backupIncludeEnv: finalConfig.backup.includeEnv,
          ...(autoCreate ? { autoCreatedCount: Object.keys(autoCreate.created).length } : {}),
          source: 'webapp',
        },
      });
      return reply.code(200).send({
        config: finalConfig,
        ...(autoCreate ? { autoCreate } : {}),
      });
    } catch (err) {
      const code = err instanceof Error ? err.message : 'INVALID_REPORT_GROUP_CONFIG';
      return reply.code(400).send({ error: code, code });
    }
  });

  adminScope.post<{
    Body?: { forceRecreate?: boolean; locale?: 'fa' | 'en' };
  }>('/api/admin/report-group/auto-create-topics', async (request, reply) => {
    const svc = resolveReportGroup();
    if (!svc) {
      return reply.code(503).send({ error: 'Report group service unavailable' });
    }
    const forceRecreate = request.body?.forceRecreate === true;
    const locale =
      request.body?.locale === 'en' ? 'en' : request.body?.locale === 'fa' ? 'fa' : undefined;
    const res = await svc.autoCreateTopics({
      forceRecreate,
      ...(locale ? { locale } : {}),
    });
    await services.userService.recordAdminAction({
      actorTelegramId: request.userSession!.telegramId,
      action: 'admin_auto_create_report_topics',
      entityType: 'report_group',
      entityId: res.config.chatId || 'unconfigured',
      metadata: {
        ok: res.ok,
        createdCount: Object.keys(res.created).length,
        skippedCount: res.skipped.length,
        failedCount: res.failed.length,
        ...(res.error ? { error: res.error } : {}),
        source: 'webapp',
      },
    });
    const createdCount = Object.keys(res.created).length;
    const statusCode = res.ok || createdCount > 0 ? 200 : 400;
    return reply.code(statusCode).send({
      ...res,
      ...(statusCode >= 400 && res.error ? { code: res.error } : {}),
    });
  });

  adminScope.post<{
    Body: { topic?: string; locale?: 'fa' | 'en' };
  }>('/api/admin/report-group/test', async (request, reply) => {
    const svc = resolveReportGroup();
    if (!svc) {
      return reply.code(503).send({ error: 'Report group service unavailable' });
    }
    const rawTopic = request.body?.topic;
    const locale =
      request.body?.locale === 'en' ? 'en' : request.body?.locale === 'fa' ? 'fa' : undefined;
    if (rawTopic === 'connection') {
      const res = await svc.testConnection(locale);
      return reply.code(res.ok ? 200 : 400).send({
        ...res,
        ...(!res.ok && res.error ? { code: res.error } : {}),
      });
    }
    const topic = (rawTopic ?? 'daily_report') as ReportTopicKey;
    if (!VALID_TOPICS.has(topic)) {
      return reply.code(400).send({ error: 'Invalid topic key', code: 'INVALID_TOPIC' });
    }
    const res = await svc.testTopic(topic, locale);
    return reply.code(res.ok ? 200 : 400).send({
      ...res,
      ...(!res.ok && res.error ? { code: res.error } : {}),
    });
  });

  adminScope.post('/api/admin/report-group/send-daily-now', async (request, reply) => {
    const svc = resolveReportGroup();
    if (!svc) {
      return reply.code(503).send({ error: 'Report group service unavailable' });
    }
    const timezone = services.timezone ?? 'Asia/Tehran';
    const fallbackAdminIds = services.adminService?.adminIds ?? services.adminIds ?? [];
    const res = await svc.sendDailyReport({
      force: true,
      windowMode: 'rolling_24h',
      timezone,
      fallbackAdminIds,
    });
    await services.userService.recordAdminAction({
      actorTelegramId: request.userSession!.telegramId,
      action: 'admin_send_daily_report_now',
      entityType: 'report_group',
      entityId: res.metrics?.dateLabel ?? 'skipped',
      metadata: { sent: res.sent, totalInflows: res.metrics?.inflows.total ?? 0, source: 'webapp' },
    });
    return reply.code(200).send(res);
  });

  adminScope.post<{
    Body?: { locale?: 'fa' | 'en' };
  }>('/api/admin/report-group/send-backup-now', async (request, reply) => {
    const svc = resolveReportGroup();
    if (!svc || !services.backupService || !services.botApi) {
      return reply.code(503).send({
        error: 'Backup service unavailable',
        code: 'BACKUP_SERVICE_UNAVAILABLE',
      });
    }
    const target = svc.getBackupTarget();
    if (!target?.chatId) {
      return reply.code(400).send({
        error: 'Destination group not configured',
        code: 'REPORT_GROUP_NOT_CONFIGURED',
      });
    }
    const locale = request.body?.locale === 'en' ? 'en' : 'fa';
    const result = await services.backupService.sendBackupToChat(services.botApi, target.chatId, {
      label: 'manual_backup',
      locale,
      ...(target.messageThreadId ? { messageThreadId: target.messageThreadId } : {}),
    });
    await services.userService
      .recordAdminAction({
        actorTelegramId: request.userSession!.telegramId,
        action: 'admin_send_backup_now',
        entityType: 'report_group',
        entityId: target.chatId,
        metadata: {
          success: result.success,
          ...(result.fileName ? { fileName: result.fileName } : {}),
          ...(result.sizeBytes !== undefined ? { sizeBytes: result.sizeBytes } : {}),
          ...(result.encrypted ? { encrypted: true } : {}),
          ...(result.error ? { error: result.error.slice(0, 180) } : {}),
          source: 'webapp',
        },
      })
      .catch(() => {});

    const updatedConfig = svc.getConfig();
    if (!result.success && result.error?.includes('BACKUP_ALREADY_IN_PROGRESS')) {
      return reply.code(409).send({
        ...result,
        code: 'BACKUP_ALREADY_IN_PROGRESS',
        config: updatedConfig,
      });
    }
    return reply.code(200).send({
      ...result,
      config: updatedConfig,
    });
  });

  // ── Structured Device Tutorials ───────────────────────────────────────────

  adminScope.get('/api/admin/tutorials', async (_request, reply) => {
    const svc = resolveTutorialService();
    if (!svc) {
      return reply.code(503).send({ error: 'Tutorial service unavailable' });
    }
    return reply.code(200).send({
      enabled: svc.isEnabled(),
      disabledOs: svc.getDisabledOs(),
      tutorials: svc.listTutorials({ includeDisabled: true }),
    });
  });

  adminScope.put<{
    Body: { tutorials?: unknown[]; enabled?: boolean; disabledOs?: string[] };
  }>('/api/admin/tutorials', async (request, reply) => {
    const svc = resolveTutorialService();
    if (!svc) {
      return reply.code(503).send({ error: 'Tutorial service unavailable' });
    }
    const body = request.body ?? {};
    const hasTutorials = body.tutorials !== undefined;
    const hasSettings = typeof body.enabled === 'boolean' || Array.isArray(body.disabledOs);
    if (!hasTutorials && !hasSettings) {
      return reply.code(400).send({ error: 'tutorials array or toggle settings required' });
    }
    if (hasTutorials && !Array.isArray(body.tutorials)) {
      return reply.code(400).send({ error: 'tutorials must be an array' });
    }
    try {
      if (hasSettings) {
        await svc.updateSettings({
          ...(typeof body.enabled === 'boolean' ? { enabled: body.enabled } : {}),
          ...(Array.isArray(body.disabledOs) ? { disabledOs: body.disabledOs } : {}),
        });
      }
      const saved = hasTutorials
        ? await svc.saveTutorials(body.tutorials!)
        : svc.listTutorials({ includeDisabled: true });
      await services.userService.recordAdminAction({
        actorTelegramId: request.userSession!.telegramId,
        action: 'admin_update_tutorials',
        entityType: 'device_tutorials',
        entityId: 'all',
        metadata: {
          enabled: svc.isEnabled(),
          disabledOs: svc.getDisabledOs(),
          count: saved.length,
        },
      });
      return reply.code(200).send({
        enabled: svc.isEnabled(),
        disabledOs: svc.getDisabledOs(),
        tutorials: saved,
      });
    } catch (err) {
      const code = err instanceof Error ? err.message : 'INVALID_TUTORIALS';
      return reply.code(400).send({ error: code, code });
    }
  });

  adminScope.post('/api/admin/tutorials/reset', async (request, reply) => {
    const svc = resolveTutorialService();
    if (!svc) {
      return reply.code(503).send({ error: 'Tutorial service unavailable' });
    }
    await svc.updateSettings({ enabled: true, disabledOs: [] });
    const defaults = await svc.resetToDefaults();
    await services.userService.recordAdminAction({
      actorTelegramId: request.userSession!.telegramId,
      action: 'admin_reset_tutorials',
      entityType: 'device_tutorials',
      entityId: 'defaults',
    });
    return reply.code(200).send({
      enabled: svc.isEnabled(),
      disabledOs: svc.getDisabledOs(),
      tutorials: defaults,
    });
  });
}
