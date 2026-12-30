/**
 * ExchangeRateClient — Fetches live USDT/Toman market rate with TTL caching,
 * singleflight concurrency deduplication, failure backoff, ±35% deviation guard,
 * sanity bounds, and multi-source fallback for NOWPayments USD conversion.
 */
import { logger } from './logger.js';
import { readResponseTextWithLimit } from './rebeccaBaseUrl.js';

export interface LiveUsdRateResult {
  rateToman: number;
  provider: string;
  fetchedAt: Date;
}

export interface ExchangeRateClientOptions {
  cacheTtlMs?: number;
  timeoutMs?: number;
  /** Backoff duration after all upstream providers fail (default: 2 minutes). */
  failureBackoffMs?: number;
  /** Maximum allowed fractional deviation from last known valid rate / anchor (default: 0.35 = ±35%). */
  maxDeviationRatio?: number;
  /** Optional anchor rate (Toman/USD) used as deviation baseline when cache is cold. */
  anchorRateToman?: number;
}

const MIN_SANE_RATE_TOMAN = 10_000;
const MAX_SANE_RATE_TOMAN = 5_000_000;
const DEFAULT_CACHE_TTL_MS = 5 * 60 * 1000; // 5 minutes
const DEFAULT_TIMEOUT_MS = 6_000;
const DEFAULT_FAILURE_BACKOFF_MS = 2 * 60 * 1000; // 2 minutes
const DEFAULT_STALE_MAX_AGE_MS = 60 * 60 * 1000; // 1 hour
const DEFAULT_MAX_DEVIATION_RATIO = 0.35; // ±35%
const MAX_EXCHANGE_RATE_RESPONSE_BYTES = 5 * 1024 * 1024; // 5 MiB

function isSaneTomanRate(rate: number): boolean {
  return Number.isSafeInteger(rate) && rate >= MIN_SANE_RATE_TOMAN && rate <= MAX_SANE_RATE_TOMAN;
}

export class ExchangeRateClient {
  private cached: { value: LiveUsdRateResult; expiresAtMs: number } | null = null;
  private failureBackoffUntilMs = 0;
  private inFlight: Promise<LiveUsdRateResult | null> | null = null;
  private readonly cacheTtlMs: number;
  private readonly timeoutMs: number;
  private readonly failureBackoffMs: number;
  private readonly maxDeviationRatio: number;
  private readonly anchorRateToman: number | null;

  constructor(options: ExchangeRateClientOptions = {}) {
    this.cacheTtlMs = options.cacheTtlMs ?? DEFAULT_CACHE_TTL_MS;
    this.timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
    this.failureBackoffMs = options.failureBackoffMs ?? DEFAULT_FAILURE_BACKOFF_MS;
    this.maxDeviationRatio =
      options.maxDeviationRatio !== undefined &&
      Number.isFinite(options.maxDeviationRatio) &&
      options.maxDeviationRatio > 0
        ? options.maxDeviationRatio
        : DEFAULT_MAX_DEVIATION_RATIO;
    this.anchorRateToman =
      options.anchorRateToman !== undefined && isSaneTomanRate(options.anchorRateToman)
        ? options.anchorRateToman
        : null;
  }

  clearCache(): void {
    this.cached = null;
    this.failureBackoffUntilMs = 0;
    this.inFlight = null;
  }

  private getValidStaleCache(
    nowMs: number,
    maxStaleAgeMs = DEFAULT_STALE_MAX_AGE_MS
  ): LiveUsdRateResult | null {
    const safeMaxAge =
      Number.isFinite(maxStaleAgeMs) && maxStaleAgeMs > 0
        ? maxStaleAgeMs
        : DEFAULT_STALE_MAX_AGE_MS;
    if (this.cached && nowMs - this.cached.value.fetchedAt.getTime() <= safeMaxAge) {
      return this.cached.value;
    }
    return null;
  }

  /**
   * Fetch live USDT/Toman rate from Iranian market tickers with:
   * - 5-minute positive TTL caching
   * - Singleflight deduplication of concurrent fetches
   * - 2-minute negative/stale backoff after total upstream timeout/failure
   * - ±35% deviation circuit-breaker guard against last known valid rate or anchor
   */
  async fetchUsdTomanRate(
    options: { forceRefresh?: boolean; anchorRateToman?: number; maxStaleAgeMs?: number } = {}
  ): Promise<LiveUsdRateResult | null> {
    const now = Date.now();
    const forceRefresh = Boolean(options.forceRefresh);
    const maxStaleAgeMs = options.maxStaleAgeMs ?? DEFAULT_STALE_MAX_AGE_MS;

    if (!forceRefresh && this.cached && now < this.cached.expiresAtMs) {
      if (now - this.cached.value.fetchedAt.getTime() <= maxStaleAgeMs) {
        return this.cached.value;
      }
    }

    if (!forceRefresh && now < this.failureBackoffUntilMs) {
      return this.getValidStaleCache(now, maxStaleAgeMs);
    }

    if (this.inFlight) {
      const result = await this.inFlight;
      if (!result) return null;
      return Date.now() - result.fetchedAt.getTime() <= maxStaleAgeMs ? result : null;
    }

    // Only use cached rate as circuit-breaker baseline while it is still within
    // the valid stale window; an expired cache must never permanently lock out
    // pricing after a real >35% market move or prolonged downtime.
    const validBaselineCache = this.getValidStaleCache(now, maxStaleAgeMs);
    const baselineRate =
      validBaselineCache?.rateToman ??
      (options.anchorRateToman !== undefined && isSaneTomanRate(options.anchorRateToman)
        ? options.anchorRateToman
        : this.anchorRateToman);

    const run = this.fetchFromUpstream(baselineRate, maxStaleAgeMs).finally(() => {
      if (this.inFlight === run) {
        this.inFlight = null;
      }
    });
    this.inFlight = run;
    return run;
  }

  private async fetchFromUpstream(
    baselineRate: number | null,
    maxStaleAgeMs = DEFAULT_STALE_MAX_AGE_MS
  ): Promise<LiveUsdRateResult | null> {
    const providers: Array<{ name: string; run: () => Promise<number | null> }> = [
      { name: 'nobitex', run: () => this.fetchNobitexUsdtToman() },
      { name: 'wallex', run: () => this.fetchWallexUsdtToman() },
      { name: 'tgju', run: () => this.fetchTgjuUsdtToman() },
    ];
    const deviationRejected: Array<{ name: string; rate: number }> = [];

    for (const provider of providers) {
      try {
        const rate = await provider.run();
        if (rate !== null && isSaneTomanRate(rate)) {
          if (baselineRate !== null) {
            const deviation = Math.abs(rate - baselineRate) / baselineRate;
            if (deviation > this.maxDeviationRatio) {
              deviationRejected.push({ name: provider.name, rate });
              logger.warn(
                {
                  provider: provider.name,
                  rate,
                  baselineRate,
                  deviationRatio: Number(deviation.toFixed(4)),
                  maxDeviationRatio: this.maxDeviationRatio,
                },
                'Exchange rate provider rejected by deviation circuit breaker; trying next source'
              );
              continue;
            }
          }

          const completedAtMs = Date.now();
          const result: LiveUsdRateResult = {
            rateToman: rate,
            provider: provider.name,
            fetchedAt: new Date(completedAtMs),
          };
          this.cached = { value: result, expiresAtMs: completedAtMs + this.cacheTtlMs };
          this.failureBackoffUntilMs = 0;
          return result;
        }
      } catch (err) {
        logger.debug(
          { provider: provider.name, err: err instanceof Error ? err.message : String(err) },
          'Exchange rate provider fetch failed; trying next source'
        );
      }
    }

    // Cross-provider consensus override: if >=2 independent exchanges agree within
    // 10% on a new market rate outside the old ±35% baseline, accept the consensus
    // so genuine macro currency swings never deadlock USD pricing.
    if (deviationRejected.length >= 2) {
      for (let i = 0; i < deviationRejected.length; i++) {
        for (let j = i + 1; j < deviationRejected.length; j++) {
          const a = deviationRejected[i]!;
          const b = deviationRejected[j]!;
          const spread = Math.abs(a.rate - b.rate) / Math.min(a.rate, b.rate);
          if (spread <= 0.1) {
            const completedAtMs = Date.now();
            const consensusRate = Math.round((a.rate + b.rate) / 2);
            const result: LiveUsdRateResult = {
              rateToman: consensusRate,
              provider: `${a.name}+${b.name}`,
              fetchedAt: new Date(completedAtMs),
            };
            logger.warn(
              {
                providers: [a.name, b.name],
                rates: [a.rate, b.rate],
                consensusRate,
                previousBaseline: baselineRate,
              },
              'Exchange rate accepted via multi-provider consensus after >35% market move'
            );
            this.cached = { value: result, expiresAtMs: completedAtMs + this.cacheTtlMs };
            this.failureBackoffUntilMs = 0;
            return result;
          }
        }
      }
    }

    const completedAtMs = Date.now();
    this.failureBackoffUntilMs = completedAtMs + this.failureBackoffMs;
    return this.getValidStaleCache(completedAtMs, maxStaleAgeMs);
  }

  private async fetchNobitexUsdtToman(): Promise<number | null> {
    const res = await this.fetchJson(
      'https://apiv2.nobitex.ir/market/stats?srcCurrency=usdt&dstCurrency=rls'
    );
    if (!res || typeof res !== 'object') return null;
    const stats = (
      res as {
        stats?: Record<string, { latest?: unknown; bestSell?: unknown; mark?: unknown }>;
      }
    ).stats?.['usdt-rls'];
    const rawRial = Number(stats?.latest ?? stats?.bestSell ?? stats?.mark);
    if (!Number.isFinite(rawRial) || rawRial <= 0) return null;
    return Math.round(rawRial / 10);
  }

  private async fetchWallexUsdtToman(): Promise<number | null> {
    const res = await this.fetchJson('https://api.wallex.ir/v1/markets');
    if (!res || typeof res !== 'object') return null;
    const symbols = (
      res as { result?: { symbols?: Record<string, { stats?: { lastPrice?: unknown } }> } }
    ).result?.symbols;
    const rawToman = Number(
      symbols?.USDTTMN?.stats?.lastPrice ?? symbols?.USDTIRT?.stats?.lastPrice
    );
    if (!Number.isFinite(rawToman) || rawToman <= 0) return null;
    return Math.round(rawToman);
  }

  private async fetchTgjuUsdtToman(): Promise<number | null> {
    const res = await this.fetchJson('https://call.tgju.org/ajax.json');
    if (!res || typeof res !== 'object') return null;
    const current = (res as { current?: Record<string, { p?: unknown }> }).current;
    const rawStr = current?.['crypto-tether-irr']?.p ?? current?.price_dollar_rl?.p;
    if (typeof rawStr !== 'string' && typeof rawStr !== 'number') return null;
    const rawRial = Number(String(rawStr).replace(/,/g, '').trim());
    if (!Number.isFinite(rawRial) || rawRial <= 0) return null;
    return Math.round(rawRial / 10);
  }

  private async fetchJson(url: string): Promise<unknown> {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), this.timeoutMs);
    try {
      const response = await fetch(url, {
        method: 'GET',
        redirect: 'error',
        headers: {
          Accept: 'application/json',
          'User-Agent': 'RebeccaSellBot/1.0',
        },
        signal: controller.signal,
      });
      if (!response.ok) {
        await response.body?.cancel?.().catch(() => {});
        return null;
      }
      const text = await readResponseTextWithLimit(response, MAX_EXCHANGE_RATE_RESPONSE_BYTES);
      return JSON.parse(text) as unknown;
    } finally {
      clearTimeout(timer);
    }
  }
}
