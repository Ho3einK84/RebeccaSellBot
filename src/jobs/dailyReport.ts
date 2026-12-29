/**
 * Automated daily report worker — sends scheduled daily business & ops summary
 * to the configured Telegram Report Group `daily_report` Forum Topic (or falls
 * back to admin DMs when enabled without a Report Group).
 */
import cron from 'node-cron';
import { logger } from '../infra/logger.js';
import { jobRunner } from './workerRuntime.js';
import {
  getLocalDateAndTime,
  type ReportGroupService,
} from '../domain/services/ReportGroupService.js';

let task: ReturnType<typeof cron.schedule> | null = null;

export interface DailyReportJobDeps {
  reportGroupService: ReportGroupService;
  timezone: string;
  getAdminIds?: () => readonly number[];
}

export async function runDailyReportSweep(
  deps: DailyReportJobDeps,
  now: Date = new Date()
): Promise<{ triggered: boolean; sent: boolean }> {
  const cfg = deps.reportGroupService.getConfig();
  if (!cfg.dailyReportEnabled) {
    return { triggered: false, sent: false };
  }

  const { dateStr, timeStr } = getLocalDateAndTime(now, deps.timezone);
  if (cfg.dailyReportLastSentDate === dateStr) {
    return { triggered: false, sent: false };
  }
  if (timeStr < cfg.dailyReportTime) {
    return { triggered: false, sent: false };
  }

  // When scheduled in the early morning (00:00-04:59), report on the completed previous day;
  // when scheduled later in the day (e.g. 23:30), report on the rolling 24h window.
  const targetHour = Number(cfg.dailyReportTime.split(':')[0] ?? '0');
  const windowMode = targetHour < 5 ? 'previous_day' : 'rolling_24h';

  const result = await deps.reportGroupService.sendDailyReport({
    now,
    timezone: deps.timezone,
    windowMode,
    fallbackAdminIds: deps.getAdminIds ? deps.getAdminIds() : [],
  });
  return { triggered: true, sent: result.sent };
}

export function startDailyReportCron(deps: DailyReportJobDeps, schedule = '*/5 * * * *'): void {
  stopDailyReportCron();

  const run = async (): Promise<void> => {
    try {
      await jobRunner.run('daily-report', async (signal) => {
        if (signal.aborted) return;
        const res = await runDailyReportSweep(deps, new Date());
        if (res.triggered) {
          logger.info({ sent: res.sent }, 'Daily report sweep triggered');
        }
      });
    } catch (err) {
      logger.error({ err }, 'Daily report cron worker failed');
    }
  };

  task = cron.schedule(
    schedule,
    () => {
      void run();
    },
    { timezone: 'UTC' }
  );

  logger.info(
    { schedule, timezone: deps.timezone },
    'Daily report cron worker started (5-minute poll, timezone-aware)'
  );
}

export function stopDailyReportCron(): void {
  if (task) {
    task.stop();
    task = null;
  }
}
