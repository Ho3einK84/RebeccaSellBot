/**
 * Shared Telegram Bot API delivery error classifiers and AbortSignal-aware sleep
 * helpers used across background workers (`notifier`, `autoRenewal`,
 * `expiredConfigCleanup`, `broadcast`, `bulkGift`).
 */

/**
 * Return `true` when Telegram rejects a message delivery permanently (user
 * blocked the bot, deleted/deactivated account, invalid chat/peer, or missing
 * write rights). Callers MUST NOT release dedupe reservations on permanent
 * delivery errors, as doing so causes infinite retry storms on every sweep.
 */
export function isPermanentTelegramDeliveryError(err: unknown): boolean {
  if (err === null || err === undefined) return false;
  const errObj = typeof err === 'object' ? (err as Record<string, unknown>) : undefined;
  const errorCode =
    errObj && typeof errObj.error_code === 'number' && Number.isFinite(errObj.error_code)
      ? errObj.error_code
      : undefined;
  if (errorCode === 403) return true;

  const description =
    errObj && typeof errObj.description === 'string' ? errObj.description.trim() : '';
  const baseMessage = err instanceof Error ? err.message : String(err);
  const lower = `${description} ${baseMessage}`.toLowerCase();

  return (
    lower.includes('bot was blocked') ||
    lower.includes('user is deactivated') ||
    lower.includes('chat not found') ||
    lower.includes('chat_write_forbidden') ||
    lower.includes('peer_id_invalid') ||
    lower.includes('user_is_blocked') ||
    lower.includes('kicked from the') ||
    lower.includes('have no rights to send') ||
    lower.includes("bot can't initiate conversation") ||
    lower.includes('bot cant initiate conversation') ||
    lower.includes('forbidden:')
  );
}

/** Extract Telegram 429 `parameters.retry_after` in seconds if present. */
export function extractRetryAfterSeconds(err: unknown): number | undefined {
  if (typeof err !== 'object' || err === null || !('parameters' in err)) return undefined;
  const retryAfter = (err as { parameters?: { retry_after?: unknown } }).parameters?.retry_after;
  return typeof retryAfter === 'number' && Number.isFinite(retryAfter) && retryAfter > 0
    ? retryAfter
    : undefined;
}

/**
 * AbortSignal-aware sleep. Resolves `true` if the full delay elapsed, or `false`
 * immediately when `signal` aborts.
 */
export async function sleepWithSignal(ms: number, signal?: AbortSignal): Promise<boolean> {
  if (signal?.aborted) return false;
  if (ms <= 0) return true;
  return await new Promise<boolean>((resolve) => {
    const onAbort = () => {
      clearTimeout(timeoutId);
      resolve(false);
    };
    const timeoutId = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort);
      resolve(true);
    }, ms);
    if (typeof timeoutId.unref === 'function') {
      timeoutId.unref();
    }
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}
