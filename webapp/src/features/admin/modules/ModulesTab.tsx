import React from 'react';
import {
  Radio,
  Ticket,
  CreditCard,
  Compass,
  Settings2,
  Timer,
  ChevronLeft,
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
  Users,
  Wrench,
  History,
  BellRing,
  BookOpen,
} from 'lucide-react';
import { useQuery } from '@tanstack/react-query';
import { Card } from '@/shared/components/ui/Card.js';
import { Button } from '@/shared/components/ui/Button.js';
import { AlertBanner } from '@/shared/components/ui/AlertBanner.js';
import { ListRow } from '@/shared/components/ui/ListRow.js';
import { IconTile, type TileTone } from '@/shared/components/ui/IconTile.js';
import { Badge, type BadgeVariant } from '@/shared/components/ui/Badge.js';
import { SectionHeader } from '@/shared/components/ui/SectionHeader.js';
import { AdminVersionCard } from '@/shared/components/ui/VersionBadge.js';
import { useLanguage } from '@/shared/i18n/LanguageContext.js';
import { useFormatters } from '@/shared/hooks/useFormatters.js';
import { useHaptic } from '@/shared/hooks/useHaptic.js';
import { api } from '@/shared/lib/api.js';
import { queryKeys } from '@/shared/lib/queryKeys.js';
import { openTelegramLinkAndMinimize } from '@/shared/lib/telegramNavigation.js';
import type { AppVersionInfo } from '@/shared/types/api.js';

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

interface StatusPill {
  label: string;
  variant: BadgeVariant;
  dot?: boolean;
}

interface ActiveToolItem {
  id: string;
  icon: React.ComponentType<{ className?: string }>;
  tone: TileTone;
  title: string;
  desc: string;
  pills: StatusPill[];
  onOpen?: () => void;
}

interface ActiveToolGroup {
  id: string;
  label: string;
  icon: React.ComponentType<{ className?: string }>;
  tone: TileTone;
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
  icon: React.ComponentType<{ className?: string }>;
  tone: TileTone;
  items: ComingSoonModuleItem[];
}

const groupHeaderIconTone: Record<TileTone, string> = {
  brand: 'text-brand-fg',
  accent: 'text-accent-fg',
  ok: 'text-ok-fg',
  warn: 'text-warn-fg',
  danger: 'text-danger-fg',
  info: 'text-info-fg',
  neutral: 'text-ink-muted',
};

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

  const bankCardPills: StatusPill[] = [];
  if (summary?.bankCards) {
    if (summary.bankCards.totalCount > 0) {
      bankCardPills.push({
        label: t('admin.modules.statusActiveCards', {
          count: formatNumber(summary.bankCards.activeCount),
        }),
        variant: summary.bankCards.activeCount > 0 ? 'success' : 'warning',
        dot: true,
      });
    } else {
      bankCardPills.push({
        label: t('admin.modules.statusSingleCard'),
        variant: 'neutral',
        dot: true,
      });
    }
    if (summary.bankCards.uniqueTopupAmountEnabled) {
      bankCardPills.push({
        label: t('admin.modules.statusUniqueAmount'),
        variant: 'info',
      });
    }
  }

  const gatewayPills: StatusPill[] = [];
  if (summary?.gateways) {
    gatewayPills.push({
      label: 'ForApp',
      variant: summary.gateways.forappEnabled ? 'success' : 'neutral',
      dot: true,
    });
    gatewayPills.push({
      label: 'NOWPayments',
      variant: summary.gateways.nowpaymentsEnabled ? 'success' : 'neutral',
      dot: true,
    });
    if (summary.gateways.forappUnmatchedCount > 0) {
      gatewayPills.push({
        label: t('admin.modules.statusUnmatchedCount', {
          count: formatNumber(summary.gateways.forappUnmatchedCount),
        }),
        variant: 'warning',
      });
    }
  }

  const receiptPills: StatusPill[] = [];
  if (summary?.receiptSettings) {
    receiptPills.push({
      label: summary.receiptSettings.enabled
        ? t('admin.modules.statusAlertsOn')
        : t('admin.modules.statusAlertsOff'),
      variant: summary.receiptSettings.enabled ? 'success' : 'neutral',
      dot: true,
    });
    receiptPills.push({
      label:
        summary.receiptSettings.duplicatePolicy === 'block'
          ? t('admin.modules.statusDupBlock')
          : t('admin.modules.statusDupWarn'),
      variant: summary.receiptSettings.duplicatePolicy === 'block' ? 'warning' : 'info',
    });
  }

  const forcedJoinPills: StatusPill[] = [];
  if (summary?.forcedJoin) {
    const scopeLabel =
      summary.forcedJoin.scope === 'all'
        ? t('admin.modules.statusScopeAll')
        : summary.forcedJoin.scope === 'trial_only'
          ? t('admin.modules.statusScopeTrial')
          : summary.forcedJoin.scope === 'purchase_and_trial'
            ? t('admin.modules.statusScopePurchaseTrial')
            : t('admin.modules.statusScopeOff');
    forcedJoinPills.push({
      label: scopeLabel,
      variant: summary.forcedJoin.scope === 'off' ? 'neutral' : 'success',
      dot: true,
    });
    if (summary.forcedJoin.activeCount > 0) {
      forcedJoinPills.push({
        label: t('admin.modules.statusActiveChannels', {
          count: formatNumber(summary.forcedJoin.activeCount),
        }),
        variant: 'info',
      });
    }
  }

  const bulkGiftPills: StatusPill[] = [];
  if (summary?.bulkGift) {
    if (summary.bulkGift.activeCount > 0) {
      bulkGiftPills.push({
        label: t('admin.modules.statusActiveCampaigns', {
          count: formatNumber(summary.bulkGift.activeCount),
        }),
        variant: 'warning',
        dot: true,
      });
    } else {
      bulkGiftPills.push({
        label: t('admin.modules.statusIdle'),
        variant: 'neutral',
        dot: true,
      });
    }
  }

  const userGroupsPills: StatusPill[] = [];
  if (summary?.userGroups) {
    if (summary.userGroups.totalCount > 0) {
      userGroupsPills.push({
        label: t('admin.modules.statusGroupsCount', {
          count: formatNumber(summary.userGroups.totalCount),
        }),
        variant: 'success',
        dot: true,
      });
      if (summary.userGroups.defaultGroupName) {
        userGroupsPills.push({
          label: t('admin.modules.statusDefaultGroup', {
            name: summary.userGroups.defaultGroupName,
          }),
          variant: 'info',
        });
      }
      if (summary.userGroups.creditVipCount > 0) {
        userGroupsPills.push({
          label: t('admin.modules.statusCreditVipGroups', {
            count: formatNumber(summary.userGroups.creditVipCount),
          }),
          variant: 'warning',
        });
      }
    } else {
      userGroupsPills.push({
        label: t('admin.modules.statusNoGroups'),
        variant: 'neutral',
        dot: true,
      });
    }
  }

  const broadcastPills: StatusPill[] = [];
  if (summary?.broadcasts) {
    const activeBroadcasts = summary.broadcasts.inProgressCount ?? summary.broadcasts.runningCount;
    if (activeBroadcasts > 0) {
      broadcastPills.push({
        label: t('admin.modules.statusBroadcastRunning', {
          count: formatNumber(activeBroadcasts),
        }),
        variant: 'info',
        dot: true,
      });
    } else if (summary.broadcasts.scheduledCount === 0) {
      broadcastPills.push({
        label: t('admin.modules.statusIdle'),
        variant: 'neutral',
        dot: true,
      });
    }
    if (summary.broadcasts.scheduledCount > 0) {
      broadcastPills.push({
        label: t('admin.modules.statusBroadcastScheduled', {
          count: formatNumber(summary.broadcasts.scheduledCount),
        }),
        variant: 'warning',
        dot: activeBroadcasts === 0,
      });
    }
  }

  const managedChannelPills: StatusPill[] = [];
  if (summary?.channels) {
    const total = summary.channels.totalCount;
    const ready = summary.channels.readyCount;
    if (total > 0) {
      managedChannelPills.push({
        label: t('admin.modules.statusManagedChannels', { count: formatNumber(total) }),
        variant: ready > 0 ? 'success' : 'warning',
        dot: true,
      });
      if (ready > 0) {
        managedChannelPills.push({
          label: t('admin.modules.statusCanPostChannels', { count: formatNumber(ready) }),
          variant: 'info',
        });
      }
    } else {
      managedChannelPills.push({
        label: t('admin.modules.statusNoManagedChannels'),
        variant: 'neutral',
        dot: true,
      });
    }
  }

  const cleanupPills: StatusPill[] = [];
  if (summary?.cleanup) {
    const pendingReview = summary.cleanup.manualReviewPendingCount;
    const openOrphans = summary.cleanup.openOrphansCount ?? 0;
    if (pendingReview > 0) {
      cleanupPills.push({
        label: t('admin.modules.statusManualReviewPending', {
          count: formatNumber(pendingReview),
        }),
        variant: 'error',
        dot: true,
      });
    }
    if (openOrphans > 0) {
      cleanupPills.push({
        label: t('admin.modules.statusOpenOrphans', {
          count: formatNumber(openOrphans),
        }),
        variant: 'warning',
        dot: pendingReview === 0,
      });
    }
    if (pendingReview === 0 && openOrphans === 0) {
      cleanupPills.push({
        label: t('admin.modules.statusHealthyClean'),
        variant: 'success',
        dot: true,
      });
    }
  }

  const promoPills: StatusPill[] = [];
  if (summary?.promos) {
    if (summary.promos.activeCount > 0) {
      promoPills.push({
        label: t('admin.modules.statusActivePromos', {
          count: formatNumber(summary.promos.activeCount),
        }),
        variant: 'success',
        dot: true,
      });
    } else {
      promoPills.push({
        label: t('admin.modules.statusNoPromos'),
        variant: 'neutral',
        dot: true,
      });
    }
    if (summary.promos.totalRedemptions > 0) {
      promoPills.push({
        label: t('admin.modules.statusPromoRedemptions', {
          count: formatNumber(summary.promos.totalRedemptions),
        }),
        variant: 'info',
      });
    }
  }

  const discountPills: StatusPill[] = [];
  if (summary?.discounts) {
    if (summary.discounts.activeCount > 0) {
      discountPills.push({
        label: t('admin.modules.statusActiveDiscounts', {
          count: formatNumber(summary.discounts.activeCount),
        }),
        variant: 'success',
        dot: true,
      });
    } else if (summary.discounts.scheduledCount === 0) {
      discountPills.push({
        label: t('admin.modules.statusNoDiscounts'),
        variant: 'neutral',
        dot: true,
      });
    }
    if (summary.discounts.scheduledCount > 0) {
      discountPills.push({
        label: t('admin.modules.statusScheduledDiscounts', {
          count: formatNumber(summary.discounts.scheduledCount),
        }),
        variant: 'info',
        dot: summary.discounts.activeCount === 0,
      });
    }
  }

  const purchaseGiftPills: StatusPill[] = [];
  if (summary?.purchaseGifts) {
    if (summary.purchaseGifts.activeCount > 0) {
      purchaseGiftPills.push({
        label: t('admin.modules.statusActivePurchaseGifts', {
          count: formatNumber(summary.purchaseGifts.activeCount),
        }),
        variant: 'success',
        dot: true,
      });
    } else {
      purchaseGiftPills.push({
        label: t('admin.modules.statusIdle'),
        variant: 'neutral',
        dot: true,
      });
    }
  }

  const referralFraudPills: StatusPill[] = [];
  if (summary?.referralFraud) {
    if (summary.referralFraud.openCount > 0) {
      referralFraudPills.push({
        label: t('admin.modules.statusFraudOpenFlags', {
          count: formatNumber(summary.referralFraud.openCount),
        }),
        variant: 'error',
        dot: true,
      });
    } else {
      referralFraudPills.push({
        label: summary.referralFraud.enabled
          ? t('admin.modules.statusHealthyClean')
          : t('admin.modules.statusScopeOff'),
        variant: summary.referralFraud.enabled ? 'success' : 'neutral',
        dot: true,
      });
    }
  }

  const reportGroupPills: StatusPill[] = [];
  if (summary?.reportGroup) {
    const rg = summary.reportGroup;
    const mode =
      rg.mode ??
      (!rg.configured
        ? 'unconfigured'
        : rg.enabled !== false && rg.backupEnabled
          ? 'full'
          : rg.backupEnabled
            ? 'backup_only'
            : rg.enabled !== false
              ? 'reports_only'
              : rg.dailyReportEnabled
                ? 'daily_only'
                : 'paused');

    const modeBadgeMap: Record<typeof mode, { label: string; variant: BadgeVariant }> = {
      full: { label: t('admin.modules.statusReportGroupActive'), variant: 'success' },
      backup_only: { label: t('admin.modules.statusReportGroupBackupOnly'), variant: 'info' },
      reports_only: { label: t('admin.modules.statusReportGroupReportsOnly'), variant: 'success' },
      daily_only: { label: t('admin.modules.statusReportGroupDailyOnly'), variant: 'info' },
      paused: { label: t('admin.modules.statusReportGroupPaused'), variant: 'warning' },
      unconfigured: { label: t('admin.modules.statusReportGroupOff'), variant: 'neutral' },
    };
    const primaryPill = modeBadgeMap[mode];
    reportGroupPills.push({
      label: primaryPill.label,
      variant: primaryPill.variant,
      dot: true,
    });
    if (rg.configured && rg.backupEnabled && rg.backupIntervalHours) {
      reportGroupPills.push({
        label: t('admin.modules.statusBackupEveryHours', {
          hours: formatNumber(rg.backupIntervalHours),
        }),
        variant: 'success',
      });
    }
    if (rg.dailyReportEnabled) {
      reportGroupPills.push({
        label: t('admin.modules.statusDailyReportOn'),
        variant: 'info',
      });
    }
  }

  const tutorialsPills: StatusPill[] = [];
  if (summary?.tutorials) {
    const tutActive = summary.tutorials.enabled !== false && summary.tutorials.enabledCount > 0;
    tutorialsPills.push({
      label: tutActive
        ? t('admin.modules.statusTutorialsActive', {
            count: formatNumber(summary.tutorials.enabledCount),
          })
        : t('admin.modules.statusTutorialsOff'),
      variant: tutActive ? 'success' : 'neutral',
      dot: true,
    });
  }

  const botTextsPills: StatusPill[] = [];
  if (summary?.botTexts) {
    const editedCount = summary.botTexts.customizedTotalCount;
    botTextsPills.push({
      label:
        editedCount > 0
          ? t('admin.modules.statusBotTextsEdited', { count: formatNumber(editedCount) })
          : t('admin.modules.statusBotTextsDefault'),
      variant: editedCount > 0 ? 'warning' : 'neutral',
      dot: true,
    });
  }

  // Zone 1: Categorized Live WebApp Settings (Apple Settings Inset Grouped Style)
  const activeToolGroups: ActiveToolGroup[] = [
    {
      id: 'sales-campaigns',
      label: t('admin.modules.groupSalesCampaigns'),
      icon: Flame,
      tone: 'warn',
      items: [
        {
          id: 'promo',
          icon: Ticket,
          tone: 'accent',
          title: t('admin.modules.promo'),
          desc: t('admin.modules.promoSub'),
          pills: promoPills,
          onOpen: onOpenPromos,
        },
        {
          id: 'discounts',
          icon: Flame,
          tone: 'warn',
          title: t('admin.modules.discounts'),
          desc: t('admin.modules.discountsSub'),
          pills: discountPills,
          onOpen: onOpenDiscounts,
        },
        {
          id: 'purchase-gifts',
          icon: Gift,
          tone: 'accent',
          title: t('admin.modules.purchaseGifts'),
          desc: t('admin.modules.purchaseGiftsSub'),
          pills: purchaseGiftPills,
          onOpen: onOpenPurchaseGifts,
        },
      ],
    },
    {
      id: 'payments-billing',
      label: t('admin.modules.groupPayments'),
      icon: CreditCard,
      tone: 'warn',
      items: [
        {
          id: 'gateways',
          icon: CreditCard,
          tone: 'warn',
          title: t('admin.modules.gateways'),
          desc: t('admin.modules.gatewaysSub'),
          pills: bankCardPills,
          onOpen: onOpenBankCards,
        },
        {
          id: 'auto-gateways',
          icon: Zap,
          tone: 'ok',
          title: t('admin.modules.autoGateways'),
          desc: t('admin.modules.autoGatewaysSub'),
          pills: gatewayPills,
          onOpen: onOpenPaymentGateways,
        },
        {
          id: 'receipt-notify',
          icon: Bell,
          tone: 'brand',
          title: t('admin.modules.receiptNotify'),
          desc: t('admin.modules.receiptNotifySub'),
          pills: receiptPills,
          onOpen: onOpenReceiptSettings,
        },
      ],
    },
    {
      id: 'users-growth',
      label: t('admin.modules.groupUsersGrowth'),
      icon: Users,
      tone: 'accent',
      items: [
        {
          id: 'user-groups',
          icon: Tags,
          tone: 'accent',
          title: t('admin.modules.userGroups'),
          desc: t('admin.modules.userGroupsSub'),
          pills: userGroupsPills,
          onOpen: onOpenUserGroups,
        },
        {
          id: 'forced-join',
          icon: Megaphone,
          tone: 'brand',
          title: t('admin.modules.forcedJoin'),
          desc: t('admin.modules.forcedJoinSub'),
          pills: forcedJoinPills,
          onOpen: onOpenForcedJoin,
        },
        {
          id: 'bulk-gift',
          icon: Gift,
          tone: 'accent',
          title: t('admin.modules.bulkGift'),
          desc: t('admin.modules.bulkGiftSub'),
          pills: bulkGiftPills,
          onOpen: onOpenBulkGift,
        },
        {
          id: 'referral-fraud',
          icon: ShieldAlert,
          tone: 'danger',
          title: t('admin.modules.referralFraud'),
          desc: t('admin.modules.referralFraudSub'),
          pills: referralFraudPills,
          onOpen: onOpenReferralFraud,
        },
      ],
    },
    {
      id: 'messaging-channels',
      label: t('admin.modules.groupMessagingChannels'),
      icon: Radio,
      tone: 'info',
      items: [
        {
          id: 'broadcast-v2',
          icon: Radio,
          tone: 'info',
          title: t('admin.modules.broadcastV2'),
          desc: t('admin.modules.broadcastV2Sub'),
          pills: broadcastPills,
          onOpen: onOpenBroadcast,
        },
        {
          id: 'managed-channels',
          icon: Send,
          tone: 'brand',
          title: t('admin.modules.managedChannels'),
          desc: t('admin.modules.managedChannelsSub'),
          pills: managedChannelPills,
          onOpen: onOpenChannels,
        },
        {
          id: 'report-group',
          icon: BellRing,
          tone: 'brand',
          title: t('admin.modules.reportGroup'),
          desc: t('admin.modules.reportGroupSub'),
          pills: reportGroupPills,
          onOpen: onOpenReportGroup,
        },
        {
          id: 'device-tutorials',
          icon: BookOpen,
          tone: 'info',
          title: t('admin.modules.deviceTutorials'),
          desc: t('admin.modules.deviceTutorialsSub'),
          pills: tutorialsPills,
          onOpen: onOpenTutorials,
        },
        {
          id: 'bot-texts',
          icon: FileText,
          tone: 'accent',
          title: t('admin.modules.botTexts'),
          desc: t('admin.modules.botTextsSub'),
          pills: botTextsPills,
          onOpen: onOpenBotTexts,
        },
      ],
    },
    {
      id: 'maintenance-cleanup',
      label: t('admin.modules.groupMaintenance'),
      icon: Wrench,
      tone: 'ok',
      items: [
        {
          id: 'cleanup-center',
          icon: Sparkles,
          tone: 'warn',
          title: t('admin.modules.cleanupCenter'),
          desc: t('admin.modules.cleanupCenterSub'),
          pills: cleanupPills,
          onOpen: onOpenCleanup,
        },
        {
          id: 'audit-explorer',
          icon: History,
          tone: 'info',
          title: t('admin.modules.auditExplorer'),
          desc: t('admin.modules.auditExplorerSub'),
          pills: [],
          onOpen: onOpenAuditLogs,
        },
      ],
    },
  ];

  // Zone 2: Bot Deep-Link Modules (Grouped Native Settings Lists — 4 deferred modules)
  const comingSoonGroups: ComingSoonGroup[] = [
    {
      id: 'sales-growth',
      label: t('admin.modules.groupSalesGrowth'),
      icon: Flame,
      tone: 'warn',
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
      icon: Sliders,
      tone: 'brand',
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
  const totalBotModules = comingSoonGroups.reduce((sum, group) => sum + group.items.length, 0);

  return (
    <div className="space-y-6 pb-8">
      {/* Liquid Glass Overview Header Card */}
      <Card padding="md" className="space-y-3">
        <div className="flex items-start gap-3">
          <IconTile tone="brand" size="md">
            <Settings2 />
          </IconTile>
          <div className="min-w-0 flex-1 space-y-1">
            <h2 className="text-[15px] font-bold text-ink m-0 leading-snug">
              {t('admin.modules.title')}
            </h2>
            <p className="text-xs m-0 text-ink-muted leading-relaxed">{t('admin.modules.desc')}</p>
          </div>
        </div>

        <div className="flex items-center gap-2 flex-wrap pt-2.5 border-t border-line/70">
          <Badge variant="success" size="xs" dot>
            {t('admin.modules.summaryActiveTools', { count: formatNumber(totalActiveTools) })}
          </Badge>
          <Badge variant="neutral" size="xs" dot>
            {t('admin.modules.summaryBotModules', { count: formatNumber(totalBotModules) })}
          </Badge>
        </div>
      </Card>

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

      {/* Zone 1: Live WebApp Tools — Categorized Apple Settings Inset Groups */}
      <section className="space-y-3.5" aria-label={t('admin.modules.sectionActiveTitle')}>
        <SectionHeader
          icon={<Sparkles className="text-ok-fg" />}
          title={t('admin.modules.sectionActiveTitle')}
          count={formatNumber(totalActiveTools)}
        />

        <div className="grid grid-cols-1 lg:grid-cols-2 gap-4 items-start">
          {activeToolGroups.map((group) => {
            const GroupIcon = group.icon;
            return (
              <div key={group.id} className="space-y-1.5">
                <div className="flex items-center justify-between gap-2 px-1.5">
                  <span className="inline-flex items-center gap-1.5 text-[11.5px] font-semibold text-ink-soft">
                    <GroupIcon
                      className={`w-3.5 h-3.5 shrink-0 ${groupHeaderIconTone[group.tone]}`}
                      aria-hidden="true"
                    />
                    <span>{group.label}</span>
                  </span>
                  <span className="tnum inline-flex h-4.5 min-w-4.5 items-center justify-center rounded-full bg-surface-2/85 border border-line px-1.5 text-[10px] font-semibold text-ink-muted">
                    {formatNumber(group.items.length)}
                  </span>
                </div>

                <Card padding="none" className="overflow-hidden divide-y divide-line">
                  {group.items.map((tool) => {
                    const Icon = tool.icon;
                    const rowInner = (
                      <>
                        <IconTile tone={tool.tone} size="md">
                          <Icon />
                        </IconTile>

                        <div className="min-w-0 flex-1 space-y-1">
                          <div className="text-[13.5px] font-semibold text-ink leading-snug truncate">
                            {tool.title}
                          </div>
                          <p className="text-[11.5px] text-ink-muted m-0 leading-relaxed line-clamp-2">
                            {tool.desc}
                          </p>
                          {tool.pills.length > 0 ? (
                            <div className="pt-1 flex items-center gap-1.5 flex-wrap">
                              {tool.pills.map((pill) => (
                                <Badge
                                  key={pill.label}
                                  variant={pill.variant}
                                  size="xs"
                                  dot={pill.dot}
                                >
                                  {pill.label}
                                </Badge>
                              ))}
                            </div>
                          ) : null}
                        </div>

                        <ChevronLeft
                          className="w-4 h-4 text-ink-muted/80 ltr:rotate-180 shrink-0 transition-all duration-200 group-hover:text-brand-fg group-hover:-translate-x-0.5 ltr:group-hover:translate-x-0.5"
                          aria-hidden="true"
                        />
                      </>
                    );

                    return tool.onOpen ? (
                      <button
                        key={tool.id}
                        type="button"
                        onClick={() => {
                          triggerHaptic('selection');
                          tool.onOpen?.();
                        }}
                        className="group w-full flex items-center gap-3 px-3.5 py-3.5 text-start transition-colors hover:bg-surface-2/75 active:bg-surface-2/95 rs-focus cursor-pointer"
                      >
                        {rowInner}
                      </button>
                    ) : (
                      <div
                        key={tool.id}
                        className="w-full flex items-center gap-3 px-3.5 py-3.5 text-start"
                      >
                        {rowInner}
                      </div>
                    );
                  })}
                </Card>
              </div>
            );
          })}
        </div>
      </section>

      {/* Zone 2: Bot Deep-Link Modules (Grouped Native Settings Lists) */}
      <section
        className="space-y-3.5 pt-2 border-t border-line/70"
        aria-label={t('admin.modules.sectionComingSoonTitle')}
      >
        <SectionHeader
          icon={<Send className="text-brand-fg" />}
          title={t('admin.modules.sectionComingSoonTitle')}
          count={formatNumber(totalBotModules)}
        />

        <div className="grid grid-cols-1 lg:grid-cols-2 gap-4 items-start">
          {comingSoonGroups.map((group) => {
            const GroupIcon = group.icon;
            return (
              <div key={group.id} className="space-y-1.5">
                <div className="flex items-center justify-between gap-2 px-1.5">
                  <span className="inline-flex items-center gap-1.5 text-[11.5px] font-semibold text-ink-soft">
                    <GroupIcon
                      className={`w-3.5 h-3.5 shrink-0 ${groupHeaderIconTone[group.tone]}`}
                      aria-hidden="true"
                    />
                    <span>{group.label}</span>
                  </span>
                  <span className="tnum inline-flex h-4.5 min-w-4.5 items-center justify-center rounded-full bg-surface-2/85 border border-line px-1.5 text-[10px] font-semibold text-ink-muted">
                    {formatNumber(group.items.length)}
                  </span>
                </div>

                <Card padding="none" className="overflow-hidden divide-y divide-line">
                  {group.items.map((mod) => {
                    const Icon = mod.icon;
                    const canDeepLink = Boolean(cleanBotUsername);
                    return (
                      <ListRow
                        key={mod.id}
                        icon={
                          <IconTile tone={mod.tone} size="sm">
                            <Icon />
                          </IconTile>
                        }
                        title={mod.title}
                        subtitle={mod.desc}
                        showChevron={false}
                        tooltip={canDeepLink ? t('admin.modules.openInBot') : undefined}
                        ariaLabel={
                          canDeepLink ? `${mod.title} — ${t('admin.modules.openInBot')}` : undefined
                        }
                        onClick={canDeepLink ? () => openBotDeepLink(mod.deepLink) : undefined}
                        trailing={
                          canDeepLink ? (
                            <span className="inline-flex items-center gap-1 rounded-full bg-surface-2/80 border border-line shadow-[var(--rs-specular-top)] px-2.5 h-6 text-[11px] font-medium text-brand-fg shrink-0 group-hover:border-brand/40 group-hover:bg-brand-soft transition-colors">
                              <span className="sm:hidden">{t('admin.modules.botBadge')}</span>
                              <span className="hidden sm:inline">
                                {t('admin.modules.openInBot')}
                              </span>
                              <ExternalLink className="w-3 h-3 shrink-0" />
                            </span>
                          ) : (
                            <Badge variant="neutral" size="xs" className="shrink-0">
                              {t('admin.modules.tagComingSoon')}
                            </Badge>
                          )
                        }
                      />
                    );
                  })}
                </Card>
              </div>
            );
          })}
        </div>
      </section>

      {/* Zone 3: Release Version & Build Metadata */}
      <AdminVersionCard version={appVersion} />
    </div>
  );
};
