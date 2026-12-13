import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  computeNowPaymentsSignature,
  NowPaymentsApiError,
  NowPaymentsClient,
  sortJsonKeysRecursively,
  verifyNowPaymentsSignature,
} from '../../src/infra/NowPaymentsClient.js';
import { ExchangeRateClient } from '../../src/infra/ExchangeRateClient.js';

describe('NowPaymentsClient & Signature Verification', () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('recursively sorts object keys and verifies HMAC-SHA512 IPN signatures in constant time', () => {
    const secret = 'ipn_secret_super_strong_key_123';
    const payloadA = {
      payment_status: 'finished',
      payment_id: 987654321,
      order_id: 'po_123_abc',
      nested: { z: 1, a: [{ d: 4, b: 2 }, null] },
    };
    const payloadB = {
      nested: { a: [{ b: 2, d: 4 }, null], z: 1 },
      order_id: 'po_123_abc',
      payment_id: 987654321,
      payment_status: 'finished',
    };

    expect(JSON.stringify(sortJsonKeysRecursively(payloadA))).toBe(
      JSON.stringify(sortJsonKeysRecursively(payloadB))
    );

    const sig = computeNowPaymentsSignature(payloadA, secret);
    expect(sig).toMatch(/^[a-f0-9]{128}$/u);
    expect(verifyNowPaymentsSignature(payloadB, sig, secret)).toBe(true);
    expect(verifyNowPaymentsSignature(payloadB, sig.toUpperCase(), secret)).toBe(true);
    expect(verifyNowPaymentsSignature(payloadB, sig, 'wrong_secret')).toBe(false);
    expect(verifyNowPaymentsSignature({ ...payloadB, payment_status: 'failed' }, sig, secret)).toBe(
      false
    );
    expect(verifyNowPaymentsSignature(payloadB, 'not_hex_at_all', secret)).toBe(false);
    expect(verifyNowPaymentsSignature(payloadB, undefined, secret)).toBe(false);
    expect(verifyNowPaymentsSignature(payloadB, sig, '')).toBe(false);
  });

  it('creates invoices against live and sandbox endpoints and validates response', async () => {
    const fetchMock = vi.fn().mockResolvedValue(
      new Response(
        JSON.stringify({
          id: 55443322,
          invoice_url: 'https://nowpayments.io/payment/?iid=55443322',
          order_id: 'po_1_abcd',
          price_amount: 12.5,
          price_currency: 'usd',
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } }
      )
    );
    vi.stubGlobal('fetch', fetchMock);

    const client = new NowPaymentsClient();
    const invoice = await client.createInvoice({
      apiKey: 'np_live_key_123456',
      sandbox: true,
      priceAmount: 12.5,
      priceCurrency: 'usd',
      orderId: 'po_1_abcd',
      orderDescription: 'Wallet top-up',
      ipnCallbackUrl: 'https://bot.example.com/api/webhooks/nowpayments',
    });

    expect(invoice).toEqual({
      id: '55443322',
      invoiceUrl: 'https://nowpayments.io/payment/?iid=55443322',
      orderId: 'po_1_abcd',
      priceAmount: '12.5',
      priceCurrency: 'usd',
      payCurrency: null,
    });

    expect(fetchMock).toHaveBeenCalledTimes(1);
    const [url, init] = fetchMock.mock.calls[0]!;
    expect(url).toBe('https://api-sandbox.nowpayments.io/v1/invoice');
    expect((init.headers as Record<string, string>)['x-api-key']).toBe('np_live_key_123456');
  });

  it('fetches authoritative payment status and throws NowPaymentsApiError on HTTP failure', async () => {
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(
        new Response(
          JSON.stringify({
            payment_id: 778899,
            invoice_id: 55443322,
            order_id: 'po_1_abcd',
            payment_status: 'finished',
            pay_currency: 'usdttrc20',
            pay_amount: 12.5,
            actually_paid: 12.5,
            price_amount: 12.5,
            price_currency: 'usd',
          }),
          { status: 200 }
        )
      )
      .mockResolvedValueOnce(
        new Response(JSON.stringify({ message: 'Invalid API key' }), { status: 403 })
      );
    vi.stubGlobal('fetch', fetchMock);

    const client = new NowPaymentsClient();
    const detail = await client.getPaymentStatus('778899', 'np_live_key_123456', false);
    expect(detail).toMatchObject({
      paymentId: '778899',
      invoiceId: '55443322',
      orderId: 'po_1_abcd',
      paymentStatus: 'finished',
      payCurrency: 'usdttrc20',
      actuallyPaid: '12.5',
    });

    await expect(client.getPaymentStatus('778899', 'bad_key', false)).rejects.toBeInstanceOf(
      NowPaymentsApiError
    );
  });

  it('verifies NOWPayments API key via authenticated /v1/currencies endpoint (200 OK vs 403 invalid)', async () => {
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(
        new Response(JSON.stringify({ currencies: ['usdttrc20', 'trx', 'btc'] }), { status: 200 })
      )
      .mockResolvedValueOnce(
        new Response(JSON.stringify({ message: 'Invalid API key' }), { status: 403 })
      )
      .mockRejectedValueOnce(new Error('network timeout'));
    vi.stubGlobal('fetch', fetchMock);

    const client = new NowPaymentsClient();
    const okRes = await client.verifyApiKey('np_valid_key_123', true);
    expect(okRes).toMatchObject({ ok: true, status: 200 });
    expect(fetchMock.mock.calls[0]?.[0]).toBe(
      'https://api-sandbox.nowpayments.io/v1/currencies?fixed_rate=true'
    );
    expect((fetchMock.mock.calls[0]?.[1]?.headers as Record<string, string>)['x-api-key']).toBe(
      'np_valid_key_123'
    );

    const badRes = await client.verifyApiKey('np_bad_key', false);
    expect(badRes).toEqual({ ok: false, status: 403, message: 'Invalid API key' });

    await expect(client.verifyApiKey('np_valid_key_123', false)).rejects.toThrow('network timeout');
  });
});

describe('ExchangeRateClient', () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('parses Nobitex market stats Rial rate, caches result, and falls back to Wallex USDTTMN and TGJU', async () => {
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(
        new Response(
          JSON.stringify({
            status: 'ok',
            stats: { 'usdt-rls': { latest: '2727990', bestSell: '2728000' } },
          }),
          { status: 200 }
        )
      )
      .mockRejectedValueOnce(new Error('nobitex timeout'))
      .mockResolvedValueOnce(
        new Response(
          JSON.stringify({
            result: { symbols: { USDTTMN: { stats: { lastPrice: '271389.0000' } } } },
          }),
          { status: 200 }
        )
      )
      .mockRejectedValueOnce(new Error('nobitex down'))
      .mockRejectedValueOnce(new Error('wallex down'))
      .mockResolvedValueOnce(
        new Response(
          JSON.stringify({
            current: { 'crypto-tether-irr': { p: '2,715,220' } },
          }),
          { status: 200 }
        )
      );
    vi.stubGlobal('fetch', fetchMock);

    const client = new ExchangeRateClient();
    const first = await client.fetchUsdTomanRate();
    expect(first).toMatchObject({ rateToman: 272_799, provider: 'nobitex' });

    // Cached second call does not trigger fetch
    const cached = await client.fetchUsdTomanRate();
    expect(cached?.rateToman).toBe(272_799);
    expect(fetchMock).toHaveBeenCalledTimes(1);

    // Forced refresh fails Nobitex -> succeeds via Wallex USDTTMN
    const refreshed = await client.fetchUsdTomanRate({ forceRefresh: true });
    expect(refreshed).toMatchObject({ rateToman: 271_389, provider: 'wallex' });

    // Forced refresh fails Nobitex & Wallex -> succeeds via TGJU
    const tgjuFallback = await client.fetchUsdTomanRate({ forceRefresh: true });
    expect(tgjuFallback).toMatchObject({ rateToman: 271_522, provider: 'tgju' });
  });

  it('returns null when cold and all live providers fail or return out-of-bounds prices', async () => {
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(
        new Response(JSON.stringify({ status: 'ok', stats: { 'usdt-rls': { latest: '50' } } }), {
          status: 200,
        })
      )
      .mockResolvedValueOnce(new Response('bad gateway', { status: 502 }))
      .mockResolvedValueOnce(new Response('service unavailable', { status: 503 }));
    vi.stubGlobal('fetch', fetchMock);

    const client = new ExchangeRateClient();
    expect(await client.fetchUsdTomanRate()).toBeNull();
  });

  it('coalesces concurrent fetches via singleflight deduplication', async () => {
    let resolveFetch!: (res: Response) => void;
    const fetchMock = vi.fn(
      () =>
        new Promise<Response>((resolve) => {
          resolveFetch = resolve;
        })
    );
    vi.stubGlobal('fetch', fetchMock);

    const client = new ExchangeRateClient();
    const pending = Promise.all([
      client.fetchUsdTomanRate(),
      client.fetchUsdTomanRate(),
      client.fetchUsdTomanRate(),
      client.fetchUsdTomanRate(),
      client.fetchUsdTomanRate(),
    ]);

    // Only a single upstream HTTP call must be dispatched for all 5 concurrent callers
    expect(fetchMock).toHaveBeenCalledTimes(1);
    resolveFetch(
      new Response(JSON.stringify({ status: 'ok', stats: { 'usdt-rls': { latest: '1100000' } } }), {
        status: 200,
      })
    );

    const results = await pending;
    expect(results).toHaveLength(5);
    for (const r of results) {
      expect(r).toMatchObject({ rateToman: 110_000, provider: 'nobitex' });
    }
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it('applies 2-minute failure/stale backoff after upstream timeouts and allows forceRefresh override', async () => {
    vi.useFakeTimers();
    try {
      const startTime = new Date('2026-12-01T10:00:00Z');
      vi.setSystemTime(startTime);

      const fetchMock = vi
        .fn()
        // Initial warm fetch succeeds
        .mockResolvedValueOnce(
          new Response(
            JSON.stringify({ status: 'ok', stats: { 'usdt-rls': { latest: '1000000' } } }),
            { status: 200 }
          )
        )
        // After 5m TTL expires, all 3 providers fail
        .mockRejectedValueOnce(new Error('nobitex timeout'))
        .mockRejectedValueOnce(new Error('wallex timeout'))
        .mockRejectedValueOnce(new Error('tgju timeout'))
        // Explicit forceRefresh recovers
        .mockResolvedValueOnce(
          new Response(
            JSON.stringify({ status: 'ok', stats: { 'usdt-rls': { latest: '1020000' } } }),
            { status: 200 }
          )
        );
      vi.stubGlobal('fetch', fetchMock);

      const client = new ExchangeRateClient({
        cacheTtlMs: 5 * 60_000,
        failureBackoffMs: 2 * 60_000,
      });

      const warm = await client.fetchUsdTomanRate();
      expect(warm?.rateToman).toBe(100_000);
      expect(fetchMock).toHaveBeenCalledTimes(1);

      // Advance past 5m TTL -> attempts all 3 providers, falls back to stale cache, engages 2m backoff
      vi.advanceTimersByTime(6 * 60_000);
      const staleAfterFailure = await client.fetchUsdTomanRate();
      expect(staleAfterFailure?.rateToman).toBe(100_000);
      expect(fetchMock).toHaveBeenCalledTimes(4);

      // Subsequent calls within 2m backoff return stale cache IMMEDIATELY with 0 upstream HTTP calls
      vi.advanceTimersByTime(60_000);
      const backedOff = await client.fetchUsdTomanRate();
      expect(backedOff?.rateToman).toBe(100_000);
      expect(fetchMock).toHaveBeenCalledTimes(4);

      // forceRefresh bypasses negative backoff and fetches fresh live rate
      const forced = await client.fetchUsdTomanRate({ forceRefresh: true });
      expect(forced?.rateToman).toBe(102_000);
      expect(fetchMock).toHaveBeenCalledTimes(5);

      // Cold-cache failure also engages 2m negative backoff returning null with 0 retries
      client.clearCache();
      fetchMock
        .mockRejectedValueOnce(new Error('down'))
        .mockRejectedValueOnce(new Error('down'))
        .mockRejectedValueOnce(new Error('down'))
        .mockResolvedValueOnce(
          new Response(
            JSON.stringify({ status: 'ok', stats: { 'usdt-rls': { latest: '1030000' } } }),
            { status: 200 }
          )
        );
      expect(await client.fetchUsdTomanRate()).toBeNull();
      expect(fetchMock).toHaveBeenCalledTimes(8);
      // 30s later: still in backoff -> returns null without calling fetch
      vi.advanceTimersByTime(30_000);
      expect(await client.fetchUsdTomanRate()).toBeNull();
      expect(fetchMock).toHaveBeenCalledTimes(8);
      // After 2m backoff elapses -> retries upstream and succeeds
      vi.advanceTimersByTime(2 * 60_000);
      const recovered = await client.fetchUsdTomanRate();
      expect(recovered?.rateToman).toBe(103_000);
      expect(fetchMock).toHaveBeenCalledTimes(9);
    } finally {
      vi.useRealTimers();
    }
  });

  it('rejects providers exceeding ±35% deviation circuit breaker against last valid rate or anchor', async () => {
    const fetchMock = vi
      .fn()
      // 1. Cold start with anchor 100,000: Nobitex spikes +50% (150,000) -> rejected; Wallex 110,000 (+10%) -> accepted
      .mockResolvedValueOnce(
        new Response(
          JSON.stringify({ status: 'ok', stats: { 'usdt-rls': { latest: '1500000' } } }),
          { status: 200 }
        )
      )
      .mockResolvedValueOnce(
        new Response(
          JSON.stringify({
            result: { symbols: { USDTTMN: { stats: { lastPrice: '110000' } } } },
          }),
          { status: 200 }
        )
      )
      // 2. Refresh against warm lastValidRate (110,000): Nobitex crashes -50% (55,000) -> rejected; Wallex spikes +80% (198,000) -> rejected; TGJU 115,000 (+4.5%) -> accepted
      .mockResolvedValueOnce(
        new Response(
          JSON.stringify({ status: 'ok', stats: { 'usdt-rls': { latest: '550000' } } }),
          { status: 200 }
        )
      )
      .mockResolvedValueOnce(
        new Response(
          JSON.stringify({
            result: { symbols: { USDTTMN: { stats: { lastPrice: '198000' } } } },
          }),
          { status: 200 }
        )
      )
      .mockResolvedValueOnce(
        new Response(
          JSON.stringify({
            current: { 'crypto-tether-irr': { p: '1,150,000' } },
          }),
          { status: 200 }
        )
      )
      // 3. All providers wildly deviate (>35%) from 115,000 -> rejected, falls back to stale cache (115,000)
      .mockResolvedValueOnce(
        new Response(
          JSON.stringify({ status: 'ok', stats: { 'usdt-rls': { latest: '3000000' } } }),
          { status: 200 }
        )
      )
      .mockResolvedValueOnce(
        new Response(
          JSON.stringify({
            result: { symbols: { USDTTMN: { stats: { lastPrice: '40000' } } } },
          }),
          { status: 200 }
        )
      )
      .mockResolvedValueOnce(
        new Response(
          JSON.stringify({
            current: { 'crypto-tether-irr': { p: '2,500,000' } },
          }),
          { status: 200 }
        )
      );
    vi.stubGlobal('fetch', fetchMock);

    const client = new ExchangeRateClient({ anchorRateToman: 100_000 });
    const first = await client.fetchUsdTomanRate();
    expect(first).toMatchObject({ rateToman: 110_000, provider: 'wallex' });

    const second = await client.fetchUsdTomanRate({ forceRefresh: true });
    expect(second).toMatchObject({ rateToman: 115_000, provider: 'tgju' });

    const third = await client.fetchUsdTomanRate({ forceRefresh: true });
    expect(third).toMatchObject({ rateToman: 115_000, provider: 'tgju' });
  });
});
