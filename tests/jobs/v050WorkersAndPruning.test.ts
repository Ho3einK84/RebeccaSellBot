import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const hoistedDb = vi.hoisted(() => ({
  getDb: vi.fn(),
}));

vi.mock('../../src/infra/db.js', () => ({
  getDb: hoistedDb.getDb,
}));

import {
  resolveDataPruningConfig,
  runDataPruningSweep,
  startDataPruningWorker,
  stopDataPruningWorker,
} from '../../src/jobs/dataPruning.js';
import {
  extractRetryAfterSeconds,
  isPermanentTelegramDeliveryError,
  sleepWithSignal,
} from '../../src/jobs/telegramErrors.js';
import {
  deliverDetachedScreen,
  isDetachedTelegramTaskRunning,
  launchDetachedTelegramTask,
} from '../../src/telegram/detachedTasks.js';
import { JobRunner } from '../../src/jobs/workerRuntime.js';

describe('dataPruning worker — retention config, batched sweep, error isolation & AbortSignal', () => {
  beforeEach(() => {
    hoistedDb.getDb.mockReset();
  });

  afterEach(() => {
    stopDataPruningWorker();
    delete process.env.PRUNE_AUDIT_LOGS_DAYS;
    delete process.env.PRUNE_SESSIONS_DAYS;
    vi.restoreAllMocks();
  });

  it('resolves retention env vars with safe clamping and defaults', () => {
    process.env.PRUNE_AUDIT_LOGS_DAYS = '90';
    process.env.PRUNE_SESSIONS_DAYS = '-5'; // invalid -> default 30

    const cfg = resolveDataPruningConfig({ batchSize: 50_000, maxBatchesPerTable: 500 });
    expect(cfg.auditLogsDays).toBe(90);
    expect(cfg.sessionsDays).toBe(30);
    expect(cfg.batchSize).toBe(10_000);
    expect(cfg.maxBatchesPerTable).toBe(200);
  });

  it('sweeps all 17 operational tables in bounded batches and continues on single-table failure', async () => {
    let callCount = 0;
    const execute = vi.fn(async () => {
      callCount += 1;
      if (callCount === 1) return { rowCount: 100 }; // full batch -> triggers 2nd batch for table 1
      if (callCount === 2) return { rowCount: 25 }; // partial batch -> done table 1
      if (callCount === 3) throw new Error('temporary lock timeout'); // table 2 errors -> continues
      return { rowCount: 5 };
    });
    hoistedDb.getDb.mockReturnValue({ execute });

    const summary = await runDataPruningSweep(new Date('2026-11-29T03:30:00Z'), {
      batchSize: 100,
      maxBatchesPerTable: 5,
    });

    expect(summary.aborted).toBe(false);
    expect(summary.deletedByTable.config_mutation_leases).toBe(125);
    expect(summary.deletedByTable.grammy_sessions).toBe(0); // failed table recorded as 0 without aborting sweep
    expect(summary.deletedByTable.audit_logs).toBe(5);
    expect(summary.deletedByTable.inventory_reservations).toBe(5);
    expect(summary.deletedByTable.pending_username_grants).toBe(5);
    expect(summary.deletedByTable.channel_posts).toBe(5);
    expect(summary.deletedByTable.config_reconciliation_issues).toBe(5);
    expect(summary.deletedByTable.analytics_daily_events).toBe(5);
    expect(summary.deletedByTable.job_leases).toBe(5);
    expect(summary.deletedByTable.rebecca_webhook_dedupe).toBe(5);
    expect(summary.totalDeleted).toBe(125 + 15 * 5);
  });

  it('stops cleanly mid-sweep when AbortSignal fires and starts/stops cron worker cleanly', async () => {
    const controller = new AbortController();
    const execute = vi.fn(async () => {
      controller.abort();
      return { rowCount: 10 };
    });
    hoistedDb.getDb.mockReturnValue({ execute });

    const summary = await runDataPruningSweep(
      new Date('2026-11-29T03:30:00Z'),
      { batchSize: 100 },
      controller.signal
    );
    expect(summary.aborted).toBe(true);
    expect(execute).toHaveBeenCalledTimes(1);

    startDataPruningWorker();
    startDataPruningWorker(); // idempotent
    stopDataPruningWorker();
  });

  it('rethrows when all tables fail (total DB outage) and includes >90d unmatched forapp_deposits in pruning SQL', async () => {
    const capturedSql: string[] = [];
    const extractSqlText = (chunk: unknown): string => {
      if (typeof chunk === 'string') return chunk;
      if (Array.isArray(chunk)) return chunk.map(extractSqlText).join('');
      if (chunk && typeof chunk === 'object') {
        const rec = chunk as { queryChunks?: unknown; value?: unknown };
        if (rec.value !== undefined) return extractSqlText(rec.value);
        if (rec.queryChunks !== undefined) return extractSqlText(rec.queryChunks);
      }
      return '';
    };

    hoistedDb.getDb.mockReturnValue({
      execute: vi.fn(async (query: unknown) => {
        capturedSql.push(extractSqlText(query));
        return { rowCount: 1 };
      }),
    });

    await runDataPruningSweep(new Date('2026-11-29T03:30:00Z'), {
      forAppDepositsDays: 14,
      batchSize: 100,
    });
    const forAppQuery = capturedSql.find((q) => q.includes('forapp_deposits')) ?? '';
    expect(forAppQuery).toContain("'unmatched'");
    expect(forAppQuery).toContain("'ignored'");
    expect(forAppQuery).toContain("'dismissed'");
    expect(forAppQuery).not.toContain("'matched'");
    expect(forAppQuery).not.toContain("'manual_matched'");

    // Total DB failure across all tables rethrows so JobRunner records status="error"
    hoistedDb.getDb.mockReturnValue({
      execute: vi.fn(async () => {
        throw new Error('pg connection terminated');
      }),
    });
    await expect(
      runDataPruningSweep(new Date('2026-11-29T03:30:00Z'), { batchSize: 100 })
    ).rejects.toThrow('pg connection terminated');

    // Cron wrapper attaches .catch(...) to jobRunner.run so rejections are never unhandled
    const { default: cronMod } = await import('node-cron');
    const { jobRunner } = await import('../../src/jobs/workerRuntime.js');
    const scheduleSpy = vi
      .spyOn(cronMod, 'schedule')
      .mockReturnValue({ stop: vi.fn() } as unknown as ReturnType<typeof cronMod.schedule>);
    const runSpy = vi.spyOn(jobRunner, 'run').mockRejectedValueOnce(new Error('advisory lock err'));
    let unhandled: unknown = null;
    const onUnhandled = (reason: unknown) => {
      unhandled = reason;
    };
    process.once('unhandledRejection', onUnhandled);
    try {
      startDataPruningWorker();
      const cb = scheduleSpy.mock.calls[0]?.[1] as (() => void) | undefined;
      expect(cb).toBeTypeOf('function');
      cb?.();
      await new Promise((r) => setTimeout(r, 25));
      expect(runSpy).toHaveBeenCalledWith('data-pruning', expect.any(Function));
      expect(unhandled).toBeNull();
    } finally {
      process.off('unhandledRejection', onUnhandled);
      stopDataPruningWorker();
      runSpy.mockRestore();
      scheduleSpy.mockRestore();
    }
  });
});

describe('telegramErrors — permanent delivery error classification, retry_after & AbortSignal sleep', () => {
  it('classifies permanent 403 / blocked / deactivated / chat-not-found errors vs transient errors', () => {
    expect(isPermanentTelegramDeliveryError({ error_code: 403, description: 'Forbidden' })).toBe(
      true
    );
    expect(
      isPermanentTelegramDeliveryError(new Error('Forbidden: bot was blocked by the user'))
    ).toBe(true);
    expect(isPermanentTelegramDeliveryError(new Error('user is deactivated'))).toBe(true);
    expect(isPermanentTelegramDeliveryError(new Error('Bad Request: chat not found'))).toBe(true);
    expect(isPermanentTelegramDeliveryError(new Error('PEER_ID_INVALID'))).toBe(true);

    expect(
      isPermanentTelegramDeliveryError({ error_code: 429, description: 'Too Many Requests' })
    ).toBe(false);
    expect(isPermanentTelegramDeliveryError(new Error('ETIMEDOUT network error'))).toBe(false);
    expect(isPermanentTelegramDeliveryError(null)).toBe(false);
  });

  it('extracts retry_after seconds and aborts sleepWithSignal immediately on signal', async () => {
    expect(extractRetryAfterSeconds({ parameters: { retry_after: 12 } })).toBe(12);
    expect(extractRetryAfterSeconds({ parameters: { retry_after: 0 } })).toBeUndefined();
    expect(extractRetryAfterSeconds(new Error('plain'))).toBeUndefined();

    expect(await sleepWithSignal(0)).toBe(true);

    const controller = new AbortController();
    const sleepPromise = sleepWithSignal(10_000, controller.signal);
    controller.abort();
    expect(await sleepPromise).toBe(false);
  });
});

describe('detachedTasks & JobRunner lifecycle observers', () => {
  it('deduplicates in-flight detached tasks, isolates failures, and falls back from edit to send', async () => {
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });

    expect(launchDetachedTelegramTask('scan:1', () => gate)).toBe(true);
    expect(isDetachedTelegramTaskRunning('scan:1')).toBe(true);
    expect(launchDetachedTelegramTask('scan:1', async () => undefined)).toBe(false);

    release();
    await new Promise((r) => setTimeout(r, 15));
    expect(isDetachedTelegramTaskRunning('scan:1')).toBe(false);

    const editMessageText = vi.fn(async () => {
      throw new Error('message not modified');
    });
    const sendMessage = vi.fn(async () => ({ message_id: 2 }));
    await deliverDetachedScreen(
      { editMessageText, sendMessage } as never,
      999,
      111,
      'Scan complete'
    );
    expect(editMessageText).toHaveBeenCalledTimes(1);
    expect(sendMessage).toHaveBeenCalledWith(999, 'Scan complete', { parse_mode: 'Markdown' });
  });

  it('JobRunner propagates AbortSignal and notifies registered lifecycle observers on ok & error', async () => {
    const onComplete = vi.fn();
    const onError = vi.fn();
    const runner = new JobRunner({
      tryAcquire: async () => async () => undefined,
    });
    runner.registerObserver({ onComplete, onError });

    let observedSignal: AbortSignal | undefined;
    await runner.run('test-ok', async (signal) => {
      observedSignal = signal;
    });
    expect(observedSignal?.aborted).toBe(false);
    expect(onComplete).toHaveBeenCalledWith('test-ok', expect.any(Number));

    await expect(
      runner.run('test-err', async () => {
        throw new Error('boom');
      })
    ).rejects.toThrow('boom');
    expect(onError).toHaveBeenCalledWith('test-err', expect.any(Number), 1, expect.any(Error));
  });
});
