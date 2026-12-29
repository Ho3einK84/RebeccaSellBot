/**
 * NOWPayments REST API & IPN Cryptographic Verification Client (Infrastructure Layer).
 *
 * Official contracts:
 *  - Base URLs:
 *      Production: https://api.nowpayments.io
 *      Sandbox:    https://api-sandbox.nowpayments.io
 *  - Create Invoice: POST /v1/invoice (header: x-api-key)
 *  - Payment Status: GET  /v1/payment/{payment_id} (header: x-api-key)
 *  - API Status:     GET  /v1/status
 *  - IPN Signature:  x-nowpayments-sig = HMAC-SHA512(JSON.stringify(sortKeysRecursively(payload)), ipnSecret)
 */
import crypto from 'node:crypto';
import { z } from 'zod';
import { logger } from './logger.js';

export const NOWPAYMENTS_PROD_BASE_URL = 'https://api.nowpayments.io';
export const NOWPAYMENTS_SANDBOX_BASE_URL = 'https://api-sandbox.nowpayments.io';

export const NOWPAYMENTS_PAYMENT_STATUSES = [
  'waiting',
  'confirming',
  'confirmed',
  'sending',
  'partially_paid',
  'finished',
  'failed',
  'refunded',
  'expired',
] as const;

export type NowPaymentsPaymentStatus = (typeof NOWPAYMENTS_PAYMENT_STATUSES)[number];

export const MAX_JSON_SORT_DEPTH = 16;
const MAX_RESPONSE_BYTES = 2 * 1024 * 1024;

export class NowPaymentsPayloadTooDeepError extends Error {
  constructor(maxDepth = MAX_JSON_SORT_DEPTH) {
    super(`NOWPayments JSON payload exceeds maximum nesting depth (${maxDepth})`);
    this.name = 'NowPaymentsPayloadTooDeepError';
  }
}

export class NowPaymentsApiError extends Error {
  constructor(
    public readonly status: number,
    public readonly endpoint: string,
    public readonly responseMessage?: string
  ) {
    super(
      responseMessage
        ? `NOWPayments API [${status}] ${endpoint}: ${responseMessage}`
        : `NOWPayments API [${status}] ${endpoint}`
    );
    this.name = 'NowPaymentsApiError';
  }
}

const invoiceResponseSchema = z.object({
  id: z.union([z.string(), z.number()]).transform((v) => String(v)),
  order_id: z.string().nullable().optional(),
  order_description: z.string().nullable().optional(),
  price_amount: z
    .union([z.string(), z.number()])
    .refine(
      (v) => {
        const n = Number(v);
        return Number.isFinite(n) && n > 0;
      },
      { message: 'price_amount must be a finite positive number' }
    )
    .transform((v) => String(v)),
  price_currency: z.string(),
  pay_currency: z.string().nullable().optional(),
  invoice_url: z
    .string()
    .url()
    .refine(
      (v) => {
        try {
          return new URL(v).protocol === 'https:';
        } catch {
          return false;
        }
      },
      { message: 'invoice_url must use https protocol' }
    ),
  created_at: z.string().optional(),
  updated_at: z.string().optional(),
});

const paymentStatusResponseSchema = z.object({
  payment_id: z.union([z.string(), z.number()]).transform((v) => String(v)),
  invoice_id: z
    .union([z.string(), z.number()])
    .nullable()
    .optional()
    .transform((v) => (v === null || v === undefined ? null : String(v))),
  payment_status: z.string(),
  pay_address: z.string().nullable().optional(),
  price_amount: z
    .union([z.string(), z.number()])
    .transform((v) => Number(v))
    .refine((n) => Number.isFinite(n) && n > 0, {
      message: 'price_amount must be a finite positive number',
    }),
  price_currency: z.string(),
  pay_amount: z
    .union([z.string(), z.number()])
    .nullable()
    .optional()
    .transform((v) => (v === null || v === undefined ? null : String(v))),
  actually_paid: z
    .union([z.string(), z.number()])
    .nullable()
    .optional()
    .transform((v) => (v === null || v === undefined ? null : String(v))),
  pay_currency: z.string().nullable().optional(),
  order_id: z.string().nullable().optional(),
  order_description: z.string().nullable().optional(),
  outcome_amount: z
    .union([z.string(), z.number()])
    .nullable()
    .optional()
    .transform((v) => (v === null || v === undefined ? null : String(v))),
  outcome_currency: z.string().nullable().optional(),
});

const statusResponseSchema = z.object({
  message: z.string().optional(),
});

export interface CreateNowPaymentsInvoiceParams {
  apiKey: string;
  sandbox?: boolean;
  priceAmount: number;
  priceCurrency?: string;
  payCurrency?: string;
  orderId: string;
  orderDescription?: string;
  ipnCallbackUrl?: string;
  successUrl?: string;
  cancelUrl?: string;
  /** Lock the crypto quote against exchange-rate slippage during payment (default: true). */
  isFixedRate?: boolean;
}

export interface NowPaymentsInvoiceResult {
  id: string;
  invoiceUrl: string;
  orderId: string | null;
  priceAmount: string;
  priceCurrency: string;
  payCurrency: string | null;
}

export interface NowPaymentsPaymentDetail {
  paymentId: string;
  invoiceId: string | null;
  orderId: string | null;
  paymentStatus: string;
  priceAmount: number;
  priceCurrency: string;
  payCurrency: string | null;
  payAmount: string | null;
  actuallyPaid: string | null;
  outcomeAmount: string | null;
  outcomeCurrency: string | null;
}

/**
 * Recursively sort plain JSON object keys alphabetically as required by
 * NOWPayments' official IPN HMAC-SHA512 canonicalization specification.
 * Caps recursion depth and preserves `__proto__` safely as an own enumerable key.
 */
export function sortJsonKeysRecursively(value: unknown, depth = 0): unknown {
  if (depth > MAX_JSON_SORT_DEPTH) {
    throw new NowPaymentsPayloadTooDeepError(MAX_JSON_SORT_DEPTH);
  }
  if (Array.isArray(value)) {
    return value.map((item) => sortJsonKeysRecursively(item, depth + 1));
  }
  if (value !== null && typeof value === 'object') {
    const input = value as Record<string, unknown>;
    const sorted = Object.create(null) as Record<string, unknown>;
    for (const key of Object.keys(input).sort()) {
      Object.defineProperty(sorted, key, {
        value: sortJsonKeysRecursively(input[key], depth + 1),
        enumerable: true,
        writable: true,
        configurable: true,
      });
    }
    return sorted;
  }
  return value;
}

/** Compute the expected lowercase hex HMAC-SHA512 signature for a NOWPayments IPN payload. */
export function computeNowPaymentsSignature(
  payload: Record<string, unknown>,
  ipnSecret: string
): string {
  const canonicalJson = JSON.stringify(sortJsonKeysRecursively(payload));
  return crypto.createHmac('sha512', ipnSecret).update(canonicalJson, 'utf8').digest('hex');
}

/**
 * Verify NOWPayments `x-nowpayments-sig` header using timing-safe comparison.
 * Fails closed when secret, header, or payload object is missing, malformed, or too deep.
 */
export function verifyNowPaymentsSignature(
  payload: unknown,
  signatureHeader: string | string[] | undefined,
  ipnSecret: string | undefined
): boolean {
  if (!ipnSecret || !ipnSecret.trim()) return false;
  if (!payload || typeof payload !== 'object' || Array.isArray(payload)) return false;

  const rawSig = Array.isArray(signatureHeader) ? signatureHeader[0] : signatureHeader;
  if (typeof rawSig !== 'string') return false;
  const normalizedSig = rawSig.trim().toLowerCase();
  if (!/^[0-9a-f]{128}$/u.test(normalizedSig)) return false;

  let expected: string;
  try {
    expected = computeNowPaymentsSignature(
      payload as Record<string, unknown>,
      ipnSecret.trim()
    ).toLowerCase();
  } catch (err) {
    if (err instanceof NowPaymentsPayloadTooDeepError) {
      return false;
    }
    throw err;
  }

  const receivedBuf = Buffer.from(normalizedSig, 'utf8');
  const expectedBuf = Buffer.from(expected, 'utf8');
  if (receivedBuf.length !== expectedBuf.length) return false;
  return crypto.timingSafeEqual(receivedBuf, expectedBuf);
}

export class NowPaymentsCircuitOpenError extends Error {
  constructor(endpoint: string) {
    super(`NOWPayments API circuit breaker is open for ${endpoint}`);
    this.name = 'NowPaymentsCircuitOpenError';
  }
}

export interface NowPaymentsClientOptions {
  timeoutMs?: number;
  maxGetRetries?: number;
  baseBackoffMs?: number;
  circuitFailureThreshold?: number;
  circuitOpenCooldownMs?: number;
}

const RETRYABLE_NOWPAYMENTS_STATUSES = new Set([
  408, 429, 500, 502, 503, 504, 520, 521, 522, 523, 524,
]);

export class NowPaymentsClient {
  private readonly timeoutMs: number;
  private readonly maxGetRetries: number;
  private readonly baseBackoffMs: number;
  private readonly circuitFailureThreshold: number;
  private readonly circuitOpenCooldownMs: number;
  private circuitState: 'CLOSED' | 'OPEN' | 'HALF_OPEN' = 'CLOSED';
  private consecutiveFailures = 0;
  private circuitOpenedAt = 0;
  private halfOpenProbeInFlight = false;

  constructor(options: NowPaymentsClientOptions = {}) {
    this.timeoutMs = options.timeoutMs ?? 15_000;
    this.maxGetRetries = Math.max(0, Math.min(4, Math.trunc(options.maxGetRetries ?? 2)));
    this.baseBackoffMs = Math.max(0, Math.trunc(options.baseBackoffMs ?? 250));
    this.circuitFailureThreshold = Math.max(1, Math.trunc(options.circuitFailureThreshold ?? 3));
    this.circuitOpenCooldownMs = Math.max(
      1_000,
      Math.trunc(options.circuitOpenCooldownMs ?? 30_000)
    );
  }

  getCircuitState(): 'CLOSED' | 'OPEN' | 'HALF_OPEN' {
    if (
      this.circuitState === 'OPEN' &&
      Date.now() - this.circuitOpenedAt >= this.circuitOpenCooldownMs
    ) {
      return 'HALF_OPEN';
    }
    return this.circuitState;
  }

  isCircuitOpen(): boolean {
    return (
      this.circuitState === 'OPEN' && Date.now() - this.circuitOpenedAt < this.circuitOpenCooldownMs
    );
  }

  resetCircuitBreaker(): void {
    this.circuitState = 'CLOSED';
    this.consecutiveFailures = 0;
    this.circuitOpenedAt = 0;
    this.halfOpenProbeInFlight = false;
  }

  private acquireCircuitPermit(endpoint: string): boolean {
    if (this.circuitState === 'OPEN') {
      if (Date.now() - this.circuitOpenedAt < this.circuitOpenCooldownMs) {
        throw new NowPaymentsCircuitOpenError(endpoint);
      }
      this.circuitState = 'HALF_OPEN';
      this.halfOpenProbeInFlight = true;
      return true;
    }
    if (this.circuitState === 'HALF_OPEN') {
      if (this.halfOpenProbeInFlight) {
        throw new NowPaymentsCircuitOpenError(endpoint);
      }
      this.halfOpenProbeInFlight = true;
      return true;
    }
    return false;
  }

  private recordCircuitSuccess(): void {
    if (
      this.circuitState !== 'CLOSED' ||
      this.consecutiveFailures > 0 ||
      this.halfOpenProbeInFlight
    ) {
      this.resetCircuitBreaker();
    }
  }

  private recordCircuitFailure(): void {
    this.consecutiveFailures += 1;
    this.halfOpenProbeInFlight = false;
    if (
      this.consecutiveFailures >= this.circuitFailureThreshold ||
      this.circuitState === 'HALF_OPEN'
    ) {
      this.circuitState = 'OPEN';
      this.circuitOpenedAt = Date.now();
    }
  }

  private resolveBaseUrl(sandbox?: boolean): string {
    return sandbox ? NOWPAYMENTS_SANDBOX_BASE_URL : NOWPAYMENTS_PROD_BASE_URL;
  }

  async getApiStatus(sandbox = false): Promise<{ ok: boolean; message: string }> {
    const endpoint = '/v1/status';
    const url = `${this.resolveBaseUrl(sandbox)}${endpoint}`;
    const { response, text } = await this.fetchWithResilience(
      endpoint,
      url,
      {
        method: 'GET',
        headers: { Accept: 'application/json' },
      },
      true
    );
    if (!response.ok) {
      throw new NowPaymentsApiError(response.status, endpoint, extractErrorMessage(text));
    }
    const parsed = statusResponseSchema.safeParse(safeJsonParse(text));
    const message = parsed.success && parsed.data.message ? parsed.data.message : 'OK';
    return { ok: true, message };
  }

  /**
   * Verify that a configured NOWPayments API key authenticates cleanly against
   * a lightweight authenticated endpoint (`GET /v1/currencies?fixed_rate=true`).
   */
  async verifyApiKey(
    apiKey: string,
    sandbox = false
  ): Promise<{ ok: boolean; status: number; message: string }> {
    const cleanKey = apiKey.trim();
    if (!cleanKey) {
      return { ok: false, status: 0, message: 'API key is not configured' };
    }
    const endpoint = '/v1/currencies?fixed_rate=true';
    const url = `${this.resolveBaseUrl(sandbox)}${endpoint}`;
    const { response, text } = await this.fetchWithResilience(
      endpoint,
      url,
      {
        method: 'GET',
        headers: {
          Accept: 'application/json',
          'x-api-key': cleanKey,
        },
      },
      true
    );
    if (!response.ok) {
      return {
        ok: false,
        status: response.status,
        message: extractErrorMessage(text) ?? `HTTP ${response.status}`,
      };
    }
    return { ok: true, status: response.status, message: 'Authenticated' };
  }

  async createInvoice(params: CreateNowPaymentsInvoiceParams): Promise<NowPaymentsInvoiceResult> {
    const apiKey = params.apiKey.trim();
    if (!apiKey) {
      throw new Error('NOWPAYMENTS_API_KEY_MISSING');
    }

    const endpoint = '/v1/invoice';
    const url = `${this.resolveBaseUrl(params.sandbox)}${endpoint}`;
    const body: Record<string, unknown> = {
      price_amount: params.priceAmount,
      price_currency: (params.priceCurrency ?? 'usd').toLowerCase(),
      order_id: params.orderId,
      is_fixed_rate: params.isFixedRate ?? true,
      ...(params.payCurrency ? { pay_currency: params.payCurrency.toLowerCase() } : {}),
      ...(params.orderDescription ? { order_description: params.orderDescription } : {}),
      ...(params.ipnCallbackUrl ? { ipn_callback_url: params.ipnCallbackUrl } : {}),
      ...(params.successUrl ? { success_url: params.successUrl } : {}),
      ...(params.cancelUrl ? { cancel_url: params.cancelUrl } : {}),
    };

    // POST /v1/invoice is non-idempotent: protect via circuit breaker, never auto-retry.
    const { response, text } = await this.fetchWithResilience(
      endpoint,
      url,
      {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Accept: 'application/json',
          'x-api-key': apiKey,
        },
        body: JSON.stringify(body),
      },
      false
    );

    if (!response.ok) {
      logger.warn(
        { status: response.status, endpoint, sandbox: Boolean(params.sandbox) },
        'NOWPayments createInvoice returned non-OK HTTP status'
      );
      throw new NowPaymentsApiError(response.status, endpoint, extractErrorMessage(text));
    }

    const parsed = invoiceResponseSchema.safeParse(safeJsonParse(text));
    if (!parsed.success) {
      throw new NowPaymentsApiError(response.status, endpoint, 'Invalid invoice response payload');
    }

    return {
      id: parsed.data.id,
      invoiceUrl: parsed.data.invoice_url,
      orderId: parsed.data.order_id ?? params.orderId,
      priceAmount: parsed.data.price_amount,
      priceCurrency: parsed.data.price_currency,
      payCurrency: parsed.data.pay_currency ?? null,
    };
  }

  async getPaymentStatus(
    paymentId: string,
    apiKey: string,
    sandbox = false
  ): Promise<NowPaymentsPaymentDetail> {
    const cleanId = paymentId.trim();
    const cleanKey = apiKey.trim();
    if (!cleanId) throw new Error('NOWPAYMENTS_PAYMENT_ID_MISSING');
    if (!cleanKey) throw new Error('NOWPAYMENTS_API_KEY_MISSING');

    const endpoint = `/v1/payment/${encodeURIComponent(cleanId)}`;
    const url = `${this.resolveBaseUrl(sandbox)}${endpoint}`;

    const { response, text } = await this.fetchWithResilience(
      endpoint,
      url,
      {
        method: 'GET',
        headers: {
          Accept: 'application/json',
          'x-api-key': cleanKey,
        },
      },
      true
    );

    if (!response.ok) {
      logger.warn(
        { status: response.status, endpoint, sandbox },
        'NOWPayments getPaymentStatus returned non-OK HTTP status'
      );
      throw new NowPaymentsApiError(response.status, endpoint, extractErrorMessage(text));
    }

    const parsed = paymentStatusResponseSchema.safeParse(safeJsonParse(text));
    if (!parsed.success) {
      throw new NowPaymentsApiError(
        response.status,
        endpoint,
        'Invalid payment status response payload'
      );
    }

    return {
      paymentId: parsed.data.payment_id,
      invoiceId: parsed.data.invoice_id,
      orderId: parsed.data.order_id ?? null,
      paymentStatus: parsed.data.payment_status.trim().toLowerCase(),
      priceAmount: parsed.data.price_amount,
      priceCurrency: parsed.data.price_currency,
      payCurrency: parsed.data.pay_currency ?? null,
      payAmount: parsed.data.pay_amount,
      actuallyPaid: parsed.data.actually_paid,
      outcomeAmount: parsed.data.outcome_amount,
      outcomeCurrency: parsed.data.outcome_currency ?? null,
    };
  }

  /**
   * Execute HTTP request guarded by the circuit breaker, with bounded
   * exponential retry/backoff strictly for idempotent GET requests.
   */
  private async fetchWithResilience(
    endpoint: string,
    url: string,
    init: RequestInit,
    idempotentGet: boolean
  ): Promise<{ response: Response; text: string }> {
    const holdsHalfOpenProbe = this.acquireCircuitPermit(endpoint);
    const maxAttempts = idempotentGet ? this.maxGetRetries + 1 : 1;

    try {
      let lastNetworkError: unknown;
      for (let attempt = 0; attempt < maxAttempts; attempt += 1) {
        try {
          const result = await this.fetchTextWithTimeout(url, init);
          if (result.response.ok) {
            this.recordCircuitSuccess();
            return result;
          }
          const isRetryableStatus = RETRYABLE_NOWPAYMENTS_STATUSES.has(result.response.status);
          if (idempotentGet && isRetryableStatus && attempt + 1 < maxAttempts) {
            const backoffMs = this.computeRetryDelayMs(attempt, result.response);
            logger.warn(
              { status: result.response.status, endpoint, attempt: attempt + 1, backoffMs },
              'NOWPayments idempotent GET returned retryable status; backing off'
            );
            if (backoffMs > 0) {
              await new Promise((r) => setTimeout(r, backoffMs));
            }
            continue;
          }
          if (result.response.status >= 500) {
            this.recordCircuitFailure();
          } else {
            // 4xx (other than 408/5xx) confirms NOWPayments is reachable.
            this.recordCircuitSuccess();
          }
          return result;
        } catch (err) {
          lastNetworkError = err;
          const isOversize =
            err instanceof Error && err.message === 'NOWPAYMENTS_RESPONSE_TOO_LARGE';
          if (isOversize) {
            throw err;
          }
          if (idempotentGet && attempt + 1 < maxAttempts) {
            const backoffMs = this.computeRetryDelayMs(attempt);
            logger.warn(
              { err, endpoint, attempt: attempt + 1, backoffMs },
              'NOWPayments idempotent GET network failure; backing off'
            );
            if (backoffMs > 0) {
              await new Promise((r) => setTimeout(r, backoffMs));
            }
            continue;
          }
          this.recordCircuitFailure();
          throw err;
        }
      }
      this.recordCircuitFailure();
      throw lastNetworkError ?? new Error('NOWPAYMENTS_REQUEST_FAILED');
    } finally {
      if (holdsHalfOpenProbe) {
        this.halfOpenProbeInFlight = false;
      }
    }
  }

  private computeRetryDelayMs(attempt: number, response?: Response): number {
    const retryAfterHeader = response?.headers?.get?.('retry-after')?.trim();
    if (retryAfterHeader) {
      const seconds = Number(retryAfterHeader);
      if (Number.isFinite(seconds) && seconds >= 0) {
        return Math.min(3_000, Math.round(seconds * 1_000));
      }
    }
    if (this.baseBackoffMs <= 0) return 0;
    const exp = Math.min(2_000, this.baseBackoffMs * 2 ** attempt);
    const jitter = Math.floor(Math.random() * Math.min(100, exp));
    return exp + jitter;
  }

  /**
   * Bound BOTH connection/headers AND full response body read under the same
   * AbortController timeout, disallow redirects, and cap response size at 2 MiB.
   */
  private async fetchTextWithTimeout(
    url: string,
    init: RequestInit
  ): Promise<{ response: Response; text: string }> {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), this.timeoutMs);
    try {
      const response = await fetch(url, {
        ...init,
        redirect: 'error',
        signal: controller.signal,
      });
      const text = await readBoundedResponseText(response, MAX_RESPONSE_BYTES);
      return { response, text };
    } finally {
      clearTimeout(timer);
    }
  }
}

async function readBoundedResponseText(response: Response, maxBytes: number): Promise<string> {
  const contentLengthHeader = response.headers?.get?.('content-length');
  if (contentLengthHeader) {
    const declaredLength = Number(contentLengthHeader);
    if (Number.isFinite(declaredLength) && declaredLength > maxBytes) {
      await response.body?.cancel?.().catch(() => undefined);
      throw new Error('NOWPAYMENTS_RESPONSE_TOO_LARGE');
    }
  }

  if (response.body && typeof response.body.getReader === 'function') {
    const reader = response.body.getReader();
    const chunks: Uint8Array[] = [];
    let totalBytes = 0;
    try {
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        if (value) {
          totalBytes += value.byteLength;
          if (totalBytes > maxBytes) {
            await reader.cancel().catch(() => undefined);
            throw new Error('NOWPAYMENTS_RESPONSE_TOO_LARGE');
          }
          chunks.push(value);
        }
      }
    } finally {
      reader.releaseLock();
    }
    return Buffer.concat(chunks).toString('utf8');
  }

  const text = await response.text();
  if (Buffer.byteLength(text, 'utf8') > maxBytes) {
    throw new Error('NOWPAYMENTS_RESPONSE_TOO_LARGE');
  }
  return text;
}

function safeJsonParse(raw: string): unknown {
  try {
    return JSON.parse(raw);
  } catch {
    return null;
  }
}

function extractErrorMessage(raw: string): string | undefined {
  const parsed = safeJsonParse(raw);
  if (parsed && typeof parsed === 'object') {
    const rec = parsed as Record<string, unknown>;
    if (typeof rec.message === 'string' && rec.message.trim()) {
      return rec.message.trim().slice(0, 200);
    }
    if (typeof rec.error === 'string' && rec.error.trim()) {
      return rec.error.trim().slice(0, 200);
    }
  }
  const trimmed = raw.trim();
  return trimmed ? trimmed.slice(0, 200) : undefined;
}
