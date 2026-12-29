import { afterEach, describe, expect, it, vi } from 'vitest';
import { TranslationService } from '../../src/domain/services/TranslationService.js';
import { createWebAppServer } from '../../src/webapp/server/server.js';
import {
  createMockBaseServices,
  createSignedInitData,
  createTestConfig,
  withWebAppClientHeaders,
} from './helpers/webappTestHarness.js';

async function authenticateAdmin(app: Awaited<ReturnType<typeof createWebAppServer>>) {
  const res = await app.inject({
    method: 'POST',
    url: '/api/auth/telegram-validate',
    payload: { initData: createSignedInitData({ userId: 12345 }) },
  });
  expect(res.statusCode).toBe(200);
  const cookie = res.cookies.find((c) => c.name === 'session');
  expect(cookie?.value).toBeTruthy();
  return cookie!.value;
}

describe('Admin Bot Texts & Buttons API (/api/admin/bot-texts)', () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('separates messages vs buttons and user vs admin, validates button/placeholder rules, saves & resets overrides, and reports live summary counts', async () => {
    const { mockServices } = createMockBaseServices();
    const realTs = new TranslationService({ defaultLocale: 'fa' });
    const overrides = new Map<string, string>();

    vi.spyOn(realTs, 'updateSetting').mockImplementation(async (key: string, value: string) => {
      overrides.set(key, value);
    });
    vi.spyOn(realTs, 'deleteSetting').mockImplementation(async (key: string) => {
      overrides.delete(key);
    });
    vi.spyOn(realTs, 'getCustomizedKeys').mockImplementation((locale?: 'fa' | 'en') => {
      const result: string[] = [];
      for (const k of overrides.keys()) {
        const match = k.match(/^(fa|en)\.(.+)$/u);
        if (match && (!locale || match[1] === locale)) {
          result.push(match[2]!);
        }
      }
      return result.sort();
    });
    const origGetRaw = realTs.getRawTemplate.bind(realTs);
    vi.spyOn(realTs, 'getRawTemplate').mockImplementation((key: string, locale?: string) => {
      const loc = locale === 'en' ? 'en' : 'fa';
      const qualified = key.startsWith('fa.') || key.startsWith('en.') ? key : `${loc}.${key}`;
      return overrides.get(qualified) ?? origGetRaw(key, loc);
    });

    const recordAdminAction = vi.fn().mockResolvedValue(undefined);
    mockServices.userService.recordAdminAction = recordAdminAction;
    mockServices.translationService = realTs;

    const app = withWebAppClientHeaders(await createWebAppServer(createTestConfig(), mockServices));
    const session = await authenticateAdmin(app);

    // 1. User Buttons bucket contains ONLY user-facing buttons (including essential main menu buttons)
    const userButtonsRes = await app.inject({
      method: 'GET',
      url: '/api/admin/bot-texts?locale=fa&kind=button&audience=user&filter=essential',
      cookies: { session },
    });
    expect(userButtonsRes.statusCode).toBe(200);
    const userButtonsBody = userButtonsRes.json();
    expect(userButtonsBody.items.length).toBeGreaterThanOrEqual(15);
    expect(
      userButtonsBody.items.every(
        (i: { kind: string; audience: string }) => i.kind === 'button' && i.audience === 'user'
      )
    ).toBe(true);
    expect(
      userButtonsBody.items.some((i: { key: string }) => i.key === 'menu_buy_subscription')
    ).toBe(true);
    expect(userButtonsBody.counts.messageUser).toBeGreaterThan(500);
    expect(userButtonsBody.counts.buttonUser).toBeGreaterThan(70);
    expect(userButtonsBody.counts.messageAdmin).toBeGreaterThan(900);
    expect(userButtonsBody.counts.buttonAdmin).toBeGreaterThan(250);

    // 2. Admin Messages bucket contains ONLY admin non-button texts
    const adminMsgsRes = await app.inject({
      method: 'GET',
      url: '/api/admin/bot-texts?locale=en&kind=message&audience=admin&limit=20',
      cookies: { session },
    });
    expect(adminMsgsRes.statusCode).toBe(200);
    const adminMsgsBody = adminMsgsRes.json();
    expect(adminMsgsBody.items.length).toBe(20);
    expect(
      adminMsgsBody.items.every(
        (i: { kind: string; audience: string }) => i.kind === 'message' && i.audience === 'admin'
      )
    ).toBe(true);

    // 3. Validation rejects multiline button label
    const badBtnRes = await app.inject({
      method: 'PUT',
      url: '/api/admin/bot-texts/menu_wallet',
      cookies: { session },
      payload: { locale: 'fa', value: 'خط اول\nخط دوم' },
    });
    expect(badBtnRes.statusCode).toBe(400);
    expect(badBtnRes.json().code).toBe('BUTTON_MULTILINE');

    // 4. Validation rejects missing required placeholder in message
    const badPhRes = await app.inject({
      method: 'PUT',
      url: '/api/admin/bot-texts/package_button',
      cookies: { session },
      payload: { locale: 'fa', value: 'بدون متغیر' },
    });
    expect(badPhRes.statusCode).toBe(400);
    expect(badPhRes.json().code).toBe('MISSING_PLACEHOLDERS');

    // 5. Save valid button override and verify audit log + summary count
    const saveRes = await app.inject({
      method: 'PUT',
      url: '/api/admin/bot-texts/menu_buy_subscription',
      cookies: { session },
      payload: { locale: 'fa', value: '🛒 خرید اشتراک فوری' },
    });
    expect(saveRes.statusCode).toBe(200);
    expect(saveRes.json().item.isCustomized).toBe(true);
    expect(saveRes.json().item.currentValue).toBe('🛒 خرید اشتراک فوری');
    expect(recordAdminAction).toHaveBeenCalledWith(
      expect.objectContaining({
        action: 'admin_update_bot_text',
        entityType: 'bot_text',
        entityId: 'fa.menu_buy_subscription',
      })
    );

    const summaryRes = await app.inject({
      method: 'GET',
      url: '/api/admin/modules/summary',
      cookies: { session },
    });
    expect(summaryRes.statusCode).toBe(200);
    expect(summaryRes.json().botTexts.customizedFaCount).toBe(1);
    expect(summaryRes.json().botTexts.customizedTotalCount).toBe(1);

    // 5b. Direct GET /api/admin/bot-texts/:key returns exact item with counterpart default value
    const singleItemRes = await app.inject({
      method: 'GET',
      url: '/api/admin/bot-texts/menu_buy_subscription?locale=en',
      cookies: { session },
    });
    expect(singleItemRes.statusCode).toBe(200);
    expect(singleItemRes.json().item.key).toBe('menu_buy_subscription');
    expect(singleItemRes.json().item.otherLocaleDefaultValue).toBeTruthy();
    expect(singleItemRes.json().item.otherLocaleCustomized).toBe(true);

    // 6. Reset override via DELETE and verify audit log
    const resetRes = await app.inject({
      method: 'DELETE',
      url: '/api/admin/bot-texts/menu_buy_subscription?locale=fa',
      cookies: { session },
    });
    expect(resetRes.statusCode).toBe(200);
    expect(resetRes.json().item.isCustomized).toBe(false);
    expect(recordAdminAction).toHaveBeenCalledWith(
      expect.objectContaining({
        action: 'admin_reset_bot_text',
        entityId: 'fa.menu_buy_subscription',
      })
    );

    // 7. Unknown key returns 404
    const unknownRes = await app.inject({
      method: 'PUT',
      url: '/api/admin/bot-texts/does_not_exist_key',
      cookies: { session },
      payload: { locale: 'fa', value: 'test' },
    });
    expect(unknownRes.statusCode).toBe(404);

    await app.close();
  });
});
