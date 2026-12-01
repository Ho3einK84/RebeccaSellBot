import { beforeEach, describe, expect, it, vi } from 'vitest';

const hoistedMocks = vi.hoisted(() => ({
  getDb: vi.fn(),
}));

vi.mock('../../src/infra/db.js', () => ({
  getDb: () => hoistedMocks.getDb(),
}));

import {
  DEFAULT_SESSION_TOUCH_INTERVAL_MS,
  PostgresSessionAdapter,
  runOutsideSessionContext,
  runWithSessionContext,
} from '../../src/infra/sessionAdapter.js';

describe('PostgresSessionAdapter — periodic 12h updated_at touch & ALS isolation', () => {
  let selectRows: Array<{ value: string; updatedAt?: Date | string }>;
  let insertExecute: ReturnType<typeof vi.fn>;
  let updateSet: ReturnType<typeof vi.fn>;
  let updateWhere: ReturnType<typeof vi.fn>;
  let deleteExecute: ReturnType<typeof vi.fn>;

  beforeEach(() => {
    selectRows = [];
    insertExecute = vi.fn(async () => undefined);
    updateWhere = vi.fn(async () => undefined);
    updateSet = vi.fn(() => ({ where: updateWhere }));
    deleteExecute = vi.fn(async () => undefined);

    hoistedMocks.getDb.mockReturnValue({
      select: vi.fn(() => ({
        from: vi.fn(() => ({
          where: vi.fn(() => ({
            limit: vi.fn(async () => selectRows),
          })),
        })),
      })),
      insert: vi.fn(() => ({
        values: vi.fn(() => ({
          onConflictDoUpdate: vi.fn(() => insertExecute()),
        })),
      })),
      update: vi.fn(() => ({
        set: updateSet,
      })),
      delete: vi.fn(() => ({
        where: vi.fn(() => deleteExecute()),
      })),
    });
  });

  it('touches grammy_sessions.updated_at during write-elision when last update is >= 12h old and skips redundant DB calls inside 12h', async () => {
    let nowMs = Date.UTC(2026, 11, 1, 12, 0, 0);
    const adapter = new PostgresSessionAdapter<{ step: string }>({
      ttlMs: 5 * 60 * 1000,
      now: () => nowMs,
    });

    // Session last updated 13 hours ago in DB
    selectRows = [
      {
        value: JSON.stringify({ step: 'home' }),
        updatedAt: new Date(nowMs - 13 * 60 * 60 * 1000),
      },
    ];

    await runWithSessionContext(async () => {
      const read = await adapter.read('tg:42');
      expect(read).toEqual({ step: 'home' });
      // Unchanged write after 13h triggers lightweight UPDATE updated_at (no full UPSERT)
      await adapter.write('tg:42', { step: 'home' });
    });

    expect(insertExecute).not.toHaveBeenCalled();
    expect(updateSet).toHaveBeenCalledTimes(1);
    expect(updateSet).toHaveBeenCalledWith({ updatedAt: new Date(nowMs) });
    expect(updateWhere).toHaveBeenCalledTimes(1);

    // 1 hour later (still within 12h): L1 cache expired, DB row reflects previous touch,
    // unchanged write must elide DB touch completely
    const touchedAtMs = nowMs;
    nowMs += 60 * 60 * 1000;
    selectRows = [{ value: JSON.stringify({ step: 'home' }), updatedAt: new Date(touchedAtMs) }];

    await runWithSessionContext(async () => {
      await adapter.read('tg:42');
      await adapter.write('tg:42', { step: 'home' });
    });
    expect(updateSet).toHaveBeenCalledTimes(1);
    expect(insertExecute).not.toHaveBeenCalled();

    // Advance 12h while keeping L1 warm (long TTL adapter): still touches updated_at at 12h mark!
    const warmAdapter = new PostgresSessionAdapter<{ step: string }>({
      ttlMs: 24 * 60 * 60 * 1000,
      now: () => nowMs,
    });
    await runWithSessionContext(async () => {
      await warmAdapter.write('tg:warm', { step: 'browse' });
    });
    expect(insertExecute).toHaveBeenCalledTimes(1);
    updateSet.mockClear();

    nowMs += DEFAULT_SESSION_TOUCH_INTERVAL_MS - 1_000;
    await runWithSessionContext(async () => {
      await warmAdapter.read('tg:warm');
      await warmAdapter.write('tg:warm', { step: 'browse' });
    });
    expect(updateSet).not.toHaveBeenCalled();

    nowMs += 1_000;
    await runWithSessionContext(async () => {
      await warmAdapter.read('tg:warm');
      await warmAdapter.write('tg:warm', { step: 'browse' });
    });
    expect(updateSet).toHaveBeenCalledTimes(1);
    expect(updateSet).toHaveBeenCalledWith({ updatedAt: new Date(nowMs) });
  });

  it('degrades gracefully when periodic updated_at touch fails and retries on next unchanged write', async () => {
    let nowMs = Date.UTC(2026, 11, 1, 12, 0, 0);
    const adapter = new PostgresSessionAdapter<{ step: string }>({
      ttlMs: 24 * 60 * 60 * 1000,
      now: () => nowMs,
    });

    selectRows = [
      {
        value: JSON.stringify({ step: 'readonly' }),
        updatedAt: new Date(nowMs - DEFAULT_SESSION_TOUCH_INTERVAL_MS - 60_000),
      },
    ];
    updateWhere.mockRejectedValueOnce(new Error('transient lock timeout'));

    await runWithSessionContext(async () => {
      await adapter.read('tg:retry');
      await expect(adapter.write('tg:retry', { step: 'readonly' })).resolves.toBeUndefined();
    });
    expect(updateSet).toHaveBeenCalledTimes(1);

    // Next unchanged write retries touch because lastDbTouchAt was NOT advanced on failure
    nowMs += 10_000;
    await runWithSessionContext(async () => {
      await adapter.read('tg:retry');
      await adapter.write('tg:retry', { step: 'readonly' });
    });
    expect(updateSet).toHaveBeenCalledTimes(2);
    expect(updateSet).toHaveBeenLastCalledWith({ updatedAt: new Date(nowMs) });
  });

  it('breaks AsyncLocalStorage inheritance via runOutsideSessionContext', async () => {
    const adapter = new PostgresSessionAdapter<{ n: number }>({ ttlMs: 60_000 });
    selectRows = [{ value: JSON.stringify({ n: 1 }), updatedAt: new Date() }];

    await runWithSessionContext(async () => {
      await adapter.read('tg:parent');

      // Inside detached context, writing same value must NOT see parent's read snapshot
      await runOutsideSessionContext(async () => {
        await adapter.write('tg:parent', { n: 1 });
      });
      expect(insertExecute).toHaveBeenCalledTimes(1);

      // Parent's own snapshot was untouched by the detached context
      await adapter.write('tg:parent', { n: 1 });
      expect(insertExecute).toHaveBeenCalledTimes(1);
    });
  });
});
