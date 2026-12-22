import fs from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { computeVisualViewportMetrics } from '../../webapp/src/shared/hooks/useVisualViewport.js';
import { FA_TEXTS } from '../../src/domain/services/TranslationCatalog.fa.js';
import { EN_TEXTS } from '../../src/domain/services/TranslationCatalog.en.js';
import { evaluatePanelCompatibilityWarnings } from '../../src/domain/services/PanelLimitsDiagnostics.js';
import {
  formatPanelBytes,
  localizePanelRole,
  renderPanelLimitsHtml,
} from '../../src/telegram/features/admin/panelLimitsView.js';
import { validateTelegramHtml } from '../../src/telegram/richHtml.js';
import type { RebeccaAdminLimitsSnapshot } from '../../src/domain/services/RebeccaService.js';
import type { RebeccaPanelTelemetrySnapshot } from '../../src/domain/services/RebeccaPanelRegistry.js';

function makeLimitsSnapshot(
  overrides: Partial<RebeccaAdminLimitsSnapshot> = {}
): RebeccaAdminLimitsSnapshot {
  return {
    fetchedAt: '2026-12-22T12:00:00.000Z',
    username: 'SkyLink',
    role: 'full_access',
    status: 'active',
    expire: null,
    trafficBasis: 'used_traffic',
    dataLimit: null,
    usedTraffic: Math.round(9.23 * 1024 ** 4),
    remainingData: null,
    usersLimit: null,
    currentUsersCount: 47,
    remainingUsers: null,
    useServiceTrafficLimits: false,
    allowedServices: [1, 9, 12],
    userPermissions: {
      create: true,
      edit: true,
      delete: true,
      create_on_hold: true,
      manage_ip_limit: true,
      max_ip_limit_per_user: 4,
      reset_usage: true,
      revoke: true,
      allow_unlimited_data: true,
      allow_unlimited_expire: true,
      manage_speed_limit: true,
      max_speed_limit_per_user: 50000,
      periodic_usage_reset: true,
      allow_next_plan: true,
      allow_custom_key: false,
      min_data_limit_per_user: 5 * 1024 ** 3,
      max_data_limit_per_user: 500 * 1024 ** 3,
    },
    serviceLimits: [
      {
        serviceId: 1,
        serviceName: 'SkyLink',
        dataLimit: null,
        usedTraffic: Math.round(8.65 * 1024 ** 4),
        remainingData: null,
        usersLimit: null,
        currentUsersCount: 30,
        remainingUsers: null,
        trafficBasis: 'used_traffic',
      },
      {
        serviceId: 9,
        serviceName: 'NoTunnel',
        dataLimit: 500 * 1024 ** 3,
        usedTraffic: Math.round(304.9 * 1024 ** 3),
        remainingData: Math.round(195.1 * 1024 ** 3),
        usersLimit: 50,
        currentUsersCount: 17,
        remainingUsers: 33,
        trafficBasis: 'used_traffic',
      },
    ],
    ...overrides,
  };
}

describe('WebApp Keyboard Viewport Metrics & Liquid Glass Color Fixes', () => {
  it('avoids double-offsetting bottom sheets on Android adjustResize keyboards', () => {
    const res = computeVisualViewportMetrics({
      innerHeight: 480,
      baselineHeight: 820,
      tgStableHeight: 820,
      tgViewportHeight: 480,
      editableFocused: true,
      visualViewport: { height: 480, offsetTop: 0 },
    });

    expect(res.kbOpen).toBe(true);
    expect(res.vvhPx).toBe(480);
    // Layout viewport already shrank to 480px; overlay padding must stay 0px.
    expect(res.kbOverlayOffsetPx).toBe(0);
    expect(res.vvTopOffsetPx).toBe(0);
    expect(res.nextBaselineHeight).toBe(820);
  });

  it('computes exact overlay padding on iOS WKWebView keyboards (unscrolled & scrolled)', () => {
    const unscrolled = computeVisualViewportMetrics({
      innerHeight: 844,
      baselineHeight: 844,
      tgStableHeight: 844,
      tgViewportHeight: 844,
      editableFocused: true,
      visualViewport: { height: 508, offsetTop: 0 },
    });
    expect(unscrolled.kbOpen).toBe(true);
    expect(unscrolled.vvhPx).toBe(508);
    expect(unscrolled.kbOverlayOffsetPx).toBe(336);
    expect(unscrolled.vvTopOffsetPx).toBe(0);

    const scrolled = computeVisualViewportMetrics({
      innerHeight: 844,
      baselineHeight: 844,
      tgStableHeight: 844,
      tgViewportHeight: 844,
      editableFocused: true,
      visualViewport: { height: 508, offsetTop: 80 },
    });
    expect(scrolled.kbOpen).toBe(true);
    expect(scrolled.vvTopOffsetPx).toBe(80);
    expect(scrolled.kbOverlayOffsetPx).toBe(256);
    expect(844 - scrolled.vvTopOffsetPx - scrolled.kbOverlayOffsetPx).toBe(508);
  });

  it('resets keyboard offsets cleanly on dismiss and avoids double-offset in fallback mode', () => {
    const dismissed = computeVisualViewportMetrics({
      innerHeight: 820,
      baselineHeight: 820,
      tgStableHeight: 820,
      tgViewportHeight: 820,
      editableFocused: false,
      visualViewport: { height: 820, offsetTop: 0 },
    });
    expect(dismissed.kbOpen).toBe(false);
    expect(dismissed.kbOverlayOffsetPx).toBe(0);
    expect(dismissed.vvTopOffsetPx).toBe(0);

    const fallbackAdjustResize = computeVisualViewportMetrics({
      innerHeight: 470,
      baselineHeight: 820,
      tgStableHeight: 820,
      tgViewportHeight: 470,
      editableFocused: true,
      visualViewport: null,
    });
    expect(fallbackAdjustResize.kbOpen).toBe(true);
    expect(fallbackAdjustResize.kbOverlayOffsetPx).toBe(0);
  });

  it('updates GlassLens selectedColor immediately on tab switch without stale keepColor lag', () => {
    const glassLensSrc = fs.readFileSync(
      path.resolve(process.cwd(), 'webapp/src/shared/components/liquid-glass/glass-lens.tsx'),
      'utf8'
    );
    expect(glassLensSrc).not.toContain('selectedColor = keepColor');
    expect(glassLensSrc).toContain('readSelectedColor');
    expect(glassLensSrc).toContain('delete root.dataset.glassTraveling');
    expect(glassLensSrc).toContain("el.style.transition = 'none'");

    const segSrc = fs.readFileSync(
      path.resolve(process.cwd(), 'webapp/src/shared/components/ui/SegmentedControl.tsx'),
      'utf8'
    );
    expect(segSrc).toContain("lensActive\n                    ? 'transition-none'");
  });
});

describe('Telegram Service Management Button Emojis', () => {
  it('uses standard emojis instead of monochrome Unicode arrows for refresh and transfer', () => {
    expect(FA_TEXTS.subscription_refresh_button).toBe('🔃 به‌روزرسانی');
    expect(FA_TEXTS.subscription_transfer_button).toBe('🔀 انتقال سرویس');
    expect(EN_TEXTS.subscription_refresh_button).toBe('🔃 Refresh');
    expect(EN_TEXTS.subscription_transfer_button).toBe('🔀 Transfer Service');

    const convSrc = fs.readFileSync(
      path.resolve(process.cwd(), 'src/telegram/conversations/user/configConversations.ts'),
      'utf8'
    );
    expect(convSrc).not.toContain("'⇄'");
    expect(convSrc).toContain("'🔀'");
  });
});

describe('Unified Panel Role Limits, Compatibility Diagnostics & Telegram Telemetry View', () => {
  it('evaluates all panel compatibility warnings identically for WebApp and Telegram', () => {
    const limits = makeLimitsSnapshot({
      role: 'reseller',
      status: 'limited',
      expire: 1_000_000,
      allowedServices: [1],
      userPermissions: {
        create: false,
        edit: true,
        delete: false,
        create_on_hold: false,
        manage_ip_limit: false,
        max_ip_limit_per_user: null,
        reset_usage: false,
        revoke: false,
        allow_unlimited_data: false,
        allow_unlimited_expire: false,
        min_data_limit_per_user: 10 * 1024 ** 3,
        max_data_limit_per_user: 100 * 1024 ** 3,
      },
    });

    const warnings = evaluatePanelCompatibilityWarnings({
      panel: {
        name: 'Primary',
        credentialMode: 'password',
        services: [
          {
            serviceId: 1,
            name: 'SkyLink',
            enabled: true,
            isDefault: true,
            maxConfigs: null,
            stockRemaining: null,
            dailyCreateLimit: null,
          },
          {
            serviceId: 2,
            name: 'Backup',
            enabled: true,
            isDefault: false,
            maxConfigs: null,
            stockRemaining: null,
            dailyCreateLimit: null,
          },
        ],
      },
      limits,
      remoteServices: [
        { id: 1, name: 'SkyLink', broken: true, has_hosts: true },
        { id: 2, name: 'Backup', broken: false, has_hosts: false },
      ],
      packages: [
        { id: 'p_unlim', name: 'Unlimited', gbAmount: 0, serviceId: 1, startOnFirstUse: true },
        { id: 'p_small', name: 'Tiny', gbAmount: 5, serviceId: 2 },
        { id: 'p_big', name: 'Huge', gbAmount: 200, serviceId: 1 },
      ],
      nowSec: 2_000_000,
    });

    const reasons = warnings.map((w) => w.reason);
    expect(reasons).toEqual(
      expect.arrayContaining([
        'legacy_password_auth',
        'admin_expired',
        'create_not_allowed',
        'service_broken:1',
        'service_no_hosts:2',
        'unlimited_data_not_allowed',
        'on_hold_not_allowed',
        'service_not_allowed:2',
        'below_min_per_user_gb:10',
        'exceeds_max_per_user_gb:100',
      ])
    );
  });

  it('localizes full_access role, renders full telemetry/quotas/permissions, and passes Telegram HTML validation', () => {
    expect(localizePanelRole('full_access', 'fa')).toBe('دسترسی کامل');
    expect(localizePanelRole('full_access', 'en')).toBe('Full Access');
    expect(localizePanelRole('readonly', 'fa')).toBe('فقط مشاهده');
    expect(formatPanelBytes(Math.round(9.23 * 1024 ** 4), 'fa')).toContain('ترابایت');

    const limits = makeLimitsSnapshot({
      dataLimit: 20 * 1024 ** 4,
      remainingData: Math.round(10.77 * 1024 ** 4),
      usersLimit: 100,
      remainingUsers: 53,
    });
    const telemetry: RebeccaPanelTelemetrySnapshot = {
      fetchedAt: '2026-12-22T12:00:00.000Z',
      panelId: 'p1',
      panelName: 'پنل اصلی',
      credentialMode: 'api_key',
      system: {
        version: 'dev-b719078',
        xray_version: '26.11.9',
        xray_running: true,
        online_users: 12,
        total_user: 47,
        cpu_usage: 4.2,
        memory: { total: 4_000_000_000, used: 1_540_000_000, percent: 38.5 },
        total_outgoing_bandwidth_speed: 1_500_000,
        total_incoming_bandwidth_speed: 500_000,
        incoming_bandwidth: 0,
        outgoing_bandwidth: 0,
      } as never,
      nodes: [
        {
          id: 1,
          name: 'DE-Node',
          status: 'connected',
          cpu_usage_percent: 12,
          memory_usage_percent: 44,
          uplink: 1000,
          downlink: 2000,
          xray_version: '26.11.9',
        } as never,
      ],
      accountNodes: [],
      nodeSource: 'nodes',
    };

    const htmlFa = renderPanelLimitsHtml({
      panelName: 'پنل اصلی',
      breadcrumb: 'پنل مدیریت › مدیریت پنل‌ها',
      locale: 'fa',
      limits,
      telemetry,
      warnings: [
        { packageId: '__panel__', packageName: 'پنل اصلی', reason: 'legacy_password_auth' },
      ],
    });

    expect(validateTelegramHtml(htmlFa).valid).toBe(true);
    expect(htmlFa.length).toBeLessThanOrEqual(4096);
    expect(htmlFa).toContain('دسترسی کامل');
    expect(htmlFa).not.toContain('full_access');
    expect(htmlFa).toContain('تله‌متری زنده سرور و نودها');
    expect(htmlFa).toContain('DE-Node');
    expect(htmlFa).toContain('سهمیه تفکیکی سرویس‌ها');
    expect(htmlFa).toContain('دسترسی‌های ساخت و مدیریت کاربر');
    expect(htmlFa).toContain('هشدار ناسازگاری با محدودیت پنل');
    expect(htmlFa).toContain('🟩');

    const htmlEn = renderPanelLimitsHtml({
      panelName: 'Main Panel',
      breadcrumb: 'Admin › Panels',
      locale: 'en',
      limits,
      telemetry,
      warnings: [],
    });
    expect(validateTelegramHtml(htmlEn).valid).toBe(true);
    expect(htmlEn).toContain('Full Access');
    expect(htmlEn).toContain('Live System &amp; Node Telemetry');
    expect(htmlEn).toContain('User Permissions');
  });

  it('stays within Telegram 4096-character HTML budget even on huge panels with many services and nodes', () => {
    const manyServices = Array.from({ length: 30 }, (_, idx) => ({
      serviceId: idx + 1,
      serviceName: `VeryLongServiceName_${idx + 1}`,
      dataLimit: 500 * 1024 ** 3,
      usedTraffic: 250 * 1024 ** 3,
      remainingData: 250 * 1024 ** 3,
      usersLimit: 100,
      currentUsersCount: 50,
      remainingUsers: 50,
      trafficBasis: 'used_traffic',
    }));
    const manyNodes = Array.from({ length: 20 }, (_, idx) => ({
      id: idx + 1,
      name: `Edge-Node-Cluster-${idx + 1}`,
      status: 'connected',
      cpu_usage_percent: 20,
      memory_usage_percent: 50,
      uplink: 1024 ** 3,
      downlink: 2 * 1024 ** 3,
      xray_version: '26.11.9',
    }));
    const manyWarnings = Array.from({ length: 15 }, (_, idx) => ({
      packageId: `pkg_${idx}`,
      packageName: `Package ${idx + 1}`,
      reason: `service_not_allowed:${idx + 1}`,
    }));

    const html = renderPanelLimitsHtml({
      panelName: 'Enterprise Fleet Panel',
      locale: 'fa',
      limits: makeLimitsSnapshot({ serviceLimits: manyServices }),
      telemetry: {
        fetchedAt: '2026-12-22T12:00:00.000Z',
        panelId: 'p_huge',
        panelName: 'Enterprise Fleet Panel',
        credentialMode: 'api_key',
        system: null,
        nodes: manyNodes as never,
        accountNodes: [],
        nodeSource: 'nodes',
      },
      warnings: manyWarnings,
    });

    expect(validateTelegramHtml(html).valid).toBe(true);
    expect(html.length).toBeLessThanOrEqual(4096);
  });
});
