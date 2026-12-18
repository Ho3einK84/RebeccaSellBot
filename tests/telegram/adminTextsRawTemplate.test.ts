import { beforeEach, describe, expect, it, vi } from 'vitest';
import { logger } from '../../src/infra/logger.js';
import { TranslationService } from '../../src/domain/services/TranslationService.js';
import {
  clearRegisteredAdminRoutes,
  dispatchAdminRoute,
} from '../../src/telegram/admin/adminRouter.js';
import {
  registerAdminTextsRoutes,
  renderTextDetailScreen,
  renderTextsListScreen,
} from '../../src/telegram/admin/adminTextsRoutes.js';
import type { MenuContext } from '../../src/telegram/types.js';
import { createMockServices } from './helpers/botHarness.js';

describe('Admin Texts Routes — raw template rendering without missing-placeholder warnings', () => {
  beforeEach(() => {
    clearRegisteredAdminRoutes();
    registerAdminTextsRoutes();
  });

  it('uses getRawTemplate in list, detail, and edit prompt screens without emitting warn logs or replacing placeholders with em-dash', async () => {
    const warnSpy = vi.spyOn(logger, 'warn');
    try {
      const realTs = new TranslationService({ defaultLocale: 'fa' });
      const getRawSpy = vi.spyOn(realTs, 'getRawTemplate');

      const services = createMockServices({
        adminIds: [1],
        isAdmin: vi.fn(() => true),
      });
      services.translationService = realTs;

      const replyTexts: string[] = [];
      const reply = vi.fn(async (text: string) => {
        replyTexts.push(text);
        return { message_id: replyTexts.length };
      });

      const ctx = {
        from: { id: 1, language_code: 'fa' },
        chat: { id: 1, type: 'private' },
        userLocale: 'fa' as const,
        session: {},
        services,
        reply,
        api: {
          editMessageText: vi.fn(),
          deleteMessage: vi.fn(),
        },
        answerCallbackQuery: vi.fn().mockResolvedValue(true),
      } as unknown as MenuContext;

      // 1. Render list screen over essential texts (contains keys with {placeholders} like {name}, {amount}, {username})
      await renderTextsListScreen(ctx, { mode: 'essential', locale: 'fa', page: 1 });
      expect(getRawSpy).toHaveBeenCalled();

      // 2. Find an essential key that actually contains placeholders (e.g. 'onboarding_welcome' or search for '{')
      await renderTextsListScreen(ctx, {
        mode: 'search',
        locale: 'fa',
        query: 'wallet_balance',
        page: 1,
      });

      // Open detail screen for a key that definitely contains placeholders
      await dispatchAdminRoute(ctx, 'adm:txt:open:onboarding_welcome');
      await renderTextDetailScreen(ctx, 0);

      // 3. Trigger edit prompt screen for index 0
      await dispatchAdminRoute(ctx, 'adm:txt:edit:0');

      const placeholderWarnings = warnSpy.mock.calls.filter(
        (call) =>
          typeof call[1] === 'string' &&
          call[1].includes('Translation rendered with missing placeholder values')
      );
      expect(placeholderWarnings).toHaveLength(0);

      // Verify raw `{...}` placeholders are preserved in the detail/edit output for a template with placeholders
      await renderTextsListScreen(ctx, {
        mode: 'search',
        locale: 'fa',
        query: 'shop_available_plans_value',
        page: 1,
      });
      replyTexts.length = 0;
      await renderTextDetailScreen(ctx, 0);
      await dispatchAdminRoute(ctx, 'adm:txt:edit:0');

      const combinedDetailAndEdit = replyTexts.join('\n');
      expect(combinedDetailAndEdit).toContain('{packages}');
      expect(combinedDetailAndEdit).toContain('{categories}');
      expect(combinedDetailAndEdit).not.toContain('— بسته در —');

      const postWarnings = warnSpy.mock.calls.filter(
        (call) =>
          typeof call[1] === 'string' &&
          call[1].includes('Translation rendered with missing placeholder values')
      );
      expect(postWarnings).toHaveLength(0);
    } finally {
      warnSpy.mockRestore();
    }
  });
});
