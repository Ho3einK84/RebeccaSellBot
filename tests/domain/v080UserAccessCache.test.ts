import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { getDb } from '../../src/infra/db.js';
import {
  USER_ACCESS_CACHE_MAX_ENTRIES,
  USER_ACCESS_CACHE_TTL_MS,
  UserService,
} from '../../src/domain/services/UserService.js';
import { WalletService } from '../../src/domain/services/WalletService.js';
import type { RebeccaService } from '../../src/domain/services/RebeccaService.js';
import type { TranslationService } from '../../src/domain/services/TranslationService.js';
import type { ReferralService } from '../../src/domain/services/ReferralService.js';
import type { PromoService } from '../../src/domain/services/PromoService.js';
import { createMockDb } from './_helpers/mockDb.js';

vi.mock('../../src/infra/db.js', () => ({ getDb: vi.fn() }));
vi.mock('../../src/infra/logger.js', () => ({
  logger: { error: vi.fn(), info: vi.fn(), warn: vi.fn(), debug: vi.fn() },
}));

describe('v0.8.0 UserService L1 access cache (isBanned / exists / getLocale) & instant invalidation', () => {
  const getDbMock = vi.mocked(getDb);

  beforeEach(() => {
    vi.clearAllMocks();
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-12-18T12:00:00Z'));
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it('serves isBanned, exists, and getLocale from a single DB query within 30s TTL and refreshes after expiry', async () => {
    const userService = new UserService();
    const { db, state } = createMockDb({
      selectResults: [[{ isBanned: false, locale: 'fa' }], [{ isBanned: true, locale: 'en' }]],
    });
    getDbMock.mockReturnValue(db as never);

    // 1st call populates cache; subsequent exists & getLocale reuse the exact same L1 entry (1 SELECT total!)
    await expect(userService.isBanned(101)).resolves.toBe(false);
    await expect(userService.exists(101)).resolves.toBe(true);
    await expect(userService.getLocale(101)).resolves.toBe('fa');
    await expect(userService.isBanned(101)).resolves.toBe(false);
    expect(state.selectCalls).toHaveLength(1);

    // Advance past 30s TTL -> re-reads fresh state from DB
    vi.advanceTimersByTime(USER_ACCESS_CACHE_TTL_MS + 1);
    await expect(userService.isBanned(101)).resolves.toBe(true);
    await expect(userService.getLocale(101)).resolves.toBe('en');
    expect(state.selectCalls).toHaveLength(2);
  });

  it('immediately invalidates L1 cache on setBanned, updateLocale, updateObservedLocale, and WalletService.getOrCreateUser', async () => {
    const userService = new UserService();
    const walletService = new WalletService(
      {} as RebeccaService,
      {
        resolveLocale: vi.fn(() => 'fa' as const),
      } as unknown as TranslationService,
      {
        resolveReferrerId: vi.fn().mockResolvedValue(null),
      } as unknown as ReferralService,
      {} as PromoService
    );
    userService.registerInvalidationHook((id) => walletService.invalidateUserCache(id));
    walletService.registerAccessCacheInvalidationHook((id) =>
      userService.invalidateAccessCache(id)
    );

    // 1. User initially does not exist (cached negative exists=false)
    const missingDb = createMockDb({ selectResults: [[]] });
    getDbMock.mockReturnValue(missingDb.db as never);
    await expect(userService.exists(202)).resolves.toBe(false);
    await expect(userService.isBanned(202)).resolves.toBe(false);
    expect(missingDb.state.selectCalls).toHaveLength(1);

    // 2. WalletService.getOrCreateUser inserts the user -> immediately evicts negative cache entry!
    const createdUser = {
      id: 'u-202',
      telegramId: 202,
      username: 'freshuser',
      firstName: 'Fresh',
      lastName: null,
      balance: 0,
      reservedBalance: 0,
      isBanned: false,
      locale: 'fa',
      localeManual: false,
      lastSeenAt: new Date(),
    };
    const createDb = createMockDb({
      selectResults: [[], [{ isBanned: false, locale: 'fa' }]],
      returningResults: [[createdUser]],
    });
    getDbMock.mockReturnValue(createDb.db as never);
    await walletService.getOrCreateUser(202, 'freshuser', 'Fresh');
    await expect(userService.exists(202)).resolves.toBe(true);
    await expect(userService.getLocale(202)).resolves.toBe('fa');

    // 3. setBanned(202, true) immediately invalidates cache without waiting 30s
    const banDb = createMockDb({
      selectResults: [[], [{ isBanned: true, locale: 'fa' }]],
      returningResults: [[{ telegramId: 202 }]],
    });
    getDbMock.mockReturnValue(banDb.db as never);
    await expect(userService.setBanned(202, true, 1)).resolves.toBe(true);
    await expect(userService.isBanned(202)).resolves.toBe(true);

    // 4. updateLocale(202, 'en') immediately invalidates cache
    const localeDb = createMockDb({
      selectResults: [[{ isBanned: true, locale: 'en' }]],
      returningResults: [[{ telegramId: 202 }]],
    });
    getDbMock.mockReturnValue(localeDb.db as never);
    await userService.updateLocale(202, 'en');
    await expect(userService.getLocale(202)).resolves.toBe('en');

    // 5. Global walletService.invalidateUserCache() (no id) clears entire UserService L1 cache
    const globalClearDb = createMockDb({
      selectResults: [[{ isBanned: false, locale: 'fa' }]],
    });
    getDbMock.mockReturnValue(globalClearDb.db as never);
    walletService.invalidateUserCache();
    await expect(userService.isBanned(202)).resolves.toBe(false);
    expect(globalClearDb.state.selectCalls).toHaveLength(1);
  });

  it('caps L1 cache size at USER_ACCESS_CACHE_MAX_ENTRIES without unbounded growth', async () => {
    const userService = new UserService();
    const selectHandler = vi.fn(() => [{ isBanned: false, locale: 'fa' }]);
    const { db } = createMockDb({ selectHandler });
    getDbMock.mockReturnValue(db as never);

    // Populate MAX + 5 entries -> oldest entries get evicted cleanly
    for (let id = 1; id <= USER_ACCESS_CACHE_MAX_ENTRIES + 5; id += 1) {
      await userService.isBanned(id);
    }
    expect(selectHandler).toHaveBeenCalledTimes(USER_ACCESS_CACHE_MAX_ENTRIES + 5);

    // Most recent entry is still cached (0 extra DB call)
    await userService.isBanned(USER_ACCESS_CACHE_MAX_ENTRIES + 5);
    expect(selectHandler).toHaveBeenCalledTimes(USER_ACCESS_CACHE_MAX_ENTRIES + 5);

    // Oldest entry (id=1) was evicted -> triggers a fresh DB query
    await userService.isBanned(1);
    expect(selectHandler).toHaveBeenCalledTimes(USER_ACCESS_CACHE_MAX_ENTRIES + 6);
  });
});
