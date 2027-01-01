import fs from 'node:fs';
import path from 'node:path';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { LayoutDashboard, Plus, Receipt, Users } from 'lucide-react';
import { Providers } from '../../webapp/src/app/providers.js';
import { Button } from '../../webapp/src/shared/components/ui/Button.js';
import { Badge } from '../../webapp/src/shared/components/ui/Badge.js';
import { Card } from '../../webapp/src/shared/components/ui/Card.js';
import { IconTile } from '../../webapp/src/shared/components/ui/IconTile.js';
import { Modal } from '../../webapp/src/shared/components/ui/Modal.js';
import { Switch } from '../../webapp/src/shared/components/ui/Switch.js';
import { AlertBanner } from '../../webapp/src/shared/components/ui/AlertBanner.js';
import { SegmentedControl } from '../../webapp/src/shared/components/ui/SegmentedControl.js';
import { StatCard } from '../../webapp/src/shared/components/ui/StatCard.js';
import { BottomNav } from '../../webapp/src/shared/components/layout/BottomNav.js';
import { DesktopNav } from '../../webapp/src/shared/components/layout/DesktopNav.js';
import { AuthLoadingScreen } from '../../webapp/src/features/auth/components/AuthLoadingScreen.js';
import { AuthErrorScreen } from '../../webapp/src/features/auth/components/AuthErrorScreen.js';
import { UserPortalHeader } from '../../webapp/src/features/user-portal/components/UserPortalHeader.js';
import { DashboardTab } from '../../webapp/src/features/user-portal/tabs/DashboardTab.js';
import { ServicesTab } from '../../webapp/src/features/user-portal/tabs/ServicesTab.js';
import { ShopTab } from '../../webapp/src/features/user-portal/tabs/ShopTab.js';
import { WalletTab } from '../../webapp/src/features/user-portal/tabs/WalletTab.js';
import { ReferralTab } from '../../webapp/src/features/user-portal/tabs/ReferralTab.js';
import { AutoRenewModal } from '../../webapp/src/features/user-portal/components/AutoRenewModal.js';
import { CheckoutModal } from '../../webapp/src/features/user-portal/components/CheckoutModal.js';
import { AdminHeader } from '../../webapp/src/features/admin/components/AdminHeader.js';
import { OverviewAnalytics } from '../../webapp/src/features/admin/overview/components/OverviewAnalytics.js';
import { HealthBanner } from '../../webapp/src/features/admin/overview/components/HealthBanner.js';
import { ModulesTab } from '../../webapp/src/features/admin/modules/ModulesTab.js';
import { resolveModuleStatuses } from '../../webapp/src/features/admin/modules/moduleStatus.js';
import { UserSearchBar } from '../../webapp/src/features/admin/users/components/UserSearchBar.js';
import { ReceiptCard } from '../../webapp/src/features/admin/receipts/components/ReceiptCard.js';
import { PanelCard } from '../../webapp/src/features/admin/panels/components/PanelCard.js';
import { ManageServicesModal } from '../../webapp/src/features/admin/panels/components/ManageServicesModal.js';
import { CleanupModal } from '../../webapp/src/features/admin/cleanup/CleanupModal.js';
import { OrphansSection } from '../../webapp/src/features/admin/cleanup/OrphansSection.js';
import { PromosModal } from '../../webapp/src/features/admin/promos/PromosModal.js';
import { DiscountsModal } from '../../webapp/src/features/admin/discounts/DiscountsModal.js';
import { preloadLocale } from '../../webapp/src/shared/i18n/LanguageContext.js';
import {
  LiquidActionButton,
  LiquidButtonGroup,
  LiquidButtonGroupItem,
  LiquidButtonGroupSeparator,
  LiquidGlassButton,
  LiquidGlassLens,
  LiquidSlideToConfirm,
} from '../../webapp/src/shared/components/ui/GlassPrimitives.js';
import {
  detectReducedMotion,
  detectWebGL2Support,
  formatGlassLensLabel,
  hasComplexScript,
  resetGlassCapabilityCacheForTest,
  wrapGlassLabel,
} from '../../webapp/src/shared/components/ui/glassCapability.js';
import { FreeTrialBanner } from '../../webapp/src/features/user-portal/components/FreeTrialSection.js';
import { SmartConnectButtons } from '../../webapp/src/features/user-portal/components/SmartConnectButtons.js';
import { GlassButton } from '../../webapp/src/shared/components/liquid-glass/glass-button.js';
import { GlassActionButton } from '../../webapp/src/shared/components/liquid-glass/glass-action-button.js';
import { GlassSlideToConfirm } from '../../webapp/src/shared/components/liquid-glass/glass-slide-to-confirm.js';
import {
  GlassButtonGroup,
  GlassButtonGroupItem,
} from '../../webapp/src/shared/components/liquid-glass/glass-button-group.js';
import {
  createToaster,
  GlassToaster,
} from '../../webapp/src/shared/components/liquid-glass/glass-toast.js';
import type { TelegramWebAppUser } from '../../webapp/src/shared/types/telegram.js';
import type {
  UserConfigRecord,
  UserPackageItem,
  UserPortalProfile,
  UserPortalSettings,
  UserTransactionRecord,
} from '../../webapp/src/shared/types/userPortal.js';
import type { DashboardStats } from '../../webapp/src/shared/types/admin.js';

function renderWithProviders(element: React.ReactElement, locale: 'fa' | 'en' = 'fa'): string {
  return renderToStaticMarkup(React.createElement(Providers, { initialLocale: locale }, element));
}

const sampleTelegramUser: TelegramWebAppUser = {
  id: 100200300,
  first_name: 'Reza',
  last_name: 'Karimi',
  username: 'reza_dev',
};

const sampleProfile: UserPortalProfile = {
  telegramId: 100200300,
  firstName: 'Reza',
  lastName: 'Karimi',
  username: 'reza_dev',
  balance: 450_000,
  availableBalance: 450_000,
  reservedBalance: 0,
  referralCode: 'REF_REZA_99',
  referredUserCount: 4,
  referralBonusEarned: 120_000,
};

const sampleSettings: UserPortalSettings = {
  currency: 'تومان',
  botUsername: '@rebecca_test_bot',
  supportUsername: '@rebecca_support',
  supportEnabled: true,
  cardNumber: '6037997911112222',
  cardHolder: 'Reza Test',
  topupMinAmount: 50_000,
  topupMaxAmount: 5_000_000,
  customVolume: {
    enabled: true,
    minGb: 10,
    maxGb: 200,
    pricePerGb: 4_000,
    pricePerDay: 0,
    defaultDays: 30,
  },
};

const sampleConfigs: UserConfigRecord[] = [
  {
    id: 'cfg-1',
    configUsername: 'u100200_vpn1',
    panelStatus: 'active',
    panelDataLimit: 50 * 1024 * 1024 * 1024,
    panelUsedTraffic: 12 * 1024 * 1024 * 1024,
    panelExpire: Math.floor(Date.now() / 1000) + 15 * 86400,
    subUrl: 'https://sub.example.com/u100200_vpn1',
    autoRenewEnabled: true,
    createdAt: '2026-11-01T10:00:00.000Z',
  },
];

const samplePackages: UserPackageItem[] = [
  {
    id: 'pkg-50',
    name: 'بسته ۵۰ گیگابایت',
    gbAmount: 50,
    durationDays: 30,
    price: 180_000,
    enabled: true,
  },
];

const sampleTransactions: UserTransactionRecord[] = [
  {
    id: 'tx-1',
    type: 'topup',
    amount: 500_000,
    balanceAfter: 500_000,
    description: 'Top-up receipt approved by admin 1',
    createdAt: '2026-11-10T08:00:00.000Z',
  },
];

const sampleStats: DashboardStats = {
  totalUsers: 420,
  totalSales: 12_500_000,
  dailyRevenue: 450_000,
  weeklyRevenue: 3_100_000,
  monthlyRevenue: 11_200_000,
  totalReferralBonus: 320_000,
  totalCashback: 180_000,
  activeSubscriptions: 260,
  inactiveSubscriptions: 40,
  pendingReceipts: 3,
};

describe('Webapp Unified Design System & Portal SSR Smoke Tests', () => {
  it('renders shared UI & navigation primitives cleanly across fa and en locales', () => {
    const html = renderWithProviders(
      React.createElement(
        'div',
        null,
        React.createElement(Button, { variant: 'tonal', size: 'sm' }, 'Tonal'),
        React.createElement(Badge, { variant: 'accent', dot: true }, 'AccentBadge'),
        React.createElement(
          IconTile,
          { tone: 'accent', size: 'sm' },
          React.createElement('span', null, '★')
        ),
        React.createElement(Card, { tone: 'warn', padding: 'md' }, 'Card Body'),
        React.createElement(
          Card,
          { tone: 'accent', padding: 'sm', interactive: true },
          'Accent Card'
        ),
        React.createElement(Switch, {
          checked: true,
          onChange: () => undefined,
          ariaLabel: 'Toggle',
        }),
        React.createElement(AlertBanner, { tone: 'danger' }, 'Error Notice'),
        React.createElement(SegmentedControl<'a' | 'b'>, {
          options: [
            { id: 'a', label: 'Alpha', count: '2', tone: 'brand' },
            { id: 'b', label: 'BetaTab', tone: 'warn' },
          ],
          value: 'a',
          onChange: () => undefined,
        }),
        React.createElement(StatCard, {
          label: 'Revenue',
          value: '1,200',
          tone: 'ok',
          onClick: () => undefined,
        }),
        React.createElement(BottomNav<'overview' | 'receipts' | 'users'>, {
          items: [
            { id: 'overview', label: 'Overview', icon: LayoutDashboard },
            { id: 'receipts', label: 'Receipts', icon: Receipt, count: 3 },
            { id: 'users', label: 'Users', icon: Users },
          ],
          activeId: 'overview',
          onSelect: () => undefined,
          ariaLabel: 'Nav',
        }),
        React.createElement(DesktopNav<'overview' | 'receipts'>, {
          items: [
            { id: 'overview', label: 'Overview', icon: LayoutDashboard },
            { id: 'receipts', label: 'Receipts', icon: Receipt, count: 3, badgeTone: 'warn' },
          ],
          activeId: 'overview',
          onSelect: () => undefined,
          ariaLabel: 'Desktop Nav',
        })
      ),
      'en'
    );

    expect(html).toContain('Tonal');
    expect(html).toContain('AccentBadge');
    expect(html).toContain('bg-accent-soft');
    expect(html).toContain('rs-card-interactive');
    expect(html).toContain('bg-warn-soft');
    expect(html).toContain('role="switch"');
    expect(html).toContain('Error Notice');
    expect(html).toContain('role="tablist"');
    expect(html).toContain('safe-bottom');
  });

  it('renders Auth loading and error screens cleanly without overflow classes', () => {
    const loadingHtml = renderWithProviders(React.createElement(AuthLoadingScreen), 'fa');
    const errorHtml = renderWithProviders(
      React.createElement(AuthErrorScreen, { error: 'Unauthorized' }),
      'en'
    );

    expect(loadingHtml).toContain('safe-top');
    expect(loadingHtml).not.toContain('w-screen');
    expect(errorHtml).toContain('Unauthorized');
    expect(errorHtml).not.toContain('w-screen');
  });

  it('renders User Portal headers and all 5 tabs in FA and EN with zero Beta/Preview remnants', () => {
    for (const locale of ['fa', 'en'] as const) {
      const userSurfaceHtml = renderWithProviders(
        React.createElement(
          'div',
          null,
          React.createElement(UserPortalHeader, {
            user: sampleTelegramUser,
            onRefresh: () => undefined,
            isAdminView: true,
            onSwitchToAdmin: () => undefined,
            balance: 450_000,
            currency: sampleSettings.currency,
          }),
          React.createElement(DashboardTab, {
            profile: sampleProfile,
            settings: sampleSettings,
            configs: sampleConfigs,
            transactions: sampleTransactions,
            onSwitchTab: () => undefined,
            onOpenService: () => undefined,
          }),
          React.createElement(ServicesTab, {
            configs: sampleConfigs,
            botUsername: sampleSettings.botUsername,
            onOpenQr: () => undefined,
            onGoToShop: () => undefined,
            onNotify: () => undefined,
          }),
          React.createElement(ShopTab, {
            packages: samplePackages,
            currency: sampleSettings.currency,
            customVolumeSettings: sampleSettings.customVolume,
            botUsername: sampleSettings.botUsername,
            onSelectPackage: () => undefined,
          }),
          React.createElement(WalletTab, {
            profile: sampleProfile,
            settings: sampleSettings,
            transactions: sampleTransactions,
            onNotify: () => undefined,
          }),
          React.createElement(ReferralTab, {
            profile: sampleProfile,
            settings: sampleSettings,
            onNotify: () => undefined,
          })
        ),
        locale
      );

      expect(userSurfaceHtml).toContain('u100200_vpn1');
      expect(userSurfaceHtml).toContain('REF_REZA_99');
      expect(userSurfaceHtml).toContain('https://t.me/rebecca_test_bot?start=REF_REZA_99');
      // Zero Beta/Preview remnants on the production User Portal surface
      expect(userSurfaceHtml).not.toMatch(/بتا|پیش‌نمایش|\bBeta\b|\bPreview\b/i);
    }
  });

  it('renders Admin Console header, RTL-aligned OverviewAnalytics, HealthBanner, and ModulesTab cleanly', () => {
    const adminFaHtml = renderWithProviders(
      React.createElement(
        'div',
        null,
        React.createElement(AdminHeader, {
          user: sampleTelegramUser,
          appVersion: {
            name: 'RebeccaSellBot',
            version: '0.3.0',
            displayVersion: 'v0.3.0-dev.3',
            channel: 'dev',
            branch: 'dev',
            commit: '97f3c6e',
          },
          onRefresh: () => undefined,
          onClose: () => undefined,
          onSwitchToUserPortal: () => undefined,
          onOpenMore: () => undefined,
        }),
        React.createElement(HealthBanner, {
          panelHealth: { configured: 2, healthy: 2, latencyMs: 42 },
          dbLatencyMs: 8,
          onSwitchToPanels: () => undefined,
        }),
        React.createElement(OverviewAnalytics, { stats: sampleStats }),
        React.createElement(ModulesTab, {
          botUsername: 'rebecca_test_bot',
          onOpenBankCards: () => undefined,
          onOpenReceiptSettings: () => undefined,
        }),
        React.createElement(UserSearchBar, {
          searchQuery: '',
          onSearchChange: () => undefined,
          onSearch: () => undefined,
          onClear: () => undefined,
          totalCount: 42,
          onOpenUserGroups: () => undefined,
          onOpenAddUser: () => undefined,
        }),
        React.createElement(ReceiptCard, {
          receipt: {
            id: 'rec_1791234567890_a1b2c3',
            telegramId: 55555,
            amount: 100_000,
            status: 'voided',
            createdAt: '2026-11-22T10:00:00.000Z',
            duplicateOfReceiptId: 'rec_1791234000000_x9y8z7',
            voidReason: 'شارژ اشتباه',
          },
          onInspectUser: () => undefined,
        }),
        React.createElement(PanelCard, {
          panel: {
            id: 'panel_1',
            name: 'DE Main',
            baseUrl: 'https://panel.example.com',
            enabled: true,
            isDefault: true,
            credentialConfigured: true,
            credentialMode: 'api_key',
            services: [{ serviceId: 1, name: 'Main', isDefault: true }],
          },
          onTest: () => undefined,
          onEdit: () => undefined,
          onManageServices: () => undefined,
          onToggle: () => undefined,
          onSetDefault: () => undefined,
          onDelete: () => undefined,
          isTesting: false,
        })
      ),
      'fa'
    );

    expect(adminFaHtml).toContain('نمای کاربری');
    expect(adminFaHtml).toContain('تنظیمات و بیشتر');
    expect(adminFaHtml).not.toContain('بیشتر و تنظیمات');
    // Grouped Settings & More categories
    expect(adminFaHtml).toContain('پرداخت و مالی');
    expect(adminFaHtml).toContain('کاربران و رشد');
    expect(adminFaHtml).toContain('ارتباطات و کانال‌ها');
    expect(adminFaHtml).toContain('نگهداری و پاکسازی');
    // Icon-only top-left actions in Users header (accessible aria-label, no visible label span)
    expect(adminFaHtml).toContain('aria-label="گروه‌های کاربری"');
    expect(adminFaHtml).toContain('aria-label="افزودن کاربر"');
    expect(adminFaHtml).not.toContain('>گروه‌های کاربری<');
    expect(adminFaHtml).not.toContain('>افزودن کاربر<');
    // Regression guard: desktop-only version badge must NOT emit an unprefixed `inline-flex` that overrides `hidden`
    expect(adminFaHtml).not.toMatch(/class="inline-flex[^"]*hidden md:inline-flex/);
    expect(adminFaHtml).toContain('hidden md:inline-flex');
    expect(adminFaHtml).not.toContain('نسخه آزمایشی');
    expect(adminFaHtml).toContain('dir="ltr"');
    expect(adminFaHtml).toContain('۸۷٪');
    expect(adminFaHtml).toContain('سرویس تست رایگان');
    expect(adminFaHtml).toContain('باز کردن در ربات');
    expect(adminFaHtml).toContain('باطل‌شده');
    expect(adminFaHtml).not.toContain('در انتظار بررسی');
    expect(adminFaHtml).toContain('رسید تکراری');
    expect(adminFaHtml).toContain('کلید API');
    expect(adminFaHtml).not.toContain('>api_key<');
    expect(adminFaHtml).toContain('۴۲ms');
  });

  it('renders upgraded purchase/renewal UX: categories, flash sale, expired dashboard attention, wallet deficit & gift card, and renewal modal', () => {
    const expiredConfig: UserConfigRecord = {
      ...sampleConfigs[0]!,
      id: 'cfg-expired',
      configUsername: 'u100200_expired',
      panelStatus: 'expired',
    };
    const discountedPackages: UserPackageItem[] = [
      {
        id: 'pkg-50',
        name: 'پکیج ویژه ۵۰ گیگ',
        gbAmount: 50,
        durationDays: 30,
        price: 150_000,
        originalPrice: 200_000,
        discountAmount: 50_000,
        activeDiscountTitle: 'تخفیف شب یلدا',
        categoryId: 'cat-vip',
        startOnFirstUse: true,
        featured: true,
      },
    ];

    const html = renderWithProviders(
      React.createElement(
        'div',
        null,
        React.createElement(DashboardTab, {
          profile: sampleProfile,
          settings: sampleSettings,
          configs: [expiredConfig],
          transactions: sampleTransactions,
          onSwitchTab: () => undefined,
          onRenewConfig: () => undefined,
        }),
        React.createElement(ServicesTab, {
          configs: [expiredConfig],
          botUsername: sampleSettings.botUsername,
          currency: sampleSettings.currency,
          onOpenQr: () => undefined,
          onGoToShop: () => undefined,
          onRenewConfig: () => undefined,
          onNotify: () => undefined,
        }),
        React.createElement(ShopTab, {
          packages: discountedPackages,
          categories: [{ id: 'cat-vip', name: 'سرویس VIP', displayOrder: 0 }],
          currency: sampleSettings.currency,
          customVolumeSettings: sampleSettings.customVolume,
          botUsername: sampleSettings.botUsername,
          onSelectPackage: () => undefined,
        }),
        React.createElement(WalletTab, {
          profile: sampleProfile,
          settings: sampleSettings,
          transactions: sampleTransactions,
          deficitContext: { amount: 45_000, itemName: 'پکیج ویژه ۵۰ گیگ' },
          onClearDeficit: () => undefined,
          onNotify: () => undefined,
        }),
        React.createElement(AutoRenewModal, {
          isOpen: true,
          onClose: () => undefined,
          config: expiredConfig,
          currency: sampleSettings.currency,
          onNotify: () => undefined,
        }),
        React.createElement(CheckoutModal, {
          isOpen: true,
          onClose: () => undefined,
          mode: 'renewal',
          pkg: null,
          targetConfig: expiredConfig,
          availableBalance: 450_000,
          currency: sampleSettings.currency,
          onGoToWallet: () => undefined,
          onSuccess: () => undefined,
        })
      ),
      'fa'
    );

    expect(html).toContain('تخفیف شب یلدا');
    expect(html).toContain('سرویس VIP');
    expect(html).toContain('شروع از اولین اتصال');
    expect(html).toContain('نیازمند تمدید');
    expect(html).not.toContain('هنوز سرویس فعالی ندارید');
    expect(html).toContain('کسری موجودی برای تکمیل سفارش');
    expect(html).toContain('ثبت کد هدیهٔ شارژ');
    expect(html).toContain('تنظیم تمدید خودکار');
    expect(html).toContain('تمدید سرویس');
  });

  it('prevents Button px-0 icon collapse, renders upgraded Modal & ManageServicesModal, and keeps standard backdrop-filter after -webkit prefix', () => {
    const iconBtnHtml = renderWithProviders(
      React.createElement(
        Button,
        {
          size: 'sm',
          variant: 'primary',
          className: 'w-9 px-0 sm:w-auto sm:px-3.5',
          'aria-label': 'Add',
        },
        React.createElement(Plus, { className: 'w-4 h-4 shrink-0' })
      ),
      'fa'
    );
    // Must not emit default `px-3.5` before custom `px-0` (Tailwind v4 source-order clash crushes icons)
    expect(iconBtnHtml).not.toMatch(/\bpx-3\.5\b[^"]*\bpx-0\b/);
    expect(iconBtnHtml).toContain('[&amp;&gt;svg]:shrink-0');

    const modalHtml = renderWithProviders(
      React.createElement(
        Modal,
        {
          isOpen: true,
          onClose: () => undefined,
          title: 'تست مودال',
          subtitle: 'توضیح کوتاه',
          footer: React.createElement('span', null, 'فوتر'),
        },
        React.createElement('div', null, 'محتوا')
      ),
      'fa'
    );
    expect(modalHtml).toContain('rs-modal-backdrop');
    expect(modalHtml).toContain('rs-modal-sheet');
    expect(modalHtml).not.toContain('rs-backdrop-blur');

    const manageServicesHtml = renderWithProviders(
      React.createElement(ManageServicesModal, {
        isOpen: true,
        onClose: () => undefined,
        loading: false,
        onAddService: async () => undefined,
        onUpdateService: async () => undefined,
        onSetDefaultService: async () => undefined,
        onSetCustomTarget: async () => undefined,
        onDeleteService: async () => undefined,
        panel: {
          id: 'panel_1',
          name: 'پنل اصلی',
          baseUrl: 'https://panel.example.com',
          enabled: true,
          isDefault: true,
          credentialConfigured: true,
          credentialMode: 'api_key',
          services: [
            {
              serviceId: 1,
              name: 'سرویس پیش‌فرض',
              enabled: true,
              isDefault: true,
              isCustomTarget: true,
              activeConfigsCount: 47,
              maxConfigs: 100,
              stockRemaining: 12,
              dailyCreateLimit: 20,
              todayCreatedCount: 3,
            },
          ],
        },
      }),
      'fa'
    );
    expect(manageServicesHtml).toContain('مدیریت سرویس‌های متصل');
    expect(manageServicesHtml).toContain('ظرفیت');
    expect(manageServicesHtml).toContain('سهمیه');
    expect(manageServicesHtml).toContain('روزانه');
    expect(manageServicesHtml).toContain('نام سرویس');
    expect(manageServicesHtml).not.toContain('max-h-80');

    // Guard against Vite/LightningCSS stripping standard `backdrop-filter` when `-webkit-backdrop-filter` is declared after it
    const appCss = fs.readFileSync(
      path.resolve(process.cwd(), 'webapp/src/styles/app.css'),
      'utf8'
    );
    expect(appCss).not.toMatch(/(?:^|\n)\s+backdrop-filter:[^\n]+\n\s+-webkit-backdrop-filter:/u);
    expect(appCss).toMatch(
      /\.rs-glass-dock\s*\{[\s\S]*?-webkit-backdrop-filter:[^;]+;[\s\S]*?\bbackdrop-filter:/u
    );
  });

  it('renders Hybrid Liquid Glass wrappers and verbatim primitives safely under SSR (fa/en), protects Persian cursive shaping, and excludes Three.js', async () => {
    await preloadLocale('en');
    resetGlassCapabilityCacheForTest();
    expect(detectWebGL2Support()).toBe(false);
    expect(detectReducedMotion()).toBe(false);
    expect(hasComplexScript('تأیید و پرداخت')).toBe(true);
    expect(hasComplexScript('Confirm Order')).toBe(false);

    const wrappedFa = wrapGlassLabel('خرید سرویس', 'rtl');
    expect(React.isValidElement(wrappedFa)).toBe(true);
    expect(wrapGlassLabel('Buy Plan', 'ltr')).toBe('Buy Plan');
    expect(wrapGlassLabel(null, 'rtl')).toBeNull();

    for (const locale of ['fa', 'en'] as const) {
      const wrapperHtml = renderWithProviders(
        React.createElement(
          'div',
          null,
          React.createElement(
            LiquidGlassButton,
            { variant: 'primary', size: 'md', block: true },
            locale === 'fa' ? 'شارژ کیف پول' : 'Top Up Wallet'
          ),
          React.createElement(
            LiquidGlassButton,
            { variant: 'clear', material: 'clear', size: 'md' },
            locale === 'fa' ? 'خرید سرویس' : 'Buy Service'
          ),
          React.createElement(
            LiquidActionButton,
            {
              variant: 'primary',
              size: 'md',
              pendingLabel: locale === 'fa' ? 'در حال ساخت...' : 'Creating...',
              successLabel: locale === 'fa' ? 'آماده شد' : 'Ready',
              onAction: () => Promise.resolve(),
            },
            locale === 'fa' ? 'دریافت تست رایگان' : 'Claim Free Trial'
          ),
          React.createElement(
            LiquidButtonGroup,
            { size: 'sm', 'aria-label': 'Actions' },
            React.createElement(LiquidButtonGroupItem, { 'aria-label': 'Sync' }, 'Sync'),
            React.createElement(LiquidButtonGroupSeparator),
            React.createElement(LiquidButtonGroupItem, { 'aria-label': 'Claim' }, 'Claim')
          ),
          React.createElement(LiquidSlideToConfirm, {
            label: locale === 'fa' ? 'به راست بکشید · ۱۸۰,۰۰۰ تومان' : 'Slide · 180,000 Toman',
            confirmLabel: locale === 'fa' ? 'تأیید و پرداخت از کیف پول' : 'Confirm with Wallet',
            pendingLabel: locale === 'fa' ? 'در حال انجام پرداخت...' : 'Processing...',
            successLabel: locale === 'fa' ? 'پرداخت تأیید شد' : 'Confirmed',
            onConfirm: () => Promise.resolve(),
          }),
          React.createElement(LiquidGlassLens, { value: 'overview' }),
          React.createElement(FreeTrialBanner, {
            trial: { enabled: true, eligible: true, gb: 1, days: 1 },
            onNotify: () => undefined,
          }),
          React.createElement(SmartConnectButtons, {
            subUrl: 'https://sub.example.com/u100200_vpn1',
            configUsername: 'u100200_vpn1',
          })
        ),
        locale
      );

      expect(wrapperHtml).toContain('role="toolbar"');
      expect(wrapperHtml).toContain(locale === 'fa' ? 'شارژ کیف پول' : 'Top Up Wallet');
      expect(wrapperHtml).toContain(locale === 'fa' ? 'دریافت تست رایگان' : 'Claim Free Trial');
      expect(wrapperHtml).toContain(
        locale === 'fa' ? 'تأیید و پرداخت از کیف پول' : 'Confirm with Wallet'
      );
    }

    // Direct SSR safety of verbatim bilalgursen/liquid-glass primitives (must not crash on window/document/WebGL2)
    const verbatimSsrHtml = renderToStaticMarkup(
      React.createElement(
        'div',
        null,
        React.createElement(
          GlassButton,
          { material: 'tinted', className: 'bg-blue-600 text-white' },
          'Glass'
        ),
        React.createElement(
          GlassActionButton,
          { material: 'tinted', onAction: () => Promise.resolve() },
          React.createElement('span', { dir: 'rtl' }, 'دریافت تست')
        ),
        React.createElement(
          GlassButtonGroup,
          { 'aria-label': 'Toolbar' },
          React.createElement(GlassButtonGroupItem, null, 'One')
        ),
        React.createElement(
          GlassSlideToConfirm,
          { onConfirm: () => Promise.resolve() },
          'Slide to confirm'
        )
      )
    );
    expect(verbatimSsrHtml).toContain('data-glass-host');
    expect(verbatimSsrHtml).toContain('Slide to confirm');

    // Verify GlassToaster queue contract (success/warning/error/dismiss) and SSR safety
    const glassQueue = createToaster({ duration: 3600 });
    const okId = glassQueue.success('ذخیره شد');
    const warnId = glassQueue.warning('هشدار');
    const errId = glassQueue.error('خطا');
    expect(glassQueue.toasts().map((item) => item.id)).toEqual([errId, warnId, okId]);
    glassQueue.dismiss(warnId);
    expect(glassQueue.toasts().map((item) => item.id)).toEqual([errId, okId]);
    glassQueue.dismiss();
    expect(glassQueue.toasts()).toHaveLength(0);
    const toasterSsrHtml = renderToStaticMarkup(
      React.createElement(GlassToaster, {
        toaster: glassQueue,
        side: 'top',
        align: 'center',
        gather: false,
      })
    );
    expect(typeof toasterSsrHtml).toBe('string');

    // Enforce zero Three.js dependency and zero controls/ folder
    const pkgJson = JSON.parse(
      fs.readFileSync(path.resolve(process.cwd(), 'package.json'), 'utf8')
    ) as {
      dependencies?: Record<string, string>;
      devDependencies?: Record<string, string>;
    };
    expect(pkgJson.dependencies?.three).toBeUndefined();
    expect(pkgJson.devDependencies?.three).toBeUndefined();
    expect(
      fs.existsSync(
        path.resolve(process.cwd(), 'webapp/src/shared/components/liquid-glass/controls')
      )
    ).toBe(false);

    // Regression guards for iOS safe-area deduplication, dark-surface clear fallback, and semantic toolbar labeling
    const appCss = fs.readFileSync(
      path.resolve(process.cwd(), 'webapp/src/styles/app.css'),
      'utf8'
    );
    expect(appCss).toMatch(
      /\.rs-glass-toaster-region\s*\{[\s\S]*?margin-top:\s*max\(0px,\s*calc\(var\(--rs-safe-top,\s*0px\)\s*-\s*env\(safe-area-inset-top,\s*0px\)\)\)/u
    );
    expect(appCss).toMatch(/\.rs-clear-on-dark\s*\{[^}]*background-color:/u);
    expect(appCss).not.toMatch(/\.rs-clear-on-dark\s*\{[^}]*!important/u);

    // Guard against Tailwind v4 source-order clash when Button receives custom height/radius (e.g. 40px pill beside LiquidGlassButton)
    const pillBtnHtml = renderWithProviders(
      React.createElement(
        Button,
        { size: 'md', variant: 'secondary', className: 'h-10 min-h-10 rounded-full' },
        'Paired'
      ),
      'fa'
    );
    expect(pillBtnHtml).toContain('h-10 min-h-10 rounded-full');
    expect(pillBtnHtml).not.toMatch(/\bh-11\b|\bmin-h-11\b|\brounded-ctl\b/);

    const headerActionsHtml = renderWithProviders(
      React.createElement(UserPortalHeader, {
        user: sampleTelegramUser,
        onRefresh: () => undefined,
      }),
      'fa'
    );
    expect(headerActionsHtml).toContain('aria-label="ابزارهای سریع"');
    expect(headerActionsHtml).not.toContain('role="toolbar" aria-label="به‌روزرسانی"');

    // Regression guard: glassRuntime disables cross-button COHESION so modal buttons never carve notches over background page buttons
    const glassRuntimeSrc = fs.readFileSync(
      path.resolve(process.cwd(), 'webapp/src/shared/components/ui/glassRuntime.tsx'),
      'utf8'
    );
    expect(glassRuntimeSrc).toContain('COHESION.on = false');

    // Regression guard: BottomNav and DesktopNav use seamless opaque `--rs-nav-pill` without border/rs-glass-lens pop-in
    const bottomNavHtml = renderWithProviders(
      React.createElement(BottomNav, {
        items: [
          { id: 'overview', label: 'داشبورد', icon: LayoutDashboard },
          { id: 'receipts', label: 'رسیدها', icon: Receipt },
        ],
        activeId: 'overview',
        onSelect: () => undefined,
        ariaLabel: 'ناوبری',
      }),
      'fa'
    );
    expect(bottomNavHtml).toContain('bg-[var(--rs-nav-pill)]');
    expect(bottomNavHtml).not.toContain('rs-glass-lens');
    expect(bottomNavHtml).not.toContain('border-brand/20');

    const desktopNavHtml = renderWithProviders(
      React.createElement(DesktopNav, {
        items: [
          { id: 'overview', label: 'داشبورد', icon: LayoutDashboard },
          { id: 'receipts', label: 'رسیدها', icon: Receipt },
        ],
        activeId: 'overview',
        onSelect: () => undefined,
        ariaLabel: 'ناوبری',
      }),
      'fa'
    );
    expect(desktopNavHtml).toContain('bg-[var(--rs-nav-pill)]');
    expect(desktopNavHtml).not.toContain('rs-glass-lens');

    // Regression guard: SegmentedControl & DesktopNav measure border-box widths (immune to GlassLens
    // absolute <canvas> scrollWidth expansion), keep `overflow-visible` when not overflowing so the
    // swollen lens/shadow never clips, avoid `-my-*` margins, and wrap RTL GlassLens labels in RLE
    // (`formatGlassLensLabel`) only when client-side WebGL2 GlassLens is active.
    expect(formatGlassLensLabel('۹۰ روز', false)).toBe('۹۰ روز');
    expect(formatGlassLensLabel('۹۰ روز', true)).toBe('\u202B۹۰ روز\u202C');
    expect(formatGlassLensLabel('Orphanها', true)).toBe('\u202BOrphanها\u202C');
    expect(formatGlassLensLabel('', true)).toBe('');

    const segSrc = fs.readFileSync(
      path.resolve(process.cwd(), 'webapp/src/shared/components/ui/SegmentedControl.tsx'),
      'utf8'
    );
    expect(segSrc).toContain('disabled={edges.overflowing}');
    expect(segSrc).toContain('bg-[var(--rs-seg-pill)]');
    expect(segSrc).toContain('overflow-visible');
    expect(segSrc).not.toContain('.scrollWidth');
    expect(segSrc).not.toContain('-my-');

    const desktopNavSrc = fs.readFileSync(
      path.resolve(process.cwd(), 'webapp/src/shared/components/layout/DesktopNav.tsx'),
      'utf8'
    );
    expect(desktopNavSrc).toContain('overflow-visible');
    expect(desktopNavSrc).not.toContain('.scrollWidth');
    expect(desktopNavSrc).not.toContain('-my-');

    const smartConnectSrc = fs.readFileSync(
      path.resolve(
        process.cwd(),
        'webapp/src/features/user-portal/components/SmartConnectButtons.tsx'
      ),
      'utf8'
    );
    expect(smartConnectSrc).toContain('buildSmartConnectHandoffUrl');
    expect(smartConnectSrc).toContain('tg.openLink(handoffUrl)');

    const segHtml = renderWithProviders(
      React.createElement(SegmentedControl, {
        options: [
          { id: '7d', label: '۷ روز' },
          { id: '30d', label: '۳۰ روز' },
          { id: '90d', label: '۹۰ روز', count: '۱۲' },
        ],
        value: '7d',
        onChange: () => undefined,
        fullWidth: false,
      }),
      'fa'
    );
    expect(segHtml).toMatch(/^<div class="(?:inline-)?flex flex-col/);
    expect(segHtml).not.toMatch(/^<div[^>]*-my-/);
    expect(segHtml).toContain('overflow-visible');
    expect(segHtml).toContain('۹۰ روز');
    expect(segHtml).not.toContain('\u202B');
    expect(segHtml).toContain('<bdi dir="ltr"');

    // Regression guard: ReceiptCard keeps hex receipt short IDs in clean ASCII (no mixed `#۲fbb`)
    const receiptHtml = renderWithProviders(
      React.createElement(ReceiptCard, {
        receipt: {
          id: 'rec_1791234567890_2fbb',
          telegramId: 1393719181,
          amount: 60104,
          status: 'approved',
          createdAt: '2026-12-06T12:00:00.000Z',
          user: { telegramId: 1393719181, firstName: 'Ali', username: 'ali' },
        } as never,
        onInspectUser: () => undefined,
      }),
      'fa'
    );
    expect(receiptHtml).toContain('#2fbb');
    expect(receiptHtml).not.toContain('#۲fbb');

    // SSR smoke: CleanupModal & redesigned OrphansSection render cleanly in FA and EN
    for (const loc of ['fa', 'en'] as const) {
      const cleanupHtml = renderWithProviders(
        React.createElement(CleanupModal, {
          isOpen: true,
          onClose: () => undefined,
          onNotify: () => undefined,
        }),
        loc
      );
      expect(cleanupHtml).toContain(
        loc === 'fa' ? 'مرکز پاکسازی و نگهداری' : 'Cleanup &amp; Maintenance Center'
      );

      const orphansHtml = renderWithProviders(
        React.createElement(OrphansSection, {
          isOpen: true,
          panels: [],
          panelNameById: new Map(),
          onNotify: () => undefined,
        }),
        loc
      );
      expect(orphansHtml).toContain(loc === 'fa' ? 'پنل بدون مالک' : 'Remote Unbound');
      expect(orphansHtml).toContain(loc === 'fa' ? 'لوکال بی‌سرور' : 'Missing Remote');
    }
  });

  it('renders v0.8.0 native PromosModal, DiscountsModal, promoted ModulesTab, and Modern Web Guidance CSS/Modal invariants', async () => {
    await preloadLocale('en');
    // 1. PromosModal & DiscountsModal SSR smoke in FA and EN
    for (const loc of ['fa', 'en'] as const) {
      const promosHtml = renderWithProviders(
        React.createElement(PromosModal, {
          isOpen: true,
          onClose: () => undefined,
          onNotify: () => undefined,
        }),
        loc
      );
      expect(promosHtml).toContain(loc === 'fa' ? 'کدهای تخفیف و هدیه' : 'Promo &amp; Gift Codes');
      expect(promosHtml).toContain(loc === 'fa' ? 'تولید دسته‌ای' : 'Bulk Generate');
      expect(promosHtml).toContain('rs-scroll-fade-x');

      const discountsHtml = renderWithProviders(
        React.createElement(DiscountsModal, {
          isOpen: true,
          onClose: () => undefined,
          onNotify: () => undefined,
        }),
        loc
      );
      expect(discountsHtml).toContain(
        loc === 'fa' ? 'تخفیف‌های فصلی و کاتالوگ' : 'Seasonal &amp; Catalog Discounts'
      );
      expect(discountsHtml).toContain(loc === 'fa' ? 'کمپین جدید' : 'New Campaign');
    }

    // 2. ModulesTab promotes Auto Backup into unified Report Group & Backup in Zone 1 (17 active tools) and leaves 4 modules in Zone 2
    const modulesFaHtml = renderWithProviders(
      React.createElement(ModulesTab, {
        botUsername: 'rebecca_test_bot',
        onOpenPromos: () => undefined,
        onOpenDiscounts: () => undefined,
      }),
      'fa'
    );
    expect(modulesFaHtml).toContain('فروش و کمپین‌ها');
    expect(modulesFaHtml).toContain('گروه گزارش و بکاپ خودکار');
    expect(modulesFaHtml).toContain('به‌زودی');
    expect(modulesFaHtml).not.toContain('۱۷ ابزار فعال');
    expect(modulesFaHtml).not.toContain('۴ بخش در ربات');
    // Regression guard: ModulesTab uses flex gap (not Tailwind v4 `:where(.space-y-*)`) so `h3.m-0` never collapses header-to-card spacing
    expect(modulesFaHtml).toContain('flex flex-col gap-3');
    expect(modulesFaHtml).not.toMatch(/class="[^"]*space-y-[^"]*"><h3[^>]*\bm-0\b/);

    // Unified single-signal module status priority (alert > active > muted)
    const statusMap = resolveModuleStatuses(
      {
        promos: { totalCount: 2, activeCount: 1, totalRedemptions: 8 },
        discounts: { totalCount: 0, activeCount: 0, scheduledCount: 0 },
        bankCards: { totalCount: 2, activeCount: 2, uniqueTopupAmountEnabled: true },
        gateways: { forappEnabled: true, forappUnmatchedCount: 2, nowpaymentsEnabled: true },
        receiptSettings: { enabled: true, duplicatePolicy: 'warn' },
        userGroups: { totalCount: 0, defaultGroupName: null, creditVipCount: 0 },
        forcedJoin: { scope: 'off', activeCount: 0 },
        bulkGift: { activeCount: 0 },
        broadcasts: { runningCount: 0, scheduledCount: 0 },
        channels: { totalCount: 1, readyCount: 1 },
        cleanup: { manualReviewPendingCount: 0, openOrphansCount: 0 },
        referralFraud: { enabled: true, openCount: 3 },
      },
      (key, vars) => (vars ? `${key}:${JSON.stringify(vars)}` : key),
      (n) => String(n)
    );
    expect(statusMap['auto-gateways']?.emphasis).toBe('alert');
    expect(statusMap['referral-fraud']?.emphasis).toBe('alert');
    expect(statusMap['referral-fraud']?.tone).toBe('danger');
    expect(statusMap.promo?.emphasis).toBe('active');
    expect(statusMap.discounts?.emphasis).toBe('muted');
    expect(statusMap['audit-explorer']).toBeUndefined();

    // 3. Modern Web Guidance & v0.8.0 invariants on Modal, CSS, deferred glass, and CleanupModal
    const modalSrc = fs.readFileSync(
      path.resolve(process.cwd(), 'webapp/src/shared/components/ui/Modal.tsx'),
      'utf8'
    );
    expect(modalSrc).not.toContain('document.body.style.overflow');
    expect(modalSrc).toContain('overscroll-contain');
    expect(modalSrc).toContain('nextStackedZIndex');
    expect(modalSrc).toContain('useLayoutEffect');

    const appCss = fs.readFileSync(
      path.resolve(process.cwd(), 'webapp/src/styles/app.css'),
      'utf8'
    );
    expect(appCss).toContain('@property --fade-start');
    expect(appCss).toContain('@property --fade-end');
    expect(appCss).toContain('.rs-scroll-fade-x');
    expect(appCss).toContain('animation-duration: auto, auto');
    expect(appCss).toContain('.rs-tab-panel--inactive');
    expect(appCss).toContain('content-visibility: hidden');
    expect(appCss).toContain('.rs-list-item-auto');
    expect(appCss).toContain('contain-intrinsic-size: auto none auto 96px');

    const glassCapSrc = fs.readFileSync(
      path.resolve(process.cwd(), 'webapp/src/shared/components/ui/glassCapability.ts'),
      'utf8'
    );
    expect(glassCapSrc).toContain('requestIdleCallback');

    const cleanupSrc = fs.readFileSync(
      path.resolve(process.cwd(), 'webapp/src/features/admin/cleanup/CleanupModal.tsx'),
      'utf8'
    );
    for (const table of [
      'inventory_reservations',
      'pending_username_grants',
      'channel_posts',
      'config_reconciliation_issues',
      'analytics_daily_events',
    ]) {
      expect(cleanupSrc).toContain(`${table}:`);
    }
  });
});
