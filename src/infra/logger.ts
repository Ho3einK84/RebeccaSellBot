import pino from 'pino';

const VALID_LOG_LEVELS = new Set(['fatal', 'error', 'warn', 'info', 'debug', 'trace', 'silent']);

function resolveSafeLogLevel(raw: string | undefined): string {
  const normalized = (raw ?? '').trim().toLowerCase();
  return VALID_LOG_LEVELS.has(normalized) ? normalized : 'info';
}

export function createLogger(destination?: pino.DestinationStream) {
  const options: pino.LoggerOptions = {
    level: resolveSafeLogLevel(process.env.LOG_LEVEL),
    redact: {
      paths: [
        'BOT_TOKEN',
        'DATABASE_URL',
        'REBECCA_API_KEY',
        'REBECCA_ADMIN_PASSWORD',
        'PANEL_CREDENTIALS_KEY',
        'ADMIN_SESSION_SECRET',
        'WEBAPP_SESSION_SECRET',
        'WEBHOOK_SECRET_TOKEN',
        'REBECCA_WEBHOOK_SECRET',
        'BACKUP_ENCRYPTION_PASSPHRASE',
        'initData',
        '*.initData',
        'headers.authorization',
        'headers.cookie',
        'headers["x-api-key"]',
        'headers["x-telegram-bot-api-secret-token"]',
        'headers["x-webhook-secret"]',
        'headers["x-telegram-init-data"]',
        'headers["x-nowpayments-sig"]',
        'headers["set-cookie"]',
        'req.headers.authorization',
        'req.headers.cookie',
        'req.headers["x-telegram-init-data"]',
        'req.headers["x-nowpayments-sig"]',
        'res.headers["set-cookie"]',
        'body.password',
        'body.token',
        'apiKey',
        'password',
        'token',
        'secret',
        'passphrase',
        'ipnSecret',
        'cardNumber',
        'card_number',
        'apiKeyEncrypted',
        'adminPasswordEncrypted',
        'webapp_session_secret_encrypted',
        '*.apiKey',
        '*.password',
        '*.token',
        '*.secret',
        '*.passphrase',
        '*.ipnSecret',
        '*.cardNumber',
        '*.card_number',
        '*.authorization',
        '*.PANEL_CREDENTIALS_KEY',
        '*.apiKeyEncrypted',
        '*.adminPasswordEncrypted',
        'photoFileId',
      ],
      censor: '[REDACTED]',
    },
    serializers: {
      err: safeError,
      error: safeError,
    },
    transport:
      !destination && process.env.NODE_ENV === 'development'
        ? {
            target: 'pino-pretty',
            options: { colorize: true },
          }
        : undefined,
  };
  return destination ? pino(options, destination) : pino(options);
}

export const logger = createLogger();

const MAX_SAFE_ERROR_MESSAGE_LEN = 300;
const MAX_SAFE_STACK_FRAMES = 4;
const MAX_SAFE_STACK_LEN = 600;

/**
 * Redact credentials, tokens, URL userinfo, and query secrets from free-form
 * error messages and stack summaries before writing them to structured logs.
 */
export function sanitizeErrorText(raw: string, maxLength = MAX_SAFE_ERROR_MESSAGE_LEN): string {
  const sanitized = raw
    // Credentials embedded in URLs: postgres://user:pass@host -> postgres://[REDACTED]@host
    .replace(/([a-z][a-z0-9+.-]*:\/\/)[^@\s/]+@/giu, '$1[REDACTED]@')
    // Bearer / Basic authorization headers
    .replace(/\b(Bearer|Basic)\s+[A-Za-z0-9._~+/=-]{6,}/giu, '$1 [REDACTED]')
    // Telegram bot tokens (123456789:AAH... or percent-encoded 123456789%3AAAH...) and bot URLs
    .replace(/\bbot\d{6,15}(?::|%3a)[A-Za-z0-9_-]{20,}\b/giu, 'bot[REDACTED]')
    .replace(/\b\d{6,15}(?::|%3a)[A-Za-z0-9_-]{20,}\b/giu, '[REDACTED_BOT_TOKEN]')
    // Known API key prefixes (Rebecca, Rebecca MCP, ForApp, Cloudflare, NOWPayments, Stripe-like, etc.)
    .replace(/\b(?:rk|rbmcp|fa|cfk|np|sk|pk)_[A-Za-z0-9_-]{8,}\b/gu, '[REDACTED_KEY]')
    // Generic key=value / key: value secrets in messages or query strings (including initData)
    .replace(
      /\b(password|passwd|pwd|secret|token|api[_-]?key|access[_-]?token|authorization|passphrase|cookie|sig|init[_-]?data)\s*([:=])\s*[^\s,;'"&)}\]]+/giu,
      '$1$2[REDACTED]'
    )
    .replace(/[\r\n]+/gu, ' ')
    .trim();

  if (sanitized.length <= maxLength) return sanitized;
  return `${sanitized.slice(0, Math.max(0, maxLength - 1))}…`;
}

function summarizeStack(stack: string | undefined): string | undefined {
  if (!stack) return undefined;
  const lines = stack
    .split('\n')
    .map((line) => line.trim())
    .filter((line) => line.startsWith('at '))
    .slice(0, MAX_SAFE_STACK_FRAMES);
  if (lines.length === 0) return undefined;
  return sanitizeErrorText(lines.join(' | '), MAX_SAFE_STACK_LEN);
}

export function safeError(value: unknown): Record<string, unknown> {
  if (!(value instanceof Error)) return { type: typeof value };
  const candidate = value as Error & { code?: unknown; status?: unknown; issueCount?: unknown };
  const message = candidate.message ? sanitizeErrorText(candidate.message) : undefined;
  const stack = summarizeStack(candidate.stack);
  return {
    name: candidate.name,
    ...(message ? { message } : {}),
    ...(typeof candidate.code === 'string' || typeof candidate.code === 'number'
      ? { code: candidate.code }
      : {}),
    ...(typeof candidate.status === 'number' ? { status: candidate.status } : {}),
    ...(typeof candidate.issueCount === 'number' ? { issueCount: candidate.issueCount } : {}),
    ...(stack ? { stack } : {}),
  };
}

export function initLogger() {
  return logger;
}
