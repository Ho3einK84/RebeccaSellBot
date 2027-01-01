import React, { useMemo } from 'react';
import {
  Radio,
  Ticket,
  CreditCard,
  Compass,
  Timer,
  Bell,
  Flame,
  Sliders,
  FileText,
  ShieldCheck,
  ShieldAlert,
  ExternalLink,
  Zap,
  Sparkles,
  Send,
  Megaphone,
  Gift,
  Tags,
  History,
  BellRing,
  BookOpen,
} from 'lucide-react';
import { useQuery } from '@tanstack/react-query';
import { Card } from '@/shared/components/ui/Card.js';
import { Button } from '@/shared/components/ui/Button.js';
import { AlertBanner } from '@/shared/components/ui/AlertBanner.js';
import { Badge } from '@/shared/components/ui/Badge.js';
import { AdminVersionCard } from '@/shared/components/ui/VersionBadge.js';
import type { TileTone } from '@/shared/components/ui/IconTile.js';
import { useLanguage } from '@/shared/i18n/LanguageContext.js';
import { useFormatters } from '@/shared/hooks/useFormatters.js';
import { useHaptic } from '@/shared/hooks/useHaptic.js';
import { api } from '@/shared/lib/api.js';
import { queryKeys } from '@/shared/lib/queryKeys.js';
import { openTelegramLinkAndMinimize } from '@/shared/lib/telegramNavigation.js';
import type { AppVersionInfo } from '@/shared/types/api.js';
import { resolveModuleStatuses } from './moduleStatus.js';
import { SettingsRow } from './SettingsRow.js';

interface ModulesTabProps {
  botUsername?: string;
  appVersion?: AppVersionInfo;
  onOpenUserGroups?: () => void;
  onOpenBankCards?: () => void;
  onOpenPaymentGateways?: () => void;
  onOpenReceiptSettings?: () => void;
  onOpenForcedJoin?: () => void;
  onOpenBulkGift?: () => void;
  onOpenBroadcast?: () => void;
  onOpenChannels?: () => void;
  onOpenCleanup?: () => void;
  onOpenAuditLogs?: () => void;
  onOpenPromos?: () => void;
  onOpenDiscounts?: () => void;
  onOpenPurchaseGifts?: () => void;
  onOpenReferralFraud?: () => void;
  onOpenReportGroup?: () => void;
  onOpenTutorials?: () => void;
  onOpenBotTexts?: () => void;
}

interface ActiveToolItem {
  id: string;
  icon: React.ComponentType<{ className?: string }>;
  tone: TileTone;
  title: string;
  desc: string;
  hasLiveStatus?: boolean;
  onOpen?: () => void;
}

interface ActiveToolGroup {
  id: string;
  label: string;
  spanFullDesktop?: boolean;
  items: ActiveToolItem[];
}

interface ComingSoonModuleItem {
  id: string;
  icon: React.ComponentType<{ className?: string }>;
  tone: TileTone;
  title: string;
  desc: string;
  deepLink: string;
}

interface ComingSoonGroup {
  id: string;
  label: string;
  items: ComingSoonModuleItem[];
}

export const ModulesTab: React.FC<ModulesTabProps> = ({
  botUsername,
  appVersion,
  onOpenUserGroups,
  onOpenBankCards,
  onOpenPaymentGateways,
  onOpenReceiptSettings,
  onOpenForcedJoin,
  onOpenBulkGift,
  onOpenBroadcast,
  onOpenChannels,
  onOpenCleanup,
  onOpenAuditLogs,
  onOpenPromos,
  onOpenDiscounts,
  onOpenPurchaseGifts,
  onOpenReferralFraud,
  onOpenReportGroup,
  onOpenTutorials,
  onOpenBotTexts,
}) => {
  const { t } = useLanguage();
  const { formatNumber } = useFormatters();
  const { triggerHaptic } = useHaptic();

  const cleanBotUsername = botUsername?.trim().replace(/^@+/u, '') || '';

  // Single aggregated summary query replaces 9 concurrent requests on ModulesTab mount.
  const {
    data: summary,
    isLoading: isSummaryLoading,
    isError: isSummaryError,
    refetch: refetchSummary,
  } = useQuery({
    queryKey: queryKeys.modulesSummary,
    queryFn: () => api.getAdminModulesSummary(),
    staleTime: 45_000,
  });

  const openBotDeepLink = (payload: string) => {
    if (!cleanBotUsername) return;
    triggerHaptic('selection');
    openTelegramLinkAndMinimize(`https://t.me/${cleanBotUsername}?start=${payload}`);
  };

  const statusById = useMemo(
    () => resolveModuleStatuses(summary, t, formatNumber),
    [summary, t, formatNumber]
  );

  // Zone 1: Categorized Live WebApp Settings (Apple Settings Inset Grouped Style)
  const activeToolGroups: ActiveToolGroup[] = [
    {
      id: 'sales-campaigns',
      label: t('admin.modules.groupSalesCampaigns'),
      items: [
        {
          id: 'promo',
          icon: Ticket,
          tone: 'accent',
          title: t('admin.modules.promo'),
          desc: t('admin.modules.promoSub'),
          hasLiveStatus: true,
          onOpen: onOpenPromos,
        },
        {
          id: 'discounts',
          icon: Flame,
          tone: 'warn',
          title: t('admin.modules.discounts'),
          desc: t('admin.modules.discountsSub'),
          hasLiveStatus: true,
          onOpen: onOpenDiscounts,
        },
        {
          id: 'purchase-gifts',
          icon: Gift,
          tone: 'accent',
          title: t('admin.modules.purchaseGifts'),
          desc: t('admin.modules.purchaseGiftsSub'),
          hasLiveStatus: true,
          onOpen: onOpenPurchaseGifts,
        },
      ],
    },
    {
      id: 'payments-billing',
      label: t('admin.modules.groupPayments'),
      items: [
        {
          id: 'gateways',
          icon: CreditCard,
          tone: 'warn',
          title: t('admin.modules.gateways'),
          desc: t('admin.modules.gatewaysSub'),
          hasLiveStatus: true,
          onOpen: onOpenBankCards,
        },
        {
          id: 'auto-gateways',
          icon: Zap,
          tone: 'ok',
          title: t('admin.modules.autoGateways'),
          desc: t('admin.modules.autoGatewaysSub'),
          hasLiveStatus: true,
          onOpen: onOpenPaymentGateways,
        },
        {
          id: 'receipt-notify',
          icon: Bell,
          tone: 'brand',
          title: t('admin.modules.receiptNotify'),
          desc: t('admin.modules.receiptNotifySub'),
          hasLiveStatus: true,
          onOpen: onOpenReceiptSettings,
        },
      ],
    },
    {
      id: 'users-growth',
      label: t('admin.modules.groupUsersGrowth'),
      items: [
        {
          id: 'user-groups',
          icon: Tags,
          tone: 'accent',
          title: t('admin.modules.userGroups'),
          desc: t('admin.modules.userGroupsSub'),
          hasLiveStatus: true,
          onOpen: onOpenUserGroups,
        },
        {
          id: 'forced-join',
          icon: Megaphone,
          tone: 'brand',
          title: t('admin.modules.forcedJoin'),
          desc: t('admin.modules.forcedJoinSub'),
          hasLiveStatus: true,
          onOpen: onOpenForcedJoin,
        },
        {
          id: 'bulk-gift',
          icon: Gift,
          tone: 'accent',
          title: t('admin.modules.bulkGift'),
          desc: t('admin.modules.bulkGiftSub'),
          hasLiveStatus: true,
          onOpen: onOpenBulkGift,
        },
        {
          id: 'referral-fraud',
          icon: ShieldAlert,
          tone: 'danger',
          title: t('admin.modules.referralFraud'),
          desc: t('admin.modules.referralFraudSub'),
          hasLiveStatus: true,
          onOpen: onOpenReferralFraud,
        },
      ],
    },
    {
      id: 'messaging-channels',
      label: t('admin.modules.groupMessagingChannels'),
      items: [
        {
          id: 'broadcast-v2',
          icon: Radio,
          tone: 'info',
          title: t('admin.modules.broadcastV2'),
          desc: t('admin.modules.broadcastV2Sub'),
          hasLiveStatus: true,
          onOpen: onOpenBroadcast,
        },
        {
          id: 'managed-channels',
          icon: Send,
          tone: 'brand',
          title: t('admin.modules.managedChannels'),
          desc: t('admin.modules.managedChannelsSub'),
          hasLiveStatus: true,
          onOpen: onOpenChannels,
        },
        {
          id: 'report-group',
          icon: BellRing,
          tone: 'brand',
          title: t('admin.modules.reportGroup'),
          desc: t('admin.modules.reportGroupSub'),
          hasLiveStatus: true,
          onOpen: onOpenReportGroup,
        },
        {
          id: 'device-tutorials',
          icon: BookOpen,
          tone: 'info',
          title: t('admin.modules.deviceTutorials'),
          desc: t('admin.modules.deviceTutorialsSub'),
          hasLiveStatus: true,
          onOpen: onOpenTutorials,
        },
        {
          id: 'bot-texts',
          icon: FileText,
          tone: 'accent',
          title: t('admin.modules.botTexts'),
          desc: t('admin.modules.botTextsSub'),
          hasLiveStatus: true,
          onOpen: onOpenBotTexts,
        },
      ],
    },
    {
      id: 'maintenance-cleanup',
      label: t('admin.modules.groupMaintenance'),
      spanFullDesktop: true,
      items: [
        {
          id: 'cleanup-center',
          icon: Sparkles,
          tone: 'warn',
          title: t('admin.modules.cleanupCenter'),
          desc: t('admin.modules.cleanupCenterSub'),
          hasLiveStatus: true,
          onOpen: onOpenCleanup,
        },
        {
          id: 'audit-explorer',
          icon: History,
          tone: 'info',
          title: t('admin.modules.auditExplorer'),
          desc: t('admin.modules.auditExplorerSub'),
          hasLiveStatus: false,
          onOpen: onOpenAuditLogs,
        },
      ],
    },
  ];

  // Zone 2: Deferred Bot-Only Modules ("Coming Soon" in WebApp, live via 1-tap Telegram deep-link)
  const comingSoonGroups: ComingSoonGroup[] = [
    {
      id: 'sales-growth',
      label: t('admin.modules.groupSalesGrowth'),
      items: [
        {
          id: 'trial',
          icon: Timer,
          tone: 'info',
          title: t('admin.modules.trial'),
          desc: t('admin.modules.trialSub'),
          deepLink: 'adm_trial',
        },
        {
          id: 'wheel',
          icon: Compass,
          tone: 'accent',
          title: t('admin.modules.wheel'),
          desc: t('admin.modules.wheelSub'),
          deepLink: 'adm_growth',
        },
      ],
    },
    {
      id: 'system',
      label: t('admin.modules.groupSystem'),
      items: [
        {
          id: 'general-settings',
          icon: Sliders,
          tone: 'brand',
          title: t('admin.modules.generalSettings'),
          desc: t('admin.modules.generalSettingsSub'),
          deepLink: 'adm_settings',
        },
        {
          id: 'admins-support',
          icon: ShieldCheck,
          tone: 'ok',
          title: t('admin.modules.adminsSupport'),
          desc: t('admin.modules.adminsSupportSub'),
          deepLink: 'adm_admins',
        },
      ],
    },
  ];

  const totalActiveTools = activeToolGroups.reduce((sum, group) => sum + group.items.length, 0);
  const comingSoonItems = comingSoonGroups.flatMap((group) => group.items);
  const totalBotModules = comingSoonItems.length;
  const canDeepLink = Boolean(cleanBotUsername);

  return (
    <div className="space-y-5 pb-6">
      {/* Compact Frameless Page Header (aligned with PanelsTab / PackagesTab rhythm) */}
      <div className="px-1 space-y-0.5">
        <h2 className="m-0 text-[15px] sm:text-base font-bold text-ink leading-snug">
          {t('admin.modules.title')}
        </h2>
        <p className="m-0 flex items-center gap-1.5 flex-wrap text-[11.5px] text-ink-muted tnum">
          <span>
            {t('admin.modules.summaryActiveTools', { count: formatNumber(totalActiveTools) })}
          </span>
          <span className="opacity-40" aria-hidden="true">
            ·
          </span>
          <span>
            {t('admin.modules.summaryBotModules', { count: formatNumber(totalBotModules) })}
          </span>
        </p>
      </div>

      {isSummaryError && (
        <AlertBanner
          tone="danger"
          action={
            <Button
              type="button"
              size="xs"
              variant="secondary"
              onClick={() => void refetchSummary()}
            >
              {t('common.retry')}
            </Button>
          }
        >
          {t('common.networkError')}
        </AlertBanner>
      )}

      {/* Zone 1: Live WebApp Settings — Clean Apple Settings Inset Groups */}
      <section aria-label={t('admin.modules.sectionActiveTitle')}>
        <div className="grid grid-cols-1 lg:grid-cols-2 gap-x-5 gap-y-5 items-start">
          {activeToolGroups.map((group) => {
            const isTwoUpDesktop = Boolean(group.spanFullDesktop && group.items.length === 2);
            return (
              <div
                key={group.id}
                className={`space-y-1.5 ${group.spanFullDesktop ? 'lg:col-span-2' : ''}`}
              >
                <h3 className="m-0 px-2 text-[11.5px] font-semibold text-ink-muted">
                  {group.label}
                </h3>

                <Card
                  plain
                  padding="none"
                  className={`overflow-hidden ${isTwoUpDesktop ? 'lg:grid lg:grid-cols-2' : ''}`}
                >
                  {group.items.map((tool, index) => (
                    <SettingsRow
                      key={tool.id}
                      icon={tool.icon}
                      tone={tool.tone}
                      title={tool.title}
                      description={tool.desc}
                      status={statusById[tool.id]}
                      statusLoading={Boolean(tool.hasLiveStatus && isSummaryLoading && !summary)}
                      insetDivider={index > 0}
                      className={
                        isTwoUpDesktop && index === 1
                          ? 'lg:before:hidden lg:border-s lg:border-line'
                          : ''
                      }
                      onClick={
                        tool.onOpen
                          ? () => {
                              triggerHaptic('selection');
                              tool.onOpen?.();
                            }
                          : undefined
                      }
                    />
                  ))}
                </Card>
              </div>
            );
          })}
        </div>
      </section>

      {/* Zone 2: Coming Soon in WebApp (Live in Bot via 1-tap deep-link) */}
      <section className="space-y-1.5 pt-1" aria-label={t('admin.modules.sectionComingSoonTitle')}>
        <div className="flex items-center justify-between gap-2 px-2">
          <h3 className="m-0 text-[11.5px] font-semibold text-ink-muted">
            {t('admin.modules.sectionComingSoonTitle')}
          </h3>
          <span className="text-[11px] text-ink-muted/75">{t('admin.modules.corePlanned')}</span>
        </div>

        <Card plain padding="none" className="overflow-hidden lg:grid lg:grid-cols-2">
          {comingSoonItems.map((mod, index) => (
            <SettingsRow
              key={mod.id}
              icon={mod.icon}
              tone={mod.tone}
              title={mod.title}
              description={mod.desc}
              muted
              titleBadge={
                <Badge
                  variant="neutral"
                  size="xs"
                  className="!h-4.5 !px-1.5 !text-[10px] font-medium text-ink-muted shrink-0"
                >
                  {t('admin.modules.tagComingSoon')}
                </Badge>
              }
              insetDivider={index > 0}
              className={
                index === 1
                  ? 'lg:before:hidden lg:border-s lg:border-line'
                  : index === 2
                    ? 'lg:before:hidden lg:border-t lg:border-line'
                    : index === 3
                      ? 'lg:before:hidden lg:border-t lg:border-s lg:border-line'
                      : ''
              }
              tooltip={canDeepLink ? t('admin.modules.openInBot') : undefined}
              ariaLabel={canDeepLink ? `${mod.title} — ${t('admin.modules.openInBot')}` : undefined}
              onClick={canDeepLink ? () => openBotDeepLink(mod.deepLink) : undefined}
              trailing={
                canDeepLink ? (
                  <span className="inline-flex items-center gap-1 rounded-full border border-line bg-surface-2/85 px-2.5 h-6 text-[11px] font-medium text-brand-fg shrink-0 transition-colors group-hover:border-brand/35 group-hover:bg-brand-soft">
                    <span className="sm:hidden">{t('admin.modules.botBadge')}</span>
                    <span className="hidden sm:inline">{t('admin.modules.openInBot')}</span>
                    <ExternalLink className="w-3 h-3 shrink-0" />
                  </span>
                ) : undefined
              }
            />
          ))}
        </Card>
      </section>

      {/* Zone 3: Compact System Version & Build Metadata */}
      <AdminVersionCard version={appVersion} />
    </div>
  );
};
