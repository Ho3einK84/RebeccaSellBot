/**
 * LuckyWheelService — manages the gamified Lucky Wheel subsystem with
 * diminishing returns luck curves, cooldown timers, lifetime spin limits,
 * transactional wallet crediting, and fraud-resistant auditing.
 */

import { desc, eq, sql } from 'drizzle-orm';
import crypto from 'crypto';
import { getDb } from '../../infra/db.js';
import { luckyWheelSpins, users, walletTransactions } from '../../infra/schema.js';
import type { TranslationService } from './TranslationService.js';
import type { UserGroupService } from './UserGroupService.js';
import { logger } from '../../infra/logger.js';
import { trackFunnelEvent } from './FunnelTelemetry.js';

export interface LuckyWheelStatus {
  enabled: boolean;
  canSpin: boolean;
  reason?: 'disabled' | 'max_spins_reached' | 'cooldown_active' | 'user_not_found' | 'user_banned';
  nextSpinAt?: Date;
  secondsRemaining?: number;
  totalSpins: number;
  maxSpins: number;
  minPrize: number;
  maxPrize: number;
  currentEffectiveLuck: number;
}

export interface LuckyWheelSpinResult {
  success: boolean;
  amount: number;
  balanceAfter: number;
  spinNumber: number;
  spinsRemaining: number;
  nextSpinAt?: Date;
  effectiveLuckPercent: number;
}

/** Cryptographically uniform float in [0, 1) with 53 bits of entropy. */
function cryptoRandomUnit(): number {
  const hi = crypto.randomInt(0, 1 << 26);
  const lo = crypto.randomInt(0, 1 << 27);
  return (hi * 2 ** 27 + lo) / 2 ** 53;
}

/**
 * Calculates effective luck percentage after applying spin decay.
 * Clamped between 5% and 100% and truncated to an integer.
 */
export function calculateEffectiveLuck(
  baseLuck: number,
  decayPercent: number,
  spinCount: number
): number {
  const safeBase = Number.isFinite(baseLuck) ? Math.max(1, Math.min(100, baseLuck)) : 50;
  const safeDecay = Number.isFinite(decayPercent) ? Math.max(0, Math.min(100, decayPercent)) : 10;
  const safeCount = Number.isFinite(spinCount) ? Math.max(0, Math.trunc(spinCount)) : 0;
  const decayed = safeBase - safeCount * safeDecay;
  return Math.trunc(Math.max(5, Math.min(100, decayed)));
}

/**
 * Calculates prize within [minAmount, maxAmount] using an inverse power distribution
 * backed by Node's cryptographic RNG. Returns a safe non-negative integer.
 */
export function calculateLuckyWheelPrize(
  minAmount: number,
  maxAmount: number,
  effectiveLuckPercent: number,
  randomValue = cryptoRandomUnit()
): number {
  const rawMin = Number.isFinite(minAmount) ? Math.max(0, minAmount) : 0;
  const rawMax = Number.isFinite(maxAmount) ? Math.max(0, maxAmount) : rawMin;
  const safeMin = Math.trunc(Math.min(rawMin, rawMax));
  const safeMax = Math.trunc(Math.max(rawMin, rawMax));
  if (safeMin === safeMax) return safeMin;

  const luck = Number.isFinite(effectiveLuckPercent)
    ? Math.max(1, Math.min(100, effectiveLuckPercent))
    : 50;
  const exponent = 100 / luck;
  const clampedRandom = Number.isFinite(randomValue)
    ? Math.max(0, Math.min(1, randomValue))
    : cryptoRandomUnit();
  const factor = Math.pow(clampedRandom, exponent);
  const rawPrize = safeMin + (safeMax - safeMin) * factor;
  const roundedPrize = Math.round(rawPrize / 1000) * 1000;
  return Math.trunc(Math.max(safeMin, Math.min(safeMax, roundedPrize)));
}

export class LuckyWheelService {
  private invalidationHook?: (telegramId: number) => void;

  constructor(
    private readonly translationService: TranslationService,
    private readonly userGroupService?: Pick<
      UserGroupService,
      'getEffectiveUserPolicy' | 'getEffectiveUserPolicyInTx'
    >
  ) {}

  registerInvalidationHook(hook: (telegramId: number) => void): void {
    this.invalidationHook = hook;
  }

  private isEnabled(): boolean {
    const reader = this.translationService as unknown as {
      getSettingBool?: (key: string, defaultValue?: boolean) => boolean;
      getSetting: (key: string, fallback?: string) => string;
    };
    if (typeof reader.getSettingBool === 'function') {
      return reader.getSettingBool('lucky_wheel_enabled', true);
    }
    const raw = reader.getSetting('lucky_wheel_enabled', 'true').trim().toLowerCase();
    return raw !== 'false' && raw !== '0';
  }

  /**
   * Retrieves the current user's lucky wheel eligibility, timers, and luck state.
   */
  async getStatus(telegramId: number): Promise<LuckyWheelStatus> {
    const enabled = this.isEnabled();
    const minPrize = Math.trunc(
      clampLuckySetting(
        this.translationService.getSettingNum('lucky_wheel_min_amount', 1_000),
        0,
        MAX_LUCKY_AMOUNT,
        1_000
      )
    );
    const maxPrize = Math.trunc(
      clampLuckySetting(
        this.translationService.getSettingNum('lucky_wheel_max_amount', 50_000),
        0,
        MAX_LUCKY_AMOUNT,
        50_000
      )
    );
    const baseLuck = Math.trunc(
      clampLuckySetting(
        this.translationService.getSettingNum('lucky_wheel_base_luck_percent', 50),
        1,
        100,
        50
      )
    );
    const decayPercent = Math.trunc(
      clampLuckySetting(
        this.translationService.getSettingNum('lucky_wheel_decay_percent', 10),
        0,
        100,
        10
      )
    );
    const cooldownHours = clampLuckySetting(
      this.translationService.getSettingNum('lucky_wheel_cooldown_hours', 24),
      0,
      24 * 30,
      24
    );
    const maxSpins = Math.trunc(
      clampLuckySetting(
        this.translationService.getSettingNum('lucky_wheel_max_spins', 5),
        1,
        10_000,
        5
      )
    );

    if (!enabled) {
      return {
        enabled: false,
        canSpin: false,
        reason: 'disabled',
        totalSpins: 0,
        maxSpins,
        minPrize,
        maxPrize,
        currentEffectiveLuck: baseLuck,
      };
    }

    if (this.userGroupService) {
      const policy = await this.userGroupService.getEffectiveUserPolicy(telegramId);
      if (!policy.allowLuckyWheel) {
        return {
          enabled: false,
          canSpin: false,
          reason: 'disabled',
          totalSpins: 0,
          maxSpins,
          minPrize,
          maxPrize,
          currentEffectiveLuck: baseLuck,
        };
      }
    }

    const db = getDb();
    const [user] = await db
      .select({ isBanned: users.isBanned })
      .from(users)
      .where(eq(users.telegramId, telegramId))
      .limit(1);

    if (!user) {
      return {
        enabled: true,
        canSpin: false,
        reason: 'user_not_found',
        totalSpins: 0,
        maxSpins,
        minPrize,
        maxPrize,
        currentEffectiveLuck: baseLuck,
      };
    }

    if (user.isBanned) {
      return {
        enabled: true,
        canSpin: false,
        reason: 'user_banned',
        totalSpins: 0,
        maxSpins,
        minPrize,
        maxPrize,
        currentEffectiveLuck: baseLuck,
      };
    }

    const [countRes] = await db
      .select({ count: sql<number>`count(*)` })
      .from(luckyWheelSpins)
      .where(eq(luckyWheelSpins.telegramId, telegramId));
    const totalSpins = Number(countRes?.count ?? 0);

    const [lastSpin] = await db
      .select({ createdAt: luckyWheelSpins.createdAt })
      .from(luckyWheelSpins)
      .where(eq(luckyWheelSpins.telegramId, telegramId))
      .orderBy(desc(luckyWheelSpins.createdAt))
      .limit(1);

    const currentEffectiveLuck = calculateEffectiveLuck(baseLuck, decayPercent, totalSpins);

    if (totalSpins >= maxSpins) {
      return {
        enabled: true,
        canSpin: false,
        reason: 'max_spins_reached',
        totalSpins,
        maxSpins,
        minPrize,
        maxPrize,
        currentEffectiveLuck,
      };
    }

    if (lastSpin) {
      const cooldownMs = cooldownHours * 3600 * 1000;
      const nextSpinAt = new Date(lastSpin.createdAt.getTime() + cooldownMs);
      const diffMs = nextSpinAt.getTime() - Date.now();
      if (diffMs > 0) {
        return {
          enabled: true,
          canSpin: false,
          reason: 'cooldown_active',
          nextSpinAt,
          secondsRemaining: Math.ceil(diffMs / 1000),
          totalSpins,
          maxSpins,
          minPrize,
          maxPrize,
          currentEffectiveLuck,
        };
      }
    }

    return {
      enabled: true,
      canSpin: true,
      totalSpins,
      maxSpins,
      minPrize,
      maxPrize,
      currentEffectiveLuck,
    };
  }

  /**
   * Executes a spin transactionally for the specified user.
   */
  async spin(telegramId: number): Promise<LuckyWheelSpinResult> {
    const db = getDb();
    const result = await db.transaction(async (tx) => {
      const enabled = this.isEnabled();
      if (!enabled) {
        throw new Error('LUCKY_WHEEL_DISABLED');
      }

      const [user] = await tx
        .select()
        .from(users)
        .where(eq(users.telegramId, telegramId))
        .for('update')
        .limit(1);

      if (!user) {
        throw new Error('USER_NOT_FOUND');
      }
      if (user.isBanned) {
        throw new Error('USER_BANNED');
      }
      if (this.userGroupService) {
        const policy = await this.userGroupService.getEffectiveUserPolicyInTx(tx, telegramId, user);
        if (!policy.allowLuckyWheel) {
          throw new Error('LUCKY_WHEEL_DISABLED');
        }
      }

      const minPrize = Math.trunc(
        clampLuckySetting(
          this.translationService.getSettingNum('lucky_wheel_min_amount', 1_000),
          0,
          MAX_LUCKY_AMOUNT,
          1_000
        )
      );
      const maxPrize = Math.trunc(
        clampLuckySetting(
          this.translationService.getSettingNum('lucky_wheel_max_amount', 50_000),
          0,
          MAX_LUCKY_AMOUNT,
          50_000
        )
      );
      const baseLuck = Math.trunc(
        clampLuckySetting(
          this.translationService.getSettingNum('lucky_wheel_base_luck_percent', 50),
          1,
          100,
          50
        )
      );
      const decayPercent = Math.trunc(
        clampLuckySetting(
          this.translationService.getSettingNum('lucky_wheel_decay_percent', 10),
          0,
          100,
          10
        )
      );
      const cooldownHours = clampLuckySetting(
        this.translationService.getSettingNum('lucky_wheel_cooldown_hours', 24),
        0,
        24 * 30,
        24
      );
      const maxSpins = Math.trunc(
        clampLuckySetting(
          this.translationService.getSettingNum('lucky_wheel_max_spins', 5),
          1,
          10_000,
          5
        )
      );

      const [countRes] = await tx
        .select({ count: sql<number>`count(*)` })
        .from(luckyWheelSpins)
        .where(eq(luckyWheelSpins.telegramId, telegramId));
      const totalSpins = Number(countRes?.count ?? 0);

      if (totalSpins >= maxSpins) {
        throw new Error('MAX_SPINS_REACHED');
      }

      const [lastSpin] = await tx
        .select({ createdAt: luckyWheelSpins.createdAt })
        .from(luckyWheelSpins)
        .where(eq(luckyWheelSpins.telegramId, telegramId))
        .orderBy(desc(luckyWheelSpins.createdAt))
        .limit(1);

      if (lastSpin) {
        const cooldownMs = cooldownHours * 3600 * 1000;
        const nextSpinAt = new Date(lastSpin.createdAt.getTime() + cooldownMs);
        if (Date.now() < nextSpinAt.getTime()) {
          throw new Error('COOLDOWN_ACTIVE');
        }
      }

      const effectiveLuckPercent = calculateEffectiveLuck(baseLuck, decayPercent, totalSpins);
      const amount = calculateLuckyWheelPrize(minPrize, maxPrize, effectiveLuckPercent);

      const spinId = `spin_${Date.now()}_${crypto.randomBytes(4).toString('hex')}`;
      const now = new Date();
      const spinNumber = totalSpins + 1;

      // 1. Insert spin audit record
      await tx.insert(luckyWheelSpins).values({
        id: spinId,
        telegramId,
        amount,
        effectiveLuckPercent,
        spinNumber,
        createdAt: now,
      });

      // 2. Credit wallet safely in SQL
      const nextBalance = user.balance + amount;
      if (!Number.isSafeInteger(nextBalance)) {
        throw new Error('BALANCE_OVERFLOW');
      }
      const [updatedUser] = await tx
        .update(users)
        .set({
          balance: sql`${users.balance} + ${amount}`,
          updatedAt: now,
        })
        .where(eq(users.telegramId, telegramId))
        .returning({ balance: users.balance });
      const balanceAfter = updatedUser?.balance ?? nextBalance;

      // 3. Write wallet transaction ledger
      await tx.insert(walletTransactions).values({
        id: `tx_${Date.now()}_${crypto.randomBytes(3).toString('hex')}`,
        telegramId,
        amount,
        balanceAfter,
        type: 'lucky_wheel',
        referenceId: `spin_${spinId}`,
        description: `Lucky wheel spin #${spinNumber} prize (+${amount} Toman, Luck: ${effectiveLuckPercent}%)`,
        createdAt: now,
      });

      const nextCooldownMs = cooldownHours * 3600 * 1000;
      const nextSpinAt = new Date(now.getTime() + nextCooldownMs);
      logger.info(
        { telegramId, spinId, amount, effectiveLuckPercent, spinNumber },
        'Lucky wheel spin completed'
      );

      return {
        success: true,
        amount,
        balanceAfter,
        spinNumber,
        spinsRemaining: maxSpins - spinNumber,
        nextSpinAt,
        effectiveLuckPercent,
      };
    });

    this.invalidationHook?.(telegramId);
    trackFunnelEvent('wheel_spin');
    return result;
  }

  /**
   * Lists the user's most recent lucky wheel spins for history display.
   */
  async listSpinsForUser(
    telegramId: number,
    limit = 10
  ): Promise<
    Array<{
      id: string;
      amount: number;
      spinNumber: number;
      effectiveLuckPercent: number;
      createdAt: Date;
    }>
  > {
    const safeLimit = Number.isFinite(limit) ? Math.max(1, Math.min(Math.trunc(limit), 50)) : 10;
    const db = getDb();
    return db
      .select({
        id: luckyWheelSpins.id,
        amount: luckyWheelSpins.amount,
        spinNumber: luckyWheelSpins.spinNumber,
        effectiveLuckPercent: luckyWheelSpins.effectiveLuckPercent,
        createdAt: luckyWheelSpins.createdAt,
      })
      .from(luckyWheelSpins)
      .where(eq(luckyWheelSpins.telegramId, telegramId))
      .orderBy(desc(luckyWheelSpins.createdAt))
      .limit(safeLimit);
  }
}

const MAX_LUCKY_AMOUNT = 9007199254740991;

/**
 * Clamp an admin-configured numeric setting into a safe range.
 * Falls back to `fallback` when the stored value is NaN/non-finite so a
 * misconfigured (negative/NaN/fractional) setting cannot produce negative
 * prizes, fractional spin caps, or DB constraint violations mid-spin.
 */
function clampLuckySetting(value: number, min: number, max: number, fallback: number): number {
  if (!Number.isFinite(value)) return fallback;
  return Math.max(min, Math.min(max, value));
}
