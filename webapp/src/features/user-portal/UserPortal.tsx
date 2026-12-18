import React, { Suspense, lazy, useState, useRef, useEffect, useMemo } from 'react';
import {
  AlertCircle,
  ShieldAlert,
  LogOut,
  RefreshCw,
  MessageCircle,
  Send,
  Wrench,
  Lock,
  Ticket,
} from 'lucide-react';
import { useQueryClient } from '@tanstack/react-query';
import { UserPortalHeader } from './components/UserPortalHeader.js';
import { UserBottomNav } from './components/UserBottomNav.js';
import { FreeTrialResultModal } from './components/FreeTrialSection.js';
import { ForcedJoinFullScreen, extractForcedJoinPayload } from './components/ForcedJoinGate.js';
import { DashboardTab } from './tabs/DashboardTab.js';
import { useToast } from '@/shared/components/ui/Toast.js';
import { Button } from '@/shared/components/ui/Button.js';
import { Card } from '@/shared/components/ui/Card.js';
import { IconTile } from '@/shared/components/ui/IconTile.js';
import { Skeleton, SkeletonCard, SkeletonList } from '@/shared/components/ui/Skeleton.js';
import { AppShell } from '@/shared/components/layout/AppShell.js';
import { DesktopNav } from '@/shared/components/layout/DesktopNav.js';
import { AppVersionFooter } from '@/shared/components/ui/VersionBadge.js';
import { useUserNavItems } from './hooks/useUserNavItems.js';
import { useTelegramBackButton } from '@/shared/hooks/useTelegramBackButton.js';
import { useHaptic } from '@/shared/hooks/useHaptic.js';
import { useLanguage } from '@/shared/i18n/LanguageContext.js';
import { ApiClientError, onSessionExpired } from '@/shared/lib/api.js';
import { resolveClientAppVersion } from '@/shared/lib/appVersion.js';
import { parseWebAppDeepLink } from '@/shared/lib/deepLinks.js';
import { minimizeOrCloseWebApp } from '@/shared/lib/telegramNavigation.js';
import {
  useUserBootstrap,
  useUserProfile,
  useUserConfigs,
  useUserPackages,
  useUserTransactions,
} from './hooks/useUserPortalData.js';
import type { TelegramWebAppUser } from '@/shared/types/telegram.js';
import type { AppVersionInfo } from '@/shared/types/api.js';
import type {
  UserTabType,
  UserPackageItem,
  UserConfigRecord,
  WalletDeficitContext,
  TrialClaimResponse,
} from '@/shared/types/userPortal.js';

const ServicesTab = lazy(() =>
  import('./tabs/ServicesTab.js').then((m) => ({ default: m.ServicesTab }))
);
const ShopTab = lazy(() => import('./tabs/ShopTab.js').then((m) => ({ default: m.ShopTab })));
const WalletTab = lazy(() => import('./tabs/WalletTab.js').then((m) => ({ default: m.WalletTab })));
const ReferralTab = lazy(() =>
  import('./tabs/ReferralTab.js').then((m) => ({ default: m.ReferralTab }))
);
const QrCodeModal = lazy(() =>
  import('./components/QrCodeModal.js').then((m) => ({ default: m.QrCodeModal }))
);
const CheckoutModal = lazy(() =>
  import('./components/CheckoutModal.js').then((m) => ({ default: m.CheckoutModal }))
);

interface UserPortalProps {
  user: TelegramWebAppUser;
  startParam?: string;
  appVersion?: AppVersionInfo;
  isAdminView?: boolean;
  onSwitchToAdmin?: () => void;
}

interface SupportErrorPayload {
  supportUrl?: string;
  supportUsername?: string;
  supportLabel?: string;
  supportEnabled?: boolean;
}

const UserPortalSkeleton: React.FC = () => (
  <div className="flex w-full flex-col gap-4">
    <div className="flex w-full items-center justify-between gap-2 rounded-card border border-line rs-glass-chrome p-3.5">
      <div className="flex items-center gap-3 flex-1 min-w-0">
        <Skeleton className="h-10 w-10 rounded-tile shrink-0" />
        <div className="space-y-1.5 flex-1">
          <Skeleton className="h-4 w-32" />
          <Skeleton className="h-3 w-20" />
        </div>
      </div>
      <div className="flex items-center gap-1.5">
        <Skeleton className="h-9 w-9 rounded-ctl" />
        <Skeleton className="h-9 w-9 rounded-ctl" />
      </div>
    </div>
    <SkeletonCard />
    <div className="grid grid-cols-2 sm:grid-cols-4 gap-2.5">
      <Skeleton className="h-24 rounded-tile" />
      <Skeleton className="h-24 rounded-tile" />
      <Skeleton className="h-24 rounded-tile" />
      <Skeleton className="h-24 rounded-tile" />
    </div>
    <SkeletonList count={2} />
  </div>
);

const SectionErrorCard: React.FC<{
  title?: string;
  message?: string;
  onRetry: () => void;
  isRetrying?: boolean;
}> = ({ title, message, onRetry, isRetrying = false }) => {
  const { t } = useLanguage();
  return (
    <Card
      tone="danger"
      padding="lg"
      className="anim-fade my-4 flex flex-col items-center gap-3 text-center text-ink"
    >
      <IconTile tone="danger" size="lg">
        <AlertCircle />
      </IconTile>
      <div className="flex flex-col gap-1 max-w-sm">
        <h4 className="font-semibold text-sm text-ink m-0">{title || t('common.networkError')}</h4>
        <p className="text-xs text-ink-soft leading-relaxed m-0">{message || t('common.error')}</p>
      </div>
      <Button
        variant="danger"
        size="sm"
        onClick={onRetry}
        disabled={isRetrying}
        loading={isRetrying}
      >
        <RefreshCw className={`w-3.5 h-3.5 ${isRetrying ? 'animate-spin' : ''}`} />
        <span>{t('common.retry')}</span>
      </Button>
    </Card>
  );
};

export const UserPortal: React.FC<UserPortalProps> = ({
  user,
  startParam,
  appVersion,
  isAdminView = false,
  onSwitchToAdmin,
}) => {
  const { t } = useLanguage();
  const { triggerHaptic } = useHaptic();
  const { notify } = useToast();
  const queryClient = useQueryClient();

  // Resolve initial deep link from Telegram `start_param` or URL query (`?tab=...&config=...`)
  const initialDeepLink = useMemo(() => {
    const rawStart =
      startParam ??
      (typeof window !== 'undefined'
        ? window.Telegram?.WebApp?.initDataUnsafe?.start_param
        : undefined);
    const search = typeof window !== 'undefined' ? window.location.search : '';
    return parseWebAppDeepLink(rawStart, search);
  }, [startParam]);

  const [activeTab, setActiveTab] = useState<UserTabType>(initialDeepLink.tab ?? 'dashboard');
  const [visitedTabs, setVisitedTabs] = useState<Set<UserTabType>>(
    () => new Set<UserTabType>([initialDeepLink.tab ?? 'dashboard'])
  );
  const [tabHistory, setTabHistory] = useState<UserTabType[]>(
    initialDeepLink.tab && initialDeepLink.tab !== 'dashboard'
      ? ['dashboard', initialDeepLink.tab]
      : ['dashboard']
  );
  const [focusedConfigId, setFocusedConfigId] = useState<string | null>(
    initialDeepLink.configId ?? null
  );

  // Modals state
  const [qrModal, setQrModal] = useState<{
    isOpen: boolean;
    subUrl: string;
    configUsername: string;
  }>({ isOpen: false, subUrl: '', configUsername: '' });

  const [checkoutModal, setCheckoutModal] = useState<{
    isOpen: boolean;
    mode: 'purchase' | 'renewal';
    pkg: UserPackageItem | null;
    targetConfig: UserConfigRecord | null;
  }>({ isOpen: false, mode: 'purchase', pkg: null, targetConfig: null });

  const [trialResult, setTrialResult] = useState<TrialClaimResponse | null>(null);
  const [walletDeficit, setWalletDeficit] = useState<WalletDeficitContext | null>(null);
  const [isSessionExpired, setIsSessionExpired] = useState(false);

  useEffect(() => {
    return onSessionExpired(() => {
      setIsSessionExpired(true);
    });
  }, []);

  // Single aggregated bootstrap request populates profile, configs, and recent transactions
  // in 1 round-trip; packages fetch is strictly deferred until entering Shop or opening checkout
  // so Dashboard-only visits avoid extra requests and never emit false `shop_enter` analytics.
  const bootstrapQuery = useUserBootstrap();
  const bootstrapReady = bootstrapQuery.isSuccess;

  const {
    data: profileDataFromCache,
    refetch: refetchProfile,
    isRefetching: isRefetchingProfile,
    isLoading: isProfileCacheLoading,
    isError: isProfileCacheError,
    error: profileCacheError,
  } = useUserProfile(bootstrapReady);

  const profileData = profileDataFromCache ?? bootstrapQuery.data?.profile;
  const isProfileLoading = bootstrapQuery.isLoading || (bootstrapReady && isProfileCacheLoading);
  const isProfileError = bootstrapQuery.isError || isProfileCacheError;
  const profileError = bootstrapQuery.error ?? profileCacheError;

  const {
    data: configsDataFromCache,
    refetch: refetchConfigs,
    isRefetching: isRefetchingConfigs,
    isError: isConfigsError,
    error: configsError,
  } = useUserConfigs(bootstrapReady);
  const configsData = configsDataFromCache ?? bootstrapQuery.data?.configs;

  const shouldLoadPackages = bootstrapReady && (visitedTabs.has('shop') || checkoutModal.isOpen);
  const {
    data: packagesData,
    refetch: refetchPackages,
    isLoading: isPackagesLoading,
    isRefetching: isRefetchingPackages,
    isError: isPackagesError,
    error: packagesError,
  } = useUserPackages(shouldLoadPackages);

  const {
    data: transactionsDataFromCache,
    isRefetching: isRefetchingTransactions,
    error: transactionsError,
  } = useUserTransactions(1, 10, 'all', bootstrapReady);
  const transactionsData = transactionsDataFromCache ?? bootstrapQuery.data?.transactions;

  const allErrors = useMemo(
    () => [profileError, configsError, packagesError, transactionsError].filter(Boolean),
    [profileError, configsError, packagesError, transactionsError]
  );

  const is401 =
    isSessionExpired ||
    allErrors.some((err) => err instanceof ApiClientError && err.status === 401);

  // Strict code matching avoids false positives from non-ban 403 responses
  const bannedError = allErrors.find(
    (err): err is ApiClientError => err instanceof ApiClientError && err.code === 'USER_BANNED'
  );
  const isBanned = Boolean(bannedError);

  const maintenanceError = allErrors.find(
    (err): err is ApiClientError => err instanceof ApiClientError && err.code === 'MAINTENANCE_MODE'
  );
  const isMaintenance = Boolean(maintenanceError);

  const forcedJoinError = allErrors.find(
    (err): err is ApiClientError =>
      err instanceof ApiClientError && err.code === 'CHANNEL_JOIN_REQUIRED'
  );
  const forcedJoinPayload = forcedJoinError ? extractForcedJoinPayload(forcedJoinError) : null;
  const isForcedJoinRequired = Boolean(forcedJoinPayload);

  const registrationBlockedError = allErrors.find(
    (err): err is ApiClientError =>
      err instanceof ApiClientError &&
      (err.code === 'REGISTRATION_CLOSED' || err.code === 'REGISTRATION_INVITE_ONLY')
  );
  const isRegistrationBlocked = Boolean(registrationBlockedError);

  // Notify on transient API errors once per distinct message
  const lastNotifiedErrorRef = useRef<string | null>(null);
  useEffect(() => {
    if (is401 || isBanned || isMaintenance || isForcedJoinRequired || isRegistrationBlocked) return;
    const activeError = allErrors[0];
    if (activeError) {
      const msg = activeError instanceof Error ? activeError.message : t('common.networkError');
      if (lastNotifiedErrorRef.current !== msg) {
        lastNotifiedErrorRef.current = msg;
        notify(msg, 'error');
      }
    } else {
      lastNotifiedErrorRef.current = null;
    }
  }, [
    allErrors,
    is401,
    isBanned,
    isMaintenance,
    isForcedJoinRequired,
    isRegistrationBlocked,
    notify,
    t,
  ]);

  const handleRetryProfile = () => {
    if (!bootstrapReady) {
      void bootstrapQuery.refetch();
      return;
    }
    void refetchProfile();
  };

  const handleRefresh = () => {
    triggerHaptic('light');
    // Refresh profile, configs, and page-1 transactions in a single `/api/user/bootstrap`
    // call without double-fetching individual endpoints; only refresh secondary active queries
    // (packages, receipts, wheel, usage, non-default tx pages) that aren't covered by bootstrap.
    void bootstrapQuery.refetch();
    void queryClient.invalidateQueries({
      queryKey: ['user'],
      predicate: (query) => {
        const key = query.queryKey;
        if (key[0] !== 'user') return false;
        if (key[1] === 'profile') return false;
        if (key[1] === 'configs' && key.length === 2) return false;
        if (key[1] === 'transactions' && key.length === 3 && key[2] === 1) return false;
        return true;
      },
    });
  };

  const isRefreshing =
    bootstrapQuery.isRefetching ||
    isRefetchingProfile ||
    isRefetchingConfigs ||
    isRefetchingPackages ||
    isRefetchingTransactions;

  const switchTab = (tab: UserTabType) => {
    if (tab === activeTab) return;
    triggerHaptic('selection');
    window.scrollTo({ top: 0, behavior: 'instant' });
    if (tab === 'dashboard') {
      setTabHistory(['dashboard']);
    } else {
      setTabHistory((prev) => {
        if (prev.length >= 2 && prev[prev.length - 2] === tab) {
          return prev.slice(0, -1);
        }
        return [...prev, tab];
      });
    }
    setVisitedTabs((prev) => {
      if (prev.has(tab)) return prev;
      const next = new Set(prev);
      next.add(tab);
      return next;
    });
    setActiveTab(tab);
  };

  const handleOpenServiceFromDashboard = (configId: string) => {
    setFocusedConfigId(configId);
    switchTab('services');
  };

  const canNavigateBack =
    tabHistory.length > 1 || activeTab !== 'dashboard' || Boolean(isAdminView && onSwitchToAdmin);

  const handleBack = () => {
    window.scrollTo({ top: 0, behavior: 'instant' });
    if (tabHistory.length > 1) {
      triggerHaptic('selection');
      const nextHistory = tabHistory.slice(0, -1);
      const prevTab = nextHistory[nextHistory.length - 1] ?? 'dashboard';
      setTabHistory(nextHistory);
      setVisitedTabs((prev) => {
        if (prev.has(prevTab)) return prev;
        const next = new Set(prev);
        next.add(prevTab);
        return next;
      });
      setActiveTab(prevTab);
    } else if (activeTab !== 'dashboard') {
      triggerHaptic('selection');
      setTabHistory(['dashboard']);
      setVisitedTabs((prev) => {
        if (prev.has('dashboard')) return prev;
        const next = new Set(prev);
        next.add('dashboard');
        return next;
      });
      setActiveTab('dashboard');
    } else if (isAdminView && onSwitchToAdmin) {
      triggerHaptic('medium');
      onSwitchToAdmin();
    }
  };

  useTelegramBackButton(handleBack, canNavigateBack);

  const profile = profileData?.user ?? null;
  const settings = profileData?.settings ?? null;
  const resolvedAppVersion = resolveClientAppVersion(profileData?.appVersion ?? appVersion);
  const trial = profileData?.trial ?? null;
  const luckyWheel = profileData?.luckyWheel ?? null;
  const pendingReceipt = profileData?.pendingReceipt ?? null;
  const activePaymentOrder = profileData?.activePaymentOrder ?? null;
  const configs = configsData?.configs ?? [];
  const packages = packagesData?.packages ?? [];
  const categories = packagesData?.categories ?? [];
  const volumePricingTiers =
    packagesData?.volumePricingTiers ?? settings?.customVolume?.tiers ?? [];
  const transactions = transactionsData?.transactions ?? [];
  const wheelReady = Boolean(luckyWheel?.enabled && luckyWheel?.canSpin);

  const handleOpenRenewalModal = (config: UserConfigRecord) => {
    setCheckoutModal({
      isOpen: true,
      mode: 'renewal',
      pkg: null,
      targetConfig: config,
    });
  };

  const navItems = useUserNavItems({
    configsCount: configs.length,
    hasPendingReceipt: Boolean(pendingReceipt),
    wheelReady,
  });

  const resolveSupportFromError = (err?: ApiClientError) => {
    const payload = (err?.data ?? {}) as SupportErrorPayload;
    const url =
      payload.supportUrl ||
      settings?.supportUrl ||
      (payload.supportUsername
        ? `https://t.me/${payload.supportUsername.replace(/^@/, '')}`
        : settings?.supportUsername
          ? `https://t.me/${settings.supportUsername.replace(/^@/, '')}`
          : '');
    const label =
      payload.supportLabel ||
      settings?.supportLabel ||
      (payload.supportUsername
        ? `@${payload.supportUsername.replace(/^@/, '')}`
        : settings?.supportUsername
          ? `@${settings.supportUsername.replace(/^@/, '')}`
          : '');
    const enabled = payload.supportEnabled ?? settings?.supportEnabled ?? true;
    return { url: enabled ? url : '', label };
  };

  // Dedicated 401 Session Expired Screen
  if (is401) {
    return (
      <div className="safe-top safe-bottom relative flex min-h-[var(--rs-vh)] w-full flex-col items-center justify-center bg-canvas p-4 text-ink">
        <Card
          padding="lg"
          className="anim-rise relative z-10 flex w-full max-w-sm flex-col items-center gap-4 text-center"
        >
          <IconTile tone="warn" size="lg">
            <LogOut />
          </IconTile>
          <div className="flex flex-col gap-1.5">
            <h2 className="m-0 text-base font-semibold sm:text-lg leading-[1.4]">
              {t('user.sessionExpiredTitle')}
            </h2>
            <p className="m-0 text-xs leading-relaxed text-ink-muted">
              {t('user.sessionExpiredDesc')}
            </p>
          </div>
          <div className="w-full flex flex-col gap-2 pt-2 border-t border-line">
            <Button variant="primary" size="md" block onClick={() => window.location.reload()}>
              <RefreshCw className="w-4 h-4" />
              <span>{t('user.reloadApp')}</span>
            </Button>
            {isAdminView && onSwitchToAdmin ? (
              <Button variant="secondary" size="md" block onClick={onSwitchToAdmin}>
                <span>{t('user.backToAdmin')}</span>
              </Button>
            ) : (
              <Button variant="secondary" size="md" block onClick={minimizeOrCloseWebApp}>
                <Send className="w-3.5 h-3.5" />
                <span>{t('user.backToBot')}</span>
              </Button>
            )}
          </div>
        </Card>
      </div>
    );
  }

  // Dedicated 403 / Account Suspended Screen (uses support payload returned inside 403 body)
  if (isBanned) {
    const support = resolveSupportFromError(bannedError);
    return (
      <div className="safe-top safe-bottom relative flex min-h-[var(--rs-vh)] w-full flex-col items-center justify-center bg-canvas p-4 text-ink">
        <Card
          padding="lg"
          className="anim-rise relative z-10 flex w-full max-w-sm flex-col items-center gap-4 border-danger/30 text-center"
        >
          <IconTile tone="danger" size="lg">
            <ShieldAlert />
          </IconTile>
          <div className="flex flex-col gap-1.5">
            <h2 className="m-0 text-base font-semibold text-danger-fg sm:text-lg leading-[1.4]">
              {t('user.accountBannedTitle')}
            </h2>
            <p className="m-0 text-xs leading-relaxed text-ink-muted">
              {t('user.accountBannedDesc')}
            </p>
          </div>
          <div className="w-full flex flex-col gap-2 pt-2 border-t border-line">
            {support.url && (
              <a
                href={support.url}
                target="_blank"
                rel="noopener noreferrer"
                className="press rs-focus flex min-h-11 w-full items-center justify-center gap-2 rounded-ctl bg-brand hover:bg-brand-hover px-4 text-xs font-medium text-brand-ink no-underline sm:text-sm"
              >
                <MessageCircle className="w-4 h-4 shrink-0" />
                <span>
                  {t('user.contactSupport')}
                  {support.label ? (
                    <>
                      {' '}
                      (<bdi dir="ltr">{support.label}</bdi>)
                    </>
                  ) : null}
                </span>
              </a>
            )}
            <Button variant="secondary" size="md" block onClick={minimizeOrCloseWebApp}>
              <Send className="w-3.5 h-3.5 shrink-0" />
              <span>{t('user.backToBot')}</span>
            </Button>
          </div>
        </Card>
      </div>
    );
  }

  // Dedicated 403 / Registration Blocked Screen (closed or invite_only)
  if (isRegistrationBlocked && registrationBlockedError) {
    const support = resolveSupportFromError(registrationBlockedError);
    const isInviteOnly = registrationBlockedError.code === 'REGISTRATION_INVITE_ONLY';
    const payload = (
      registrationBlockedError.data && typeof registrationBlockedError.data === 'object'
        ? registrationBlockedError.data
        : {}
    ) as { title?: unknown; message?: unknown };
    const blockTitle =
      (typeof payload.title === 'string' && payload.title.trim()) ||
      (isInviteOnly ? t('auth.registrationInviteOnlyTitle') : t('auth.registrationClosedTitle'));
    const blockMessage =
      (typeof payload.message === 'string' && payload.message.trim()) ||
      registrationBlockedError.message ||
      (isInviteOnly
        ? t('auth.registrationInviteOnlyMessage')
        : t('auth.registrationClosedMessage'));

    return (
      <div className="safe-top safe-bottom relative flex min-h-[var(--rs-vh)] w-full flex-col items-center justify-center bg-canvas p-4 text-ink">
        <Card
          padding="lg"
          className="anim-rise relative z-10 flex w-full max-w-sm flex-col items-center gap-4 border-warn/35 text-center"
        >
          <IconTile tone="warn" size="lg">
            {isInviteOnly ? <Ticket /> : <Lock />}
          </IconTile>
          <div className="flex flex-col gap-1.5">
            <h2 className="m-0 text-base font-semibold text-ink sm:text-lg leading-[1.4]">
              {blockTitle}
            </h2>
            <p className="m-0 text-xs leading-relaxed text-ink-muted whitespace-pre-line">
              {blockMessage}
            </p>
          </div>
          <div className="w-full flex flex-col gap-2 pt-2 border-t border-line">
            {support.url && (
              <a
                href={support.url}
                target="_blank"
                rel="noopener noreferrer"
                className="press rs-focus flex min-h-11 w-full items-center justify-center gap-2 rounded-ctl bg-brand hover:bg-brand-hover px-4 text-xs font-medium text-brand-ink no-underline sm:text-sm"
              >
                <MessageCircle className="w-4 h-4 shrink-0" />
                <span>
                  {t('user.contactSupport')}
                  {support.label ? (
                    <>
                      {' '}
                      (<bdi dir="ltr">{support.label}</bdi>)
                    </>
                  ) : null}
                </span>
              </a>
            )}
            <Button variant="secondary" size="md" block onClick={minimizeOrCloseWebApp}>
              <Send className="w-3.5 h-3.5 shrink-0" />
              <span>{t('user.backToBot')}</span>
            </Button>
          </div>
        </Card>
      </div>
    );
  }

  // Dedicated 503 Maintenance Mode Screen (mirrors Telegram bot `bot_enabled = false`)
  if (isMaintenance) {
    const support = resolveSupportFromError(maintenanceError);
    return (
      <div className="safe-top safe-bottom relative flex min-h-[var(--rs-vh)] w-full flex-col items-center justify-center bg-canvas p-4 text-ink">
        <Card
          padding="lg"
          className="anim-rise relative z-10 flex w-full max-w-sm flex-col items-center gap-4 border-warn/35 text-center"
        >
          <IconTile tone="warn" size="lg">
            <Wrench />
          </IconTile>
          <div className="flex flex-col gap-1.5">
            <h2 className="m-0 text-base font-semibold text-ink sm:text-lg leading-[1.4]">
              {t('user.maintenanceTitle')}
            </h2>
            <p className="m-0 text-xs leading-relaxed text-ink-muted">
              {t('user.maintenanceDesc')}
            </p>
          </div>
          <div className="w-full flex flex-col gap-2 pt-2 border-t border-line">
            <Button variant="primary" size="md" block onClick={() => window.location.reload()}>
              <RefreshCw className="w-4 h-4 shrink-0" />
              <span>{t('user.reloadApp')}</span>
            </Button>
            {support.url && (
              <a
                href={support.url}
                target="_blank"
                rel="noopener noreferrer"
                className="press rs-focus flex min-h-11 w-full items-center justify-center gap-2 rounded-ctl border border-line bg-surface-2 hover:bg-surface-3 px-4 text-xs font-medium text-ink no-underline sm:text-sm"
              >
                <MessageCircle className="w-4 h-4 shrink-0 text-brand-fg" />
                <span>{t('user.contactSupport')}</span>
              </a>
            )}
            <Button variant="secondary" size="md" block onClick={minimizeOrCloseWebApp}>
              <Send className="w-3.5 h-3.5 shrink-0" />
              <span>{t('user.backToBot')}</span>
            </Button>
          </div>
        </Card>
      </div>
    );
  }

  // Dedicated 403 Forced Channel Join Gate (global `all` scope)
  if (isForcedJoinRequired && forcedJoinPayload) {
    return (
      <ForcedJoinFullScreen
        channels={forcedJoinPayload.channels}
        onVerified={() => {
          void bootstrapQuery.refetch();
          void queryClient.invalidateQueries({ queryKey: ['user'] });
        }}
        onNotify={(msg, type) => notify(msg, type ?? 'success')}
      />
    );
  }

  // First-load Skeleton Placeholder
  if (isProfileLoading && !profileData) {
    return (
      <AppShell
        width="narrow"
        transitionKey="skeleton"
        bottomNav={
          <UserBottomNav
            activeTab={activeTab}
            onSelectTab={(tab) => switchTab(tab)}
            configsCount={0}
            hasPendingReceipt={false}
          />
        }
      >
        <UserPortalSkeleton />
      </AppShell>
    );
  }

  return (
    <AppShell
      width="narrow"
      header={
        <UserPortalHeader
          user={user}
          group={profile?.group}
          onRefresh={handleRefresh}
          isAdminView={isAdminView}
          onSwitchToAdmin={onSwitchToAdmin}
          balance={activeTab === 'dashboard' ? undefined : profile?.availableBalance}
          currency={settings?.currency}
          onOpenWallet={() => switchTab('wallet')}
          isRefreshing={isRefreshing}
        />
      }
      desktopNav={
        <DesktopNav
          items={navItems}
          activeId={activeTab}
          onSelect={switchTab}
          ariaLabel={t('user.navAriaLabel')}
        />
      }
      footer={<AppVersionFooter version={resolvedAppVersion} detailed={isAdminView} />}
      bottomNav={
        <UserBottomNav
          activeTab={activeTab}
          onSelectTab={(tab) => switchTab(tab)}
          configsCount={configs.length}
          hasPendingReceipt={Boolean(pendingReceipt)}
          wheelReady={wheelReady}
        />
      }
    >
      <div className="flex flex-1 flex-col">
        {settings?.isAdminBypass && (
          <div className="mb-3 rounded-tile border border-warn/35 bg-warn-soft px-3.5 py-2 text-xs text-warn-fg flex items-center gap-2">
            <Wrench className="w-3.5 h-3.5 shrink-0" />
            <span>{t('user.maintenanceAdminNotice')}</span>
          </div>
        )}

        <div className="rs-tab-panels-host flex-1">
          {visitedTabs.has('dashboard') && (
            <div
              className={activeTab === 'dashboard' ? 'anim-rise' : 'rs-tab-panel--inactive'}
              aria-hidden={activeTab !== 'dashboard'}
              inert={activeTab !== 'dashboard' ? true : undefined}
            >
              {isProfileError && !profileData ? (
                <SectionErrorCard
                  onRetry={handleRetryProfile}
                  isRetrying={bootstrapQuery.isRefetching || isRefetchingProfile}
                />
              ) : (
                <DashboardTab
                  profile={profile}
                  settings={settings}
                  trial={trial}
                  luckyWheel={luckyWheel}
                  configs={configs}
                  transactions={transactions}
                  onSwitchTab={(tab) => switchTab(tab)}
                  onOpenService={handleOpenServiceFromDashboard}
                  onRenewConfig={handleOpenRenewalModal}
                  onTrialClaimed={(res) => setTrialResult(res)}
                  onNotify={(msg, type) => notify(msg, type ?? 'success')}
                />
              )}
            </div>
          )}

          <Suspense fallback={<SkeletonList count={3} />}>
            {visitedTabs.has('services') && (
              <div
                className={activeTab === 'services' ? 'anim-rise' : 'rs-tab-panel--inactive'}
                aria-hidden={activeTab !== 'services'}
                inert={activeTab !== 'services' ? true : undefined}
              >
                {bootstrapQuery.isError && !bootstrapReady ? (
                  <SectionErrorCard
                    onRetry={handleRetryProfile}
                    isRetrying={bootstrapQuery.isRefetching || isRefetchingProfile}
                  />
                ) : isConfigsError && (!configsData || configs.length === 0) ? (
                  <SectionErrorCard onRetry={refetchConfigs} isRetrying={isRefetchingConfigs} />
                ) : (
                  <ServicesTab
                    configs={configs}
                    botUsername={settings?.botUsername}
                    currency={settings?.currency}
                    customVolumeSettings={settings?.customVolume}
                    trial={trial}
                    initialConfigId={focusedConfigId}
                    onClearInitialConfig={() => setFocusedConfigId(null)}
                    onOpenQr={(subUrl, configUsername) =>
                      setQrModal({ isOpen: true, subUrl, configUsername })
                    }
                    onGoToShop={() => switchTab('shop')}
                    onRenewConfig={handleOpenRenewalModal}
                    onTrialClaimed={(res) => setTrialResult(res)}
                    onNotify={(msg, type) => notify(msg, type ?? 'success')}
                  />
                )}
              </div>
            )}

            {visitedTabs.has('shop') && (
              <div
                className={activeTab === 'shop' ? 'anim-rise' : 'rs-tab-panel--inactive'}
                aria-hidden={activeTab !== 'shop'}
                inert={activeTab !== 'shop' ? true : undefined}
              >
                {bootstrapQuery.isError && !bootstrapReady ? (
                  <SectionErrorCard
                    onRetry={handleRetryProfile}
                    isRetrying={bootstrapQuery.isRefetching || isRefetchingProfile}
                  />
                ) : isPackagesError && (!packagesData || packages.length === 0) ? (
                  <SectionErrorCard onRetry={refetchPackages} isRetrying={isRefetchingPackages} />
                ) : isPackagesLoading && !packagesData ? (
                  <SkeletonList count={3} />
                ) : (
                  <ShopTab
                    packages={packages}
                    categories={categories}
                    group={profile?.group}
                    currency={settings?.currency}
                    customVolumeSettings={
                      settings?.customVolume
                        ? { ...settings.customVolume, tiers: volumePricingTiers }
                        : undefined
                    }
                    trial={trial}
                    botUsername={settings?.botUsername}
                    onSelectPackage={(pkg) =>
                      setCheckoutModal({ isOpen: true, mode: 'purchase', pkg, targetConfig: null })
                    }
                    onTrialClaimed={(res) => setTrialResult(res)}
                    onNotify={(msg, type) => notify(msg, type ?? 'success')}
                  />
                )}
              </div>
            )}

            {visitedTabs.has('wallet') && (
              <div
                className={activeTab === 'wallet' ? 'anim-rise' : 'rs-tab-panel--inactive'}
                aria-hidden={activeTab !== 'wallet'}
                inert={activeTab !== 'wallet' ? true : undefined}
              >
                {isProfileError && !profileData ? (
                  <SectionErrorCard
                    onRetry={handleRetryProfile}
                    isRetrying={bootstrapQuery.isRefetching || isRefetchingProfile}
                  />
                ) : (
                  <WalletTab
                    profile={profile}
                    settings={settings}
                    transactions={transactions}
                    pendingReceipt={pendingReceipt}
                    activePaymentOrder={activePaymentOrder}
                    deficitContext={walletDeficit}
                    onClearDeficit={() => setWalletDeficit(null)}
                    onNotify={(msg, type) => notify(msg, type ?? 'success')}
                  />
                )}
              </div>
            )}

            {visitedTabs.has('referral') && (
              <div
                className={activeTab === 'referral' ? 'anim-rise' : 'rs-tab-panel--inactive'}
                aria-hidden={activeTab !== 'referral'}
                inert={activeTab !== 'referral' ? true : undefined}
              >
                {bootstrapQuery.isError && !bootstrapReady ? (
                  <SectionErrorCard
                    onRetry={handleRetryProfile}
                    isRetrying={bootstrapQuery.isRefetching || isRefetchingProfile}
                  />
                ) : (
                  <ReferralTab
                    profile={profile}
                    settings={settings}
                    onNotify={(msg, type) => notify(msg, type ?? 'success')}
                  />
                )}
              </div>
            )}
          </Suspense>
        </div>
      </div>

      <Suspense fallback={null}>
        {/* Free Trial Claim Success Modal */}
        {trialResult && (
          <FreeTrialResultModal
            result={trialResult}
            onClose={() => setTrialResult(null)}
            onGoToServices={() => switchTab('services')}
            onNotify={(msg, type) => notify(msg, type ?? 'success')}
          />
        )}

        {/* QR Code Modal */}
        {qrModal.isOpen && (
          <QrCodeModal
            isOpen={qrModal.isOpen}
            onClose={() => setQrModal({ isOpen: false, subUrl: '', configUsername: '' })}
            subUrl={qrModal.subUrl}
            configUsername={qrModal.configUsername}
          />
        )}

        {/* Checkout & Native Renewal Modal */}
        {checkoutModal.isOpen && (
          <CheckoutModal
            isOpen={checkoutModal.isOpen}
            onClose={() =>
              setCheckoutModal({ isOpen: false, mode: 'purchase', pkg: null, targetConfig: null })
            }
            mode={checkoutModal.mode}
            pkg={checkoutModal.pkg}
            targetConfig={checkoutModal.targetConfig}
            availableBalance={profile?.availableBalance ?? 0}
            creditLimit={profile?.creditLimit ?? 0}
            purchasingPower={profile?.purchasingPower}
            allowPromoCodes={settings?.allowPromoCodes ?? profile?.group?.allowPromoCodes ?? true}
            currency={settings?.currency}
            customServiceNameEnabled={settings?.customServiceNameEnabled}
            botUsername={settings?.botUsername}
            customVolumeSettings={settings?.customVolume}
            onGoToWallet={() => switchTab('wallet')}
            onGoToWalletWithDeficit={(deficit) => {
              setWalletDeficit(deficit);
              switchTab('wallet');
            }}
            onGoToServices={() => switchTab('services')}
            onSuccess={(msg) => {
              setWalletDeficit(null);
              notify(msg, 'success');
            }}
          />
        )}
      </Suspense>
    </AppShell>
  );
};
