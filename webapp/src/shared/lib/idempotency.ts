/**
 * Generates a unique per-submission idempotency key for mutating admin campaigns
 * (broadcasts, bulk gifts) so mobile double-taps or retries deduplicate cleanly.
 */
export function createIdempotencyKey(prefix: string): string {
  if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') {
    return `${prefix}_${crypto.randomUUID()}`;
  }
  return `${prefix}_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 10)}`;
}

/**
 * Counts visible Unicode code points matching Telegram Bot API's caption/message limit:
 * for HTML parse mode, strips markup tags and decodes common HTML entities before counting.
 */
export function countTelegramVisibleChars(
  text: string,
  parseMode: 'HTML' | 'Markdown' | 'plain' = 'HTML'
): number {
  const trimmed = text.trim();
  if (!trimmed) return 0;
  if (parseMode !== 'HTML') {
    return [...trimmed].length;
  }
  const stripped = trimmed
    .replace(/<[^>]*>/gu, '')
    .replace(/&lt;/gu, '<')
    .replace(/&gt;/gu, '>')
    .replace(/&quot;/gu, '"')
    .replace(/&#39;/gu, "'")
    .replace(/&amp;/gu, '&');
  return [...stripped].length;
}
