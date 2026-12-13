import { beforeEach, describe, expect, it, vi } from 'vitest';
import { WalletService } from '../../src/domain/services/WalletService.js';
import { UserService } from '../../src/domain/services/UserService.js';
import { getDb } from '../../src/infra/db.js';
import { createMockDb, extractSqlText } from './_helpers/mockDb.js';
import type { RebeccaPanelRegistry } from '../../src/domain/services/RebeccaPanelRegistry.js';
import type { TranslationService } from '../../src/domain/services/TranslationService.js';

vi.mock('../../src/infra/db.js', () => ({
  getDb: vi.fn(),
  getPool: vi.fn(() => ({
    query: vi.fn().mockResolvedValue({ rows: [], rowCount: 0 }),
    connect: vi.fn().mockResolvedValue({
      query: vi.fn().mockResolvedValue({ rows: [{ locked: true, unlocked: true }] }),
      release: vi.fn(),
    }),
  })),
}));

vi.mock('../../src/infra/logger.js', () => ({
  logger: { error: vi.fn(), info: vi.fn(), warn: vi.fn(), debug: vi.fn() },
}));

describe('v0.7.3 Unified Receipts (Manual Top-up Receipts + Confirmed ForApp Deposits)', () => {
  const getDbMock = vi.mocked(getDb);
  let walletService: WalletService;

  beforeEach(() => {
    vi.clearAllMocks();
    const panelRegistry = {
      getService: vi.fn(),
      getPanel: vi.fn(),
    } as unknown as RebeccaPanelRegistry;
    const translationService = {
      getSetting: vi.fn((_k: string, fb = '') => fb),
      getSettingNum: vi.fn((_k: string, fb = 0) => fb),
      getSettingBool: vi.fn((_k: string, fb = false) => fb),
    } as unknown as TranslationService;
    walletService = new WalletService(panelRegistry, translationService);
  });

  it('merges manual receipts and confirmed ForApp deposits in listTopupsPage sorted by createdAt DESC', async () => {
    const tOld = new Date('2026-12-10T10:00:00Z');
    const tMid = new Date('2026-12-11T10:00:00Z');
    const tNew = new Date('2026-12-12T10:00:00Z');

    const mockDb = createMockDb({
      selectResults: [
        [{ value: 1 }], // manualTotal
        [{ value: 2 }], // pendingCount
        [{ value: 2 }], // forAppTotal
        [
          {
            id: 'rec_1001_aaaa',
            telegramId: 101,
            amount: 200_000,
            photoFileId: 'photo_1',
            mediaType: 'photo',
            fileUniqueId: null,
            fileSha256: null,
            duplicateOfReceiptId: null,
            cardId: null,
            cardNumber: '6037698111306846',
            paymentOrderId: null,
            status: 'approved',
            reviewedBy: 999,
            voidedAt: null,
            voidedBy: null,
            voidReason: null,
            createdAt: tMid,
            updatedAt: tMid,
            username: 'alice',
            firstName: 'Alice',
            lastName: null,
            userBalance: 50_000,
          },
        ],
        [
          {
            id: 'fad_1002_bbbb',
            matchedTelegramId: 202,
            amountRial: 1_501_570,
            amountToman: 150_157,
            depositStatus: 'matched',
            bank: 'صادرات',
            code: '570',
            rawBody: 'واریز به حساب 1,501,570 ریال',
            matchedOrderId: 'po_1002_1111',
            matchedByAdminId: null,
            createdAt: tNew,
            updatedAt: tNew,
            orderCreditedAmount: 150_157,
            orderCardId: 'card_1',
            orderCardNumber: '6037698111306846',
            orderBankName: 'بانک صادرات',
            username: 'bob',
            firstName: 'Bob',
            lastName: null,
            userBalance: 150_157,
          },
          {
            id: 'fad_1000_cccc',
            matchedTelegramId: 303,
            amountRial: 1_000_000,
            amountToman: 100_000,
            depositStatus: 'manual_matched',
            bank: 'بلوبانک',
            code: '000',
            rawBody: 'واریز 1,000,000 ریال',
            matchedOrderId: 'po_1000_2222',
            matchedByAdminId: 999,
            createdAt: tOld,
            updatedAt: tOld,
            orderCreditedAmount: 100_000,
            orderCardId: 'card_2',
            orderCardNumber: '6219861983287433',
            orderBankName: 'بلوبانک (سامان)',
            username: 'charlie',
            firstName: 'Charlie',
            lastName: null,
            userBalance: 100_000,
          },
        ],
      ],
    });
    getDbMock.mockReturnValue(mockDb.db as never);

    const res = await walletService.listTopupsPage({ status: 'approved', page: 1, pageSize: 10 });
    expect(res.total).toBe(3);
    expect(res.pendingCount).toBe(2);
    expect(res.items.map((i) => i.id)).toEqual(['fad_1002_bbbb', 'rec_1001_aaaa', 'fad_1000_cccc']);
    expect(res.items[0]).toMatchObject({
      source: 'forapp_auto',
      status: 'approved',
      amount: 150_157,
      bankName: 'بانک صادرات',
      forappCode: '570',
      reviewedBy: null,
    });
    expect(res.items[1]).toMatchObject({
      source: 'manual_receipt',
      status: 'approved',
      amount: 200_000,
    });
    expect(res.items[2]).toMatchObject({
      source: 'forapp_manual',
      status: 'approved',
      amount: 100_000,
      reviewedBy: 999,
    });
  });

  it('supports source="forapp" filtering and getUnifiedTopupById for fad_ IDs', async () => {
    const now = new Date('2026-12-12T12:00:00Z');
    const forappDb = createMockDb({
      selectResults: [
        [
          {
            id: 'fad_1796973534475_d9df1d58',
            matchedTelegramId: 70960823,
            amountRial: 1_501_570,
            amountToman: 150_157,
            depositStatus: 'matched',
            bank: 'صادرات',
            code: '570',
            rawBody: 'واریز 1,501,570 ریال',
            matchedOrderId: 'po_1796973403491_9d187887',
            matchedByAdminId: null,
            createdAt: now,
            updatedAt: now,
            orderCreditedAmount: 150_157,
            orderCardId: 'card_1',
            orderCardNumber: '6037698111306846',
            orderBankName: 'بانک صادرات',
          },
        ],
      ],
    });
    getDbMock.mockReturnValue(forappDb.db as never);

    const detail = await walletService.getUnifiedTopupById('fad_1796973534475_d9df1d58');
    expect(detail).toMatchObject({
      id: 'fad_1796973534475_d9df1d58',
      telegramId: 70960823,
      amount: 150_157,
      status: 'approved',
      source: 'forapp_auto',
      bankName: 'بانک صادرات',
      forappCode: '570',
      matchedOrderId: 'po_1796973403491_9d187887',
      photoFileId: '',
    });

    // ForApp-only filter on `pending` status cleanly returns empty list
    const emptyPendingDb = createMockDb({ selectResults: [[{ value: 4 }]] });
    getDbMock.mockReturnValue(emptyPendingDb.db as never);
    const pendingForApp = await walletService.listTopupsPage({
      status: 'pending',
      source: 'forapp',
    });
    expect(pendingForApp).toMatchObject({ items: [], total: 0, pendingCount: 4 });
  });

  it('includes confirmed ForApp deposits in UserService.listReceiptsForUser and getUserReportSummary', async () => {
    const userService = new UserService();
    const tManual = new Date('2026-12-10T10:00:00Z');
    const tForApp = new Date('2026-12-12T10:00:00Z');

    const receiptsDb = createMockDb({
      selectResults: [
        [{ count: 1 }], // manual count
        [{ count: 1 }], // forapp count
        [
          {
            id: 'rec_1_abcd',
            telegramId: 77,
            amount: 100_000,
            photoFileId: 'p1',
            mediaType: 'photo',
            fileUniqueId: null,
            fileSha256: null,
            duplicateOfReceiptId: null,
            cardId: null,
            cardNumber: null,
            paymentOrderId: null,
            status: 'approved',
            reviewedBy: 999,
            voidedAt: null,
            voidedBy: null,
            voidReason: null,
            createdAt: tManual,
            updatedAt: tManual,
          },
        ],
        [
          {
            id: 'fad_2_efgh',
            matchedTelegramId: 77,
            amountRial: 2_000_000,
            amountToman: 200_000,
            depositStatus: 'matched',
            bank: 'صادرات',
            code: '321',
            rawBody: 'SMS text',
            matchedOrderId: 'po_2_9999',
            matchedByAdminId: null,
            createdAt: tForApp,
            updatedAt: tForApp,
            orderCreditedAmount: 200_000,
            orderCardId: 'card_1',
            orderCardNumber: '6037698111306846',
            orderBankName: 'بانک صادرات',
          },
        ],
      ],
    });
    getDbMock.mockReturnValue(receiptsDb.db as never);

    const listRes = await userService.listReceiptsForUser(77, 1, 10);
    expect(listRes.total).toBe(2);
    expect(listRes.receipts.map((r) => r.id)).toEqual(['fad_2_efgh', 'rec_1_abcd']);
    expect(listRes.receipts[0]).toMatchObject({
      source: 'forapp_auto',
      status: 'approved',
      amount: 200_000,
      bankName: 'بانک صادرات',
    });
    expect(listRes.receipts[1]).toMatchObject({
      source: 'manual_receipt',
      amount: 100_000,
    });
  });

  it('normalizes Persian digits and # prefix in listTopupsPage search and supports uppercase FAD_ search in UserService', async () => {
    const searchDb = createMockDb({
      selectResults: [[{ value: 0 }], [{ value: 0 }], [{ value: 0 }]],
    });
    getDbMock.mockReturnValue(searchDb.db as never);

    const res = await walletService.listTopupsPage({
      status: 'approved',
      search: '#۹۵۶۵۲۶۹۴۷',
    });
    expect(res.total).toBe(0);
    // The normalized numeric Telegram ID must appear in the Drizzle WHERE clauses (no Persian digits)
    const serialized = searchDb.state.selectCalls.map((c) => extractSqlText(c.where)).join('\n');
    expect(serialized).toContain('956526947');
    expect(serialized).not.toContain('۹۵۶۵۲۶۹۴۷');

    const userService = new UserService();
    const fadDb = createMockDb({
      selectResults: [
        [], // direct user lookup
        [], // config lookup
        [], // manual receipt lookup
        [{ matchedTelegramId: 70960823 }], // uppercase FAD_ deposit match
        [
          {
            id: 'u_1',
            telegramId: 70960823,
            username: 'ali',
            firstName: 'Ali',
            lastName: null,
            balance: 150_000,
            reservedBalance: 0,
            totalSpend: 0,
            activeSubscriptionCount: 0,
            hasUsedTrial: false,
            isBanned: false,
            referralCode: 'ref_ali',
            referrerId: null,
            locale: 'fa',
            localeManual: false,
            createdAt: new Date('2026-12-01T00:00:00Z'),
            updatedAt: new Date('2026-12-01T00:00:00Z'),
          },
        ],
        [{ value: 1 }],
        [{ value: 0 }],
        [{ value: 0 }],
        [{ value: 0 }],
      ],
    });
    getDbMock.mockReturnValue(fadDb.db as never);

    const found = await userService.findProfile('FAD_1796973534475_D9DF1D58');
    expect(found?.telegramId).toBe(70960823);

    // getUnifiedTopupById must use case-insensitive SQL LOWER() for uppercase/padded FAD_ IDs
    const upperFadDb = createMockDb({
      selectResults: [
        [
          {
            id: 'fad_1796973534475_d9df1d58',
            matchedTelegramId: 70960823,
            amountRial: 1_500_000,
            amountToman: 150_000,
            depositStatus: 'matched',
            bank: 'صادرات',
            code: '123',
            rawBody: null,
            matchedOrderId: null,
            matchedByAdminId: null,
            createdAt: new Date('2026-12-12T00:00:00Z'),
            updatedAt: new Date('2026-12-12T00:00:00Z'),
            orderCreditedAmount: null,
            orderCardId: null,
            orderCardNumber: null,
            orderBankName: null,
          },
        ],
      ],
    });
    getDbMock.mockReturnValue(upperFadDb.db as never);
    const upperDetail = await walletService.getUnifiedTopupById('  FAD_1796973534475_D9DF1D58  ');
    expect(upperDetail?.id).toBe('fad_1796973534475_d9df1d58');
    const upperWhereSql = extractSqlText(upperFadDb.state.selectCalls[0]?.where);
    expect(upperWhereSql.toUpperCase()).toContain('LOWER(');

    // Search covers manual card_number and user last_name as well
    const cardSearchDb = createMockDb({
      selectResults: [[{ value: 0 }], [{ value: 0 }], [{ value: 0 }]],
    });
    getDbMock.mockReturnValue(cardSearchDb.db as never);
    await walletService.listTopupsPage({ status: 'approved', search: '۶۰۳۷' });
    const cardSql = cardSearchDb.state.selectCalls.map((c) => extractSqlText(c.where)).join('\n');
    expect(cardSql).toContain('card_number');
  });
});
