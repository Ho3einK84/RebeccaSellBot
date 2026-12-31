/**
 * Automated backup worker — periodically checks and delivers database backups.
 *
 * Runs on a lightweight schedule (default every 10 minutes) and uses PostgreSQL
 * advisory locks via jobRunner to prevent overlapping or multi-replica executions.
 */
import cron from 'node-cron';
import type { Api } from 'grammy';
import { logger } from '../infra/logger.js';
import { jobRunner, scheduleColdStartRun } from './workerRuntime.js';
import type { BackupService, BackupSweepResult } from '../domain/services/BackupService.js';
import type { ReportGroupService } from '../domain/services/ReportGroupService.js';

let task: ReturnType<typeof cron.schedule> | null = null;
let bootTimer: NodeJS.Timeout | null = null;

export function startBackupCron(
  backupService: BackupService,
  telegramApi: Api,
  schedule = '*/10 * * * *',
  reportGroupService?: Pick<ReportGroupService, 'getBackupTarget' | 'notifyBackupSummary'>
): void {
  stopBackupCron();

  const run = async (): Promise<void> => {
    try {
      await jobRunner.run('auto-backup', async (signal) => {
        if (signal.aborted) return;
        const result = await runBackupSweep(
          backupService,
          telegramApi,
          new Date(),
          reportGroupService
        );
        if (result.ran && result.success === false) {
          throw new Error(result.error || 'Scheduled backup failed');
        }
      });
    } catch (err) {
      logger.error({ err }, 'Automated backup worker encountered an error');
    }
  };

  // Staggered cold-start check (non-blocking)
  bootTimer = scheduleColdStartRun(
    () => {
      bootTimer = null;
      void run();
    },
    25_000,
    50_000
  );

  task = cron.schedule(
    schedule,
    () => {
      void run();
    },
    { timezone: 'UTC' }
  );

  logger.info({ schedule }, 'Automated backup cron worker started (UTC, staggered boot)');
}

export function stopBackupCron(): void {
  if (bootTimer) {
    clearTimeout(bootTimer);
    bootTimer = null;
  }
  if (task) {
    task.stop();
    task = null;
  }
}

export async function runBackupSweep(
  backupService: BackupService,
  telegramApi: Api,
  now = new Date(),
  reportGroupService?: Pick<ReportGroupService, 'getBackupTarget' | 'notifyBackupSummary'> &
    Partial<Pick<ReportGroupService, 'getConfig'>>
): Promise<BackupSweepResult> {
  const target = reportGroupService?.getBackupTarget?.() ?? null;
  const result = target
    ? await backupService.performScheduledSweep(telegramApi, now, target)
    : await backupService.performScheduledSweep(telegramApi, now);
  // On success, the backup archive + rich caption were already posted directly to the
  // unified destination (and its `backups` topic when configured); avoid posting a
  // redundant duplicate text summary right underneath the document.
  // On failure, skip a duplicate `backups` post when `backups` and `errors` resolve to
  // the same thread (e.g. non-forum chat) since `BackupService.onFailureHook` already
  // alerts the `errors` channel.
  const rgTopics = reportGroupService?.getConfig?.().topics;
  const sharesErrorsThread = rgTopics !== undefined && rgTopics.backups === rgTopics.errors;
  if (
    result.ran &&
    !result.success &&
    !result.error?.includes('BACKUP_ALREADY_IN_PROGRESS') &&
    !sharesErrorsThread &&
    reportGroupService?.notifyBackupSummary
  ) {
    void reportGroupService
      .notifyBackupSummary({
        success: false,
        ...(result.error ? { error: result.error } : {}),
      })
      .catch(() => {});
  }
  return result;
}
