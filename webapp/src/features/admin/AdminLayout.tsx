import './registerAdminLocale.js';
import React, { Suspense, lazy, useEffect, useState } from 'react';
import {
  LayoutDashboard,
  Receipt,
  Users,
  Server,
  Package,
  Settings2,
  LogOut,
  RefreshCw,
  Send,
} from 'lucide-react';
import { useIsFetching, useQueryClient } from '@tanstack/react-query';
import { OverviewTab } from './overview/OverviewTab.js';
import { AdminHeader } from './components/AdminHeader.js';
import { AdminDesktopNav } from './components/AdminDesktopNav.js';
import { AdminBottomNav, type TabConfig } from './components/AdminBottomNav.js';
import { useAdminStats } from './overview/hooks/useAdminStats.js';
import { AppShell } from '@/shared/components/layout/AppShell.js';
import { Button } from '@/shared/components/ui/Button.js';
import { Card } from '@/shared/components/ui/Card.js';
import { IconTile } from '@/shared/components/ui/IconTile.js';
import { SkeletonList } from '@/shared/components/ui/Skeleton.js';
import { AppVersionFooter } from '@/shared/components/ui/VersionBadge.js';
import { useToast } from '@/shared/components/ui/Toast.js';
import { useLanguage } from '@/shared/i18n/LanguageContext.js';
import { useHaptic } from '@/shared/hooks/useHaptic.js';
import { useTelegramBackButton } from '@/shared/hooks/useTelegramBackButton.js';
import { onSessionExpired } from '@/shared/lib/api.js';
import { resolveClientAppVersion } from '@/shared/lib/appVersion.js';
import { queryKeys } from '@/shared/lib/queryKeys.js';
import { minimizeOrCloseWebApp } from '@/shared/lib/telegramNavigation.js';
import type { TelegramWebAppUser } from '@/shared/types/telegram.js';
import type { TabType } from '@/shared/types/admin.js';
import type { AppVersionInfo } from '@/shared/types/api.js';
import type { PaymentGatewayModalTab } from './paymentGateways/PaymentGatewaysModal.js';

const ReceiptsTab = lazy(() =>
  import('./receipts/ReceiptsTab.js').then((m) => ({ default: m.ReceiptsTab }))
);
const UsersTab = lazy(() => import('./users/UsersTab.js').then((m) => ({ default: m.UsersTab })));
const PanelsTab = lazy(() =>
  import('./panels/PanelsTab.js').then((m) => ({ default: m.PanelsTab }))
);
const PackagesTab = lazy(() =>
  import('./packages/PackagesTab.js').then((m) => ({ default: m.PackagesTab }))
);
const ModulesTab = lazy(() =>
  import('./modules/ModulesTab.js').then((m) => ({ default: m.ModulesTab }))
);
const BankCardsModal = lazy(() =>
  import('./bankCards/BankCardsModal.js').then((m) => ({ default: m.BankCardsModal }))
);
const PaymentGatewaysModal = lazy(() =>
  import('./paymentGateways/PaymentGatewaysModal.js').then((m) => ({
    default: m.PaymentGatewaysModal,
  }))
);
const ReceiptSettingsModal = lazy(() =>
  import('./receipts/components/ReceiptSettingsModal.js').then((m) => ({
    default: m.ReceiptSettingsModal,
  }))
);
const ForcedJoinModal = lazy(() =>
  import('./forcedJoin/ForcedJoinModal.js').then((m) => ({ default: m.ForcedJoinModal }))
);
const BulkGiftModal = lazy(() =>
  import('./bulkGift/BulkGiftModal.js').then((m) => ({ default: m.BulkGiftModal }))
);
const UserGroupsModal = lazy(() =>
  import('./userGroups/UserGroupsModal.js').then((m) => ({ default: m.UserGroupsModal }))
);
const BroadcastModal = lazy(() =>
  import('./broadcast/BroadcastModal.js').then((m) => ({ default: m.BroadcastModal }))
);
const ChannelsModal = lazy(() =>
  import('./channels/ChannelsModal.js').then((m) => ({ default: m.ChannelsModal }))
);
const CleanupModal = lazy(() =>
  import('./cleanup/CleanupModal.js').then((m) => ({ default: m.CleanupModal }))
);
const AuditLogsModal = lazy(() =>
  import('./auditLogs/AuditLogsModal.js').then((m) => ({ default: m.AuditLogsModal }))
);
const PromosModal = lazy(() =>
  import('./promos/PromosModal.js').then((m) => ({ default: m.PromosModal }))
);
const DiscountsModal = lazy(() =>
  import('./discounts/DiscountsModal.js').then((m) => ({ default: m.DiscountsModal }))
);
const PurchaseGiftsModal = lazy(() =>
  import('./purchaseGifts/PurchaseGiftsModal.js').then((m) => ({ default: m.PurchaseGiftsModal }))
);
const ReferralFraudModal = lazy(() =>
  import('./referralFraud/ReferralFraudModal.js').then((m) => ({ default: m.ReferralFraudModal }))
);
const ReportGroupModal = lazy(() =>
  import('./reportGroup/ReportGroupModal.js').then((m) => ({ default: m.ReportGroupModal }))
);
const TutorialsModal = lazy(() =>
  import('./tutorials/TutorialsModal.js').then((m) => ({ default: m.TutorialsModal }))
);
const BotTextsModal = lazy(() =>
  import('./botTexts/BotTextsModal.js').then((m) => ({ default: m.BotTextsModal }))
);

interface AdminLayoutProps {
  user: TelegramWebAppUser;
  botUsername?: string;
  appVersion?: AppVersionInfo;
  onSwitchToUserPortal?: () => void;
}

export const AdminLayout: React.FC<AdminLayoutProps> = ({
  user,
  botUsername,
  appVersion,
  onSwitchToUserPortal,
}) => {
  const { t } = useLanguage();
  const { triggerHaptic } = useHaptic();
  const { notify } = useToast();

  const [activeTab, setActiveTab] = useState<TabType>('overview');
  const [visitedTabs, setVisitedTabs] = useState<Set<TabType>>(
    () => new Set<TabType>(['overview'])
  );
  const [tabHistory, setTabHistory] = useState<TabType[]>(['overview']);
  const [inspectingUserId, setInspectingUserId] = useState<number | null>(null);
  const [isBankCardsModalOpen, setIsBankCardsModalOpen] = useState(false);
  const [isPaymentGatewaysModalOpen, setIsPaymentGatewaysModalOpen] = useState(false);
  const [paymentGatewaysInitialTab, setPaymentGatewaysInitialTab] = useState<
    PaymentGatewayModalTab | undefined
  >(undefined);
  const [isReceiptSettingsModalOpen, setIsReceiptSettingsModalOpen] = useState(false);
  const [isForcedJoinModalOpen, setIsForcedJoinModalOpen] = useState(false);
  const [isBulkGiftModalOpen, setIsBulkGiftModalOpen] = useState(false);
  const [isUserGroupsModalOpen, setIsUserGroupsModalOpen] = useState(false);
  const [isBroadcastModalOpen, setIsBroadcastModalOpen] = useState(false);
  const [isChannelsModalOpen, setIsChannelsModalOpen] = useState(false);
  const [isCleanupModalOpen, setIsCleanupModalOpen] = useState(false);
  const [isAuditLogsModalOpen, setIsAuditLogsModalOpen] = useState(false);
  const [isPromosModalOpen, setIsPromosModalOpen] = useState(false);
  const [isDiscountsModalOpen, setIsDiscountsModalOpen] = useState(false);
  const [isPurchaseGiftsModalOpen, setIsPurchaseGiftsModalOpen] = useState(false);
  const [isReferralFraudModalOpen, setIsReferralFraudModalOpen] = useState(false);
  const [isReportGroupModalOpen, setIsReportGroupModalOpen] = useState(false);
  const [isTutorialsModalOpen, setIsTutorialsModalOpen] = useState(false);
  const [isBotTextsModalOpen, setIsBotTextsModalOpen] = useState(false);
  const [isSessionExpired, setIsSessionExpired] = useState(false);

  useEffect(() => {
    return onSessionExpired(() => {
      setIsSessionExpired(true);
    });
  }, []);

  // Single lightweight query drives both dashboard stats, pending badge count, and panel health indicator.
  const {
    stats,
    panelHealth,
    appVersion: statsAppVersion,
    forceRefresh: forceRefreshStats,
  } = useAdminStats();
  const resolvedAppVersion = resolveClientAppVersion(statsAppVersion ?? appVersion);
  const pendingCount = stats?.pendingReceipts ?? 0;
  const hasConfiguredPanels = Boolean(panelHealth && panelHealth.configured > 0);
  const allPanelsHealthy = Boolean(
    panelHealth && panelHealth.configured > 0 && panelHealth.healthy === panelHealth.configured
  );

  const queryClient = useQueryClient();
  const isFetchingAdmin = useIsFetching({ queryKey: ['admin'] }) > 0;

  const switchTab = (tab: TabType) => {
    if (tab === activeTab) return;
    triggerHaptic('selection');
    window.scrollTo({ top: 0, behavior: 'instant' });
    if (tab === 'overview') {
      setTabHistory(['overview']);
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

  // Native Telegram BackButton: navigate back across admin tabs to overview;
  // hide on root overview so Telegram shows its native Close affordance.
  const canNavigateBack = tabHistory.length > 1 || activeTab !== 'overview';

  const handleBack = () => {
    window.scrollTo({ top: 0, behavior: 'instant' });
    if (tabHistory.length > 1) {
      triggerHaptic('selection');
      const nextHistory = tabHistory.slice(0, -1);
      const prevTab = nextHistory[nextHistory.length - 1] ?? 'overview';
      setTabHistory(nextHistory);
      setVisitedTabs((prev) => {
        if (prev.has(prevTab)) return prev;
        const next = new Set(prev);
        next.add(prevTab);
        return next;
      });
      setActiveTab(prevTab);
    } else if (activeTab !== 'overview') {
      triggerHaptic('selection');
      setTabHistory(['overview']);
      setVisitedTabs((prev) => {
        if (prev.has('overview')) return prev;
        const next = new Set(prev);
        next.add('overview');
        return next;
      });
      setActiveTab('overview');
    }
  };

  useTelegramBackButton(handleBack, canNavigateBack);

  const handleInspectUserFromReceipts = (telegramId: number) => {
    setInspectingUserId(telegramId);
    switchTab('users');
  };

  const handleOpenPaymentGateways = (initialTab?: PaymentGatewayModalTab) => {
    setPaymentGatewaysInitialTab(initialTab);
    setIsPaymentGatewaysModalOpen(true);
  };

  // Keep ModulesTab live summary pills fresh whenever any legacy module modal closes.
  const closeModuleModal = (closeSetter: () => void) => {
    closeSetter();
    void queryClient.invalidateQueries({ queryKey: queryKeys.modulesSummary });
  };

  const handleRefresh = () => {
    triggerHaptic('light');
    if (activeTab === 'overview') {
      void forceRefreshStats();
      void queryClient.invalidateQueries({ queryKey: ['admin', 'analytics'] });
    }
    if (activeTab === 'receipts') {
      void queryClient.invalidateQueries({ queryKey: ['admin', 'receipts'] });
      void queryClient.invalidateQueries({ queryKey: queryKeys.paymentGateways });
      void queryClient.invalidateQueries({ queryKey: queryKeys.stats });
    }
    if (activeTab === 'panels') {
      void queryClient.invalidateQueries({ queryKey: queryKeys.panels });
      void forceRefreshStats();
    }
    if (activeTab === 'users') {
      void queryClient.invalidateQueries({ queryKey: ['admin', 'users'] });
      void queryClient.invalidateQueries({ queryKey: queryKeys.userGroups });
    }
    if (activeTab === 'packages') {
      void queryClient.invalidateQueries({ queryKey: ['admin', 'packages'] });
      void queryClient.invalidateQueries({ queryKey: ['admin', 'categories'] });
      void queryClient.invalidateQueries({ queryKey: ['admin', 'pricing', 'custom'] });
    }
    if (activeTab === 'coming-soon') {
      void queryClient.invalidateQueries({ queryKey: ['admin'] });
    }
  };

  // 5 primary operational tabs in mobile dock (matching UserPortal comfort);
  // "More & Settings" lives cleanly in the mobile header icon & as the 6th desktop tab.
  const primaryTabs: TabConfig[] = [
    {
      id: 'overview',
      label: t('admin.tabs.overview'),
      mobileLabel: t('admin.tabs.overviewShort'),
      icon: LayoutDashboard,
    },
    {
      id: 'receipts',
      label: t('admin.tabs.receipts'),
      mobileLabel: t('admin.tabs.receiptsShort'),
      icon: Receipt,
      count: pendingCount,
      badgeTone: 'warn',
    },
    {
      id: 'users',
      label: t('admin.tabs.users'),
      mobileLabel: t('admin.tabs.usersShort'),
      icon: Users,
    },
    {
      id: 'packages',
      label: t('admin.tabs.packages'),
      mobileLabel: t('admin.tabs.packagesShort'),
      icon: Package,
    },
    {
      id: 'panels',
      label: t('admin.tabs.panels'),
      mobileLabel: t('admin.tabs.panelsShort'),
      icon: Server,
      dot: hasConfiguredPanels,
      dotTone: allPanelsHealthy ? 'ok' : 'danger',
    },
  ];

  const desktopTabs: TabConfig[] = [
    ...primaryTabs,
    {
      id: 'coming-soon',
      label: t('admin.tabs.comingSoon'),
      mobileLabel: t('admin.tabs.comingSoonShort'),
      icon: Settings2,
    },
  ];

  if (isSessionExpired) {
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
            <Button variant="secondary" size="md" block onClick={minimizeOrCloseWebApp}>
              <Send className="w-3.5 h-3.5" />
              <span>{t('user.backToBot')}</span>
            </Button>
          </div>
        </Card>
      </div>
    );
  }

  return (
    <AppShell
      width="wide"
      header={
        <AdminHeader
          user={user}
          appVersion={resolvedAppVersion}
          onRefresh={handleRefresh}
          isRefreshing={isFetchingAdmin}
          onSwitchToUserPortal={onSwitchToUserPortal}
          onOpenMore={() => switchTab('coming-soon')}
          isMoreActive={activeTab === 'coming-soon'}
        />
      }
      desktopNav={
        <AdminDesktopNav tabs={desktopTabs} activeTab={activeTab} onSelectTab={switchTab} />
      }
      footer={<AppVersionFooter version={resolvedAppVersion} detailed />}
      bottomNav={
        <AdminBottomNav tabs={primaryTabs} activeTab={activeTab} onSelectTab={switchTab} />
      }
    >
      <div className="rs-tab-panels-host">
        <div
          className={activeTab === 'overview' ? 'anim-rise' : 'rs-tab-panel--inactive'}
          aria-hidden={activeTab !== 'overview'}
          inert={activeTab !== 'overview' ? true : undefined}
        >
          <OverviewTab onSwitchTab={switchTab} />
        </div>

        <Suspense fallback={<SkeletonList count={3} />}>
          {visitedTabs.has('receipts') && (
            <div
              className={activeTab === 'receipts' ? 'anim-rise' : 'rs-tab-panel--inactive'}
              aria-hidden={activeTab !== 'receipts'}
              inert={activeTab !== 'receipts' ? true : undefined}
            >
              <ReceiptsTab
                onInspectUser={handleInspectUserFromReceipts}
                onNotify={(msg, type) => notify(msg, type ?? 'success')}
                onOpenBankCards={() => setIsBankCardsModalOpen(true)}
                onOpenPaymentGateways={handleOpenPaymentGateways}
                onOpenReceiptSettings={() => setIsReceiptSettingsModalOpen(true)}
              />
            </div>
          )}
          {visitedTabs.has('users') && (
            <div
              className={activeTab === 'users' ? 'anim-rise' : 'rs-tab-panel--inactive'}
              aria-hidden={activeTab !== 'users'}
              inert={activeTab !== 'users' ? true : undefined}
            >
              <UsersTab
                onNotify={(msg, type) => notify(msg, type ?? 'success')}
                inspectedUserId={inspectingUserId}
                onClearInspectedUser={() => setInspectingUserId(null)}
                onOpenUserGroups={() => setIsUserGroupsModalOpen(true)}
              />
            </div>
          )}
          {visitedTabs.has('panels') && (
            <div
              className={activeTab === 'panels' ? 'anim-rise' : 'rs-tab-panel--inactive'}
              aria-hidden={activeTab !== 'panels'}
              inert={activeTab !== 'panels' ? true : undefined}
            >
              <PanelsTab onNotify={(msg, type) => notify(msg, type ?? 'success')} />
            </div>
          )}
          {visitedTabs.has('packages') && (
            <div
              className={activeTab === 'packages' ? 'anim-rise' : 'rs-tab-panel--inactive'}
              aria-hidden={activeTab !== 'packages'}
              inert={activeTab !== 'packages' ? true : undefined}
            >
              <PackagesTab onNotify={(msg, type) => notify(msg, type ?? 'success')} />
            </div>
          )}
          {visitedTabs.has('coming-soon') && (
            <div
              className={activeTab === 'coming-soon' ? 'anim-rise' : 'rs-tab-panel--inactive'}
              aria-hidden={activeTab !== 'coming-soon'}
              inert={activeTab !== 'coming-soon' ? true : undefined}
            >
              <ModulesTab
                botUsername={botUsername}
                appVersion={resolvedAppVersion}
                onOpenUserGroups={() => setIsUserGroupsModalOpen(true)}
                onOpenBankCards={() => setIsBankCardsModalOpen(true)}
                onOpenPaymentGateways={() => handleOpenPaymentGateways()}
                onOpenReceiptSettings={() => setIsReceiptSettingsModalOpen(true)}
                onOpenForcedJoin={() => setIsForcedJoinModalOpen(true)}
                onOpenBulkGift={() => setIsBulkGiftModalOpen(true)}
                onOpenBroadcast={() => setIsBroadcastModalOpen(true)}
                onOpenChannels={() => setIsChannelsModalOpen(true)}
                onOpenCleanup={() => setIsCleanupModalOpen(true)}
                onOpenAuditLogs={() => setIsAuditLogsModalOpen(true)}
                onOpenPromos={() => setIsPromosModalOpen(true)}
                onOpenDiscounts={() => setIsDiscountsModalOpen(true)}
                onOpenPurchaseGifts={() => setIsPurchaseGiftsModalOpen(true)}
                onOpenReferralFraud={() => setIsReferralFraudModalOpen(true)}
                onOpenReportGroup={() => setIsReportGroupModalOpen(true)}
                onOpenTutorials={() => setIsTutorialsModalOpen(true)}
                onOpenBotTexts={() => setIsBotTextsModalOpen(true)}
              />
            </div>
          )}
        </Suspense>
      </div>
      <Suspense fallback={null}>
        {isPromosModalOpen && (
          <PromosModal
            isOpen={isPromosModalOpen}
            onClose={() => closeModuleModal(() => setIsPromosModalOpen(false))}
            onNotify={(msg, type) => notify(msg, type ?? 'success')}
          />
        )}
        {isDiscountsModalOpen && (
          <DiscountsModal
            isOpen={isDiscountsModalOpen}
            onClose={() => closeModuleModal(() => setIsDiscountsModalOpen(false))}
            onNotify={(msg, type) => notify(msg, type ?? 'success')}
          />
        )}
        {isUserGroupsModalOpen && (
          <UserGroupsModal
            isOpen={isUserGroupsModalOpen}
            onClose={() => closeModuleModal(() => setIsUserGroupsModalOpen(false))}
            onNotify={(msg, type) => notify(msg, type ?? 'success')}
          />
        )}
        {isForcedJoinModalOpen && (
          <ForcedJoinModal
            isOpen={isForcedJoinModalOpen}
            onClose={() => closeModuleModal(() => setIsForcedJoinModalOpen(false))}
            onNotify={(msg, type) => notify(msg, type ?? 'success')}
          />
        )}
        {isBulkGiftModalOpen && (
          <BulkGiftModal
            isOpen={isBulkGiftModalOpen}
            onClose={() => closeModuleModal(() => setIsBulkGiftModalOpen(false))}
            onNotify={(msg, type) => notify(msg, type ?? 'success')}
          />
        )}
        {isBankCardsModalOpen && (
          <BankCardsModal
            isOpen={isBankCardsModalOpen}
            onClose={() => closeModuleModal(() => setIsBankCardsModalOpen(false))}
            onNotify={(msg, type) => notify(msg, type ?? 'success')}
          />
        )}
        {isPaymentGatewaysModalOpen && (
          <PaymentGatewaysModal
            isOpen={isPaymentGatewaysModalOpen}
            onClose={() =>
              closeModuleModal(() => {
                setIsPaymentGatewaysModalOpen(false);
                setPaymentGatewaysInitialTab(undefined);
              })
            }
            onNotify={(msg, type) => notify(msg, type ?? 'success')}
            initialTab={paymentGatewaysInitialTab}
            onInspectUser={handleInspectUserFromReceipts}
          />
        )}
        {isReceiptSettingsModalOpen && (
          <ReceiptSettingsModal
            isOpen={isReceiptSettingsModalOpen}
            onClose={() => closeModuleModal(() => setIsReceiptSettingsModalOpen(false))}
            onNotify={(msg, type) => notify(msg, type ?? 'success')}
          />
        )}
        {isBroadcastModalOpen && (
          <BroadcastModal
            isOpen={isBroadcastModalOpen}
            onClose={() => closeModuleModal(() => setIsBroadcastModalOpen(false))}
            onNotify={(msg, type) => notify(msg, type ?? 'success')}
          />
        )}
        {isChannelsModalOpen && (
          <ChannelsModal
            isOpen={isChannelsModalOpen}
            onClose={() => closeModuleModal(() => setIsChannelsModalOpen(false))}
            onNotify={(msg, type) => notify(msg, type ?? 'success')}
          />
        )}
        {isCleanupModalOpen && (
          <CleanupModal
            isOpen={isCleanupModalOpen}
            onClose={() => closeModuleModal(() => setIsCleanupModalOpen(false))}
            onNotify={(msg, type) => notify(msg, type ?? 'success')}
          />
        )}
        {isAuditLogsModalOpen && (
          <AuditLogsModal
            isOpen={isAuditLogsModalOpen}
            onClose={() => setIsAuditLogsModalOpen(false)}
            onInspectUser={handleInspectUserFromReceipts}
          />
        )}
        {isPurchaseGiftsModalOpen && (
          <PurchaseGiftsModal
            isOpen={isPurchaseGiftsModalOpen}
            onClose={() => closeModuleModal(() => setIsPurchaseGiftsModalOpen(false))}
            onNotify={(msg, type) => notify(msg, type ?? 'success')}
          />
        )}
        {isReferralFraudModalOpen && (
          <ReferralFraudModal
            isOpen={isReferralFraudModalOpen}
            onClose={() => closeModuleModal(() => setIsReferralFraudModalOpen(false))}
            onNotify={(msg, type) => notify(msg, type ?? 'success')}
            onInspectUser={handleInspectUserFromReceipts}
          />
        )}
        {isReportGroupModalOpen && (
          <ReportGroupModal
            isOpen={isReportGroupModalOpen}
            onClose={() => closeModuleModal(() => setIsReportGroupModalOpen(false))}
            onNotify={(msg, type) => notify(msg, type ?? 'success')}
          />
        )}
        {isTutorialsModalOpen && (
          <TutorialsModal
            isOpen={isTutorialsModalOpen}
            onClose={() => closeModuleModal(() => setIsTutorialsModalOpen(false))}
            onNotify={(msg, type) => notify(msg, type ?? 'success')}
          />
        )}
        {isBotTextsModalOpen && (
          <BotTextsModal
            isOpen={isBotTextsModalOpen}
            onClose={() => closeModuleModal(() => setIsBotTextsModalOpen(false))}
            onNotify={(msg, type) => notify(msg, type ?? 'success')}
          />
        )}
      </Suspense>
    </AppShell>
  );
};
