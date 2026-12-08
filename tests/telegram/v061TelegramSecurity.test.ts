import { beforeEach, describe, expect, it, vi } from 'vitest';
import { convertLegacyMarkdownToHtml, validateTelegramHtml } from '../../src/telegram/richHtml.js';
import { escapeTelegramMarkdown } from '../../src/telegram/rendering.js';
import { callbackData } from '../../src/telegram/callbackData.js';
import {
  acquireUserActionCooldown,
  resetActionCooldowns,
} from '../../src/telegram/middleware/actionCooldown.js';
import { sendAdminNewReceiptNotification } from '../../src/telegram/features/admin/adminNotifications.js';
import { TranslationService } from '../../src/domain/services/TranslationService.js';
import { BootstrapOwnerRemovalError } from '../../src/domain/services/AdminService.js';
import { createBotHarness, createMockServices } from './helpers/botHarness.js';
import {
  attachAdminRouter,
  clearRegisteredAdminRoutes,
  dispatchAdminRoute,
} from '../../src/telegram/admin/adminRouter.js';
import { registerAdminInputMiddleware } from '../../src/telegram/admin/adminInput.js';
import { registerAdminMaintenanceRoutes } from '../../src/telegram/features/admin/maintenanceRoutes.js';
import { FA_TEXTS } from '../../src/domain/services/TranslationCatalog.fa.js';

describe('v0.6.1 Wave 4b Telegram Bot Security Hardening', () => {
  beforeEach(() => {
    resetActionCooldowns();
  });

  describe('Rich HTML & Markdown Injection Prevention', () => {
    it('prevents placeholder-collision injection via non-recursive sentinel restoration', () => {
      const hostile = 'Hello \u00000\u0000 and `code` with \u00001\u0000';
      const html = convertLegacyMarkdownToHtml(hostile);
      expect(html).toContain('<code>code</code>');
      expect(html).not.toContain('<code>code</code></code>');
      expect(validateTelegramHtml(html).valid).toBe(true);
    });

    it('rejects javascript: and data: links in Telegram HTML validation and escapes < > in Markdown', () => {
      expect(validateTelegramHtml('<a href="javascript:alert(1)">click</a>').valid).toBe(false);
      expect(validateTelegramHtml('<a href="data:text/html,xss">click</a>').valid).toBe(false);
      expect(validateTelegramHtml('<a href="https://rs.netiva.ir">ok</a>').valid).toBe(true);
      expect(validateTelegramHtml('<a href="tg://user?id=123">user</a>').valid).toBe(true);

      const escaped = escapeTelegramMarkdown('<a href="https://evil.example">x</a>');
      expect(escaped).toContain('\\<');
      expect(escaped).toContain('\\>');
      const html = convertLegacyMarkdownToHtml(escaped);
      expect(html).not.toContain('<a href');
      expect(html).toContain('&lt;a');
    });
  });

  describe('Callback Data & Cooldown Bounds', () => {
    it('rejects colons inside callbackData parts to prevent parameter smuggling', () => {
      expect(() => callbackData('sub', 'detail', 'cfg:injected')).toThrow();
      expect(callbackData('sub', 'detail', 'cfg_123')).toBe('sub:detail:cfg_123');
    });

    it('caps actionCooldown map growth at 10,000 entries under high unique user cardinality', () => {
      for (let i = 1; i <= 10_050; i += 1) {
        expect(acquireUserActionCooldown(i, 'renew', 60_000)).toBe(true);
      }
      // Oldest entries were evicted to stay bounded, so user 1 can acquire again
      expect(acquireUserActionCooldown(1, 'renew', 60_000)).toBe(true);
      // Recent entry is still cooled down
      expect(acquireUserActionCooldown(10_050, 'renew', 60_000)).toBe(false);
    });
  });

  describe('Admin Notification Intersection & Registry Safeguards', () => {
    it('intersects receipt_notify_admins with live services.adminIds so demoted admins never get receipt alerts', async () => {
      const ts = new TranslationService();
      vi.spyOn(ts, 'getSetting').mockImplementation((key, fallback = '') => {
        if (key === 'receipt_notify_admins') return '100,200,999';
        if (key === 'receipt_notify_enabled') return 'true';
        return fallback;
      });
      const sendPhoto = vi.fn().mockResolvedValue({ message_id: 42 });
      const api = { sendPhoto } as never;
      const userService = {
        getLocale: vi.fn().mockResolvedValue('fa'),
        getUserProfile: vi.fn().mockResolvedValue({
          telegramId: 500,
          username: 'buyer',
          firstName: 'Ali',
          lastName: null,
          balance: 0,
        }),
      } as never;

      await sendAdminNewReceiptNotification(
        api,
        {
          userService,
          translationService: ts,
          adminIds: [100], // 200 and 999 were demoted/not active admins
        },
        {
          receiptId: 'rcpt_v061_1',
          telegramId: 500,
          amount: 100_000,
          photoFileId: 'file_123',
        }
      );

      expect(sendPhoto).toHaveBeenCalledTimes(1);
      expect(sendPhoto.mock.calls[0]?.[0]).toBe(100);
    });

    it('enforces two-step target confirmation on adm:add and handles self/bootstrap owner removal errors', async () => {
      clearRegisteredAdminRoutes();
      const ts = new TranslationService();
      const addAdmin = vi.fn().mockResolvedValue(true);
      const removeAdmin = vi.fn().mockRejectedValueOnce(new BootstrapOwnerRemovalError());

      const services = createMockServices({
        adminIds: [1, 2],
        adminService: {
          adminIds: [1, 2],
          isAdmin: (id: number) => id === 1 || id === 2,
          listAdmins: vi.fn().mockResolvedValue([
            { telegramId: 1, addedBy: null, createdAt: new Date() },
            { telegramId: 2, addedBy: 1, createdAt: new Date() },
          ]),
          addAdmin,
          removeAdmin,
        },
        userService: {
          findProfile: vi.fn().mockResolvedValue(null),
          findExactProfileByIdentifier: vi.fn().mockResolvedValue({
            telegramId: 333,
            username: 'new_admin',
            firstName: 'New',
            lastName: 'Admin',
          }),
          getUserProfile: vi.fn().mockResolvedValue({
            telegramId: 333,
            username: 'new_admin',
            firstName: 'New',
            lastName: 'Admin',
          }),
        },
      });
      services.translationService = ts;
      const harness = createBotHarness({ services });
      registerAdminInputMiddleware(harness.bot, dispatchAdminRoute);
      registerAdminMaintenanceRoutes(harness.bot);
      attachAdminRouter(harness.bot);

      // Step 1: adm:add prompts target confirmation before mutating
      harness.setSession(1, {
        uiMessageIds: [10],
        adminInput: {
          kind: 'adm:add',
          returnRoute: 'adm:cfg:adm',
          createdAt: Date.now(),
        },
      });
      await harness.sendText('@new_admin', { userId: 1 });
      expect(addAdmin).not.toHaveBeenCalled();
      const token = harness.getSession(1).adminTargetConfirm?.token;
      expect(token).toBeTruthy();

      await harness.sendCallback(`adm:cfmt:${token}`, { userId: 1 });
      expect(addAdmin).toHaveBeenCalledWith(333, 1);

      // Step 2: Self removal alerts with admin_self_cannot_remove & bootstrap owner removal renders warning
      await harness.sendCallback('admin:admins:remove_confirm:1', { userId: 1 });
      const selfAlert = String(harness.callsFor('answerCallbackQuery').at(-1)?.payload.text ?? '');
      expect(selfAlert).toContain(FA_TEXTS.admin_self_cannot_remove);

      await harness.sendCallback('admin:admins:remove_confirm:1', { userId: 2 });
      const ownerText = String(harness.callsFor('editMessageText').at(-1)?.payload.text ?? '');
      expect(ownerText).toContain(FA_TEXTS.admin_bootstrap_owner_cannot_remove);
    });
  });
});
