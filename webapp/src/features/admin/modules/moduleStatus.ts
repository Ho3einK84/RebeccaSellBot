import type { AdminModulesSummaryResponse } from '@/shared/types/admin.js';
import type { NestedTranslationKey } from '@/shared/i18n/types.js';

export type ModuleStatusTone = 'ok' | 'warn' | 'danger' | 'info' | 'neutral';
export type ModuleStatusEmphasis = 'alert' | 'active' | 'muted';

export interface ModuleStatusSummary {
  label: string;
  tone: ModuleStatusTone;
  emphasis: ModuleStatusEmphasis;
  detail?: string;
}

type TranslateFn = (key: NestedTranslationKey, vars?: Record<string, string | number>) => string;
type FormatNumberFn = (value: number) => string;

/**
 * Resolves each live WebApp tool to a single high-signal status indicator:
 * - `alert`: actionable warning/error state (rendered as a compact semantic badge)
 * - `active`: healthy live status (rendered as a calm dot + concise inline text)
 * - `muted`: idle/off/default state (rendered as quiet secondary text)
 */
export function resolveModuleStatuses(
  summary: AdminModulesSummaryResponse | undefined,
  t: TranslateFn,
  formatNumber: FormatNumberFn
): Record<string, ModuleStatusSummary | undefined> {
  if (!summary) return {};

  const statuses: Record<string, ModuleStatusSummary | undefined> = {};

  if (summary.promos) {
    const redemptionsDetail =
      summary.promos.totalRedemptions > 0
        ? t('admin.modules.statusPromoRedemptions', {
            count: formatNumber(summary.promos.totalRedemptions),
          })
        : undefined;
    statuses.promo =
      summary.promos.activeCount > 0
        ? {
            label: t('admin.modules.statusActivePromos', {
              count: formatNumber(summary.promos.activeCount),
            }),
            tone: 'ok',
            emphasis: 'active',
            detail: redemptionsDetail,
          }
        : {
            label: t('admin.modules.statusNoPromos'),
            tone: 'neutral',
            emphasis: 'muted',
            detail: redemptionsDetail,
          };
  }

  if (summary.discounts) {
    if (summary.discounts.activeCount > 0) {
      statuses.discounts = {
        label: t('admin.modules.statusActiveDiscounts', {
          count: formatNumber(summary.discounts.activeCount),
        }),
        tone: 'ok',
        emphasis: 'active',
      };
    } else if (summary.discounts.scheduledCount > 0) {
      statuses.discounts = {
        label: t('admin.modules.statusScheduledDiscounts', {
          count: formatNumber(summary.discounts.scheduledCount),
        }),
        tone: 'info',
        emphasis: 'active',
      };
    } else {
      statuses.discounts = {
        label: t('admin.modules.statusNoDiscounts'),
        tone: 'neutral',
        emphasis: 'muted',
      };
    }
  }

  if (summary.purchaseGifts) {
    statuses['purchase-gifts'] =
      summary.purchaseGifts.activeCount > 0
        ? {
            label: t('admin.modules.statusActivePurchaseGifts', {
              count: formatNumber(summary.purchaseGifts.activeCount),
            }),
            tone: 'ok',
            emphasis: 'active',
          }
        : {
            label: t('admin.modules.statusIdle'),
            tone: 'neutral',
            emphasis: 'muted',
          };
  }

  if (summary.bankCards) {
    const uniqueDetail = summary.bankCards.uniqueTopupAmountEnabled
      ? t('admin.modules.statusUniqueAmount')
      : undefined;
    if (summary.bankCards.totalCount > 0) {
      statuses.gateways =
        summary.bankCards.activeCount > 0
          ? {
              label: t('admin.modules.statusActiveCards', {
                count: formatNumber(summary.bankCards.activeCount),
              }),
              tone: 'ok',
              emphasis: 'active',
              detail: uniqueDetail,
            }
          : {
              label: t('admin.modules.statusActiveCards', {
                count: formatNumber(0),
              }),
              tone: 'warn',
              emphasis: 'alert',
              detail: uniqueDetail,
            };
    } else {
      statuses.gateways = {
        label: t('admin.modules.statusSingleCard'),
        tone: 'neutral',
        emphasis: 'muted',
        detail: uniqueDetail,
      };
    }
  }

  if (summary.gateways) {
    const { forappEnabled, nowpaymentsEnabled, forappUnmatchedCount } = summary.gateways;
    if (forappUnmatchedCount > 0) {
      statuses['auto-gateways'] = {
        label: t('admin.modules.statusUnmatchedCount', {
          count: formatNumber(forappUnmatchedCount),
        }),
        tone: 'warn',
        emphasis: 'alert',
      };
    } else if (forappEnabled && nowpaymentsEnabled) {
      statuses['auto-gateways'] = {
        label: 'ForApp · NOW',
        tone: 'ok',
        emphasis: 'active',
        detail: 'ForApp · NOWPayments',
      };
    } else if (forappEnabled) {
      statuses['auto-gateways'] = {
        label: 'ForApp',
        tone: 'ok',
        emphasis: 'active',
      };
    } else if (nowpaymentsEnabled) {
      statuses['auto-gateways'] = {
        label: 'NOWPayments',
        tone: 'ok',
        emphasis: 'active',
      };
    } else {
      statuses['auto-gateways'] = {
        label: t('admin.modules.statusScopeOff'),
        tone: 'neutral',
        emphasis: 'muted',
      };
    }
  }

  if (summary.receiptSettings) {
    const dupDetail =
      summary.receiptSettings.duplicatePolicy === 'block'
        ? t('admin.modules.statusDupBlock')
        : t('admin.modules.statusDupWarn');
    statuses['receipt-notify'] = summary.receiptSettings.enabled
      ? {
          label: t('admin.modules.statusAlertsOn'),
          tone: 'ok',
          emphasis: 'active',
          detail: dupDetail,
        }
      : {
          label: t('admin.modules.statusAlertsOff'),
          tone: 'neutral',
          emphasis: 'muted',
          detail: dupDetail,
        };
  }

  if (summary.userGroups) {
    const groupDetails: string[] = [];
    if (summary.userGroups.defaultGroupName) {
      groupDetails.push(
        t('admin.modules.statusDefaultGroup', { name: summary.userGroups.defaultGroupName })
      );
    }
    if (summary.userGroups.creditVipCount > 0) {
      groupDetails.push(
        t('admin.modules.statusCreditVipGroups', {
          count: formatNumber(summary.userGroups.creditVipCount),
        })
      );
    }
    statuses['user-groups'] =
      summary.userGroups.totalCount > 0
        ? {
            label: t('admin.modules.statusGroupsCount', {
              count: formatNumber(summary.userGroups.totalCount),
            }),
            tone: 'ok',
            emphasis: 'active',
            detail: groupDetails.length > 0 ? groupDetails.join(' · ') : undefined,
          }
        : {
            label: t('admin.modules.statusNoGroups'),
            tone: 'neutral',
            emphasis: 'muted',
          };
  }

  if (summary.forcedJoin) {
    const scopeLabel =
      summary.forcedJoin.scope === 'all'
        ? t('admin.modules.statusScopeAll')
        : summary.forcedJoin.scope === 'trial_only'
          ? t('admin.modules.statusScopeTrial')
          : summary.forcedJoin.scope === 'purchase_and_trial'
            ? t('admin.modules.statusScopePurchaseTrial')
            : t('admin.modules.statusScopeOff');
    const channelsDetail =
      summary.forcedJoin.activeCount > 0
        ? t('admin.modules.statusActiveChannels', {
            count: formatNumber(summary.forcedJoin.activeCount),
          })
        : undefined;
    statuses['forced-join'] =
      summary.forcedJoin.scope === 'off'
        ? {
            label: scopeLabel,
            tone: 'neutral',
            emphasis: 'muted',
            detail: channelsDetail,
          }
        : {
            label: scopeLabel,
            tone: 'ok',
            emphasis: 'active',
            detail: channelsDetail,
          };
  }

  if (summary.bulkGift) {
    statuses['bulk-gift'] =
      summary.bulkGift.activeCount > 0
        ? {
            label: t('admin.modules.statusActiveCampaigns', {
              count: formatNumber(summary.bulkGift.activeCount),
            }),
            tone: 'warn',
            emphasis: 'alert',
          }
        : {
            label: t('admin.modules.statusIdle'),
            tone: 'neutral',
            emphasis: 'muted',
          };
  }

  if (summary.referralFraud) {
    if (summary.referralFraud.openCount > 0) {
      statuses['referral-fraud'] = {
        label: t('admin.modules.statusFraudOpenFlags', {
          count: formatNumber(summary.referralFraud.openCount),
        }),
        tone: 'danger',
        emphasis: 'alert',
      };
    } else if (summary.referralFraud.enabled) {
      statuses['referral-fraud'] = {
        label: t('admin.modules.statusHealthyClean'),
        tone: 'ok',
        emphasis: 'active',
      };
    } else {
      statuses['referral-fraud'] = {
        label: t('admin.modules.statusScopeOff'),
        tone: 'neutral',
        emphasis: 'muted',
      };
    }
  }

  if (summary.broadcasts) {
    const activeBroadcasts = summary.broadcasts.inProgressCount ?? summary.broadcasts.runningCount;
    if (activeBroadcasts > 0) {
      statuses['broadcast-v2'] = {
        label: t('admin.modules.statusBroadcastRunning', {
          count: formatNumber(activeBroadcasts),
        }),
        tone: 'info',
        emphasis: 'alert',
      };
    } else if (summary.broadcasts.scheduledCount > 0) {
      statuses['broadcast-v2'] = {
        label: t('admin.modules.statusBroadcastScheduled', {
          count: formatNumber(summary.broadcasts.scheduledCount),
        }),
        tone: 'warn',
        emphasis: 'alert',
      };
    } else {
      statuses['broadcast-v2'] = {
        label: t('admin.modules.statusIdle'),
        tone: 'neutral',
        emphasis: 'muted',
      };
    }
  }

  if (summary.channels) {
    const { totalCount, readyCount } = summary.channels;
    if (totalCount > 0) {
      statuses['managed-channels'] =
        readyCount > 0
          ? {
              label: t('admin.modules.statusManagedChannels', {
                count: formatNumber(totalCount),
              }),
              tone: 'ok',
              emphasis: 'active',
              detail: t('admin.modules.statusCanPostChannels', {
                count: formatNumber(readyCount),
              }),
            }
          : {
              label: t('admin.modules.statusManagedChannels', {
                count: formatNumber(totalCount),
              }),
              tone: 'warn',
              emphasis: 'alert',
            };
    } else {
      statuses['managed-channels'] = {
        label: t('admin.modules.statusNoManagedChannels'),
        tone: 'neutral',
        emphasis: 'muted',
      };
    }
  }

  if (summary.reportGroup) {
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

    const details: string[] = [];
    if (rg.configured && rg.backupEnabled && rg.backupIntervalHours) {
      details.push(
        t('admin.modules.statusBackupEveryHours', {
          hours: formatNumber(rg.backupIntervalHours),
        })
      );
    }
    if (rg.dailyReportEnabled) {
      details.push(t('admin.modules.statusDailyReportOn'));
    }
    const detail = details.length > 0 ? details.join(' · ') : undefined;

    switch (mode) {
      case 'full':
        statuses['report-group'] = {
          label: t('admin.modules.statusReportGroupActive'),
          tone: 'ok',
          emphasis: 'active',
          detail,
        };
        break;
      case 'reports_only':
        statuses['report-group'] = {
          label: t('admin.modules.statusReportGroupReportsOnly'),
          tone: 'ok',
          emphasis: 'active',
          detail,
        };
        break;
      case 'backup_only':
        statuses['report-group'] = {
          label: t('admin.modules.statusReportGroupBackupOnly'),
          tone: 'info',
          emphasis: 'active',
          detail,
        };
        break;
      case 'daily_only':
        statuses['report-group'] = {
          label: t('admin.modules.statusReportGroupDailyOnly'),
          tone: 'info',
          emphasis: 'active',
          detail,
        };
        break;
      case 'paused':
        statuses['report-group'] = {
          label: t('admin.modules.statusReportGroupPaused'),
          tone: 'warn',
          emphasis: 'alert',
          detail,
        };
        break;
      default:
        statuses['report-group'] = {
          label: t('admin.modules.statusReportGroupOff'),
          tone: 'neutral',
          emphasis: 'muted',
        };
    }
  }

  if (summary.tutorials) {
    const tutActive = summary.tutorials.enabled !== false && summary.tutorials.enabledCount > 0;
    statuses['device-tutorials'] = tutActive
      ? {
          label: t('admin.modules.statusTutorialsActive', {
            count: formatNumber(summary.tutorials.enabledCount),
          }),
          tone: 'ok',
          emphasis: 'active',
        }
      : {
          label: t('admin.modules.statusTutorialsOff'),
          tone: 'neutral',
          emphasis: 'muted',
        };
  }

  if (summary.botTexts) {
    const editedCount = summary.botTexts.customizedTotalCount;
    statuses['bot-texts'] =
      editedCount > 0
        ? {
            label: t('admin.modules.statusBotTextsEdited', {
              count: formatNumber(editedCount),
            }),
            tone: 'info',
            emphasis: 'active',
          }
        : {
            label: t('admin.modules.statusBotTextsDefault'),
            tone: 'neutral',
            emphasis: 'muted',
          };
  }

  if (summary.cleanup) {
    const pendingReview = summary.cleanup.manualReviewPendingCount;
    const openOrphans = summary.cleanup.openOrphansCount ?? 0;
    if (pendingReview > 0) {
      statuses['cleanup-center'] = {
        label: t('admin.modules.statusManualReviewPending', {
          count: formatNumber(pendingReview),
        }),
        tone: 'danger',
        emphasis: 'alert',
        detail:
          openOrphans > 0
            ? t('admin.modules.statusOpenOrphans', { count: formatNumber(openOrphans) })
            : undefined,
      };
    } else if (openOrphans > 0) {
      statuses['cleanup-center'] = {
        label: t('admin.modules.statusOpenOrphans', {
          count: formatNumber(openOrphans),
        }),
        tone: 'warn',
        emphasis: 'alert',
      };
    } else {
      statuses['cleanup-center'] = {
        label: t('admin.modules.statusHealthyClean'),
        tone: 'ok',
        emphasis: 'active',
      };
    }
  }

  return statuses;
}
