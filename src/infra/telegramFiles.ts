import { readResponseBufferWithLimit, readResponseTextWithLimit } from './rebeccaBaseUrl.js';

/**
 * Telegram file-URL resolution and download (infrastructure boundary).
 *
 * The WebApp admin route serves receipt photos by streaming the Telegram-hosted
 * file directly so `BOT_TOKEN` never leaves the server. Raw Bot API HTTP stays
 * in `infra/` so layered architecture checks keep passing for domain/webapp code.
 */
const DEFAULT_TELEGRAM_FILE_TIMEOUT_MS = 10_000;
const DEFAULT_TELEGRAM_FILE_MAX_BYTES = 20 * 1024 * 1024;
const MAX_TELEGRAM_GETFILE_JSON_BYTES = 64 * 1024;
const SAFE_BOT_TOKEN_RE = /^[A-Za-z0-9:_-]{1,128}$/u;
const SAFE_FILE_PATH_SEGMENT_RE = /^[A-Za-z0-9._-]+$/u;

const ALLOWED_INLINE_TYPES = new Set([
  'image/jpeg',
  'image/png',
  'image/webp',
  'image/gif',
  'application/pdf',
]);

export function extensionForContentType(contentType: string): string {
  switch (contentType.split(';', 1)[0]?.trim().toLowerCase()) {
    case 'application/pdf':
      return '.pdf';
    case 'image/png':
      return '.png';
    case 'image/webp':
      return '.webp';
    case 'image/gif':
      return '.gif';
    case 'image/jpeg':
      return '.jpg';
    default:
      return '.bin';
  }
}

export interface TelegramFileRequestOptions {
  timeoutMs?: number;
  maxBytes?: number;
}

function normalizeTimeoutMs(timeoutMs?: number): number {
  return typeof timeoutMs === 'number' && Number.isFinite(timeoutMs) && timeoutMs > 0
    ? timeoutMs
    : DEFAULT_TELEGRAM_FILE_TIMEOUT_MS;
}

function normalizeMaxBytes(maxBytes?: number): number {
  return typeof maxBytes === 'number' && Number.isFinite(maxBytes) && maxBytes > 0
    ? maxBytes
    : DEFAULT_TELEGRAM_FILE_MAX_BYTES;
}

async function cancelBodySafely(res: Response): Promise<void> {
  try {
    await res.body?.cancel?.();
  } catch {
    // Ignore cancellation failures on mocked or already-closed streams.
  }
}

export function isSafeTelegramFilePath(filePath: string | undefined): filePath is string {
  if (!filePath || typeof filePath !== 'string') return false;
  const trimmed = filePath.trim();
  if (!trimmed || trimmed.startsWith('/') || trimmed.endsWith('/')) return false;
  const segments = trimmed.split('/');
  return segments.every(
    (segment) =>
      segment !== '' &&
      segment !== '.' &&
      segment !== '..' &&
      SAFE_FILE_PATH_SEGMENT_RE.test(segment)
  );
}

function isSafeBotToken(token: string): boolean {
  return SAFE_BOT_TOKEN_RE.test(token);
}

function resolveSafeContentType(headerValue: string | null, buffer: Buffer): string {
  // Always sniff PDF & image magic bytes before trusting Telegram's generic
  // `application/octet-stream` document content-type header.
  if (buffer.length >= 5 && buffer.subarray(0, 5).toString('ascii') === '%PDF-') {
    return 'application/pdf';
  }
  if (buffer.length >= 3 && buffer[0] === 0xff && buffer[1] === 0xd8 && buffer[2] === 0xff) {
    return 'image/jpeg';
  }
  if (
    buffer.length >= 8 &&
    buffer[0] === 0x89 &&
    buffer[1] === 0x50 &&
    buffer[2] === 0x4e &&
    buffer[3] === 0x47
  ) {
    return 'image/png';
  }
  if (
    buffer.length >= 12 &&
    buffer.subarray(0, 4).toString('ascii') === 'RIFF' &&
    buffer.subarray(8, 12).toString('ascii') === 'WEBP'
  ) {
    return 'image/webp';
  }
  if (buffer.length >= 6) {
    const header = buffer.subarray(0, 6).toString('ascii');
    if (header === 'GIF87a' || header === 'GIF89a') {
      return 'image/gif';
    }
  }
  const normalizedHeader = headerValue?.split(';', 1)[0]?.trim().toLowerCase() ?? '';
  if (ALLOWED_INLINE_TYPES.has(normalizedHeader)) {
    return normalizedHeader;
  }
  return 'application/octet-stream';
}

export async function getTelegramFileUrl(
  botToken: string,
  fileId: string,
  options?: Pick<TelegramFileRequestOptions, 'timeoutMs'>
): Promise<{ ok: true; url: string } | { ok: false; error: string }> {
  const token = botToken.trim();
  const id = fileId.trim();
  if (!token || !id || !isSafeBotToken(token)) {
    return { ok: false, error: 'Could not load receipt photo from Telegram' };
  }

  try {
    const fileRes = await fetch(
      `https://api.telegram.org/bot${token}/getFile?file_id=${encodeURIComponent(id)}`,
      {
        redirect: 'error',
        signal: AbortSignal.timeout(normalizeTimeoutMs(options?.timeoutMs)),
      }
    );
    if (!fileRes.ok) {
      await cancelBodySafely(fileRes);
      return { ok: false, error: 'Could not load receipt photo from Telegram' };
    }
    const rawText = await readResponseTextWithLimit(fileRes, MAX_TELEGRAM_GETFILE_JSON_BYTES);
    const fileData = JSON.parse(rawText) as {
      ok?: boolean;
      result?: { file_path?: string };
    };
    const filePath = fileData.ok ? fileData.result?.file_path : undefined;
    if (!isSafeTelegramFilePath(filePath)) {
      return { ok: false, error: 'Could not load receipt photo from Telegram' };
    }
    return {
      ok: true,
      url: `https://api.telegram.org/file/bot${token}/${filePath}`,
    };
  } catch {
    return { ok: false, error: 'Could not load receipt photo from Telegram' };
  }
}

export async function downloadTelegramFile(
  botToken: string,
  fileId: string,
  options?: TelegramFileRequestOptions
): Promise<{ ok: true; buffer: Buffer; contentType: string } | { ok: false; error: string }> {
  const timeoutMs = normalizeTimeoutMs(options?.timeoutMs);
  const maxBytes = normalizeMaxBytes(options?.maxBytes);

  try {
    const resolved = await getTelegramFileUrl(botToken, fileId, { timeoutMs });
    if (!resolved.ok) {
      return resolved;
    }
    const res = await fetch(resolved.url, {
      redirect: 'error',
      signal: AbortSignal.timeout(timeoutMs),
    });
    if (!res.ok) {
      await cancelBodySafely(res);
      return { ok: false, error: 'Failed to download receipt from Telegram' };
    }

    const buffer = await readResponseBufferWithLimit(res, maxBytes);
    const contentType = resolveSafeContentType(res.headers.get('content-type'), buffer);
    return { ok: true, buffer, contentType };
  } catch {
    return { ok: false, error: 'Failed to download receipt from Telegram' };
  }
}
