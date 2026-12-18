import { afterEach, describe, expect, it } from 'vitest';
import {
  extractBasePathFromUrl,
  formatWebAppLaunchUrl,
  getCookiePath,
  joinBasePath,
  normalizeBasePath,
  stripBasePath,
  tryNormalizeBasePath,
} from '../../src/infra/appBasePath.js';
import {
  getAppBasePath,
  getAppBaseUrl,
  normalizeClientBasePath,
  withBasePath,
} from '../../webapp/src/shared/lib/basePath.js';
import { buildSmartConnectHandoffUrl } from '../../webapp/src/shared/lib/deepLinks.js';

describe('appBasePath — backend subpath normalization, joining, stripping & cookie isolation', () => {
  it('normalizes root and valid subpaths cleanly', () => {
    expect(normalizeBasePath(undefined)).toBe('');
    expect(normalizeBasePath(null)).toBe('');
    expect(normalizeBasePath('')).toBe('');
    expect(normalizeBasePath('   ')).toBe('');
    expect(normalizeBasePath('/')).toBe('');
    expect(normalizeBasePath('/bot1a2b3c4d5e6f')).toBe('/bot1a2b3c4d5e6f');
    expect(normalizeBasePath('/bot1a2b3c4d5e6f/')).toBe('/bot1a2b3c4d5e6f');
    expect(normalizeBasePath('bot1a2b3c4d5e6f///')).toBe('/bot1a2b3c4d5e6f');
    expect(normalizeBasePath('/apps/bot_1.v2-test/')).toBe('/apps/bot_1.v2-test');
  });

  it('rejects traversal, double slashes, query/hash, percent-encoding, whitespace, and unsafe characters', () => {
    const invalidPaths = [
      '/..',
      '/bot/../admin',
      '/./bot',
      '/bot//sub',
      '/bot\\admin',
      '/bot?foo=bar',
      '/bot#frag',
      '/bot%2fadmin',
      '/bot name',
      '/bot<script>',
      '/bot"quote',
      `/bot\x00null`,
      `/${'a'.repeat(130)}`,
    ];
    for (const bad of invalidPaths) {
      expect(() => normalizeBasePath(bad), `expected "${bad}" to throw`).toThrow(
        'Invalid APP_BASE_PATH'
      );
      expect(tryNormalizeBasePath(bad)).toBeNull();
    }
  });

  it('extracts base paths from URLs and rejects raw traversal payloads', () => {
    expect(extractBasePathFromUrl(undefined)).toBe('');
    expect(extractBasePathFromUrl('')).toBe('');
    expect(extractBasePathFromUrl('https://example.com')).toBe('');
    expect(extractBasePathFromUrl('https://example.com/')).toBe('');
    expect(extractBasePathFromUrl('https://example.com/bot1a2b3c4d5e6f')).toBe('/bot1a2b3c4d5e6f');
    expect(extractBasePathFromUrl('https://example.com/bot1a2b3c4d5e6f/?tab=shop')).toBe(
      '/bot1a2b3c4d5e6f'
    );
    expect(() => extractBasePathFromUrl('https://example.com/bot/../admin')).toThrow(
      'Invalid APP_BASE_PATH'
    );
  });

  it('joins base paths without duplicating prefixes', () => {
    expect(joinBasePath('', '/webhook')).toBe('/webhook');
    expect(joinBasePath('', '/')).toBe('/');
    expect(joinBasePath('/bot1a2b3c4d5e6f', '/webhook')).toBe('/bot1a2b3c4d5e6f/webhook');
    expect(joinBasePath('/bot1a2b3c4d5e6f', 'webhook')).toBe('/bot1a2b3c4d5e6f/webhook');
    expect(joinBasePath('/bot1a2b3c4d5e6f', '/bot1a2b3c4d5e6f/webhook')).toBe(
      '/bot1a2b3c4d5e6f/webhook'
    );
    expect(joinBasePath('/bot1a2b3c4d5e6f', '/bot1a2b3c4d5e6f')).toBe('/bot1a2b3c4d5e6f');
    expect(joinBasePath('/bot1a2b3c4d5e6f', '/')).toBe('/bot1a2b3c4d5e6f/');
  });

  it('strips active base paths cleanly for subpath-agnostic route matching', () => {
    expect(stripBasePath('', '/api/health?x=1')).toBe('/api/health');
    expect(stripBasePath('/bot1a2b3c4d5e6f', '/bot1a2b3c4d5e6f')).toBe('/');
    expect(stripBasePath('/bot1a2b3c4d5e6f', '/bot1a2b3c4d5e6f/')).toBe('/');
    expect(stripBasePath('/bot1a2b3c4d5e6f', '/bot1a2b3c4d5e6f/api/webhooks/forapp?a=1')).toBe(
      '/api/webhooks/forapp'
    );
    expect(stripBasePath('/bot1a2b3c4d5e6f', '/healthz')).toBe('/healthz');
  });

  it('produces isolated cookie Path values for root vs subpath deployments', () => {
    expect(getCookiePath('')).toBe('/');
    expect(getCookiePath('/')).toBe('/');
    expect(getCookiePath('/bot1a2b3c4d5e6f')).toBe('/bot1a2b3c4d5e6f/');
    expect(getCookiePath('/bot1a2b3c4d5e6f/')).toBe('/bot1a2b3c4d5e6f/');
  });

  it('formats Mini App launch URLs with a trailing slash for non-root subpaths only', () => {
    expect(formatWebAppLaunchUrl('https://app.example.com')).toBe('https://app.example.com');
    expect(formatWebAppLaunchUrl('https://app.example.com/')).toBe('https://app.example.com/');
    expect(formatWebAppLaunchUrl('https://panel.example.com/bot1a2b3c4d5e6f')).toBe(
      'https://panel.example.com/bot1a2b3c4d5e6f/'
    );
    expect(formatWebAppLaunchUrl('https://panel.example.com/bot1a2b3c4d5e6f?tab=wallet')).toBe(
      'https://panel.example.com/bot1a2b3c4d5e6f/?tab=wallet'
    );
    expect(formatWebAppLaunchUrl('https://panel.example.com/bot1a2b3c4d5e6f/')).toBe(
      'https://panel.example.com/bot1a2b3c4d5e6f/'
    );
  });
});

describe('webapp basePath helper & subpath SmartConnect URL builder', () => {
  const originalDocument = globalThis.document;
  const originalWindow = globalThis.window;

  afterEach(() => {
    Object.defineProperty(globalThis, 'document', {
      value: originalDocument,
      configurable: true,
      writable: true,
    });
    Object.defineProperty(globalThis, 'window', {
      value: originalWindow,
      configurable: true,
      writable: true,
    });
  });

  it('normalizes client base paths safely and applies withBasePath idempotently', () => {
    expect(normalizeClientBasePath('/bot1a2b3c4d5e6f/')).toBe('/bot1a2b3c4d5e6f');
    expect(normalizeClientBasePath('/bot/../evil')).toBe('');
    expect(normalizeClientBasePath('javascript:alert(1)')).toBe('');

    expect(withBasePath('/api/user/profile', '')).toBe('/api/user/profile');
    expect(withBasePath('/api/user/profile', '/bot1a2b3c4d5e6f')).toBe(
      '/bot1a2b3c4d5e6f/api/user/profile'
    );
    // Idempotent: calling twice never double-prefixes
    expect(
      withBasePath(
        withBasePath('/api/admin/receipts/1/photo', '/bot1a2b3c4d5e6f'),
        '/bot1a2b3c4d5e6f'
      )
    ).toBe('/bot1a2b3c4d5e6f/api/admin/receipts/1/photo');
    // Leaves absolute/external URLs untouched
    expect(withBasePath('https://cdn.example.com/a.png', '/bot1a2b3c4d5e6f')).toBe(
      'https://cdn.example.com/a.png'
    );
    expect(withBasePath('blob:https://example.com/123', '/bot1a2b3c4d5e6f')).toBe(
      'blob:https://example.com/123'
    );
  });

  it('reads rsbot-base-path meta tag and builds subpath-aware base URLs and /open links', () => {
    Object.defineProperty(globalThis, 'document', {
      configurable: true,
      writable: true,
      value: {
        querySelector: (selector: string) =>
          selector === 'meta[name="rsbot-base-path"]'
            ? { getAttribute: () => '/bot1a2b3c4d5e6f' }
            : null,
      },
    });
    Object.defineProperty(globalThis, 'window', {
      configurable: true,
      writable: true,
      value: { location: { origin: 'https://panel.example.com' } },
    });

    expect(getAppBasePath()).toBe('/bot1a2b3c4d5e6f');
    expect(getAppBaseUrl()).toBe('https://panel.example.com/bot1a2b3c4d5e6f');
    expect(withBasePath('/api/user/profile')).toBe('/bot1a2b3c4d5e6f/api/user/profile');

    const token = 'B'.repeat(64);
    expect(
      buildSmartConnectHandoffUrl({
        origin: getAppBaseUrl(),
        appId: 'happ',
        handoffToken: token,
        lang: 'fa',
      })
    ).toBe(`https://panel.example.com/bot1a2b3c4d5e6f/open?app=happ&t=${token}&lang=fa`);
  });
});
