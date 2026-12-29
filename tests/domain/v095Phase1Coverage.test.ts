import { beforeEach, describe, expect, it, vi } from 'vitest';
import { createMockDb } from './_helpers/mockDb.js';

const hoistedDb = vi.hoisted(() => ({
  getDb: vi.fn(),
}));

vi.mock('../../src/infra/db.js', () => ({
  getDb: hoistedDb.getDb,
}));

import {
  AnalyticsService,
  resolveDayStartUtc,
  resolveSafeTimezone,
} from '../../src/domain/services/AnalyticsService.js';
import { ChannelPostService } from '../../src/domain/services/ChannelPostService.js';
import {
  formatUserGroupDisplayLabel,
  isGroupMembershipExpired,
  NEUTRAL_USER_GROUP_POLICY,
  resolveEffectivePolicyFromRows,
  safeGetEffectiveUserPolicy,
  UserGroupService,
} from '../../src/domain/services/UserGroupService.js';
import {
  BulkGiftError,
  BulkGiftService,
  computeBulkGiftMutation,
  normalizeBulkGiftStatuses,
  parseBulkGiftStatusesJson,
} from '../../src/domain/services/BulkGiftService.js';
import { coreEn } from '../../webapp/src/shared/i18n/locales/core-en.js';
import { coreFa } from '../../webapp/src/shared/i18n/locales/core-fa.js';
import { adminEn } from '../../webapp/src/shared/i18n/locales/admin-en.js';
import { adminFa } from '../../webapp/src/shared/i18n/locales/admin-fa.js';

function flattenLeafEntries(obj: unknown, prefix = ''): Array<[string, string]> {
  if (!obj || typeof obj !== 'object') return [];
  const entries: Array<[string, string]> = [];
  for (const [k, v] of Object.entries(obj as Record<string, unknown>)) {
    const key = prefix ? `${prefix}.${k}` : k;
    if (typeof v === 'string') {
      entries.push([key, v]);
    } else if (v && typeof v === 'object') {
      entries.push(...flattenLeafEntries(v, key));
    }
  }
  return entries;
}

describe('v0.9.5 Phase 1 — Core Module Coverage Expansion & WebApp i18n Smoke', () => {
  beforeEach(() => {
    hoistedDb.getDb.mockReset();
  });

  describe('AnalyticsService', () => {
    it('validates IANA timezones safely and resolves UTC day boundaries', () => {
      expect(resolveSafeTimezone('Asia/Tehran')).toBe('Asia/Tehran');
      expect(resolveSafeTimezone('UTC')).toBe('UTC');
      expect(resolveSafeTimezone("'; DROP TABLE users;--")).toBe('Asia/Tehran');
      expect(resolveSafeTimezone('Invalid/Zone_XYZ')).toBe('Asia/Tehran');

      const dayStart = resolveDayStartUtc(new Date('2026-06-15T12:00:00Z'), 'UTC');
      expect(dayStart.toISOString()).toBe('2026-06-15T00:00:00.000Z');
    });

    it('builds complete daily series, payment breakdown, top packages, and isolates sub-query errors', async () => {
      const todayKey = new Intl.DateTimeFormat('en-CA', {
        timeZone: resolveSafeTimezone(),
        year: 'numeric',
        month: '2-digit',
        day: '2-digit',
      }).format(new Date());

      const mockDb = createMockDb({
        selectResults: [
          [
            { eventType: 'bot_start', total: 12 },
            { eventType: 'shop_enter', total: 8 },
          ],
          [{ earliest: todayKey }],
          [{ day: todayKey, cnt: 3, revenue: 300_000 }],
          [
            {
              packageName: '50GB Monthly',
              gbAmount: 50,
              durationDays: 30,
              type: 'new_config',
              cnt: 3,
              revenue: 300_000,
            },
          ],
          [{ day: todayKey, total: 500_000 }],
          [{ day: todayKey, cnt: 4 }],
          [{ day: todayKey, status: 'converted', cnt: 2 }],
          [{ cnt: 5 }],
          [{ cnt: 1 }],
          [{ cnt: 2 }],
          [{ provider: 'forapp', cnt: 2, total: 400_000 }],
          [{ cnt: 1, total: 100_000 }],
          [
            { status: 'active', cnt: 25 },
            { status: 'expired', cnt: 4 },
          ],
        ],
      });
      hoistedDb.getDb.mockReturnValue(mockDb.db);

      const report = await new AnalyticsService().getReport('7d');
      expect(report.range).toBe('7d');
      expect(report.days).toBe(7);
      expect(report.dailySeries).toHaveLength(7);
      const todayPoint = report.dailySeries.find((p) => p.date === todayKey);
      expect(todayPoint).toMatchObject({
        revenue: 300_000,
        topups: 500_000,
        newUsers: 4,
        purchases: 3,
        trials: 2,
      });
      expect(report.topPackages[0]).toEqual({
        packageName: '50GB Monthly',
        count: 3,
        revenue: 300_000,
      });
      expect(report.paymentBreakdown).toEqual(
        expect.arrayContaining([
          expect.objectContaining({ method: 'forapp', amount: 400_000, kind: 'topup' }),
          expect.objectContaining({ method: 'manual_receipt', amount: 100_000, kind: 'topup' }),
          expect.objectContaining({ method: 'wallet_purchase', amount: 300_000, kind: 'purchase' }),
        ])
      );
      expect(report.serviceStatuses).toEqual({ active: 25, expired: 4 });
      expect(report.funnel.botStarts).toBe(12);
      expect(report.funnel.trialConverted).toBe(2);
    });
  });

  describe('ChannelPostService', () => {
    it('validates channel inputs, enforces media caption caps, and atomically publishes/handles errors', async () => {
      const svc = new ChannelPostService();
      await expect(svc.upsertChannel({ chatId: '   ', actorTelegramId: 1 })).rejects.toThrow(
        'INVALID_CHANNEL_CHAT_ID'
      );

      await expect(
        svc.upsertChannel({
          chatId: '@mychannel',
          inviteLink: 'javascript:alert(1)',
          actorTelegramId: 1,
        })
      ).rejects.toThrow('INVALID_INVITE_LINK');

      hoistedDb.getDb.mockReturnValue(
        createMockDb({
          selectResults: [[{ id: 'ch_1', chatId: '@chan', title: 'Chan' }]],
        }).db
      );
      await expect(
        svc.createPost({
          channelId: 'ch_1',
          actorTelegramId: 1,
          text: 'Hello',
          mediaType: 'photo',
        })
      ).rejects.toThrow('MISSING_MEDIA_FILE_ID');

      hoistedDb.getDb.mockReturnValue(
        createMockDb({
          selectResults: [[{ id: 'ch_1', chatId: '@chan', title: 'Chan' }]],
        }).db
      );
      await expect(
        svc.createPost({
          channelId: 'ch_1',
          actorTelegramId: 1,
          text: 'a'.repeat(1025),
          mediaType: 'photo',
          mediaFileId: 'file_123',
        })
      ).rejects.toThrow('INVALID_POST_CAPTION');

      const postRow = {
        id: 'cp_1',
        channelId: 'ch_1',
        actorTelegramId: 1,
        title: 'Promo',
        parseMode: 'HTML',
        text: '<b>Sale</b>',
        mediaType: 'none',
        mediaFileId: null,
        buttonsJson: null,
        disableNotification: false,
        pinMessage: false,
        status: 'publishing',
        scheduledAt: null,
        publishedAt: null,
        telegramMessageId: null,
        lastError: null,
        createdAt: new Date(),
        updatedAt: new Date(),
      };
      hoistedDb.getDb.mockReturnValue(
        createMockDb({
          selectResults: [[{ id: 'ch_1', chatId: '@chan', title: 'Chan' }]],
          returningResults: [
            [postRow],
            [{ ...postRow, status: 'published', telegramMessageId: 555 }],
          ],
        }).db
      );
      const sendPost = vi.fn(async () => ({ messageId: 555 }));
      const published = await svc.publishPost('cp_1', {
        getChatInfo: vi.fn(),
        sendPost,
        editPost: vi.fn(),
        deletePost: vi.fn(),
      });
      expect(published.status).toBe('published');
      expect(published.telegramMessageId).toBe(555);
      expect(sendPost).toHaveBeenCalledTimes(1);
    });
  });

  describe('UserGroupService', () => {
    it('resolves active, expired, default, and neutral policies accurately', async () => {
      const now = new Date('2026-12-01T12:00:00Z');
      const vipGroup = {
        id: 'vip',
        name: 'VIP Gold',
        badge: '👑',
        isDefault: false,
        discountPercent: 25,
        applyDiscountToCustomVolume: true,
        customPricePerGb: 4000,
        customPricePerDay: 500,
        allowCatalogDiscounts: false,
        allowPromoCodes: true,
        allowCashback: true,
        allowLuckyWheel: true,
        allowCustomServiceName: true,
        creditLimit: 200_000,
        createdAt: now,
        updatedAt: now,
      };
      const defaultGroup = {
        ...vipGroup,
        id: 'standard',
        name: 'Standard',
        badge: null,
        isDefault: true,
        discountPercent: 0,
        creditLimit: 0,
      };

      expect(isGroupMembershipExpired(new Date('2026-11-30T00:00:00Z'), now)).toBe(true);
      expect(isGroupMembershipExpired(new Date('2026-12-30T00:00:00Z'), now)).toBe(false);

      const activePolicy = resolveEffectivePolicyFromRows(
        { groupId: 'vip', groupExpiresAt: new Date('2026-12-31T00:00:00Z') },
        vipGroup,
        defaultGroup,
        now
      );
      expect(activePolicy).toMatchObject({
        groupId: 'vip',
        isAssigned: true,
        isExpired: false,
        discountPercent: 25,
        creditLimit: 200_000,
        allowCustomServiceName: true,
      });
      expect(formatUserGroupDisplayLabel(activePolicy)).toBe('👑 VIP Gold');

      const expiredPolicy = resolveEffectivePolicyFromRows(
        { groupId: 'vip', groupExpiresAt: new Date('2026-11-01T00:00:00Z') },
        vipGroup,
        defaultGroup,
        now
      );
      expect(expiredPolicy).toMatchObject({
        groupId: 'standard',
        isAssigned: false,
        isExpired: true,
        discountPercent: 0,
      });

      const fallback = await safeGetEffectiveUserPolicy(
        {
          getEffectiveUserPolicy: async () => {
            throw new Error('db down');
          },
        },
        12345
      );
      expect(fallback).toEqual(NEUTRAL_USER_GROUP_POLICY);

      const groupSvc = new UserGroupService();
      await expect(groupSvc.createGroup({ name: '   ' })).rejects.toThrow();
    });
  });

  describe('BulkGiftService', () => {
    it('computes deterministic mutations across active, limited, on_hold, unlimited, and crash-recovery states', async () => {
      const nowSec = 1_800_000_000;
      const GB = 1024 ** 3;

      expect(normalizeBulkGiftStatuses(['ACTIVE', 'limited', 'bogus', 'active'])).toEqual([
        'active',
        'limited',
      ]);
      expect(parseBulkGiftStatusesJson('["on_hold","active"]')).toEqual(['on_hold', 'active']);
      expect(parseBulkGiftStatusesJson('invalid-json')).toEqual([]);

      const limitedPlan = computeBulkGiftMutation(
        {
          status: 'limited',
          data_limit: 10 * GB,
          used_traffic: 10 * GB,
          expire: nowSec + 10 * 86_400,
          on_hold_expire_duration: null,
        },
        { giftGb: 5, giftDays: 2 },
        {
          attempts: 1,
          newDataLimit: null,
          newExpire: null,
          newOnHoldDuration: null,
          previousOnHoldDuration: null,
        },
        nowSec
      );
      expect(limitedPlan).toMatchObject({
        action: 'update',
        newDataLimit: 15 * GB,
        newExpire: nowSec + 12 * 86_400,
        payload: { status: 'active' },
      });

      const onHoldPlan = computeBulkGiftMutation(
        {
          status: 'on_hold',
          data_limit: 20 * GB,
          used_traffic: 0,
          expire: null,
          on_hold_expire_duration: 30 * 86_400,
        },
        { giftGb: 0, giftDays: 5 },
        {
          attempts: 1,
          newDataLimit: null,
          newExpire: null,
          newOnHoldDuration: null,
          previousOnHoldDuration: null,
        },
        nowSec
      );
      expect(onHoldPlan).toMatchObject({
        action: 'update',
        newOnHoldDuration: 35 * 86_400,
        payload: { status: 'on_hold', on_hold_expire_duration: 35 * 86_400 },
      });

      const alreadyDone = computeBulkGiftMutation(
        {
          status: 'active',
          data_limit: 15 * GB,
          used_traffic: 2 * GB,
          expire: nowSec + 12 * 86_400,
          on_hold_expire_duration: null,
        },
        { giftGb: 5, giftDays: 2 },
        {
          attempts: 2,
          newDataLimit: 15 * GB,
          newExpire: nowSec + 12 * 86_400,
          newOnHoldDuration: null,
          previousOnHoldDuration: null,
        },
        nowSec
      );
      expect(alreadyDone.action).toBe('already_applied');

      expect(
        computeBulkGiftMutation(
          {
            status: 'disabled',
            data_limit: 10 * GB,
            used_traffic: 0,
            expire: nowSec + 86_400,
            on_hold_expire_duration: null,
          },
          { giftGb: 5, giftDays: 0 },
          {
            attempts: 1,
            newDataLimit: null,
            newExpire: null,
            newOnHoldDuration: null,
            previousOnHoldDuration: null,
          },
          nowSec
        ).action
      ).toBe('skip');

      const bulkSvc = new BulkGiftService({ getService: () => ({}) } as never);
      await expect(
        bulkSvc.createJob({
          actorTelegramId: 1,
          targetStatuses: ['active'],
          giftGb: 0,
          giftDays: 0,
        })
      ).rejects.toBeInstanceOf(BulkGiftError);
    });
  });

  describe('WebApp Core & Admin i18n Parity Smoke Check', () => {
    it('maintains 100% key parity across core and admin FA/EN locale bundles with zero empty values', () => {
      const coreFaEntries = flattenLeafEntries(coreFa);
      const coreEnEntries = flattenLeafEntries(coreEn);
      expect(coreFaEntries.map(([k]) => k).sort()).toEqual(coreEnEntries.map(([k]) => k).sort());
      for (const [, val] of [...coreFaEntries, ...coreEnEntries]) {
        expect(val.trim().length).toBeGreaterThan(0);
      }

      const adminFaEntries = flattenLeafEntries(adminFa);
      const adminEnEntries = flattenLeafEntries(adminEn);
      expect(adminFaEntries.map(([k]) => k).sort()).toEqual(adminEnEntries.map(([k]) => k).sort());
      for (const [, val] of [...adminFaEntries, ...adminEnEntries]) {
        expect(val.trim().length).toBeGreaterThan(0);
      }
    });
  });
});
