import { afterEach, describe, expect, it, vi } from 'vitest';
import { registerSubscriptionRoutes } from '../../src/telegram/features/subscriptions/routes.js';
import { resetActionCooldowns } from '../../src/telegram/middleware/actionCooldown.js';
import { formatPersianScreen } from '../../src/telegram/locale.js';
import { buildRichHtmlScreen } from '../../src/telegram/designSystem.js';
import {
  convertLegacyMarkdownToHtml,
  extractTelegramEntitiesToHtml,
  upgradeMarkdownScreenToRichHtml,
  validateTelegramHtml,
} from '../../src/telegram/richHtml.js';
import {
  createBotHarness,
  createMockServices,
  extractCallbackDataList,
} from './helpers/botHarness.js';

afterEach(() => {
  resetActionCooldowns();
});

describe('v0.5.6 Telegram Rich HTML & Subscription Direct Links Fixes', () => {
  it('keeps Telegram HTML valid when formatPersianScreen injects RTL marks into blockquotes and skips <pre>', () => {
    const html = [
      '🔗 <b>لینک‌های مستقیم</b>',
      '<blockquote expandable><b>سرورها</b>\nخط اول\n- خط دوم</blockquote>',
      '<pre><code class="language-json">{"ok": true}\nline 2</code></pre>',
    ].join('\n');

    const formatted = formatPersianScreen(html);
    expect(validateTelegramHtml(formatted).valid).toBe(true);
    // Opening tag stays intact (no RLM before `<blockquote`)
    expect(formatted).toContain('<blockquote expandable>\u200f<b>سرورها</b>');
    // Preformatted code block is untouched
    expect(formatted).toContain(
      '<pre><code class="language-json">{"ok": true}\nline 2</code></pre>'
    );
  });

  it('rejects unsafe href URLs, nested blockquotes, and tags inside code/pre in validateTelegramHtml', () => {
    expect(validateTelegramHtml('<a href="javascript:alert(1)">x</a>').valid).toBe(false);
    expect(validateTelegramHtml('<a href="data:text/html,hi">x</a>').valid).toBe(false);
    expect(validateTelegramHtml('<a href="https://rs.netiva.ir">ok</a>').valid).toBe(true);
    expect(validateTelegramHtml('<blockquote>a<blockquote>b</blockquote></blockquote>').valid).toBe(
      false
    );
    expect(validateTelegramHtml('<code><b>bad</b></code>').valid).toBe(false);
  });

  it('handles overlapping entities in extractTelegramEntitiesToHtml and avoids double-escaping in Markdown conversion', () => {
    const overlapping = extractTelegramEntitiesToHtml('Hello World!', [
      { type: 'bold', offset: 0, length: 8 }, // "Hello Wo"
      { type: 'italic', offset: 6, length: 6 }, // "World!"
    ]);
    expect(validateTelegramHtml(overlapping).valid).toBe(true);
    expect(overlapping).toContain('<b>Hello <i>Wo</i></b><i>rld!</i>');

    const mdConverted = convertLegacyMarkdownToHtml('A & B < C *bold* `x < y`');
    expect(mdConverted).toBe('A &amp; B &lt; C <b>bold</b> <code>x &lt; y</code>');
    expect(mdConverted).not.toContain('&amp;amp;');

    const fenced = upgradeMarkdownScreenToRichHtml('Title\n\n```\nline 1\n\nline 2\n```');
    expect(validateTelegramHtml(fenced).valid).toBe(true);
    expect(fenced).toContain('<pre>line 1\n\nline 2</pre>');
  });

  it('escapes plain subtitle and deduplicates primary emoji in buildRichHtmlScreen', () => {
    const html = buildRichHtmlScreen({
      emoji: '🛡️',
      title: 'Panel Limits',
      subtitle: 'a < b & c',
      primary: {
        emoji: '🌐',
        label: '🌐 Active IPs',
        value: '2',
      },
    });
    expect(validateTelegramHtml(html).valid).toBe(true);
    expect(html).toContain('a &lt; b &amp; c');
    expect(html).not.toContain('🌐 🌐');
  });

  it('budgets long Rebecca XHTTP/Reality links in config:links so output stays under Telegram 4096-char limit', async () => {
    // Reproduce real production Rebecca user payload: 12 long VLESS links (~850 chars each = 10,200+ chars)
    const longLinks = Array.from(
      { length: 12 },
      (_, idx) =>
        `vless://be3f9d2b-6e41-f8dc-dcbc-31ea10b1370b@cf3.qservify.ir:2083?type=xhttp&path=%2Fapi%2Fv1%2Fsync&mode=packet-up&security=tls&sni=de.netivapro.ir&extra=${'x'.repeat(680)}#Node_${idx + 1}`
    );
    const fifteenIps = Array.from({ length: 15 }, (_, idx) => `5.202.8.${idx + 10}`);

    const cfg = {
      id: 'uc_h0006',
      telegramId: 42,
      panelId: 'main',
      serviceId: 1,
      configUsername: 'h_0006',
      subUrl: 'https://inter.net-highway.ir:2087/sub/abc123',
      panelStatus: 'active',
      panelDataLimit: 50 * 1024 ** 3,
      panelUsedTraffic: 2 * 1024 ** 3,
      panelExpire: Math.floor(Date.now() / 1000) + 86_400 * 20,
      createdAt: new Date(),
    };

    const harness = createBotHarness({
      services: createMockServices({
        configService: {
          getOwnedConfigById: vi.fn().mockResolvedValue(cfg),
          getRemoteConfigDetail: vi.fn().mockResolvedValue({
            username: 'h_0006',
            status: 'active',
            subscription_url: cfg.subUrl,
            links: longLinks,
          }),
          getRemoteConfigOnlineIps: vi.fn().mockResolvedValue({ ips: fifteenIps }),
        },
      }),
    });
    registerSubscriptionRoutes(harness.bot);
    const sendDocPayloads: Array<Record<string, unknown>> = [];
    harness.bot.api.config.use(async (prev, method, payload, signal) => {
      if (method === 'sendDocument') {
        sendDocPayloads.push(payload as unknown as Record<string, unknown>);
      }
      return prev(method, payload, signal);
    });

    await harness.sendCallback('config:links:uc_h0006', { userId: 42, locale: 'fa' });

    const editCalls = harness.callsFor('editMessageText');
    const sendCalls = harness.callsFor('sendMessage');
    const rendered = editCalls.at(-1)?.payload ?? sendCalls.at(-1)?.payload;
    expect(rendered).toBeDefined();
    const text = String(rendered?.text ?? '');

    // Must fit comfortably under Telegram's 4096-character cap and be valid HTML
    expect(text.length).toBeLessThan(4096);
    expect(rendered?.parse_mode).toBe('HTML');
    expect(validateTelegramHtml(text).valid).toBe(true);
    // Must NOT fall back to generic error
    expect(text).not.toContain('config_action_failed');
    // Must cap displayed IPs at 10 (+5 more) and indicate hidden links in .txt file
    expect(text).toContain('5.202.8.10');
    expect(text).not.toContain('5.202.8.24');
    expect(text).toContain('.txt');
    expect(extractCallbackDataList(rendered?.reply_markup)).toContain('config:links_txt:uc_h0006');

    // Now test config:links_txt exports .txt with dismiss button, single answerCallbackQuery, and artifact tracking
    harness.clearCalls();
    await harness.sendCallback('config:links_txt:uc_h0006', { userId: 42, locale: 'fa' });

    expect(harness.callsFor('answerCallbackQuery')).toHaveLength(1);
    expect(harness.callsFor('sendDocument')).toHaveLength(1);
    expect(sendDocPayloads).toHaveLength(1);
    expect(extractCallbackDataList(sendDocPayloads[0]?.reply_markup)).toContain('ui:dismiss');
    expect((harness.getSession(42)?.artifactMessageIds ?? []).length).toBeGreaterThan(0);
  });
});
