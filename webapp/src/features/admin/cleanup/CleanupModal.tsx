import '../registerAdminLocale.js';
import React, { useEffect, useMemo, useState } from 'react';
import {
  Sparkles,
  Trash2,
  RefreshCw,
  Puzzle,
  AlertTriangle,
  Database,
  CheckCircle2,
  Save,
  ShieldCheck,
  HardDrive,
  RotateCcw,
  ChevronDown,
  ChevronUp,
  SlidersHorizontal,
} from 'lucide-react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { Modal } from '@/shared/components/ui/Modal.js';
import { Button } from '@/shared/components/ui/Button.js';
import { Card } from '@/shared/components/ui/Card.js';
import { Badge, type BadgeVariant } from '@/shared/components/ui/Badge.js';
import { Input, Select } from '@/shared/components/ui/Input.js';
import { IconTile } from '@/shared/components/ui/IconTile.js';
import { SegmentedControl } from '@/shared/components/ui/SegmentedControl.js';
import { Switch } from '@/shared/components/ui/Switch.js';
import { Checkbox } from '@/shared/components/ui/Checkbox.js';
import { AlertBanner } from '@/shared/components/ui/AlertBanner.js';
import { SkeletonList } from '@/shared/components/ui/Skeleton.js';
import { EmptyState } from '@/shared/components/ui/EmptyState.js';
import { useLanguage } from '@/shared/i18n/LanguageContext.js';
import { useFormatters } from '@/shared/hooks/useFormatters.js';
import { parseSafeIntegerInput } from '@/shared/lib/formatters.js';
import { api } from '@/shared/lib/api.js';
import { mapApiErrorToMessage } from '@/shared/lib/errorMessages.js';
import { queryKeys } from '@/shared/lib/queryKeys.js';
import { OrphansSection } from './OrphansSection.js';

interface CleanupModalProps {
  isOpen: boolean;
  onClose: () => void;
  onNotify: (msg: string, type?: 'success' | 'error') => void;
}

type CleanupSubTab = 'expired' | 'orphans' | 'manual_review' | 'prune';
type CandidateStatusKey = 'expired' | 'limited' | 'disabled' | 'on_hold';

const CANDIDATE_STATUS_OPTIONS = [
  { id: 'expired' as CandidateStatusKey, labelKey: 'admin.cleanup.statusExpired' as const },
  { id: 'limited' as CandidateStatusKey, labelKey: 'admin.cleanup.statusLimited' as const },
  { id: 'disabled' as CandidateStatusKey, labelKey: 'admin.cleanup.statusDisabled' as const },
  { id: 'on_hold' as CandidateStatusKey, labelKey: 'admin.cleanup.statusOnHold' as const },
];

function localizePanelStatus(
  status: string | null | undefined,
  t: ReturnType<typeof useLanguage>['t']
): string {
  switch (status) {
    case 'expired':
      return t('admin.cleanup.statusExpired');
    case 'limited':
      return t('admin.cleanup.statusLimited');
    case 'disabled':
      return t('admin.cleanup.statusDisabled');
    case 'on_hold':
      return t('admin.cleanup.statusOnHold');
    case 'active':
      return t('admin.cleanup.statusActive');
    default:
      return status ? status : t('admin.cleanup.statusUnknown');
  }
}

function panelStatusVariant(status: string | null | undefined): BadgeVariant {
  if (status === 'expired') return 'error';
  if (status === 'limited') return 'warning';
  if (status === 'disabled') return 'neutral';
  if (status === 'on_hold') return 'info';
  return 'warning';
}

function localizeIntentType(type: string, t: ReturnType<typeof useLanguage>['t']): string {
  if (type === 'new_config') return t('admin.cleanup.intentNewConfig');
  if (type === 'renew_config') return t('admin.cleanup.intentRenewal');
  return type;
}

const PRUNE_TABLE_KEYS = {
  config_mutation_leases: 'admin.cleanup.pruneConfigMutationLeases',
  grammy_sessions: 'admin.cleanup.pruneBotSessions',
  purchase_checkouts: 'admin.cleanup.prunePurchaseCheckouts',
  scheduled_message_deletions: 'admin.cleanup.pruneScheduledDeletions',
  forapp_deposits: 'admin.cleanup.pruneForappDeposits',
  broadcast_jobs: 'admin.cleanup.pruneBroadcastJobs',
  bulk_gift_jobs: 'admin.cleanup.pruneBulkGiftJobs',
  payment_orders: 'admin.cleanup.prunePaymentOrders',
  notification_deliveries: 'admin.cleanup.pruneNotificationDeliveries',
  audit_logs: 'admin.cleanup.pruneAuditLogs',
  inventory_reservations: 'admin.cleanup.pruneInventoryReservations',
  pending_username_grants: 'admin.cleanup.prunePendingUsernameGrants',
  channel_posts: 'admin.cleanup.pruneChannelPosts',
  config_reconciliation_issues: 'admin.cleanup.pruneReconciliationIssues',
  analytics_daily_events: 'admin.cleanup.pruneDailyAnalytics',
  notificationDeliveries: 'admin.cleanup.pruneNotificationDeliveries',
  botSessions: 'admin.cleanup.pruneBotSessions',
  sessions: 'admin.cleanup.pruneBotSessions',
  webappSessions: 'admin.cleanup.pruneWebappSessions',
  checkoutSessions: 'admin.cleanup.pruneCheckoutSessions',
  purchaseIntents: 'admin.cleanup.prunePurchaseIntents',
  auditLogs: 'admin.cleanup.pruneAuditLogs',
  funnelEvents: 'admin.cleanup.pruneFunnelEvents',
  forappDeposits: 'admin.cleanup.pruneForappDeposits',
  nowpaymentsOrders: 'admin.cleanup.pruneNowpaymentsOrders',
} as const;

function localizePruneTable(key: string, t: ReturnType<typeof useLanguage>['t']): string {
  const labelKey = PRUNE_TABLE_KEYS[key as keyof typeof PRUNE_TABLE_KEYS];
  return labelKey ? t(labelKey) : key;
}

export const CleanupModal: React.FC<CleanupModalProps> = ({ isOpen, onClose, onNotify }) => {
  const { t } = useLanguage();
  const { formatMoney, formatNumber, formatBytes, formatIsoDate } = useFormatters();
  const queryClient = useQueryClient();
  const currency = t('common.currency');

  const [tab, setTab] = useState<CleanupSubTab>('expired');

  // Expired filter state
  const [statuses, setStatuses] = useState<CandidateStatusKey[]>(['expired', 'limited']);
  const [minDaysExpired, setMinDaysExpired] = useState<string>('7');
  const [panelId, setPanelId] = useState<string>('');
  const [excludeVip, setExcludeVip] = useState<boolean>(true);
  const [verifyLivePanel, setVerifyLivePanel] = useState<boolean>(true);
  const [selectedIds, setSelectedIds] = useState<Set<string>>(new Set());
  const [confirmExecuteExpired, setConfirmExecuteExpired] = useState(false);

  // Auto-cleanup settings draft (collapsed by default to keep mobile view focused)
  const [autoSettingsOpen, setAutoSettingsOpen] = useState<boolean>(false);
  const [autoEnabled, setAutoEnabled] = useState<boolean>(false);
  const [graceDays, setGraceDays] = useState<string>('14');
  const [autoIncludeLimited, setAutoIncludeLimited] = useState<boolean>(false);
  const [autoExcludeVip, setAutoExcludeVip] = useState<boolean>(true);
  const [settingsDirty, setSettingsDirty] = useState<boolean>(false);

  // Manual review confirm state
  const [confirmManualAction, setConfirmManualAction] = useState<{
    id: string;
    resolution: 'complete' | 'refund_release';
  } | null>(null);

  // Data prune result & confirm
  const [confirmPrune, setConfirmPrune] = useState(false);
  const [pruneResult, setPruneResult] = useState<{
    summary: Record<string, number>;
    totalDeleted: number;
  } | null>(null);

  useEffect(() => {
    if (!isOpen) {
      setConfirmExecuteExpired(false);
      setConfirmManualAction(null);
      setConfirmPrune(false);
      setSettingsDirty(false);
    }
  }, [isOpen]);

  const { data: panelsData } = useQuery({
    queryKey: queryKeys.panelsLite,
    queryFn: () => api.getAdminPanels({ includeHealth: false }),
    enabled: isOpen,
    staleTime: 60_000,
  });

  const panels = useMemo(() => panelsData?.panels ?? [], [panelsData?.panels]);
  const panelNameById = useMemo(() => new Map(panels.map((p) => [p.id, p.name])), [panels]);

  const parsedMinDays = useMemo(() => {
    const trimmed = minDaysExpired.trim();
    if (!trimmed) return 0;
    return parseSafeIntegerInput(trimmed, { min: 0, max: 3650 }) ?? 0;
  }, [minDaysExpired]);

  const expiredParams = useMemo(
    () => ({
      statuses: statuses.join(','),
      minDaysExpired: parsedMinDays,
      panelId: panelId || undefined,
      excludeVipGroups: excludeVip,
    }),
    [statuses, parsedMinDays, panelId, excludeVip]
  );

  const {
    data: previewData,
    isLoading: previewLoading,
    isFetching: previewFetching,
    isError: previewError,
    refetch: refetchPreview,
  } = useQuery({
    queryKey: queryKeys.cleanupExpired(expiredParams),
    queryFn: () => api.getCleanupPreview(expiredParams),
    enabled: isOpen && tab === 'expired',
  });

  // Always fetch open orphan count & manual review count while modal is open so tab badges are live
  const { data: openOrphansSummaryData } = useQuery({
    queryKey: queryKeys.cleanupOrphans('open'),
    queryFn: () => api.getCleanupOrphans('open'),
    enabled: isOpen,
  });

  const {
    data: manualReviewData,
    isLoading: manualReviewLoading,
    isError: manualReviewError,
    refetch: refetchManualReview,
  } = useQuery({
    queryKey: queryKeys.cleanupManualReview,
    queryFn: () => api.getCleanupManualReview(),
    enabled: isOpen,
  });

  const candidates = useMemo(() => previewData?.candidates ?? [], [previewData?.candidates]);
  const openOrphansCount =
    openOrphansSummaryData?.summary?.openTotal ?? openOrphansSummaryData?.issues?.length ?? 0;

  // Prune selectedIds whenever candidate list or filters change so hidden items are never deleted.
  useEffect(() => {
    const visibleIds = new Set(candidates.map((c) => c.id));
    setSelectedIds((prev) => {
      let changed = false;
      const next = new Set<string>();
      for (const id of prev) {
        if (visibleIds.has(id)) next.add(id);
        else changed = true;
      }
      return changed ? next : prev;
    });
    setConfirmExecuteExpired(false);
  }, [candidates]);

  // Sync auto-cleanup settings from server once loaded (without clobbering unsaved edits).
  useEffect(() => {
    const s = previewData?.settings;
    if (!s || settingsDirty) return;
    setAutoEnabled(s.expired_cleanup_enabled === 'true');
    setGraceDays(s.expired_cleanup_grace_days || '14');
    setAutoIncludeLimited(s.expired_cleanup_include_limited === 'true');
    setAutoExcludeVip(s.expired_cleanup_exclude_vip !== 'false');
  }, [previewData?.settings, settingsDirty]);

  const parsedGraceDays = parseSafeIntegerInput(graceDays, { min: 1, max: 365 });
  const graceDaysValid = parsedGraceDays !== null;

  const executeExpiredMutation = useMutation({
    mutationFn: () =>
      api.executeCleanupExpired({
        configIds: Array.from(selectedIds),
        verifyLivePanel,
      }),
    onSuccess: (res) => {
      setSelectedIds(new Set());
      setConfirmExecuteExpired(false);
      onNotify(
        t('admin.cleanup.deletedSkippedFailed', {
          v0: formatNumber(res.deleted),
          v1: formatNumber(res.skipped),
          v2: formatNumber(res.failed),
        }),
        res.failed > 0 ? 'error' : 'success'
      );
      void refetchPreview();
      void queryClient.invalidateQueries({ queryKey: queryKeys.stats });
      void queryClient.invalidateQueries({ queryKey: ['admin', 'users'] });
      void queryClient.invalidateQueries({ queryKey: queryKeys.panels });
    },
    onError: (err) => onNotify(mapApiErrorToMessage(err, t, 'common.error'), 'error'),
  });

  const saveSettingsMutation = useMutation({
    mutationFn: () =>
      api.updateCleanupSettings({
        expired_cleanup_enabled: autoEnabled ? 'true' : 'false',
        expired_cleanup_grace_days: String(parsedGraceDays ?? 14),
        expired_cleanup_include_limited: autoIncludeLimited ? 'true' : 'false',
        expired_cleanup_exclude_vip: autoExcludeVip ? 'true' : 'false',
      }),
    onSuccess: () => {
      setSettingsDirty(false);
      onNotify(t('admin.cleanup.autoCleanupSettingsSaved'), 'success');
      void refetchPreview();
    },
    onError: (err) => onNotify(mapApiErrorToMessage(err, t, 'common.error'), 'error'),
  });

  const resolveManualMutation = useMutation({
    mutationFn: (payload: { intentId: string; resolution: 'complete' | 'refund_release' }) =>
      api.resolveCleanupManualReview(payload.intentId, { resolution: payload.resolution }),
    onSuccess: () => {
      setConfirmManualAction(null);
      onNotify(t('admin.cleanup.manualReviewOrderResolved'), 'success');
      void refetchManualReview();
      void queryClient.invalidateQueries({ queryKey: queryKeys.stats });
      void queryClient.invalidateQueries({ queryKey: ['admin', 'users'] });
      void queryClient.invalidateQueries({ queryKey: ['admin', 'analytics'] });
    },
    onError: (err) => onNotify(mapApiErrorToMessage(err, t, 'common.error'), 'error'),
  });

  const pruneMutation = useMutation({
    mutationFn: () => api.runCleanupDataPrune(),
    onSuccess: (res) => {
      setConfirmPrune(false);
      setPruneResult({ summary: res.summary, totalDeleted: res.totalDeleted });
      onNotify(
        t('admin.cleanup.dataPruningFinishedRowsRemoved', { v0: formatNumber(res.totalDeleted) }),
        'success'
      );
    },
    onError: (err) => onNotify(mapApiErrorToMessage(err, t, 'common.error'), 'error'),
  });

  const toggleStatus = (st: CandidateStatusKey) => {
    setStatuses((prev) =>
      prev.includes(st) ? (prev.length > 1 ? prev.filter((x) => x !== st) : prev) : [...prev, st]
    );
  };

  const toggleSelectAll = () => {
    if (selectedIds.size === candidates.length) {
      setSelectedIds(new Set());
    } else {
      setSelectedIds(new Set(candidates.map((c) => c.id)));
    }
  };

  const manualIntents = manualReviewData?.intents ?? [];

  return (
    <Modal
      isOpen={isOpen}
      onClose={onClose}
      maxWidth="2xl"
      icon={
        <IconTile tone="warn" size="md">
          <Sparkles />
        </IconTile>
      }
      title={t('admin.cleanup.cleanupMaintenanceCenter')}
      subtitle={t('admin.cleanup.liveVerifiedExpiredCleanupAdvanced')}
      footer={
        <div className="flex items-center justify-end">
          <Button type="button" variant="secondary" size="sm" onClick={onClose}>
            {t('common.close')}
          </Button>
        </div>
      }
    >
      <div className="space-y-4">
        <SegmentedControl
          value={tab}
          onChange={setTab}
          ariaLabel={t('admin.cleanup.cleanupSections')}
          options={[
            {
              id: 'expired',
              label: t('admin.cleanup.expired'),
              icon: Trash2,
              tone: 'warn',
            },
            {
              id: 'orphans',
              label: t('admin.cleanup.orphans'),
              icon: Puzzle,
              count: openOrphansCount > 0 ? formatNumber(openOrphansCount) : null,
              tone: openOrphansCount > 0 ? 'warn' : 'brand',
            },
            {
              id: 'manual_review',
              label: t('admin.cleanup.manualReview'),
              icon: AlertTriangle,
              count: manualIntents.length > 0 ? formatNumber(manualIntents.length) : null,
              tone: manualIntents.length > 0 ? 'danger' : 'default',
            },
            {
              id: 'prune',
              label: t('admin.cleanup.dbPrune'),
              icon: Database,
              tone: 'default',
            },
          ]}
        />

        {/* Tab 1: Expired / Inactive */}
        {tab === 'expired' && (
          <div className="space-y-3.5">
            <Card plain padding="md" className="space-y-3">
              {/* Localized status filter chips */}
              <div className="space-y-1.5">
                <span className="text-[11px] font-medium text-ink-muted block">
                  {t('admin.cleanup.targetServiceStatuses')}
                </span>
                <div className="flex items-center gap-1.5 flex-wrap">
                  {CANDIDATE_STATUS_OPTIONS.map((opt) => {
                    const active = statuses.includes(opt.id);
                    return (
                      <button
                        key={opt.id}
                        type="button"
                        onClick={() => toggleStatus(opt.id)}
                        aria-pressed={active}
                        className={`h-8 px-3 rounded-full text-xs font-medium border transition-colors cursor-pointer press rs-focus ${
                          active
                            ? 'bg-brand-soft border-brand/40 text-brand-fg font-semibold'
                            : 'bg-surface-2 border-line text-ink-soft hover:text-ink'
                        }`}
                      >
                        {t(opt.labelKey)}
                      </button>
                    );
                  })}
                </div>
              </div>

              <div className="grid grid-cols-1 sm:grid-cols-2 gap-2.5">
                <div className="space-y-1">
                  <label className="text-[11px] text-ink-muted block">
                    {t('admin.cleanup.minDaysExpired')}
                  </label>
                  <Input
                    type="text"
                    inputMode="numeric"
                    dir="ltr"
                    value={minDaysExpired}
                    onChange={(e) => setMinDaysExpired(e.target.value)}
                    placeholder="7"
                  />
                </div>
                <div className="space-y-1">
                  <label className="text-[11px] text-ink-muted block">
                    {t('admin.cleanup.panel')}
                  </label>
                  <Select compact value={panelId} onChange={(e) => setPanelId(e.target.value)}>
                    <option value="">{t('admin.cleanup.allPanels')}</option>
                    {panels.map((p) => (
                      <option key={p.id} value={p.id}>
                        {p.name}
                      </option>
                    ))}
                  </Select>
                </div>
              </div>

              <div className="grid grid-cols-1 sm:grid-cols-2 gap-2">
                <div className="flex items-center justify-between gap-2 rounded-ctl border border-line bg-surface-2 px-3 py-2">
                  <span className="text-xs text-ink">{t('admin.cleanup.excludeVipGroups')}</span>
                  <Switch
                    checked={excludeVip}
                    onChange={setExcludeVip}
                    ariaLabel={t('admin.cleanup.excludeVipGroups')}
                  />
                </div>
                <div className="flex items-center justify-between gap-2 rounded-ctl border border-ok/25 bg-ok-soft px-3 py-2">
                  <span className="inline-flex items-center gap-1.5 text-xs font-medium text-ok-fg">
                    <ShieldCheck className="w-3.5 h-3.5 shrink-0" />
                    <span>{t('admin.cleanup.verifyLivePanel')}</span>
                  </span>
                  <Switch
                    checked={verifyLivePanel}
                    onChange={setVerifyLivePanel}
                    ariaLabel={t('admin.cleanup.verifyLivePanel2')}
                  />
                </div>
              </div>

              {confirmExecuteExpired && selectedIds.size > 0 && (
                <AlertBanner
                  tone="danger"
                  action={
                    <div className="flex items-center gap-1.5">
                      <Button
                        type="button"
                        variant="secondary"
                        size="xs"
                        disabled={executeExpiredMutation.isPending}
                        onClick={() => setConfirmExecuteExpired(false)}
                      >
                        {t('common.cancel')}
                      </Button>
                      <Button
                        type="button"
                        variant="danger"
                        size="xs"
                        loading={executeExpiredMutation.isPending}
                        onClick={() => executeExpiredMutation.mutate()}
                        icon={<Trash2 className="w-3.5 h-3.5" />}
                      >
                        <span>{t('admin.cleanup.confirmDelete')}</span>
                      </Button>
                    </div>
                  }
                >
                  {t('admin.cleanup.permanentlyDeleteSelectedConfigS', {
                    v0: formatNumber(selectedIds.size),
                  })}
                </AlertBanner>
              )}

              <div className="flex items-center justify-between gap-2 flex-wrap pt-2 border-t border-line">
                <div className="flex items-center gap-2 flex-wrap">
                  <Badge variant="neutral" size="xs" className="tnum">
                    {t('admin.cleanup.candidates', { v0: formatNumber(candidates.length) })}
                  </Badge>
                  {(previewData?.totalBytesFreed ?? 0) > 0 && (
                    <Badge variant="info" size="xs" className="tnum">
                      <HardDrive className="w-3 h-3" />
                      <span>
                        {t('admin.cleanup.trackedTraffic', {
                          v0: formatBytes(previewData?.totalBytesFreed ?? 0),
                        })}
                      </span>
                    </Badge>
                  )}
                </div>

                <div className="flex items-center gap-1.5">
                  <Button
                    type="button"
                    variant="secondary"
                    size="xs"
                    loading={previewFetching}
                    onClick={() => void refetchPreview()}
                    icon={<RefreshCw className="w-3.5 h-3.5" />}
                  >
                    <span>{t('admin.cleanup.refresh')}</span>
                  </Button>
                  {!confirmExecuteExpired && (
                    <Button
                      type="button"
                      variant="danger"
                      size="xs"
                      disabled={selectedIds.size === 0 || executeExpiredMutation.isPending}
                      onClick={() => setConfirmExecuteExpired(true)}
                    >
                      <Trash2 className="w-3.5 h-3.5" />
                      <span>
                        {t('admin.cleanup.deleteSelected', { v0: formatNumber(selectedIds.size) })}
                      </span>
                    </Button>
                  )}
                </div>
              </div>
            </Card>

            {/* Candidates List */}
            <div className="space-y-2">
              {candidates.length > 0 && (
                <div className="flex items-center justify-between px-1">
                  <span className="text-xs text-ink-muted tnum">
                    {t('admin.cleanup.ofSelected', {
                      v0: formatNumber(selectedIds.size),
                      v1: formatNumber(candidates.length),
                    })}
                  </span>
                  <button
                    type="button"
                    onClick={toggleSelectAll}
                    className="text-xs font-medium text-brand-fg hover:underline cursor-pointer"
                  >
                    {selectedIds.size === candidates.length
                      ? t('admin.cleanup.deselectAll')
                      : t('admin.cleanup.selectAll')}
                  </button>
                </div>
              )}

              {previewLoading ? (
                <SkeletonList count={3} />
              ) : previewError && !previewData ? (
                <AlertBanner
                  tone="danger"
                  action={
                    <Button
                      type="button"
                      size="xs"
                      variant="secondary"
                      icon={<RefreshCw className="w-3.5 h-3.5" />}
                      onClick={() => void refetchPreview()}
                    >
                      {t('common.retry')}
                    </Button>
                  }
                >
                  {t('common.networkError')}
                </AlertBanner>
              ) : candidates.length === 0 ? (
                <EmptyState
                  icon={<Sparkles />}
                  tone="ok"
                  title={t('admin.cleanup.noMatchingConfigs')}
                  description={t('admin.cleanup.adjustStatusFiltersOrLower')}
                />
              ) : (
                <div className="space-y-1.5">
                  {candidates.map((c) => {
                    const checked = selectedIds.has(c.id);
                    const pName = panelNameById.get(c.panelId) ?? c.panelId;
                    return (
                      <label
                        key={c.id}
                        className={`flex items-center justify-between gap-2.5 rounded-tile border px-3 py-2.5 cursor-pointer transition-colors ${
                          checked
                            ? 'border-brand/40 bg-brand-soft/35'
                            : 'border-line bg-surface hover:bg-surface-2/80'
                        }`}
                      >
                        <div className="flex items-center gap-2.5 min-w-0">
                          <Checkbox
                            className="shrink-0"
                            checked={checked}
                            onChange={() => {
                              setSelectedIds((prev) => {
                                const next = new Set(prev);
                                if (next.has(c.id)) next.delete(c.id);
                                else next.add(c.id);
                                return next;
                              });
                            }}
                          />
                          <div className="min-w-0">
                            <div className="text-xs font-mono font-semibold text-ink truncate">
                              <bdi dir="ltr">{c.configUsername}</bdi>
                            </div>
                            <div className="text-[11px] text-ink-muted flex items-center gap-1.5 flex-wrap tnum mt-0.5">
                              <bdi dir="ltr">#{c.telegramId}</bdi>
                              <span>·</span>
                              <span className="truncate">{pName}</span>
                              {c.panelUsedTraffic !== null && c.panelDataLimit ? (
                                <>
                                  <span>·</span>
                                  <span>
                                    {formatBytes(c.panelUsedTraffic)} /{' '}
                                    {formatBytes(c.panelDataLimit)}
                                  </span>
                                </>
                              ) : null}
                              {c.daysExpired !== null && (
                                <>
                                  <span>·</span>
                                  <span>
                                    {t('admin.cleanup.dAgo', { v0: formatNumber(c.daysExpired) })}
                                  </span>
                                </>
                              )}
                            </div>
                          </div>
                        </div>
                        <Badge
                          variant={panelStatusVariant(c.panelStatus)}
                          size="xs"
                          dot
                          className="shrink-0"
                        >
                          {localizePanelStatus(c.panelStatus, t)}
                        </Badge>
                      </label>
                    );
                  })}
                </div>
              )}
            </div>

            {/* Collapsible Auto-cleanup quick settings */}
            <Card plain padding="md" className="space-y-3">
              <button
                type="button"
                onClick={() => setAutoSettingsOpen((v) => !v)}
                className="w-full flex items-center justify-between gap-2 text-start cursor-pointer rs-focus rounded-ctl"
              >
                <div className="flex items-center gap-2.5 min-w-0">
                  <IconTile tone={autoEnabled ? 'ok' : 'neutral'} size="sm">
                    <SlidersHorizontal />
                  </IconTile>
                  <div className="min-w-0">
                    <span className="text-xs font-semibold text-ink block truncate">
                      {t('admin.cleanup.scheduledAutoCleanup')}
                    </span>
                    <span className="text-[11px] text-ink-muted block truncate">
                      {autoEnabled
                        ? t('admin.cleanup.activeDGrace', {
                            v0: formatNumber(parsedGraceDays || 14),
                          })
                        : t('admin.cleanup.disabledTapToConfigure')}
                    </span>
                  </div>
                </div>
                <div className="flex items-center gap-2 shrink-0">
                  <Badge variant={autoEnabled ? 'success' : 'neutral'} size="xs" dot>
                    {autoEnabled ? t('admin.cleanup.on') : t('admin.cleanup.off')}
                  </Badge>
                  {autoSettingsOpen ? (
                    <ChevronUp className="w-4 h-4 text-ink-muted" />
                  ) : (
                    <ChevronDown className="w-4 h-4 text-ink-muted" />
                  )}
                </div>
              </button>

              {autoSettingsOpen && (
                <div className="space-y-3 pt-2.5 border-t border-line">
                  <div className="flex items-center justify-between gap-2 rounded-ctl border border-line bg-surface-2 px-3 py-2">
                    <span className="text-xs font-medium text-ink">
                      {t('admin.cleanup.enableScheduledAutoCleanup')}
                    </span>
                    <Switch
                      checked={autoEnabled}
                      onChange={(checked) => {
                        setAutoEnabled(checked);
                        setSettingsDirty(true);
                      }}
                      ariaLabel={t('admin.cleanup.enableAutoCleanup')}
                    />
                  </div>

                  <div className="grid grid-cols-1 sm:grid-cols-2 gap-2">
                    <div className="flex items-center justify-between gap-2 rounded-ctl border border-line bg-surface-2 px-3 py-2">
                      <span className="text-xs text-ink">
                        {t('admin.cleanup.includeDataLimited')}
                      </span>
                      <Switch
                        checked={autoIncludeLimited}
                        onChange={(checked) => {
                          setAutoIncludeLimited(checked);
                          setSettingsDirty(true);
                        }}
                        ariaLabel={t('admin.cleanup.includeDataLimited')}
                      />
                    </div>
                    <div className="flex items-center justify-between gap-2 rounded-ctl border border-line bg-surface-2 px-3 py-2">
                      <span className="text-xs text-ink">
                        {t('admin.cleanup.excludeVipGroups')}
                      </span>
                      <Switch
                        checked={autoExcludeVip}
                        onChange={(checked) => {
                          setAutoExcludeVip(checked);
                          setSettingsDirty(true);
                        }}
                        ariaLabel={t('admin.cleanup.excludeVip')}
                      />
                    </div>
                  </div>

                  <div className="grid grid-cols-1 sm:grid-cols-3 gap-2 items-end">
                    <div className="sm:col-span-2 space-y-1">
                      <label className="text-[11px] text-ink-muted block">
                        {t('admin.cleanup.gracePeriod1365Days')}
                      </label>
                      <Input
                        type="text"
                        inputMode="numeric"
                        dir="ltr"
                        value={graceDays}
                        onChange={(e) => {
                          setGraceDays(e.target.value);
                          setSettingsDirty(true);
                        }}
                        placeholder="14"
                      />
                    </div>
                    <Button
                      type="button"
                      variant="primary"
                      size="sm"
                      disabled={!graceDaysValid || saveSettingsMutation.isPending}
                      loading={saveSettingsMutation.isPending}
                      onClick={() => saveSettingsMutation.mutate()}
                      icon={<Save className="w-3.5 h-3.5" />}
                    >
                      <span>{t('admin.cleanup.saveSettings')}</span>
                    </Button>
                  </div>
                  {!graceDaysValid && (
                    <p className="text-[11px] text-danger-fg m-0">
                      {t('admin.cleanup.graceDaysMustBeAn')}
                    </p>
                  )}
                </div>
              )}
            </Card>
          </div>
        )}

        {/* Tab 2: Redesigned Advanced Orphans Center */}
        {tab === 'orphans' && (
          <OrphansSection
            isOpen={isOpen}
            panels={panels}
            panelNameById={panelNameById}
            onNotify={onNotify}
          />
        )}

        {/* Tab 3: Manual Review Intents */}
        {tab === 'manual_review' && (
          <div className="space-y-2.5">
            {manualReviewLoading ? (
              <SkeletonList count={2} />
            ) : manualReviewError && !manualReviewData ? (
              <AlertBanner
                tone="danger"
                action={
                  <Button
                    type="button"
                    size="xs"
                    variant="secondary"
                    icon={<RefreshCw className="w-3.5 h-3.5" />}
                    onClick={() => void refetchManualReview()}
                  >
                    {t('common.retry')}
                  </Button>
                }
              >
                {t('common.networkError')}
              </AlertBanner>
            ) : manualIntents.length === 0 ? (
              <EmptyState
                icon={<CheckCircle2 />}
                tone="ok"
                title={t('admin.cleanup.noOrdersNeedManualReview')}
                description={t('admin.cleanup.allPurchaseIntentsHaveSettled')}
              />
            ) : (
              manualIntents.map((intent) => {
                const pendingConfirm =
                  confirmManualAction?.id === intent.id ? confirmManualAction.resolution : null;
                return (
                  <Card key={intent.id} plain padding="md" className="space-y-2.5">
                    <div className="flex items-start justify-between gap-2 flex-wrap">
                      <div className="space-y-1 min-w-0">
                        <div className="flex items-center gap-1.5 flex-wrap text-xs font-semibold text-ink tnum">
                          <bdi dir="ltr" className="font-mono">
                            #{intent.telegramId}
                          </bdi>
                          <span>·</span>
                          <span>
                            <bdi dir="ltr">{formatMoney(intent.amount)}</bdi> {currency}
                          </span>
                        </div>
                        <div className="text-[11px] text-ink-muted flex items-center gap-1.5 flex-wrap tnum">
                          <span>{localizeIntentType(intent.type, t)}</span>
                          {intent.configUsername && (
                            <>
                              <span>·</span>
                              <bdi dir="ltr" className="font-mono text-ink-soft">
                                {intent.configUsername}
                              </bdi>
                            </>
                          )}
                          <span>·</span>
                          <span>
                            {t('admin.cleanup.retries', { v0: formatNumber(intent.retryCount) })}
                          </span>
                          <span>·</span>
                          <span>{formatIsoDate(intent.createdAt)}</span>
                        </div>
                      </div>
                      <Badge variant="error" size="xs" dot>
                        {t('admin.cleanup.manualReview2')}
                      </Badge>
                    </div>

                    {intent.errorMessage && (
                      <AlertBanner tone="danger">{intent.errorMessage}</AlertBanner>
                    )}

                    {pendingConfirm ? (
                      <AlertBanner
                        tone={pendingConfirm === 'complete' ? 'info' : 'warn'}
                        action={
                          <div className="flex items-center gap-1.5">
                            <Button
                              type="button"
                              variant="secondary"
                              size="xs"
                              disabled={resolveManualMutation.isPending}
                              onClick={() => setConfirmManualAction(null)}
                            >
                              {t('common.cancel')}
                            </Button>
                            <Button
                              type="button"
                              variant={pendingConfirm === 'complete' ? 'primary' : 'danger'}
                              size="xs"
                              loading={resolveManualMutation.isPending}
                              onClick={() =>
                                resolveManualMutation.mutate({
                                  intentId: intent.id,
                                  resolution: pendingConfirm,
                                })
                              }
                            >
                              <span>{t('admin.cleanup.confirm')}</span>
                            </Button>
                          </div>
                        }
                      >
                        {pendingConfirm === 'complete'
                          ? t('admin.cleanup.verifyConfigOnPanelAnd')
                          : t('admin.cleanup.releaseReservedFundsBackTo')}
                      </AlertBanner>
                    ) : (
                      <div className="flex items-center justify-end gap-2 flex-wrap pt-2 border-t border-line/70">
                        <Button
                          type="button"
                          variant="secondary"
                          size="xs"
                          disabled={resolveManualMutation.isPending}
                          onClick={() =>
                            setConfirmManualAction({
                              id: intent.id,
                              resolution: 'refund_release',
                            })
                          }
                        >
                          <RotateCcw className="w-3.5 h-3.5" />
                          <span>{t('admin.cleanup.refundRelease')}</span>
                        </Button>
                        <Button
                          type="button"
                          variant="primary"
                          size="xs"
                          disabled={resolveManualMutation.isPending}
                          onClick={() =>
                            setConfirmManualAction({ id: intent.id, resolution: 'complete' })
                          }
                        >
                          <CheckCircle2 className="w-3.5 h-3.5" />
                          <span>{t('admin.cleanup.markCompleted')}</span>
                        </Button>
                      </div>
                    )}
                  </Card>
                );
              })
            )}
          </div>
        )}

        {/* Tab 4: Manual DB Data Pruning */}
        {tab === 'prune' && (
          <Card plain padding="md" className="space-y-3.5">
            <AlertBanner tone="info">
              {t('admin.cleanup.prunesExpiredOperationalRecordsNotification')}
            </AlertBanner>

            {confirmPrune ? (
              <AlertBanner
                tone="warn"
                action={
                  <div className="flex items-center gap-1.5">
                    <Button
                      type="button"
                      variant="secondary"
                      size="xs"
                      disabled={pruneMutation.isPending}
                      onClick={() => setConfirmPrune(false)}
                    >
                      {t('common.cancel')}
                    </Button>
                    <Button
                      type="button"
                      variant="primary"
                      size="xs"
                      loading={pruneMutation.isPending}
                      onClick={() => pruneMutation.mutate()}
                      icon={<Database className="w-3.5 h-3.5" />}
                    >
                      <span>{t('admin.cleanup.confirmPrune')}</span>
                    </Button>
                  </div>
                }
              >
                {t('admin.cleanup.runDatabasePruningNow')}
              </AlertBanner>
            ) : (
              <div>
                <Button
                  type="button"
                  variant="primary"
                  size="sm"
                  disabled={pruneMutation.isPending}
                  onClick={() => setConfirmPrune(true)}
                >
                  <Database className="w-4 h-4" />
                  <span>{t('admin.cleanup.runDataPruningNow')}</span>
                </Button>
              </div>
            )}

            {pruneResult && (
              <div className="rounded-tile border border-line bg-surface-2 p-3 space-y-2">
                <div className="flex items-center justify-between border-b border-line pb-2">
                  <span className="text-xs font-semibold text-ink">
                    {t('admin.cleanup.pruningResult')}
                  </span>
                  <Badge variant={pruneResult.totalDeleted > 0 ? 'success' : 'neutral'} size="xs">
                    {t('admin.cleanup.totalRows', { v0: formatNumber(pruneResult.totalDeleted) })}
                  </Badge>
                </div>
                <div className="space-y-1.5">
                  {Object.entries(pruneResult.summary).map(([table, count]) => (
                    <div key={table} className="flex items-center justify-between gap-2 text-xs">
                      <span className="text-ink-soft truncate">{localizePruneTable(table, t)}</span>
                      <span className="font-semibold tnum text-ink shrink-0">
                        {formatNumber(count)}
                      </span>
                    </div>
                  ))}
                </div>
              </div>
            )}
          </Card>
        )}
      </div>
    </Modal>
  );
};
