import fs from 'node:fs';
import path from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import {
  rebeccaAdminProfileSchema,
  rebeccaMyAccountSchema,
  rebeccaUserIpsResponseSchema,
} from '../../src/infra/RebeccaApiSchemas.js';
import { CleanupService } from '../../src/domain/services/CleanupService.js';
import {
  formatAnalyticsPackageLabel,
  formatBytes,
  formatCompactNumber,
  formatShortDate,
} from '../../webapp/src/shared/lib/formatters.js';

describe('v0.5.6 Bugfixes, Schemas, Formatters & WebApp UI Guards', () => {
  it('accepts Go nil slices (null) in Rebecca admin profile, myaccount, and user IPs schemas', () => {
    const admin = rebeccaAdminProfileSchema.parse({
      username: 'owner',
      role: 'sudo',
      status: 'active',
      created_traffic: 4096,
      services: null,
      service_limits: null,
    });
    expect(admin.services).toEqual([]);
    expect(admin.service_limits).toEqual([]);
    expect(admin.created_traffic).toBe(4096);

    const myAccount = rebeccaMyAccountSchema.parse({
      username: 'owner',
      service_limits: null,
    });
    expect(myAccount.service_limits).toEqual([]);

    const ips = rebeccaUserIpsResponseSchema.parse({
      username: 'h_0006',
      ips: null,
    });
    expect(ips.ips).toEqual([]);
  });

  it('rejects invalid cleanup settings in CleanupService.updateCleanupSettings before writing', async () => {
    const updateSettings = vi.fn();
    const svc = new CleanupService({
      translationService: {
        getSetting: vi.fn((_k: string, fb = '') => fb),
        updateSettings,
      } as never,
    });

    await expect(
      svc.updateCleanupSettings({ expired_cleanup_enabled: 'maybe' }, 1)
    ).rejects.toThrow('INVALID_CLEANUP_SETTING:expired_cleanup_enabled');

    await expect(svc.updateCleanupSettings({ expired_cleanup_grace_days: '0' }, 1)).rejects.toThrow(
      'INVALID_CLEANUP_SETTING:expired_cleanup_grace_days'
    );

    await expect(
      svc.updateCleanupSettings({ expired_cleanup_grace_days: '999' }, 1)
    ).rejects.toThrow('INVALID_CLEANUP_SETTING:expired_cleanup_grace_days');

    await expect(
      svc.updateCleanupSettings({ expired_cleanup_grace_days: 'abc' }, 1)
    ).rejects.toThrow('INVALID_CLEANUP_SETTING:expired_cleanup_grace_days');

    expect(updateSettings).not.toHaveBeenCalled();
  });

  it('formats bytes cleanly into TB tier, clamps negatives, and uses Persian decimals', () => {
    expect(formatBytes(-512, 'en')).toBe('0 B');
    expect(formatBytes(-512, 'fa')).toBe('۰ بایت');
    expect(formatBytes(1.5 * 1024 ** 4, 'en')).toBe('1.5 TB');
    expect(formatBytes(1.5 * 1024 ** 4, 'fa')).toBe('۱٫۵ ترابایت');
    expect(formatBytes(7957.3 * 1024 ** 3, 'fa')).toBe('۷٫۷۷ ترابایت');
    expect(formatBytes(7957.3 * 1024 ** 3, 'en')).toBe('7.77 TB');
  });

  it('formats analytics package specs, compact axis values, and short Jalali/Gregorian dates without BiDi scramble', () => {
    expect(formatAnalyticsPackageLabel('50 GB · 30d', 'fa')).toBe('۵۰ گیگ · ۳۰ روز');
    expect(formatAnalyticsPackageLabel('50 GB · 30d', 'en')).toBe('50 GB · 30d');
    expect(formatAnalyticsPackageLabel('100 GB • 30d', 'fa')).toBe('۱۰۰ گیگ · ۳۰ روز');
    expect(formatAnalyticsPackageLabel('Renewal', 'fa')).toBe('تمدید سرویس');
    expect(formatAnalyticsPackageLabel('VIP Plan', 'fa')).toBe('VIP Plan');

    expect(formatCompactNumber(1_250_000, 'en')).toBe('1.3M');
    expect(formatCompactNumber(1_250_000, 'fa')).toBe('۱٫۳M');
    expect(formatCompactNumber(45_000, 'en')).toBe('45K');
    expect(formatCompactNumber(45_000, 'fa')).toBe('۴۵K');
    expect(formatCompactNumber(Number.NaN, 'fa')).toBe('-');

    expect(formatShortDate(null, 'fa')).toBe('-');
    expect(formatShortDate('2026-11-07', 'en')).toBe('Nov 7');
    const faDate = formatShortDate('2026-11-07', 'fa');
    expect(faDate).not.toContain('2026');
    expect(faDate).toMatch(/[۰-۹]/u);
  });

  it('keeps PanelLimitsModal, DetailedAnalyticsPanel, and UsersTab free of v0.5.5 BiDi/layout regressions', () => {
    const panelLimitsSrc = fs.readFileSync(
      path.resolve(
        process.cwd(),
        'webapp/src/features/admin/panels/components/PanelLimitsModal.tsx'
      ),
      'utf8'
    );
    // Persian words like گیگابایت / نامحدود must never be wrapped inside <bdi dir="ltr">
    expect(panelLimitsSrc).not.toMatch(/<bdi[^>]*dir="ltr"[^>]*>[^<]*(?:گیگابایت|نامحدود)/u);
    expect(panelLimitsSrc).not.toContain('دسترسی کامل (Full Access)');

    const analyticsSrc = fs.readFileSync(
      path.resolve(
        process.cwd(),
        'webapp/src/features/admin/overview/components/DetailedAnalyticsPanel.tsx'
      ),
      'utf8'
    );
    expect(analyticsSrc).toContain('SegmentedControl');
    expect(analyticsSrc).toContain('formatAnalyticsPackageLabel');
    expect(analyticsSrc).toContain('formatShortDate');

    const usersTabSrc = fs.readFileSync(
      path.resolve(process.cwd(), 'webapp/src/features/admin/users/UsersTab.tsx'),
      'utf8'
    );
    // Add User button lives inside UserSearchBar, not as a floating banner above it
    expect(usersTabSrc).toContain('onOpenAddUser=');
    expect(usersTabSrc).not.toContain("t('admin.users.addUserBtn')");
  });
});
