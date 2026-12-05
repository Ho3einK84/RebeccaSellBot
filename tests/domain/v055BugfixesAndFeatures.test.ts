import fs from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { localizedNumberForLocale, normalizeInputDigits } from '../../src/telegram/locale.js';
import {
  canonicalizeIranianBankId,
  detectIranianBankName,
} from '../../src/domain/services/PaymentService.js';
import {
  parseRichButtons,
  serializeRichButtons,
} from '../../src/domain/services/BroadcastService.js';
import {
  isValidTelegramUsername,
  normalizeTelegramUsername,
} from '../../src/domain/services/PendingUsernameGrantService.js';
import {
  rebeccaAdminProfileSchema,
  rebeccaMyAccountSchema,
  rebeccaUserIpsResponseSchema,
} from '../../src/infra/RebeccaApiSchemas.js';
import {
  normalizeInputDigits as webappNormalizeInputDigits,
  parseTopupAmountInput,
} from '../../webapp/src/shared/lib/formatters.js';

describe('v0.5.5 Audited Bugfixes & Core Domain Features', () => {
  it('strips BiDi/zero-width marks in backend & webapp digit normalization and wraps negative FA numbers with LRM', () => {
    expect(normalizeInputDigits('\u200f۱۲۳,۴۵۶\u200e')).toBe('123456');
    expect(webappNormalizeInputDigits('\u202a۵۰۰,۰۰۰\u202c')).toBe('500,000');

    const negFa = localizedNumberForLocale(-250000, 'fa');
    expect(negFa.startsWith('\u200e')).toBe(true);
    expect(negFa.endsWith('\u200e')).toBe(true);
  });

  it('prevents 100x decimal inflation and negative amounts in WebApp parseTopupAmountInput', () => {
    expect(parseTopupAmountInput('50,000')).toBe(50000);
    expect(parseTopupAmountInput('۵۰٬۰۰۰')).toBe(50000);
    expect(parseTopupAmountInput('50000.00')).toBe(50000);
    expect(parseTopupAmountInput('50000.75')).toBe(50000);
    expect(parseTopupAmountInput('-50000')).toBe(0);
    expect(parseTopupAmountInput('')).toBe(0);
  });

  it('detects Export Development Bank of Iran (توسعه صادرات) ahead of Bank Saderat (صادرات)', () => {
    expect(canonicalizeIranianBankId('بانک توسعه صادرات ایران')).toBe('edbi');
    expect(canonicalizeIranianBankId('بانک صادرات ایران')).toBe('saderat');
    const edbi = detectIranianBankName('6276481111111111');
    const saderat = detectIranianBankName('6037691111111111');
    expect(edbi).toContain('توسعه صادرات');
    expect(saderat).toContain('صادرات');
  });

  it('validates and normalizes Telegram usernames for pending username grants', () => {
    expect(normalizeTelegramUsername('  @@Ho3ein_K84  ')).toBe('ho3ein_k84');
    expect(isValidTelegramUsername('ho3ein_k84')).toBe(true);
    expect(isValidTelegramUsername('ab')).toBe(false);
    expect(isValidTelegramUsername('bad-name')).toBe(false);
  });

  it('sanitizes rich broadcast/channel inline buttons and rejects unsafe URL schemes', () => {
    const serialized = serializeRichButtons([
      [
        { text: 'Open Shop', kind: 'shop' },
        { text: 'Safe URL', kind: 'url', url: 'https://t.me/mybot' },
        { text: 'XSS URL', kind: 'url', url: 'javascript:alert(1)' },
      ],
    ]);
    const parsed = parseRichButtons(serialized);
    expect(parsed).toHaveLength(1);
    expect(parsed[0]).toEqual([
      { text: 'Open Shop', kind: 'shop' },
      { text: 'Safe URL', kind: 'url', url: 'https://t.me/mybot' },
    ]);
  });

  it('parses live Rebecca dev-d14e0fb /api/admin, /api/myaccount, and /api/user/:u/ips payloads', () => {
    const adminRes = rebeccaAdminProfileSchema.parse({
      username: 'reseller_1',
      role: 'reseller',
      status: 'active',
      data_limit: 107374182400,
      users_limit: 50,
      users_usage: 12,
      services: [1, 2],
      use_service_traffic_limits: true,
      service_limits: [
        {
          service_id: 1,
          service_name: 'SkyLink',
          data_limit: 53687091200,
          used_traffic: 1073741824,
          users_limit: 25,
          current_users_count: 10,
        },
      ],
      permissions: {
        users: {
          create: true,
          delete: true,
          reset_usage: true,
          revoke: true,
          create_on_hold: true,
          allow_unlimited_data: false,
          allow_unlimited_expire: false,
          max_data_limit_per_user: 107374182400,
          min_data_limit_per_user: 1073741824,
          manage_ip_limit: true,
          max_ip_limit_per_user: 4,
        },
      },
    });
    expect(adminRes.role).toBe('reseller');
    expect(adminRes.permissions?.users?.allow_unlimited_data).toBe(false);

    const myAcc = rebeccaMyAccountSchema.parse({
      username: 'reseller_1',
      current_users_count: 12,
      data_limit: 107374182400,
      remaining_data: 96636764160,
      users_limit: 50,
      remaining_users: 38,
      used_traffic: 10737418240,
      service_limits: [],
    });
    expect(myAcc.remaining_users).toBe(38);

    const ips = rebeccaUserIpsResponseSchema.parse({
      username: 'u100_1',
      ips: ['5.202.8.1', '185.10.20.30'],
    });
    expect(ips.ips).toEqual(['5.202.8.1', '185.10.20.30']);
  });

  it('ensures ServiceManagementModal declares all hooks before its early null return (no React #310)', () => {
    const modalSource = fs.readFileSync(
      path.resolve(
        process.cwd(),
        'webapp/src/features/user-portal/components/ServiceManagementModal.tsx'
      ),
      'utf8'
    );
    const earlyReturnIdx = modalSource.indexOf('if (!isOpen || !config) return null;');
    expect(earlyReturnIdx).toBeGreaterThan(0);
    const afterEarlyReturn = modalSource.slice(earlyReturnIdx);
    // No React hook call (`useState`, `useEffect`, `useRef`, `useMemo`, `useCallback`) may appear after early return
    expect(
      /\buse(?:State|Effect|Ref|Memo|Callback|Query|Mutation)\s*\(/u.test(afterEarlyReturn)
    ).toBe(false);
  });
});
