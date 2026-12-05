import { describe, expect, it, vi } from 'vitest';
import {
  convertLegacyMarkdownToHtml,
  escapeTelegramHtml,
  extractTelegramEntitiesToHtml,
  renderExpandableBlock,
  renderHtmlTableCard,
  stripTelegramHtmlTags,
  upgradeMarkdownScreenToRichHtml,
  validateTelegramHtml,
} from '../../src/telegram/richHtml.js';
import { buildRichHtmlScreen } from '../../src/telegram/designSystem.js';
import { safeFormattingTransformer } from '../../src/telegram/rendering.js';

describe('Telegram Rich HTML Engine (v0.5.5, no Premium Emoji)', () => {
  it('escapes HTML entities cleanly and strips tags safely for plain-text fallback', () => {
    const escaped = escapeTelegramHtml('<script>a & b > "c"</script>');
    expect(escaped).toBe('&lt;script&gt;a &amp; b &gt; "c"&lt;/script&gt;');
    expect(stripTelegramHtmlTags('<b>Hello</b> &amp; <code>world</code>')).toBe('Hello & world');
  });

  it('validates well-formed and malformed Telegram HTML tags including expandable blockquotes', () => {
    expect(
      validateTelegramHtml('<b>Title</b>\n<blockquote expandable>Line 1\nLine 2</blockquote>').valid
    ).toBe(true);
    expect(validateTelegramHtml('<b>Unclosed bold').valid).toBe(false);
    expect(validateTelegramHtml('<b><i>Mismatch</b></i>').valid).toBe(false);
    expect(validateTelegramHtml('<script>alert(1)</script>').valid).toBe(false);
  });

  it('converts legacy Telegram Markdown v1 screens into Rich HTML with blockquote cards', () => {
    const md = [
      '📊 *آمار سیستم*',
      '',
      '• *فروش امروز:* `120,000` تومان',
      '• _کاربران فعال:_ 42',
      '[پنل وب](https://rs.netiva.ir)',
    ].join('\n');

    const html = convertLegacyMarkdownToHtml(md);
    expect(html).toContain('<b>آمار سیستم</b>');
    expect(html).toContain('<code>120,000</code>');
    expect(html).toContain('<i>کاربران فعال:</i>');
    expect(html).toContain('<a href="https://rs.netiva.ir">پنل وب</a>');
    expect(validateTelegramHtml(html).valid).toBe(true);

    const upgraded = upgradeMarkdownScreenToRichHtml(md);
    expect(upgraded).toContain('<blockquote>');
    expect(validateTelegramHtml(upgraded).valid).toBe(true);
  });

  it('extracts Telegram entities to HTML and explicitly ignores custom_emoji (no <tg-emoji>)', () => {
    const text = 'Hi Boss! 🔥 Visit site';
    const html = extractTelegramEntitiesToHtml(text, [
      { type: 'bold', offset: 3, length: 4 },
      { type: 'custom_emoji', offset: 9, length: 2, custom_emoji_id: '5368324170671202286' },
      { type: 'text_link', offset: 12, length: 10, url: 'https://rs.netiva.ir' },
    ]);
    expect(html).toContain('<b>Boss</b>');
    expect(html).toContain('<a href="https://rs.netiva.ir">Visit site</a>');
    expect(html).not.toContain('tg-emoji');
    expect(html).not.toContain('5368324170671202286');
    expect(validateTelegramHtml(html).valid).toBe(true);
  });

  it('builds Rich HTML screens with table cards and expandable blocks', () => {
    const card = renderHtmlTableCard([
      { label: 'User', value: 'u100' },
      { label: 'Quota', value: '50 GB' },
    ]);
    expect(card).toContain('<blockquote>');
    expect(renderExpandableBlock('Details', 'Line 1')).toBe(
      '<blockquote expandable><b>Details</b>\nLine 1</blockquote>'
    );

    const screen = buildRichHtmlScreen({
      emoji: '📈',
      title: 'Analytics & Report',
      sections: [
        {
          emoji: '💰',
          title: 'Summary',
          fields: [{ label: 'Revenue', value: '1,000,000' }],
        },
        {
          emoji: '📦',
          title: 'Top Packages',
          expandable: true,
          bodyHtml: '1. <b>Pro 50GB</b>',
        },
      ],
    });
    expect(screen).toContain('📈 <b>Analytics &amp; Report</b>');
    expect(screen).toContain('<blockquote expandable>');
    expect(validateTelegramHtml(screen).valid).toBe(true);
  });

  it('upgrades Markdown to HTML in safeFormattingTransformer when enabled and strips HTML tags on parse error fallback', async () => {
    const transformer = safeFormattingTransformer({ upgradeMarkdownToHtml: true });
    const prevCalls: Array<{ method: string; payload: Record<string, unknown> }> = [];
    const prev = vi.fn(async (method: string, payload: Record<string, unknown>) => {
      prevCalls.push({ method, payload: { ...payload } });
      if (prevCalls.length === 1) {
        throw new Error("Bad Request: can't parse entities: Can't find end tag");
      }
      return { ok: true, result: { message_id: 1 } };
    });

    await transformer(prev as never, 'sendMessage', {
      chat_id: 123,
      text: '*Hello* `world`',
      parse_mode: 'Markdown',
    } as never);

    expect(prevCalls.length).toBe(2);
    expect(prevCalls[0]?.payload.parse_mode).toBe('HTML');
    expect(String(prevCalls[0]?.payload.text)).toContain('<b>Hello</b>');
    // Fallback strips HTML tags and removes parse_mode cleanly
    expect(prevCalls[1]?.payload.parse_mode).toBeUndefined();
    expect(prevCalls[1]?.payload.text).toBe('Hello world');
  });
});
