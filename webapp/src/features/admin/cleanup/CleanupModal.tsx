import React, { useEffect, useMemo, useState } from 'react';
import {
  Sparkles,
  Trash2,
  RefreshCw,
  Puzzle,
  AlertTriangle,
  Database,
  CheckCircle2,
  Link2,
  EyeOff,
  Save,
  ShieldCheck,
  HardDrive,
  RotateCcw,
  UserCheck,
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
import { AlertBanner } from '@/shared/components/ui/AlertBanner.js';
import { SkeletonList } from '@/shared/components/ui/Skeleton.js';
import { EmptyState } from '@/shared/components/ui/EmptyState.js';
import { useLanguage } from '@/shared/i18n/LanguageContext.js';
import { useFormatters } from '@/shared/hooks/useFormatters.js';
import { normalizeInputDigits } from '@/shared/lib/formatters.js';
import { api } from '@/shared/lib/api.js';
import { queryKeys } from '@/shared/lib/queryKeys.js';

interface CleanupModalProps {
  isOpen: boolean;
  onClose: () => void;
  onNotify: (msg: string, type?: 'success' | 'error') => void;
}

type CleanupSubTab = 'expired' | 'orphans' | 'manual_review' | 'prune';
type CandidateStatusKey = 'expired' | 'limited' | 'disabled' | 'on_hold';

const CANDIDATE_STATUS_OPTIONS: Array<{ id: CandidateStatusKey; fa: string; en: string }> = [
  { id: 'expired', fa: 'منقضی', en: 'Expired' },
  { id: 'limited', fa: 'اتمام حجم', en: 'Limited' },
  { id: 'disabled', fa: 'غیرفعال', en: 'Disabled' },
  { id: 'on_hold', fa: 'در انتظار اتصال', en: 'On Hold' },
];

function localizePanelStatus(status: string | null | undefined, isFa: boolean): string {
  const map: Record<string, { fa: string; en: string }> = {
    expired: { fa: 'منقضی', en: 'Expired' },
    limited: { fa: 'اتمام حجم', en: 'Limited' },
    disabled: { fa: 'غیرفعال', en: 'Disabled' },
    on_hold: { fa: 'در انتظار اتصال', en: 'On Hold' },
    active: { fa: 'فعال', en: 'Active' },
  };
  if (!status) return isFa ? 'نامشخص' : 'Unknown';
  const found = map[status];
  return found ? (isFa ? found.fa : found.en) : status;
}

function panelStatusVariant(status: string | null | undefined): BadgeVariant {
  if (status === 'expired') return 'error';
  if (status === 'limited') return 'warning';
  if (status === 'disabled') return 'neutral';
  if (status === 'on_hold') return 'info';
  return 'warning';
}

function localizeIntentType(type: string, isFa: boolean): string {
  if (type === 'new_config') return isFa ? 'خرید سرویس جدید' : 'New Config';
  if (type === 'renew_config') return isFa ? 'تمدید سرویس' : 'Renewal';
  return type;
}

function localizePruneTable(key: string, isFa: boolean): string {
  const map: Record<string, { fa: string; en: string }> = {
    config_mutation_leases: {
      fa: 'قفل‌های منقضی تغییرات کانفیگ',
      en: 'Expired config mutation leases',
    },
    grammy_sessions: { fa: 'نشست‌های قدیمی ربات', en: 'Stale bot sessions' },
    purchase_checkouts: { fa: 'سفارش‌های تسویه ناتمام', en: 'Expired purchase checkouts' },
    scheduled_message_deletions: {
      fa: 'صف حذف زمان‌بندی پیام‌ها',
      en: 'Scheduled message deletions',
    },
    forapp_deposits: { fa: 'واریزهای منقضی ForApp', en: 'Expired ForApp deposits' },
    broadcast_jobs: { fa: 'ارسال‌های همگانی قدیمی', en: 'Old broadcast jobs' },
    bulk_gift_jobs: { fa: 'کمپین‌های هدیه گروهی قدیمی', en: 'Old bulk gift jobs' },
    payment_orders: { fa: 'سفارش‌های پرداخت ناتمام', en: 'Abandoned payment orders' },
    notification_deliveries: { fa: 'لاگ تحویل اعلان‌ها', en: 'Notification deliveries' },
    audit_logs: { fa: 'لاگ‌های ممیزی قدیمی', en: 'Old audit logs' },
    notificationDeliveries: { fa: 'لاگ تحویل اعلان‌ها', en: 'Notification deliveries' },
    botSessions: { fa: 'نشست‌های قدیمی ربات', en: 'Stale bot sessions' },
    sessions: { fa: 'نشست‌های قدیمی ربات', en: 'Stale bot sessions' },
    webappSessions: { fa: 'نشست‌های وب‌اپ', en: 'WebApp sessions' },
    checkoutSessions: { fa: 'سفارش‌های ناتمام', en: 'Expired checkouts' },
    purchaseIntents: { fa: 'اینتنت‌های خرید منقضی', en: 'Expired purchase intents' },
    auditLogs: { fa: 'لاگ‌های ممیزی قدیمی', en: 'Old audit logs' },
    funnelEvents: { fa: 'رویدادهای قیف قدیمی', en: 'Old funnel events' },
    forappDeposits: { fa: 'واریزهای منقضی ForApp', en: 'Expired ForApp deposits' },
    nowpaymentsOrders: { fa: 'سفارش‌های منقضی NOWPayments', en: 'Expired NOWPayments orders' },
  };
  const found = map[key];
  return found ? (isFa ? found.fa : found.en) : key;
}

export const CleanupModal: React.FC<CleanupModalProps> = ({ isOpen, onClose, onNotify }) => {
  const { locale, t } = useLanguage();
  const { formatMoney, formatNumber, formatBytes, formatIsoDate } = useFormatters();
  const queryClient = useQueryClient();
  const isFa = locale === 'fa';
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

  // Auto-cleanup settings draft
  const [autoEnabled, setAutoEnabled] = useState<boolean>(false);
  const [graceDays, setGraceDays] = useState<string>('14');
  const [autoIncludeLimited, setAutoIncludeLimited] = useState<boolean>(false);
  const [autoExcludeVip, setAutoExcludeVip] = useState<boolean>(true);
  const [settingsDirty, setSettingsDirty] = useState<boolean>(false);

  // Orphans state
  const [orphanStatus, setOrphanStatus] = useState<'open' | 'ignored' | 'resolved'>('open');
  const [bindTargets, setBindTargets] = useState<Record<string, string>>({});
  const [confirmDeleteOrphanId, setConfirmDeleteOrphanId] = useState<string | null>(null);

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
      setConfirmDeleteOrphanId(null);
      setConfirmManualAction(null);
      setConfirmPrune(false);
      setSettingsDirty(false);
    }
  }, [isOpen]);

  const { data: panelsData } = useQuery({
    queryKey: queryKeys.panels,
    queryFn: () => api.getAdminPanels(),
    enabled: isOpen,
    staleTime: 60_000,
  });

  const panelNameById = useMemo(
    () => new Map((panelsData?.panels ?? []).map((p) => [p.id, p.name])),
    [panelsData?.panels]
  );

  const parsedMinDays = useMemo(() => {
    const n = Number(normalizeInputDigits(minDaysExpired.trim()));
    return Number.isFinite(n) && n >= 0 ? Math.floor(n) : 0;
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
    refetch: refetchPreview,
  } = useQuery({
    queryKey: queryKeys.cleanupExpired(expiredParams),
    queryFn: () => api.getCleanupPreview(expiredParams),
    enabled: isOpen && tab === 'expired',
  });

  const {
    data: orphansData,
    isLoading: orphansLoading,
    refetch: refetchOrphans,
  } = useQuery({
    queryKey: queryKeys.cleanupOrphans(orphanStatus),
    queryFn: () => api.getCleanupOrphans(orphanStatus),
    enabled: isOpen && tab === 'orphans',
  });

  // Always fetch manual review count while modal is open so tab badge is live immediately.
  const {
    data: manualReviewData,
    isLoading: manualReviewLoading,
    refetch: refetchManualReview,
  } = useQuery({
    queryKey: queryKeys.cleanupManualReview,
    queryFn: () => api.getCleanupManualReview(),
    enabled: isOpen,
  });

  const candidates = useMemo(() => previewData?.candidates ?? [], [previewData?.candidates]);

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

  const parsedGraceDays = Number(normalizeInputDigits(graceDays.trim()));
  const graceDaysValid =
    Number.isInteger(parsedGraceDays) && parsedGraceDays >= 1 && parsedGraceDays <= 365;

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
        isFa
          ? `حذف شد: ${formatNumber(res.deleted)} | رد شد: ${formatNumber(res.skipped)} | خطا: ${formatNumber(res.failed)}`
          : `Deleted: ${res.deleted} | Skipped: ${res.skipped} | Failed: ${res.failed}`,
        res.failed > 0 ? 'error' : 'success'
      );
      void refetchPreview();
      void queryClient.invalidateQueries({ queryKey: queryKeys.stats });
      void queryClient.invalidateQueries({ queryKey: ['admin', 'users'] });
      void queryClient.invalidateQueries({ queryKey: queryKeys.panels });
    },
    onError: (err) =>
      onNotify(
        err instanceof Error ? err.message : isFa ? 'پاکسازی ناموفق بود.' : 'Cleanup failed',
        'error'
      ),
  });

  const saveSettingsMutation = useMutation({
    mutationFn: () =>
      api.updateCleanupSettings({
        expired_cleanup_enabled: autoEnabled ? 'true' : 'false',
        expired_cleanup_grace_days: String(parsedGraceDays),
        expired_cleanup_include_limited: autoIncludeLimited ? 'true' : 'false',
        expired_cleanup_exclude_vip: autoExcludeVip ? 'true' : 'false',
      }),
    onSuccess: () => {
      setSettingsDirty(false);
      onNotify(
        isFa ? 'تنظیمات پاکسازی خودکار ذخیره شد.' : 'Auto-cleanup settings saved.',
        'success'
      );
      void refetchPreview();
    },
    onError: (err) =>
      onNotify(
        err instanceof Error ? err.message : isFa ? 'ذخیره تنظیمات ناموفق بود.' : 'Save failed',
        'error'
      ),
  });

  const scanOrphansMutation = useMutation({
    mutationFn: () => api.scanCleanupOrphans(),
    onSuccess: (res) => {
      onNotify(
        isFa
          ? `اسکن انجام شد (${formatNumber(res.issues.length)} مورد باز).`
          : `Scan complete (${res.issues.length} open issues).`,
        'success'
      );
      void queryClient.invalidateQueries({ queryKey: ['admin', 'cleanup', 'orphans'] });
    },
    onError: (err) =>
      onNotify(
        err instanceof Error ? err.message : isFa ? 'اسکن پنل‌ها ناموفق بود.' : 'Scan failed',
        'error'
      ),
  });

  const resolveOrphanMutation = useMutation({
    mutationFn: (payload: {
      id: string;
      action: 'bind' | 'ignore' | 'delete';
      targetTelegramId?: number;
    }) =>
      api.resolveCleanupOrphan(payload.id, {
        action: payload.action,
        targetTelegramId: payload.targetTelegramId,
      }),
    onSuccess: () => {
      setConfirmDeleteOrphanId(null);
      onNotify(isFa ? 'مورد Orphan حل‌وفصل شد.' : 'Orphan resolved.', 'success');
      void queryClient.invalidateQueries({ queryKey: ['admin', 'cleanup', 'orphans'] });
      void queryClient.invalidateQueries({ queryKey: queryKeys.stats });
      void queryClient.invalidateQueries({ queryKey: ['admin', 'users'] });
      void queryClient.invalidateQueries({ queryKey: queryKeys.panels });
      void refetchOrphans();
    },
    onError: (err) =>
      onNotify(
        err instanceof Error ? err.message : isFa ? 'عملیات ناموفق بود.' : 'Resolve failed',
        'error'
      ),
  });

  const resolveManualMutation = useMutation({
    mutationFn: (payload: { intentId: string; resolution: 'complete' | 'refund_release' }) =>
      api.resolveCleanupManualReview(payload.intentId, { resolution: payload.resolution }),
    onSuccess: () => {
      setConfirmManualAction(null);
      onNotify(isFa ? 'سفارش بررسی دستی حل‌وفصل شد.' : 'Manual review order resolved.', 'success');
      void refetchManualReview();
      void queryClient.invalidateQueries({ queryKey: queryKeys.stats });
      void queryClient.invalidateQueries({ queryKey: ['admin', 'users'] });
      void queryClient.invalidateQueries({ queryKey: ['admin', 'analytics'] });
    },
    onError: (err) =>
      onNotify(
        err instanceof Error ? err.message : isFa ? 'حل‌وفصل سفارش ناموفق بود.' : 'Resolve failed',
        'error'
      ),
  });

  const pruneMutation = useMutation({
    mutationFn: () => api.runCleanupDataPrune(),
    onSuccess: (res) => {
      setConfirmPrune(false);
      setPruneResult({ summary: res.summary, totalDeleted: res.totalDeleted });
      onNotify(
        isFa
          ? `پاکسازی انجام شد (${formatNumber(res.totalDeleted)} رکورد حذف شد).`
          : `Data pruning finished (${res.totalDeleted} rows removed).`,
        'success'
      );
    },
    onError: (err) =>
      onNotify(
        err instanceof Error ? err.message : isFa ? 'پاکسازی دیتابیس ناموفق بود.' : 'Prune failed',
        'error'
      ),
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

  const orphans = orphansData?.issues ?? [];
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
      title={isFa ? 'مرکز پاکسازی و نگهداری' : 'Cleanup & Maintenance Center'}
      subtitle={
        isFa
          ? 'پاکسازی هوشمند منقضی‌ها با تایید زنده پنل، مدیریت Orphan، بررسی دستی و پاکسازی دیتابیس'
          : 'Live-verified expired cleanup, orphan repair, manual review & data pruning'
      }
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
          ariaLabel={isFa ? 'بخش‌های مرکز پاکسازی' : 'Cleanup sections'}
          options={[
            {
              id: 'expired',
              label: isFa ? 'منقضی‌ها' : 'Expired',
              icon: Trash2,
              tone: 'warn',
            },
            {
              id: 'orphans',
              label: isFa ? 'Orphanها' : 'Orphans',
              icon: Puzzle,
              tone: 'brand',
            },
            {
              id: 'manual_review',
              label: isFa ? 'بررسی دستی' : 'Manual Review',
              icon: AlertTriangle,
              count: manualIntents.length > 0 ? formatNumber(manualIntents.length) : null,
              tone: manualIntents.length > 0 ? 'danger' : 'default',
            },
            {
              id: 'prune',
              label: isFa ? 'پاکسازی DB' : 'DB Prune',
              icon: Database,
              tone: 'default',
            },
          ]}
        />

        {/* Tab 1: Expired / Inactive */}
        {tab === 'expired' && (
          <div className="space-y-3">
            <Card padding="md" className="space-y-3">
              {/* Localized status filter chips */}
              <div className="space-y-1.5">
                <span className="text-[11px] font-medium text-ink-muted block">
                  {isFa ? 'وضعیت سرویس‌های هدف' : 'Target Service Statuses'}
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
                        {isFa ? opt.fa : opt.en}
                      </button>
                    );
                  })}
                </div>
              </div>

              <div className="grid grid-cols-1 sm:grid-cols-2 gap-2.5">
                <div className="space-y-1">
                  <label className="text-[11px] text-ink-muted block">
                    {isFa ? 'حداقل روز پس از انقضا' : 'Min days expired'}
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
                    {isFa ? 'فیلتر پنل' : 'Panel'}
                  </label>
                  <Select compact value={panelId} onChange={(e) => setPanelId(e.target.value)}>
                    <option value="">{isFa ? 'همه پنل‌ها' : 'All panels'}</option>
                    {(panelsData?.panels ?? []).map((p) => (
                      <option key={p.id} value={p.id}>
                        {p.name}
                      </option>
                    ))}
                  </Select>
                </div>
              </div>

              <div className="grid grid-cols-1 sm:grid-cols-2 gap-2">
                <div className="flex items-center justify-between gap-2 rounded-ctl border border-line bg-surface-2 px-3 py-2">
                  <span className="text-xs text-ink">
                    {isFa ? 'محافظت از گروه‌های VIP' : 'Exclude VIP groups'}
                  </span>
                  <Switch
                    checked={excludeVip}
                    onChange={setExcludeVip}
                    ariaLabel={isFa ? 'محافظت از گروه‌های VIP' : 'Exclude VIP groups'}
                  />
                </div>
                <div className="flex items-center justify-between gap-2 rounded-ctl border border-ok/25 bg-ok-soft px-3 py-2">
                  <span className="inline-flex items-center gap-1.5 text-xs font-medium text-ok-fg">
                    <ShieldCheck className="w-3.5 h-3.5 shrink-0" />
                    <span>{isFa ? 'تأیید زنده روی پنل' : 'Verify live panel'}</span>
                  </span>
                  <Switch
                    checked={verifyLivePanel}
                    onChange={setVerifyLivePanel}
                    ariaLabel={isFa ? 'تأیید زنده روی پنل قبل از حذف' : 'Verify live panel'}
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
                      >
                        <Trash2 className="w-3.5 h-3.5" />
                        <span>{isFa ? 'تأیید حذف نهایی' : 'Confirm Delete'}</span>
                      </Button>
                    </div>
                  }
                >
                  {isFa
                    ? `${formatNumber(selectedIds.size)} سرویس انتخاب‌شده از پنل و دیتابیس حذف شوند؟ این عملیات قابل بازگشت نیست.`
                    : `Permanently delete ${selectedIds.size} selected config(s) from panel and database?`}
                </AlertBanner>
              )}

              <div className="flex items-center justify-between gap-2 flex-wrap pt-2 border-t border-line">
                <div className="flex items-center gap-2 flex-wrap">
                  <Badge variant="neutral" size="xs">
                    {isFa
                      ? `${formatNumber(candidates.length)} کاندیدا`
                      : `${candidates.length} candidates`}
                  </Badge>
                  {(previewData?.totalBytesFreed ?? 0) > 0 && (
                    <Badge variant="info" size="xs">
                      <HardDrive className="w-3 h-3" />
                      <span>
                        {isFa
                          ? `حجم ثبت‌شده: ${formatBytes(previewData?.totalBytesFreed ?? 0)}`
                          : `Tracked traffic: ${formatBytes(previewData?.totalBytesFreed ?? 0)}`}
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
                  >
                    <RefreshCw className="w-3.5 h-3.5" />
                    <span>{isFa ? 'بروزرسانی لیست' : 'Refresh'}</span>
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
                        {isFa
                          ? `حذف انتخاب‌شده‌ها (${formatNumber(selectedIds.size)})`
                          : `Delete Selected (${selectedIds.size})`}
                      </span>
                    </Button>
                  )}
                </div>
              </div>
            </Card>

            {/* Candidates List */}
            <div className="space-y-1.5">
              {candidates.length > 0 && (
                <div className="flex items-center justify-between px-1">
                  <span className="text-xs text-ink-muted tnum">
                    {isFa
                      ? `${formatNumber(selectedIds.size)} از ${formatNumber(candidates.length)} انتخاب شده`
                      : `${selectedIds.size} of ${candidates.length} selected`}
                  </span>
                  <button
                    type="button"
                    onClick={toggleSelectAll}
                    className="text-xs font-medium text-brand-fg hover:underline cursor-pointer"
                  >
                    {selectedIds.size === candidates.length
                      ? isFa
                        ? 'لغو انتخاب همه'
                        : 'Deselect all'
                      : isFa
                        ? 'انتخاب همه'
                        : 'Select all'}
                  </button>
                </div>
              )}

              {previewLoading ? (
                <SkeletonList count={3} />
              ) : candidates.length === 0 ? (
                <EmptyState
                  icon={<Sparkles />}
                  tone="ok"
                  title={isFa ? 'سرویس منقضی مطابق این فیلتر یافت نشد' : 'No matching configs'}
                  description={
                    isFa
                      ? 'فیلترها را تغییر دهید یا حداقل روز انقضا را کمتر کنید.'
                      : 'Adjust status filters or lower minimum days expired.'
                  }
                />
              ) : (
                <div className="max-h-60 overflow-y-auto space-y-1.5 pe-0.5">
                  {candidates.map((c) => {
                    const checked = selectedIds.has(c.id);
                    const pName = panelNameById.get(c.panelId) ?? c.panelId;
                    return (
                      <label
                        key={c.id}
                        className={`flex items-center justify-between gap-2.5 rounded-ctl border px-3 py-2 cursor-pointer transition-colors ${
                          checked
                            ? 'border-brand/40 bg-brand-soft/40'
                            : 'border-line bg-surface-2 hover:bg-surface-3/60'
                        }`}
                      >
                        <div className="flex items-center gap-2.5 min-w-0">
                          <input
                            type="checkbox"
                            className="rs-checkbox shrink-0"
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
                            <div className="text-[11px] text-ink-muted flex items-center gap-1.5 flex-wrap tnum">
                              <bdi dir="ltr">#{c.telegramId}</bdi>
                              <span>·</span>
                              <span className="truncate">{pName}</span>
                              {c.daysExpired !== null && (
                                <>
                                  <span>·</span>
                                  <span>
                                    {isFa
                                      ? `${formatNumber(c.daysExpired)} روز گذشته`
                                      : `${c.daysExpired}d ago`}
                                  </span>
                                </>
                              )}
                            </div>
                          </div>
                        </div>
                        <Badge variant={panelStatusVariant(c.panelStatus)} size="xs" dot>
                          {localizePanelStatus(c.panelStatus, isFa)}
                        </Badge>
                      </label>
                    );
                  })}
                </div>
              )}
            </div>

            {/* Auto-cleanup quick settings */}
            <Card padding="md" className="space-y-3">
              <div className="flex items-center justify-between gap-2">
                <div>
                  <span className="text-xs font-semibold text-ink block">
                    {isFa ? 'پاکسازی خودکار زمان‌بندی‌شده' : 'Scheduled Auto-Cleanup'}
                  </span>
                  <span className="text-[11px] text-ink-muted">
                    {isFa
                      ? 'حذف خودکار سرویس‌های منقضی پس از پایان دوره مهلت'
                      : 'Automatically remove expired configs after grace period'}
                  </span>
                </div>
                <Switch
                  checked={autoEnabled}
                  onChange={(checked) => {
                    setAutoEnabled(checked);
                    setSettingsDirty(true);
                  }}
                  ariaLabel={isFa ? 'فعال‌سازی پاکسازی خودکار' : 'Enable auto-cleanup'}
                />
              </div>

              <div className="grid grid-cols-1 sm:grid-cols-2 gap-2">
                <div className="flex items-center justify-between gap-2 rounded-ctl border border-line bg-surface-2 px-3 py-2">
                  <span className="text-xs text-ink">
                    {isFa ? 'شامل سرویس‌های اتمام حجم' : 'Include data-limited'}
                  </span>
                  <Switch
                    checked={autoIncludeLimited}
                    onChange={(checked) => {
                      setAutoIncludeLimited(checked);
                      setSettingsDirty(true);
                    }}
                    ariaLabel={isFa ? 'شامل سرویس‌های اتمام حجم' : 'Include data-limited'}
                  />
                </div>
                <div className="flex items-center justify-between gap-2 rounded-ctl border border-line bg-surface-2 px-3 py-2">
                  <span className="text-xs text-ink">
                    {isFa ? 'محافظت از گروه‌های VIP' : 'Exclude VIP groups'}
                  </span>
                  <Switch
                    checked={autoExcludeVip}
                    onChange={(checked) => {
                      setAutoExcludeVip(checked);
                      setSettingsDirty(true);
                    }}
                    ariaLabel={isFa ? 'محافظت از VIP در پاکسازی خودکار' : 'Exclude VIP'}
                  />
                </div>
              </div>

              <div className="grid grid-cols-1 sm:grid-cols-3 gap-2 items-end">
                <div className="sm:col-span-2 space-y-1">
                  <label className="text-[11px] text-ink-muted block">
                    {isFa ? 'دوره مهلت قبل از حذف (۱ تا ۳۶۵ روز)' : 'Grace period (1–365 days)'}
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
                  variant="secondary"
                  size="sm"
                  disabled={!graceDaysValid || saveSettingsMutation.isPending}
                  loading={saveSettingsMutation.isPending}
                  onClick={() => saveSettingsMutation.mutate()}
                >
                  <Save className="w-3.5 h-3.5" />
                  <span>{isFa ? 'ذخیره تنظیمات' : 'Save Settings'}</span>
                </Button>
              </div>
              {!graceDaysValid && (
                <p className="text-[11px] text-danger-fg m-0">
                  {isFa
                    ? 'دوره مهلت باید عدد صحیح بین ۱ تا ۳۶۵ روز باشد.'
                    : 'Grace days must be an integer between 1 and 365.'}
                </p>
              )}
            </Card>
          </div>
        )}

        {/* Tab 2: Orphans */}
        {tab === 'orphans' && (
          <div className="space-y-3">
            <div className="flex items-center justify-between gap-2 flex-wrap">
              <SegmentedControl
                value={orphanStatus}
                onChange={setOrphanStatus}
                fullWidth={false}
                ariaLabel={isFa ? 'فیلتر وضعیت Orphan' : 'Orphan status filter'}
                options={[
                  { id: 'open', label: isFa ? 'باز' : 'Open', tone: 'warn' },
                  { id: 'ignored', label: isFa ? 'نادیده‌گرفته‌شده' : 'Ignored', tone: 'default' },
                  { id: 'resolved', label: isFa ? 'حل‌شده' : 'Resolved', tone: 'ok' },
                ]}
              />
              <Button
                type="button"
                variant="primary"
                size="xs"
                loading={scanOrphansMutation.isPending}
                onClick={() => scanOrphansMutation.mutate()}
              >
                <RefreshCw className="w-3.5 h-3.5" />
                <span>{isFa ? 'اسکن زنده پنل‌ها' : 'Scan Panels Now'}</span>
              </Button>
            </div>

            {orphansLoading ? (
              <SkeletonList count={3} />
            ) : orphans.length === 0 ? (
              <EmptyState
                icon={<Puzzle />}
                tone="ok"
                title={isFa ? 'مورد ناهماهنگ (Orphan) یافت نشد' : 'No orphan issues found'}
                description={
                  isFa
                    ? 'همه سرویس‌های ربات و پنل همگام هستند. برای بررسی مجدد اسکن زنده بزنید.'
                    : 'Panel and bot records are in sync. Run a live scan to re-check.'
                }
              />
            ) : (
              <div className="space-y-2 max-h-80 overflow-y-auto pe-0.5">
                {orphans.map((issue) => {
                  const pName = panelNameById.get(issue.panelId) ?? issue.panelId;
                  const targetInput =
                    bindTargets[issue.id] ??
                    (issue.suggestedOwnerTelegramId ? String(issue.suggestedOwnerTelegramId) : '');
                  const parsedTarget = Number(normalizeInputDigits(targetInput.trim()));
                  const validTarget = Number.isInteger(parsedTarget) && parsedTarget > 0;
                  const confirmingDel = confirmDeleteOrphanId === issue.id;

                  return (
                    <Card key={issue.id} padding="md" className="space-y-2.5">
                      <div className="flex items-start justify-between gap-2 flex-wrap">
                        <div className="min-w-0 space-y-0.5">
                          <div className="text-xs font-mono font-semibold text-ink truncate">
                            <bdi dir="ltr">{issue.configUsername}</bdi>
                          </div>
                          <div className="text-[11px] text-ink-muted flex items-center gap-1.5 flex-wrap tnum">
                            <span>{pName}</span>
                            {issue.localOwnerTelegramId ? (
                              <>
                                <span>·</span>
                                <bdi dir="ltr">#{issue.localOwnerTelegramId}</bdi>
                              </>
                            ) : null}
                            {issue.suggestedOwnerTelegramId &&
                            issue.kind === 'remote_unbound' &&
                            issue.status !== 'resolved' ? (
                              <button
                                type="button"
                                onClick={() =>
                                  setBindTargets((prev) => ({
                                    ...prev,
                                    [issue.id]: String(issue.suggestedOwnerTelegramId),
                                  }))
                                }
                                className="inline-flex items-center gap-1 rounded-full bg-info-soft text-info-fg px-2 py-0.5 text-[10px] font-medium cursor-pointer hover:opacity-85"
                              >
                                <UserCheck className="w-3 h-3" />
                                <span>
                                  {isFa ? 'پیشنهاد:' : 'Suggested:'}{' '}
                                  <bdi dir="ltr">{issue.suggestedOwnerTelegramId}</bdi>
                                </span>
                              </button>
                            ) : null}
                          </div>
                        </div>
                        <Badge
                          variant={issue.kind === 'remote_unbound' ? 'info' : 'warning'}
                          size="xs"
                          dot
                        >
                          {issue.kind === 'remote_unbound'
                            ? isFa
                              ? 'روی پنل بدون مالک'
                              : 'Remote Unbound'
                            : isFa
                              ? 'لوکال بدون پنل'
                              : 'Missing Remote'}
                        </Badge>
                      </div>

                      {issue.status !== 'resolved' && (
                        <div className="flex items-center gap-1.5 flex-wrap">
                          {confirmingDel ? (
                            <div className="w-full flex items-center justify-between gap-2 rounded-ctl border border-danger/25 bg-danger-soft px-2.5 py-1.5">
                              <span className="text-[11px] text-danger-fg font-medium">
                                {issue.kind === 'remote_unbound'
                                  ? isFa
                                    ? 'این سرویس از پنل حذف شود؟'
                                    : 'Delete this config from the remote panel?'
                                  : isFa
                                    ? 'این رکورد لوکال حذف شود؟'
                                    : 'Delete this stale local record?'}
                              </span>
                              <div className="flex items-center gap-1 shrink-0">
                                <Button
                                  type="button"
                                  variant="secondary"
                                  size="xs"
                                  disabled={resolveOrphanMutation.isPending}
                                  onClick={() => setConfirmDeleteOrphanId(null)}
                                >
                                  {t('common.cancel')}
                                </Button>
                                <Button
                                  type="button"
                                  variant="danger"
                                  size="xs"
                                  loading={resolveOrphanMutation.isPending}
                                  onClick={() =>
                                    resolveOrphanMutation.mutate({ id: issue.id, action: 'delete' })
                                  }
                                >
                                  <Trash2 className="w-3 h-3" />
                                  <span>{isFa ? 'تأیید حذف' : 'Confirm'}</span>
                                </Button>
                              </div>
                            </div>
                          ) : (
                            <>
                              {issue.kind === 'remote_unbound' && (
                                <>
                                  <Input
                                    type="text"
                                    inputMode="numeric"
                                    dir="ltr"
                                    className="w-36 h-8 text-xs"
                                    value={targetInput}
                                    onChange={(e) =>
                                      setBindTargets((prev) => ({
                                        ...prev,
                                        [issue.id]: e.target.value,
                                      }))
                                    }
                                    placeholder="Telegram ID"
                                  />
                                  <Button
                                    type="button"
                                    variant="primary"
                                    size="xs"
                                    disabled={!validTarget || resolveOrphanMutation.isPending}
                                    onClick={() =>
                                      resolveOrphanMutation.mutate({
                                        id: issue.id,
                                        action: 'bind',
                                        targetTelegramId: parsedTarget,
                                      })
                                    }
                                  >
                                    <Link2 className="w-3 h-3" />
                                    <span>{isFa ? 'اتصال به کاربر' : 'Bind'}</span>
                                  </Button>
                                </>
                              )}
                              {issue.status !== 'ignored' && (
                                <Button
                                  type="button"
                                  variant="secondary"
                                  size="xs"
                                  disabled={resolveOrphanMutation.isPending}
                                  onClick={() =>
                                    resolveOrphanMutation.mutate({ id: issue.id, action: 'ignore' })
                                  }
                                >
                                  <EyeOff className="w-3 h-3" />
                                  <span>{isFa ? 'نادیده‌گیری' : 'Ignore'}</span>
                                </Button>
                              )}
                              <Button
                                type="button"
                                variant="danger"
                                size="xs"
                                disabled={resolveOrphanMutation.isPending}
                                onClick={() => setConfirmDeleteOrphanId(issue.id)}
                              >
                                <Trash2 className="w-3 h-3" />
                                <span>{isFa ? 'حذف' : 'Delete'}</span>
                              </Button>
                            </>
                          )}
                        </div>
                      )}
                    </Card>
                  );
                })}
              </div>
            )}
          </div>
        )}

        {/* Tab 3: Manual Review Intents */}
        {tab === 'manual_review' && (
          <div className="space-y-2.5">
            {manualReviewLoading ? (
              <SkeletonList count={2} />
            ) : manualIntents.length === 0 ? (
              <EmptyState
                icon={<CheckCircle2 />}
                tone="ok"
                title={
                  isFa ? 'هیچ سفارش نیازمند بررسی دستی وجود ندارد' : 'No orders need manual review'
                }
                description={
                  isFa
                    ? 'همه سفارش‌ها به‌طور خودکار تکمیل یا تسویه شده‌اند.'
                    : 'All purchase intents have settled cleanly.'
                }
              />
            ) : (
              manualIntents.map((intent) => {
                const pendingConfirm =
                  confirmManualAction?.id === intent.id ? confirmManualAction.resolution : null;
                return (
                  <Card key={intent.id} padding="md" className="space-y-2.5">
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
                          <span>{localizeIntentType(intent.type, isFa)}</span>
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
                            {isFa
                              ? `${formatNumber(intent.retryCount)} تلاش`
                              : `${intent.retryCount} retries`}
                          </span>
                          <span>·</span>
                          <span>{formatIsoDate(intent.createdAt)}</span>
                        </div>
                      </div>
                      <Badge variant="error" size="xs" dot>
                        {isFa ? 'نیازمند بررسی دستی' : 'Manual Review'}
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
                              <span>{isFa ? 'تأیید اجرا' : 'Confirm'}</span>
                            </Button>
                          </div>
                        }
                      >
                        {pendingConfirm === 'complete'
                          ? isFa
                            ? 'تکمیل سفارش پس از بررسی وجود سرویس روی پنل تأیید شود؟'
                            : 'Verify config on panel and mark this order completed?'
                          : isFa
                            ? 'مبلغ رزروشده به کیف پول کاربر برگردانده و سفارش لغو شود؟'
                            : 'Release reserved funds back to the user wallet?'}
                      </AlertBanner>
                    ) : (
                      <div className="flex items-center justify-end gap-2 flex-wrap">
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
                          <span>{isFa ? 'بازگشت وجه و آزادسازی' : 'Refund & Release'}</span>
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
                          <span>{isFa ? 'تکمیل سفارش' : 'Mark Completed'}</span>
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
          <Card padding="md" className="space-y-3">
            <AlertBanner tone="info">
              {isFa
                ? 'رکوردهای منقضی و قدیمی جداول عملیاتی (لاگ‌های تحویل اعلان، نشست‌های قدیمی، سفارش‌های منقضی و...) مطابق سیاست نگهداری پاکسازی می‌شوند. داده‌های مالی، کاربران و سرویس‌های فعال دست‌نخورده باقی می‌مانند.'
                : 'Prunes expired operational records (notification logs, stale sessions, expired checkouts) per retention policy. Users, financial ledgers, and active services are untouched.'}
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
                    >
                      <Database className="w-3.5 h-3.5" />
                      <span>{isFa ? 'تأیید و اجرا' : 'Confirm Prune'}</span>
                    </Button>
                  </div>
                }
              >
                {isFa ? 'پاکسازی دستی دیتابیس همین حالا اجرا شود؟' : 'Run database pruning now?'}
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
                  <span>{isFa ? 'اجرای پاکسازی دستی دیتابیس' : 'Run Data Pruning Now'}</span>
                </Button>
              </div>
            )}

            {pruneResult && (
              <div className="rounded-ctl border border-line bg-surface-2 p-3 space-y-2">
                <div className="flex items-center justify-between border-b border-line pb-2">
                  <span className="text-xs font-semibold text-ink">
                    {isFa ? 'نتیجه پاکسازی' : 'Pruning Result'}
                  </span>
                  <Badge variant={pruneResult.totalDeleted > 0 ? 'success' : 'neutral'} size="xs">
                    {isFa
                      ? `مجموع: ${formatNumber(pruneResult.totalDeleted)} رکورد`
                      : `Total: ${formatNumber(pruneResult.totalDeleted)} rows`}
                  </Badge>
                </div>
                <div className="space-y-1.5">
                  {Object.entries(pruneResult.summary).map(([table, count]) => (
                    <div key={table} className="flex items-center justify-between gap-2 text-xs">
                      <span className="text-ink-soft truncate">
                        {localizePruneTable(table, isFa)}
                      </span>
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
