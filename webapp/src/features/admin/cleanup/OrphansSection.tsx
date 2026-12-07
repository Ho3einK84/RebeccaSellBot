import React, { useEffect, useMemo, useState } from 'react';
import {
  Activity,
  Check,
  CheckCircle2,
  Clock,
  Copy,
  EyeOff,
  HardDrive,
  Layers,
  Link2,
  Loader2,
  Puzzle,
  RefreshCw,
  RotateCcw,
  Search,
  Server,
  ShieldCheck,
  Sparkles,
  Trash2,
  User,
  UserCheck,
  X,
} from 'lucide-react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { AlertBanner } from '@/shared/components/ui/AlertBanner.js';
import { Avatar } from '@/shared/components/ui/Avatar.js';
import { Badge, type BadgeVariant } from '@/shared/components/ui/Badge.js';
import { Button } from '@/shared/components/ui/Button.js';
import { Card } from '@/shared/components/ui/Card.js';
import { EmptyState } from '@/shared/components/ui/EmptyState.js';
import { Select } from '@/shared/components/ui/Input.js';
import { ProgressBar } from '@/shared/components/ui/ProgressBar.js';
import { SegmentedControl } from '@/shared/components/ui/SegmentedControl.js';
import { SkeletonList } from '@/shared/components/ui/Skeleton.js';
import { useCopy } from '@/shared/hooks/useCopy.js';
import { useFormatters } from '@/shared/hooks/useFormatters.js';
import { useHaptic } from '@/shared/hooks/useHaptic.js';
import { useLanguage } from '@/shared/i18n/LanguageContext.js';
import { api } from '@/shared/lib/api.js';
import { normalizeInputDigits } from '@/shared/lib/formatters.js';
import { queryKeys } from '@/shared/lib/queryKeys.js';
import type {
  OrphanIssueDto,
  OrphanQueueSummaryDto,
  OrphanUserSummaryDto,
  PanelSummary,
  RemoteOrphanSnapshotDto,
  UserProfile,
} from '@/shared/types/admin.js';

interface OrphansSectionProps {
  isOpen: boolean;
  panels: PanelSummary[];
  panelNameById: Map<string, string>;
  onNotify: (msg: string, type?: 'success' | 'error') => void;
}

type OrphanStatusTab = 'open' | 'ignored' | 'resolved';
type OrphanKindFilter = 'all' | 'remote_unbound' | 'local_missing_remote';

interface SnapshotCacheEntry {
  loading: boolean;
  error?: string;
  snapshot: RemoteOrphanSnapshotDto | null;
  noteSuggestedOwner: OrphanUserSummaryDto | null;
}

function formatOrphanUserLabel(
  user: OrphanUserSummaryDto | UserProfile | null | undefined,
  fallbackId?: number | null
): string {
  if (user) {
    const fullName = [user.firstName, user.lastName].filter(Boolean).join(' ').trim();
    if (fullName && user.username) return `${fullName} (@${user.username})`;
    if (fullName) return fullName;
    if (user.username) return `@${user.username}`;
    return `#${user.telegramId}`;
  }
  return fallbackId ? `#${fallbackId}` : '—';
}

function formatOrphanUserPrimaryName(user: OrphanUserSummaryDto): string {
  const fullName = [user.firstName, user.lastName].filter(Boolean).join(' ').trim();
  if (fullName) return fullName;
  if (user.username) return `@${user.username}`;
  return `#${user.telegramId}`;
}

function localizeRemoteStatus(status: string | null | undefined, isFa: boolean): string {
  const map: Record<string, { fa: string; en: string }> = {
    active: { fa: 'فعال', en: 'Active' },
    expired: { fa: 'منقضی', en: 'Expired' },
    limited: { fa: 'اتمام حجم', en: 'Limited' },
    disabled: { fa: 'غیرفعال', en: 'Disabled' },
    on_hold: { fa: 'در انتظار اتصال', en: 'On Hold' },
  };
  if (!status) return isFa ? 'نامشخص' : 'Unknown';
  const entry = map[status];
  return entry ? (isFa ? entry.fa : entry.en) : status;
}

function remoteStatusVariant(status: string | null | undefined): BadgeVariant {
  if (status === 'active') return 'success';
  if (status === 'expired') return 'error';
  if (status === 'limited') return 'warning';
  if (status === 'on_hold') return 'info';
  return 'neutral';
}

function formatUnixExpire(
  expireSec: number | null | undefined,
  locale: string,
  isFa: boolean
): string {
  if (!expireSec || expireSec <= 0) return isFa ? 'نامحدود' : 'No expiry';
  try {
    return new Intl.DateTimeFormat(locale === 'fa' ? 'fa-IR' : 'en-US', {
      dateStyle: 'medium',
    }).format(new Date(expireSec * 1000));
  } catch {
    return String(expireSec);
  }
}

export const OrphansSection: React.FC<OrphansSectionProps> = ({
  isOpen,
  panels,
  panelNameById,
  onNotify,
}) => {
  const { locale, t } = useLanguage();
  const { formatNumber, formatBytes, formatIsoDate, formatId } = useFormatters();
  const { triggerHaptic } = useHaptic();
  const { copy, isCopied } = useCopy();
  const queryClient = useQueryClient();
  const isFa = locale === 'fa';

  const [orphanStatus, setOrphanStatus] = useState<OrphanStatusTab>('open');
  const [kindFilter, setKindFilter] = useState<OrphanKindFilter>('all');
  const [panelFilter, setPanelFilter] = useState<string>('');
  const [searchQuery, setSearchQuery] = useState<string>('');

  // Bulk selection & confirmations
  const [selectedIds, setSelectedIds] = useState<Set<string>>(new Set());
  const [confirmBulkAction, setConfirmBulkAction] = useState<'ignore' | 'reopen' | 'delete' | null>(
    null
  );
  const [confirmMaintenanceAction, setConfirmMaintenanceAction] = useState<
    'baseline' | 'clean_local' | null
  >(null);

  // Per-card interactive panels
  const [bindingIssueId, setBindingIssueId] = useState<string | null>(null);
  const [bindSearch, setBindSearch] = useState<string>('');
  const [debouncedBindSearch, setDebouncedBindSearch] = useState<string>('');
  const [selectedBindUser, setSelectedBindUser] = useState<OrphanUserSummaryDto | null>(null);
  const [confirmDeleteId, setConfirmDeleteId] = useState<string | null>(null);

  // On-demand live panel inspector cache
  const [expandedSnapshots, setExpandedSnapshots] = useState<Record<string, boolean>>({});
  const [snapshotsById, setSnapshotsById] = useState<Record<string, SnapshotCacheEntry>>({});

  useEffect(() => {
    const timer = setTimeout(() => {
      setDebouncedBindSearch(bindSearch.trim());
    }, 240);
    return () => clearTimeout(timer);
  }, [bindSearch]);

  useEffect(() => {
    setSelectedIds(new Set());
    setConfirmBulkAction(null);
    setConfirmDeleteId(null);
    setBindingIssueId(null);
    setSelectedBindUser(null);
    setBindSearch('');
  }, [orphanStatus]);

  const {
    data: orphansData,
    isLoading: orphansLoading,
    isFetching: orphansFetching,
    refetch: refetchOrphans,
  } = useQuery({
    queryKey: queryKeys.cleanupOrphans(orphanStatus),
    queryFn: () => api.getCleanupOrphans(orphanStatus),
    enabled: isOpen,
  });

  // Debounced user search for the inline Smart User Picker
  const { data: userSearchData, isFetching: userSearchFetching } = useQuery({
    queryKey: ['admin', 'cleanup', 'orphan-user-search', debouncedBindSearch],
    queryFn: () => api.getAdminUsers({ search: debouncedBindSearch, limit: 6, page: 1 }),
    enabled: Boolean(isOpen && bindingIssueId && debouncedBindSearch.length >= 1),
    staleTime: 15_000,
  });

  const orphans = useMemo(() => orphansData?.issues ?? [], [orphansData?.issues]);
  const summary: OrphanQueueSummaryDto = useMemo(
    () =>
      orphansData?.summary ?? {
        openTotal: orphanStatus === 'open' ? orphans.length : 0,
        remoteUnbound:
          orphanStatus === 'open' ? orphans.filter((i) => i.kind === 'remote_unbound').length : 0,
        localMissingRemote:
          orphanStatus === 'open'
            ? orphans.filter((i) => i.kind === 'local_missing_remote').length
            : 0,
        ignored: orphanStatus === 'ignored' ? orphans.length : 0,
        resolved: orphanStatus === 'resolved' ? orphans.length : 0,
      },
    [orphansData?.summary, orphanStatus, orphans]
  );

  const filteredOrphans = useMemo(() => {
    const q = normalizeInputDigits(searchQuery.trim()).toLowerCase();
    return orphans.filter((issue) => {
      if (kindFilter !== 'all' && issue.kind !== kindFilter) return false;
      if (panelFilter && issue.panelId !== panelFilter) return false;
      if (!q) return true;
      const pName = (panelNameById.get(issue.panelId) ?? issue.panelId).toLowerCase();
      const haystacks = [
        issue.configUsername.toLowerCase(),
        pName,
        issue.localOwnerTelegramId ? String(issue.localOwnerTelegramId) : '',
        issue.suggestedOwnerTelegramId ? String(issue.suggestedOwnerTelegramId) : '',
        issue.localOwner?.username?.toLowerCase() ?? '',
        issue.localOwner?.firstName?.toLowerCase() ?? '',
        issue.suggestedOwner?.username?.toLowerCase() ?? '',
        issue.suggestedOwner?.firstName?.toLowerCase() ?? '',
      ];
      return haystacks.some((h) => h.includes(q));
    });
  }, [orphans, kindFilter, panelFilter, searchQuery, panelNameById]);

  // Keep selectedIds synced to currently visible filtered items
  useEffect(() => {
    const visible = new Set(filteredOrphans.map((i) => i.id));
    setSelectedIds((prev) => {
      if (prev.size === 0) return prev;
      const next = new Set<string>();
      for (const id of prev) {
        if (visible.has(id)) next.add(id);
      }
      return next.size === prev.size ? prev : next;
    });
  }, [filteredOrphans]);

  const invalidateAfterOrphanChange = () => {
    void queryClient.invalidateQueries({ queryKey: ['admin', 'cleanup', 'orphans'] });
    void queryClient.invalidateQueries({ queryKey: queryKeys.stats });
    void queryClient.invalidateQueries({ queryKey: ['admin', 'users'] });
    void queryClient.invalidateQueries({ queryKey: queryKeys.panels });
  };

  const scanMutation = useMutation({
    mutationFn: () => api.scanCleanupOrphans(),
    onSuccess: (res) => {
      triggerHaptic('success');
      const warnSuffix =
        res.failedPanels && res.failedPanels.length > 0
          ? isFa
            ? ` (${formatNumber(res.failedPanels.length)} پنل در دسترس نبود)`
            : ` (${res.failedPanels.length} panel unreachable)`
          : '';
      onNotify(
        isFa
          ? `اسکن زنده انجام شد: ${formatNumber(res.summary?.openTotal ?? res.issues.length)} مورد باز${warnSuffix}`
          : `Live scan complete: ${res.summary?.openTotal ?? res.issues.length} open issues${warnSuffix}`,
        res.failedPanels && res.failedPanels.length > 0 ? 'error' : 'success'
      );
      setSnapshotsById({});
      invalidateAfterOrphanChange();
    },
    onError: (err) => {
      triggerHaptic('error');
      onNotify(
        err instanceof Error ? err.message : isFa ? 'اسکن پنل‌ها ناموفق بود.' : 'Scan failed',
        'error'
      );
    },
  });

  const resolveMutation = useMutation({
    mutationFn: (payload: {
      id: string;
      action: 'bind' | 'ignore' | 'reopen' | 'delete';
      targetTelegramId?: number;
    }) =>
      api.resolveCleanupOrphan(payload.id, {
        action: payload.action,
        targetTelegramId: payload.targetTelegramId,
      }),
    onSuccess: (_res, vars) => {
      triggerHaptic('success');
      setConfirmDeleteId(null);
      if (bindingIssueId === vars.id) {
        setBindingIssueId(null);
        setSelectedBindUser(null);
        setBindSearch('');
      }
      const msg =
        vars.action === 'bind'
          ? isFa
            ? 'سرویس با موفقیت به کاربر متصل شد.'
            : 'Service bound to user.'
          : vars.action === 'ignore'
            ? isFa
              ? 'مورد به لیست نادیده‌گرفته‌شده منتقل شد.'
              : 'Issue moved to ignored.'
            : vars.action === 'reopen'
              ? isFa
                ? 'مورد دوباره به لیست باز برگردانده شد.'
                : 'Issue reopened.'
              : isFa
                ? 'مورد Orphan با موفقیت حذف شد.'
                : 'Orphan removed successfully.';
      onNotify(msg, 'success');
      invalidateAfterOrphanChange();
      void refetchOrphans();
    },
    onError: (err) => {
      triggerHaptic('error');
      onNotify(
        err instanceof Error ? err.message : isFa ? 'عملیات ناموفق بود.' : 'Action failed',
        'error'
      );
    },
  });

  const bulkResolveMutation = useMutation({
    mutationFn: (payload: { ids: string[]; action: 'ignore' | 'reopen' | 'delete' }) =>
      api.bulkResolveCleanupOrphans(payload),
    onSuccess: (res) => {
      triggerHaptic(res.failed > 0 ? 'warning' : 'success');
      setSelectedIds(new Set());
      setConfirmBulkAction(null);
      onNotify(
        isFa
          ? `انجام شد: ${formatNumber(res.succeeded)} · رد شد: ${formatNumber(res.skipped)} · خطا: ${formatNumber(res.failed)}`
          : `Succeeded: ${res.succeeded} · Skipped: ${res.skipped} · Failed: ${res.failed}`,
        res.failed > 0 ? 'error' : 'success'
      );
      invalidateAfterOrphanChange();
      void refetchOrphans();
    },
    onError: (err) => {
      triggerHaptic('error');
      onNotify(
        err instanceof Error
          ? err.message
          : isFa
            ? 'عملیات گروهی ناموفق بود.'
            : 'Bulk action failed',
        'error'
      );
    },
  });

  const baselineMutation = useMutation({
    mutationFn: () => api.establishCleanupOrphanBaseline(),
    onSuccess: (res) => {
      triggerHaptic('success');
      setConfirmMaintenanceAction(null);
      onNotify(
        isFa
          ? `ثبت دستی انجام شد: ${formatNumber(res.ignoredUnbound)} سرویس بدون مالک نادیده گرفته شد.`
          : `Baseline set: ${res.ignoredUnbound} manual remote configs marked ignored.`,
        'success'
      );
      invalidateAfterOrphanChange();
    },
    onError: (err) => {
      triggerHaptic('error');
      onNotify(
        err instanceof Error ? err.message : isFa ? 'ثبت دستی ناموفق بود.' : 'Baseline failed',
        'error'
      );
    },
  });

  const cleanLocalMutation = useMutation({
    mutationFn: () => api.cleanAllLocalMissingOrphans(),
    onSuccess: (res) => {
      triggerHaptic(res.failed > 0 ? 'warning' : 'success');
      setConfirmMaintenanceAction(null);
      onNotify(
        isFa
          ? `پاکسازی لوکال‌ها انجام شد: ${formatNumber(res.removed)} حذف · ${formatNumber(res.reappeared)} بازیابی‌شده`
          : `Local cleanup done: ${res.removed} removed · ${res.reappeared} reappeared`,
        res.failed > 0 ? 'error' : 'success'
      );
      invalidateAfterOrphanChange();
    },
    onError: (err) => {
      triggerHaptic('error');
      onNotify(
        err instanceof Error
          ? err.message
          : isFa
            ? 'پاکسازی رکوردهای محلی ناموفق بود.'
            : 'Local cleanup failed',
        'error'
      );
    },
  });

  const fetchSnapshot = async (issueId: string, force = false) => {
    const existing = snapshotsById[issueId];
    if (
      !force &&
      existing &&
      !existing.error &&
      (existing.loading || existing.snapshot !== undefined)
    ) {
      return;
    }
    setSnapshotsById((prev) => ({
      ...prev,
      [issueId]: {
        loading: true,
        snapshot: prev[issueId]?.snapshot ?? null,
        noteSuggestedOwner: prev[issueId]?.noteSuggestedOwner ?? null,
      },
    }));
    try {
      const res = await api.getCleanupOrphanSnapshot(issueId);
      setSnapshotsById((prev) => ({
        ...prev,
        [issueId]: {
          loading: false,
          snapshot: res.snapshot,
          noteSuggestedOwner: res.noteSuggestedOwner,
        },
      }));
    } catch (err) {
      setSnapshotsById((prev) => ({
        ...prev,
        [issueId]: {
          loading: false,
          error:
            err instanceof Error
              ? err.message
              : isFa
                ? 'دریافت وضعیت زنده از پنل ناموفق بود.'
                : 'Failed to inspect remote config.',
          snapshot: null,
          noteSuggestedOwner: null,
        },
      }));
    }
  };

  const toggleInspect = (issueId: string) => {
    triggerHaptic('light');
    const nextOpen = !expandedSnapshots[issueId];
    setExpandedSnapshots((prev) => ({ ...prev, [issueId]: nextOpen }));
    if (nextOpen && !snapshotsById[issueId]) {
      void fetchSnapshot(issueId);
    }
  };

  const openBindPicker = (issue: OrphanIssueDto, prefillUser?: OrphanUserSummaryDto | null) => {
    triggerHaptic('selection');
    setConfirmDeleteId(null);
    if (bindingIssueId === issue.id && !prefillUser) {
      setBindingIssueId(null);
      setSelectedBindUser(null);
      setBindSearch('');
      return;
    }
    const candidate =
      prefillUser ?? issue.suggestedOwner ?? snapshotsById[issue.id]?.noteSuggestedOwner ?? null;
    setBindingIssueId(issue.id);
    setSelectedBindUser(candidate);
    setBindSearch(candidate ? String(candidate.telegramId) : '');
  };

  const parsedDirectTargetId = useMemo(() => {
    const clean = normalizeInputDigits(bindSearch.trim());
    if (!/^[1-9]\d{4,14}$/u.test(clean)) return null;
    const num = Number(clean);
    return Number.isSafeInteger(num) && num > 0 ? num : null;
  }, [bindSearch]);

  const resolvedBindTargetId = selectedBindUser?.telegramId ?? parsedDirectTargetId;
  const userSearchCandidates = userSearchData?.users ?? [];
  const isBusy =
    resolveMutation.isPending ||
    bulkResolveMutation.isPending ||
    baselineMutation.isPending ||
    cleanLocalMutation.isPending;

  const isActionableTab = orphanStatus !== 'resolved';
  const allVisibleSelected =
    filteredOrphans.length > 0 && selectedIds.size === filteredOrphans.length;

  const toggleSelectAll = () => {
    triggerHaptic('selection');
    if (allVisibleSelected) {
      setSelectedIds(new Set());
    } else {
      setSelectedIds(new Set(filteredOrphans.slice(0, 50).map((i) => i.id)));
    }
  };

  return (
    <div className="space-y-3.5">
      {/* 1. Compact Interactive KPI Summary Strip */}
      <div className="grid grid-cols-3 gap-2">
        <button
          type="button"
          onClick={() => {
            triggerHaptic('selection');
            setOrphanStatus('open');
            setKindFilter((prev) =>
              orphanStatus === 'open' && prev === 'remote_unbound' ? 'all' : 'remote_unbound'
            );
          }}
          className={`rounded-tile border p-2.5 sm:p-3 text-start transition-colors cursor-pointer press rs-focus ${
            orphanStatus === 'open' && kindFilter === 'remote_unbound'
              ? 'border-info/45 bg-info-soft/75'
              : 'border-line bg-surface-2/80 hover:border-line-strong'
          }`}
        >
          <div className="flex items-center justify-between gap-1">
            <span className="w-2 h-2 rounded-full bg-info shrink-0" aria-hidden="true" />
            <span className="text-base sm:text-lg font-bold tnum text-ink leading-none">
              {formatNumber(summary.remoteUnbound)}
            </span>
          </div>
          <span className="mt-1.5 block text-[10.5px] sm:text-[11px] font-medium text-ink-soft leading-tight truncate">
            {isFa ? 'پنل بدون مالک' : 'Remote Unbound'}
          </span>
        </button>

        <button
          type="button"
          onClick={() => {
            triggerHaptic('selection');
            setOrphanStatus('open');
            setKindFilter((prev) =>
              orphanStatus === 'open' && prev === 'local_missing_remote'
                ? 'all'
                : 'local_missing_remote'
            );
          }}
          className={`rounded-tile border p-2.5 sm:p-3 text-start transition-colors cursor-pointer press rs-focus ${
            orphanStatus === 'open' && kindFilter === 'local_missing_remote'
              ? 'border-warn/45 bg-warn-soft/75'
              : 'border-line bg-surface-2/80 hover:border-line-strong'
          }`}
        >
          <div className="flex items-center justify-between gap-1">
            <span className="w-2 h-2 rounded-full bg-warn shrink-0" aria-hidden="true" />
            <span className="text-base sm:text-lg font-bold tnum text-ink leading-none">
              {formatNumber(summary.localMissingRemote)}
            </span>
          </div>
          <span className="mt-1.5 block text-[10.5px] sm:text-[11px] font-medium text-ink-soft leading-tight truncate">
            {isFa ? 'لوکال بی‌سرور' : 'Missing Remote'}
          </span>
        </button>

        <button
          type="button"
          onClick={() => {
            triggerHaptic('selection');
            setOrphanStatus('ignored');
            setKindFilter('all');
          }}
          className={`rounded-tile border p-2.5 sm:p-3 text-start transition-colors cursor-pointer press rs-focus ${
            orphanStatus === 'ignored'
              ? 'border-brand/40 bg-brand-soft/60'
              : 'border-line bg-surface-2/80 hover:border-line-strong'
          }`}
        >
          <div className="flex items-center justify-between gap-1">
            <span className="w-2 h-2 rounded-full bg-ink-muted/60 shrink-0" aria-hidden="true" />
            <span className="text-base sm:text-lg font-bold tnum text-ink leading-none">
              {formatNumber(summary.ignored)}
            </span>
          </div>
          <span className="mt-1.5 block text-[10.5px] sm:text-[11px] font-medium text-ink-soft leading-tight truncate">
            {isFa ? 'نادیده‌گرفته‌شده' : 'Ignored'}
          </span>
        </button>
      </div>

      {/* 2. Status Tabs + Live Scan & Quick Maintenance Controls */}
      <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-3">
        <SegmentedControl<OrphanStatusTab>
          value={orphanStatus}
          onChange={(next) => {
            setOrphanStatus(next);
            setKindFilter('all');
          }}
          fullWidth
          className="w-full sm:w-auto"
          ariaLabel={isFa ? 'وضعیت Orphanها' : 'Orphan status filter'}
          options={[
            {
              id: 'open',
              label: isFa ? 'باز' : 'Open',
              count: summary.openTotal > 0 ? formatNumber(summary.openTotal) : null,
              tone: 'warn',
            },
            {
              id: 'ignored',
              label: isFa ? 'نادیده‌گرفته' : 'Ignored',
              count: summary.ignored > 0 ? formatNumber(summary.ignored) : null,
              tone: 'default',
            },
            {
              id: 'resolved',
              label: isFa ? 'حل‌شده' : 'Resolved',
              count: summary.resolved > 0 ? formatNumber(summary.resolved) : null,
              tone: 'ok',
            },
          ]}
        />

        <div className="flex flex-col sm:flex-row sm:items-center gap-1.5 shrink-0">
          <Button
            type="button"
            variant="primary"
            size="xs"
            loading={scanMutation.isPending}
            disabled={isBusy}
            onClick={() => scanMutation.mutate()}
            className="w-full sm:w-auto"
          >
            <RefreshCw className="w-3.5 h-3.5" />
            <span>{isFa ? 'اسکن زنده پنل‌ها' : 'Scan Panels'}</span>
          </Button>

          {orphanStatus === 'open' &&
            (summary.remoteUnbound > 0 || summary.localMissingRemote > 0) && (
              <div
                className={`grid gap-1.5 sm:flex sm:items-center ${
                  summary.remoteUnbound > 0 && summary.localMissingRemote > 0
                    ? 'grid-cols-2'
                    : 'grid-cols-1'
                }`}
              >
                {summary.remoteUnbound > 0 && (
                  <Button
                    type="button"
                    variant="secondary"
                    size="xs"
                    disabled={isBusy || scanMutation.isPending}
                    onClick={() =>
                      setConfirmMaintenanceAction((prev) =>
                        prev === 'baseline' ? null : 'baseline'
                      )
                    }
                    className="w-full sm:w-auto"
                  >
                    <ShieldCheck className="w-3.5 h-3.5 text-brand-fg" />
                    <span>{isFa ? 'ثبت دستی‌ها' : 'Mark Manual'}</span>
                  </Button>
                )}

                {summary.localMissingRemote > 0 && (
                  <Button
                    type="button"
                    variant="secondary"
                    size="xs"
                    disabled={isBusy || scanMutation.isPending}
                    onClick={() =>
                      setConfirmMaintenanceAction((prev) =>
                        prev === 'clean_local' ? null : 'clean_local'
                      )
                    }
                    className="w-full sm:w-auto"
                  >
                    <Layers className="w-3.5 h-3.5 text-warn-fg" />
                    <span>{isFa ? 'پاکسازی لوکال‌ها' : 'Clean Local'}</span>
                  </Button>
                )}
              </div>
            )}
        </div>
      </div>

      {/* Contextual Maintenance Confirmation Banner */}
      {confirmMaintenanceAction === 'baseline' && (
        <AlertBanner
          tone="info"
          action={
            <div className="flex items-center gap-1.5">
              <Button
                type="button"
                variant="secondary"
                size="xs"
                disabled={baselineMutation.isPending}
                onClick={() => setConfirmMaintenanceAction(null)}
              >
                {t('common.cancel')}
              </Button>
              <Button
                type="button"
                variant="primary"
                size="xs"
                loading={baselineMutation.isPending}
                onClick={() => baselineMutation.mutate()}
              >
                <ShieldCheck className="w-3.5 h-3.5" />
                <span>{isFa ? 'تأیید ثبت Baseline' : 'Confirm Baseline'}</span>
              </Button>
            </div>
          }
        >
          {isFa
            ? `همه ${formatNumber(summary.remoteUnbound)} سرویس بدون مالک فعلی به‌عنوان «سرویس دستی» در لیست نادیده‌گرفته‌شده ثبت می‌شوند (هیچ سرویسی از پنل حذف نمی‌شود).`
            : `Mark all ${summary.remoteUnbound} unbound remote configs as manual/ignored without deleting anything on the panel.`}
        </AlertBanner>
      )}

      {confirmMaintenanceAction === 'clean_local' && (
        <AlertBanner
          tone="warn"
          action={
            <div className="flex items-center gap-1.5">
              <Button
                type="button"
                variant="secondary"
                size="xs"
                disabled={cleanLocalMutation.isPending}
                onClick={() => setConfirmMaintenanceAction(null)}
              >
                {t('common.cancel')}
              </Button>
              <Button
                type="button"
                variant="danger"
                size="xs"
                loading={cleanLocalMutation.isPending}
                onClick={() => cleanLocalMutation.mutate()}
              >
                <Trash2 className="w-3.5 h-3.5" />
                <span>{isFa ? 'تأیید پاکسازی لوکال' : 'Clean Stale Local'}</span>
              </Button>
            </div>
          }
        >
          {isFa
            ? `همه ${formatNumber(summary.localMissingRemote)} رکورد محلی که روی پنل وجود ندارند پس از بررسی مجدد زنده از دیتابیس ربات حذف شوند؟`
            : `Live-verify and remove all ${summary.localMissingRemote} stale local records missing on remote panels?`}
        </AlertBanner>
      )}

      {/* 3. Search + Kind & Panel Filters */}
      {(orphans.length > 0 || searchQuery || kindFilter !== 'all' || panelFilter) && (
        <div className="space-y-2">
          <div className="flex flex-col sm:flex-row gap-2">
            <div className="relative flex-1">
              <Search className="w-4 h-4 text-ink-muted absolute start-3 top-1/2 -translate-y-1/2 pointer-events-none" />
              <input
                type="text"
                value={searchQuery}
                onChange={(e) => setSearchQuery(e.target.value)}
                placeholder={
                  isFa
                    ? 'جستجو با نام کانفیگ، پنل یا آیدی کاربر...'
                    : 'Search config username, panel, or user ID...'
                }
                className="w-full h-9 ps-9 pe-8 rounded-ctl border border-line bg-surface-2 text-xs text-ink placeholder:text-ink-muted outline-none rs-focus"
              />
              {searchQuery && (
                <button
                  type="button"
                  onClick={() => setSearchQuery('')}
                  aria-label={t('common.clearSearch')}
                  className="absolute end-1.5 top-1/2 -translate-y-1/2 w-6 h-6 rounded-full inline-flex items-center justify-center text-ink-muted hover:text-ink hover:bg-surface-3 cursor-pointer"
                >
                  <X className="w-3.5 h-3.5" />
                </button>
              )}
            </div>

            {panels.length > 1 && (
              <Select
                compact
                value={panelFilter}
                onChange={(e) => setPanelFilter(e.target.value)}
                className="sm:w-44"
                aria-label={isFa ? 'فیلتر پنل' : 'Filter by panel'}
              >
                <option value="">{isFa ? 'همه پنل‌ها' : 'All panels'}</option>
                {panels.map((p) => (
                  <option key={p.id} value={p.id}>
                    {p.name}
                  </option>
                ))}
              </Select>
            )}
          </div>

          <div className="flex items-center justify-between gap-2 flex-wrap">
            <div className="flex items-center gap-1.5 flex-wrap">
              {(
                [
                  { id: 'all', fa: 'همه نوع‌ها', en: 'All types' },
                  { id: 'remote_unbound', fa: 'روی پنل بدون مالک', en: 'Remote Unbound' },
                  { id: 'local_missing_remote', fa: 'لوکال بدون پنل', en: 'Missing Remote' },
                ] as const
              ).map((chip) => {
                const active = kindFilter === chip.id;
                return (
                  <button
                    key={chip.id}
                    type="button"
                    onClick={() => {
                      triggerHaptic('selection');
                      setKindFilter(chip.id);
                    }}
                    className={`h-7 px-2.5 rounded-full text-[11px] font-medium border transition-colors cursor-pointer press rs-focus ${
                      active
                        ? 'bg-brand-soft border-brand/35 text-brand-fg font-semibold'
                        : 'bg-surface-2 border-line text-ink-soft hover:text-ink'
                    }`}
                  >
                    {isFa ? chip.fa : chip.en}
                  </button>
                );
              })}
            </div>

            <span className="text-[11px] text-ink-muted tnum">
              {orphansFetching ? (
                <Loader2 className="w-3.5 h-3.5 animate-spin inline" />
              ) : isFa ? (
                `${formatNumber(filteredOrphans.length)} مورد`
              ) : (
                `${filteredOrphans.length} shown`
              )}
            </span>
          </div>
        </div>
      )}

      {/* 4. Bulk Selection Bar (Actionable tabs only) */}
      {isActionableTab && filteredOrphans.length > 0 && (
        <div
          className={`rounded-tile border px-3 py-2 flex items-center justify-between gap-2 flex-wrap transition-colors ${
            selectedIds.size > 0
              ? 'border-brand/35 bg-brand-soft/45'
              : 'border-line bg-surface-2/70'
          }`}
        >
          <label className="inline-flex items-center gap-2 text-xs font-medium text-ink-soft cursor-pointer select-none">
            <input
              type="checkbox"
              className="rs-checkbox"
              checked={allVisibleSelected}
              onChange={toggleSelectAll}
            />
            <span className="tnum">
              {selectedIds.size > 0
                ? isFa
                  ? `${formatNumber(selectedIds.size)} از ${formatNumber(filteredOrphans.length)} انتخاب‌شده`
                  : `${selectedIds.size} of ${filteredOrphans.length} selected`
                : isFa
                  ? `انتخاب همه (${formatNumber(Math.min(filteredOrphans.length, 50))})`
                  : `Select all (${Math.min(filteredOrphans.length, 50)})`}
            </span>
          </label>

          {selectedIds.size > 0 && (
            <div className="flex items-center gap-1.5 flex-wrap">
              {orphanStatus === 'open' ? (
                <Button
                  type="button"
                  variant="secondary"
                  size="xs"
                  disabled={isBusy}
                  onClick={() =>
                    bulkResolveMutation.mutate({
                      ids: Array.from(selectedIds),
                      action: 'ignore',
                    })
                  }
                >
                  <EyeOff className="w-3.5 h-3.5" />
                  <span>
                    {isFa
                      ? `نادیده‌گیری (${formatNumber(selectedIds.size)})`
                      : `Ignore (${selectedIds.size})`}
                  </span>
                </Button>
              ) : (
                <Button
                  type="button"
                  variant="secondary"
                  size="xs"
                  disabled={isBusy}
                  onClick={() =>
                    bulkResolveMutation.mutate({
                      ids: Array.from(selectedIds),
                      action: 'reopen',
                    })
                  }
                >
                  <RotateCcw className="w-3.5 h-3.5" />
                  <span>
                    {isFa
                      ? `بازگردانی (${formatNumber(selectedIds.size)})`
                      : `Reopen (${selectedIds.size})`}
                  </span>
                </Button>
              )}

              <Button
                type="button"
                variant="danger"
                size="xs"
                disabled={isBusy}
                onClick={() => setConfirmBulkAction('delete')}
              >
                <Trash2 className="w-3.5 h-3.5" />
                <span>
                  {isFa
                    ? `حذف گروهی (${formatNumber(selectedIds.size)})`
                    : `Delete (${selectedIds.size})`}
                </span>
              </Button>
            </div>
          )}
        </div>
      )}

      {/* Bulk Delete Confirmation */}
      {confirmBulkAction === 'delete' && selectedIds.size > 0 && (
        <AlertBanner
          tone="danger"
          action={
            <div className="flex items-center gap-1.5">
              <Button
                type="button"
                variant="secondary"
                size="xs"
                disabled={bulkResolveMutation.isPending}
                onClick={() => setConfirmBulkAction(null)}
              >
                {t('common.cancel')}
              </Button>
              <Button
                type="button"
                variant="danger"
                size="xs"
                loading={bulkResolveMutation.isPending}
                onClick={() =>
                  bulkResolveMutation.mutate({
                    ids: Array.from(selectedIds),
                    action: 'delete',
                  })
                }
              >
                <Trash2 className="w-3.5 h-3.5" />
                <span>{isFa ? 'تأیید حذف گروهی' : 'Confirm Bulk Delete'}</span>
              </Button>
            </div>
          }
        >
          {isFa
            ? `${formatNumber(selectedIds.size)} مورد انتخاب‌شده حذف شوند؟ سرویس‌های «روی پنل بدون مالک» از پنل ریموت پاک می‌شوند و این عملیات غیرقابل بازگشت است.`
            : `Delete ${selectedIds.size} selected orphan(s)? Remote-unbound configs will be removed from the remote panel permanently.`}
        </AlertBanner>
      )}

      {/* 5. Orphans List */}
      {orphansLoading ? (
        <SkeletonList count={3} />
      ) : filteredOrphans.length === 0 ? (
        <EmptyState
          icon={<Puzzle />}
          tone={searchQuery || kindFilter !== 'all' || panelFilter ? 'neutral' : 'ok'}
          title={
            searchQuery || kindFilter !== 'all' || panelFilter
              ? isFa
                ? 'موردی با این فیلتر پیدا نشد'
                : 'No matching orphans'
              : orphanStatus === 'open'
                ? isFa
                  ? 'همه سرویس‌ها کاملاً همگام هستند'
                  : 'All configs are in sync'
                : orphanStatus === 'ignored'
                  ? isFa
                    ? 'مورد نادیده‌گرفته‌شده‌ای وجود ندارد'
                    : 'No ignored orphans'
                  : isFa
                    ? 'تاریخچه حل‌شده خالی است'
                    : 'No resolved orphans yet'
          }
          description={
            searchQuery || kindFilter !== 'all' || panelFilter
              ? isFa
                ? 'جستجو یا فیلترهای فعال را پاک کنید تا همه موارد نمایش داده شوند.'
                : 'Clear search or active filters to see all items.'
              : isFa
                ? 'برای بررسی زنده ناهماهنگی بین پنل‌های Rebecca و دیتابیس ربات، اسکن زنده بزنید.'
                : 'Run a live panel scan to check for drift between Rebecca panels and the bot database.'
          }
          action={
            searchQuery || kindFilter !== 'all' || panelFilter ? (
              <Button
                type="button"
                variant="secondary"
                size="xs"
                onClick={() => {
                  setSearchQuery('');
                  setKindFilter('all');
                  setPanelFilter('');
                }}
              >
                {isFa ? 'پاک کردن فیلترها' : 'Reset filters'}
              </Button>
            ) : undefined
          }
        />
      ) : (
        <div className="space-y-2.5">
          {filteredOrphans.map((issue) => {
            const pName = panelNameById.get(issue.panelId) ?? issue.panelId;
            const isRemoteUnbound = issue.kind === 'remote_unbound';
            const isSelected = selectedIds.has(issue.id);
            const isBinding = bindingIssueId === issue.id;
            const isConfirmingDel = confirmDeleteId === issue.id;
            const isInspecting = Boolean(expandedSnapshots[issue.id]);
            const snapEntry = snapshotsById[issue.id];
            const copyKey = `orphan-name-${issue.id}`;

            const bestSuggestion = issue.suggestedOwner ?? snapEntry?.noteSuggestedOwner ?? null;

            return (
              <Card
                key={issue.id}
                plain
                padding="md"
                className={`space-y-3 transition-[border-color] ${
                  isSelected ? 'border-brand/45 bg-brand-soft/15' : ''
                }`}
              >
                {/* Header Row: Checkbox + Username + Copy + Kind Badge */}
                <div className="flex items-start justify-between gap-2">
                  <div className="flex items-start gap-2.5 min-w-0 flex-1">
                    {isActionableTab && (
                      <input
                        type="checkbox"
                        className="rs-checkbox mt-0.5 shrink-0"
                        checked={isSelected}
                        aria-label={issue.configUsername}
                        onChange={() => {
                          setSelectedIds((prev) => {
                            const next = new Set(prev);
                            if (next.has(issue.id)) next.delete(issue.id);
                            else if (next.size < 50) next.add(issue.id);
                            return next;
                          });
                        }}
                      />
                    )}

                    <div className="min-w-0 flex-1 space-y-1">
                      <div className="flex items-center gap-1.5 min-w-0">
                        <bdi
                          dir="ltr"
                          className="font-mono text-[13px] font-semibold text-ink truncate"
                        >
                          {issue.configUsername}
                        </bdi>
                        <button
                          type="button"
                          onClick={async () => {
                            triggerHaptic('light');
                            const ok = await copy(issue.configUsername, copyKey);
                            if (ok) {
                              onNotify(
                                isFa ? 'نام سرویس کپی شد.' : 'Config username copied.',
                                'success'
                              );
                            }
                          }}
                          title={t('common.copy')}
                          aria-label={t('common.copy')}
                          className="w-6 h-6 rounded-full inline-flex items-center justify-center text-ink-muted hover:text-ink hover:bg-surface-2 cursor-pointer shrink-0 transition-colors"
                        >
                          {isCopied(copyKey) ? (
                            <Check className="w-3 h-3 text-ok-fg" />
                          ) : (
                            <Copy className="w-3 h-3" />
                          )}
                        </button>
                      </div>

                      {/* Metadata Line */}
                      <div className="flex items-center gap-x-3 gap-y-0.5 flex-wrap text-[11px] text-ink-muted tnum">
                        <span className="inline-flex items-center gap-1">
                          <Server className="w-3 h-3 opacity-75 shrink-0" />
                          <span className="truncate max-w-[140px]">{pName}</span>
                        </span>
                        <span className="inline-flex items-center gap-1">
                          <Clock className="w-3 h-3 opacity-75 shrink-0" />
                          <span>{formatIsoDate(issue.lastSeenAt)}</span>
                        </span>
                      </div>
                    </div>
                  </div>

                  <Badge
                    variant={isRemoteUnbound ? 'info' : 'warning'}
                    size="xs"
                    dot
                    className="shrink-0"
                  >
                    {isRemoteUnbound
                      ? isFa
                        ? 'روی پنل بدون مالک'
                        : 'Remote Unbound'
                      : isFa
                        ? 'لوکال بدون پنل'
                        : 'Missing Remote'}
                  </Badge>
                </div>

                {/* Owner / Smart Suggestion Strip */}
                {!isRemoteUnbound && issue.localOwnerTelegramId && (
                  <div className="flex items-center gap-2 rounded-ctl border border-line bg-surface-2/80 px-2.5 py-1.5 text-[11px]">
                    <User className="w-3.5 h-3.5 text-ink-muted shrink-0" />
                    <span className="text-ink-muted shrink-0">
                      {isFa ? 'مالک محلی:' : 'Local owner:'}
                    </span>
                    <span className="font-medium text-ink truncate">
                      {formatOrphanUserLabel(issue.localOwner, issue.localOwnerTelegramId)}
                    </span>
                    <bdi dir="ltr" className="ms-auto font-mono text-ink-muted tnum shrink-0">
                      #{formatId(issue.localOwnerTelegramId)}
                    </bdi>
                  </div>
                )}

                {isRemoteUnbound && isActionableTab && bestSuggestion && !isBinding && (
                  <button
                    type="button"
                    onClick={() => openBindPicker(issue, bestSuggestion)}
                    className="w-full flex items-center justify-between gap-2 rounded-ctl border border-brand/25 bg-brand-soft/55 hover:bg-brand-soft px-2.5 py-1.5 text-[11px] text-brand-fg cursor-pointer transition-colors press rs-focus"
                  >
                    <span className="inline-flex items-center gap-1.5 min-w-0 font-medium">
                      <Sparkles className="w-3.5 h-3.5 shrink-0" />
                      <span className="truncate">
                        {isFa ? 'پیشنهاد:' : 'Suggested:'}{' '}
                        <strong className="font-semibold">
                          {formatOrphanUserPrimaryName(bestSuggestion)}
                        </strong>
                      </span>
                      {bestSuggestion.username &&
                        (bestSuggestion.firstName || bestSuggestion.lastName) && (
                          <bdi
                            dir="ltr"
                            className="text-[10.5px] opacity-80 font-mono truncate max-w-[100px] hidden min-[370px]:inline"
                          >
                            @{bestSuggestion.username}
                          </bdi>
                        )}
                    </span>
                    <span className="inline-flex items-center gap-1 font-semibold shrink-0">
                      <Link2 className="w-3 h-3" />
                      <span>{isFa ? 'اتصال سریع' : 'Quick bind'}</span>
                    </span>
                  </button>
                )}

                {/* Expandable Live Panel Snapshot Inspector */}
                {isRemoteUnbound && isInspecting && (
                  <div className="rounded-tile border border-line bg-surface-2/85 p-3 space-y-2.5 text-xs">
                    <div className="flex items-center justify-between gap-2">
                      <span className="inline-flex items-center gap-1.5 text-[11px] font-semibold text-ink-soft">
                        <Activity className="w-3.5 h-3.5 text-brand-fg" />
                        <span>{isFa ? 'وضعیت زنده روی پنل' : 'Live Panel Snapshot'}</span>
                      </span>
                      <button
                        type="button"
                        disabled={snapEntry?.loading}
                        onClick={() => void fetchSnapshot(issue.id, true)}
                        className="inline-flex items-center gap-1 text-[11px] text-brand-fg hover:underline cursor-pointer disabled:opacity-50"
                      >
                        <RefreshCw
                          className={`w-3 h-3 ${snapEntry?.loading ? 'animate-spin' : ''}`}
                        />
                        <span>{isFa ? 'بروزرسانی' : 'Refresh'}</span>
                      </button>
                    </div>

                    {snapEntry?.loading ? (
                      <div className="flex items-center gap-2 py-2 text-[11px] text-ink-muted">
                        <Loader2 className="w-3.5 h-3.5 animate-spin text-brand-fg" />
                        <span>
                          {isFa ? 'در حال استعلام از پنل Rebecca...' : 'Querying remote panel...'}
                        </span>
                      </div>
                    ) : snapEntry?.error ? (
                      <p className="text-[11px] text-danger-fg m-0">{snapEntry.error}</p>
                    ) : !snapEntry?.snapshot ? (
                      <p className="text-[11px] text-ink-muted m-0">
                        {isFa
                          ? 'این کانفیگ در حال حاضر روی پنل یافت نشد (احتمالاً حذف شده). برای همگام‌سازی، اسکن زنده بزنید.'
                          : 'Config no longer exists on the remote panel. Run a live scan to refresh.'}
                      </p>
                    ) : (
                      (() => {
                        const snap = snapEntry.snapshot;
                        const hasLimit = snap.dataLimit !== null && snap.dataLimit > 0;
                        const usagePct = hasLimit
                          ? Math.min(100, Math.round((snap.usedTraffic / snap.dataLimit!) * 100))
                          : 0;
                        return (
                          <div className="space-y-2">
                            <div className="flex items-center justify-between gap-2 flex-wrap">
                              <div className="flex items-center gap-1.5">
                                <Badge variant={remoteStatusVariant(snap.status)} size="xs" dot>
                                  {localizeRemoteStatus(snap.status, isFa)}
                                </Badge>
                                {snap.serviceId !== null && (
                                  <Badge variant="neutral" size="xs" className="tnum">
                                    {isFa
                                      ? `سرویس #${formatNumber(snap.serviceId)}`
                                      : `Service #${snap.serviceId}`}
                                  </Badge>
                                )}
                              </div>
                              <span className="text-[11px] text-ink-muted tnum">
                                {isFa ? 'انقضا:' : 'Expires:'}{' '}
                                <b className="text-ink-soft">
                                  {formatUnixExpire(snap.expire, locale, isFa)}
                                </b>
                              </span>
                            </div>

                            <div className="space-y-1">
                              <div className="flex items-center justify-between text-[11px] tnum">
                                <span className="inline-flex items-center gap-1 text-ink-muted">
                                  <HardDrive className="w-3 h-3" />
                                  <span>{isFa ? 'مصرف ترافیک' : 'Traffic'}</span>
                                </span>
                                <span className="font-semibold text-ink">
                                  {formatBytes(snap.usedTraffic)} /{' '}
                                  {hasLimit
                                    ? formatBytes(snap.dataLimit)
                                    : isFa
                                      ? 'نامحدود'
                                      : 'Unlimited'}
                                </span>
                              </div>
                              {hasLimit && (
                                <ProgressBar
                                  value={usagePct}
                                  tone={
                                    usagePct >= 90 ? 'danger' : usagePct >= 75 ? 'warn' : 'brand'
                                  }
                                  size="sm"
                                />
                              )}
                            </div>

                            <div className="flex items-center justify-between gap-2 flex-wrap text-[11px] text-ink-muted tnum">
                              <span>
                                {isFa ? 'آخرین اتصال:' : 'Last online:'}{' '}
                                <b className="text-ink-soft">
                                  {snap.onlineAt ? formatIsoDate(snap.onlineAt) : '—'}
                                </b>
                              </span>
                              {snap.createdAt && (
                                <span>
                                  {isFa ? 'ایجاد:' : 'Created:'}{' '}
                                  <b className="text-ink-soft">{formatIsoDate(snap.createdAt)}</b>
                                </span>
                              )}
                            </div>

                            {snap.note && (
                              <div className="rounded-ctl bg-surface border border-line/70 px-2.5 py-1.5 text-[11px] text-ink-soft">
                                <span className="text-ink-muted">
                                  {isFa ? 'یادداشت پنل: ' : 'Note: '}
                                </span>
                                <span className="break-words">{snap.note}</span>
                              </div>
                            )}

                            {snapEntry.noteSuggestedOwner && isActionableTab && !isBinding && (
                              <button
                                type="button"
                                onClick={() => openBindPicker(issue, snapEntry.noteSuggestedOwner)}
                                className="inline-flex items-center gap-1.5 rounded-full bg-ok-soft border border-ok/25 text-ok-fg px-2.5 py-1 text-[11px] font-medium cursor-pointer hover:opacity-90"
                              >
                                <UserCheck className="w-3.5 h-3.5" />
                                <span>
                                  {isFa ? 'پیشنهاد از یادداشت:' : 'Found in note:'}{' '}
                                  {formatOrphanUserLabel(snapEntry.noteSuggestedOwner)}
                                </span>
                              </button>
                            )}
                          </div>
                        );
                      })()
                    )}
                  </div>
                )}

                {/* Expandable Smart User Picker for Binding */}
                {isRemoteUnbound && isActionableTab && isBinding && (
                  <div className="rounded-tile border border-brand/30 bg-surface-2/90 p-3 space-y-2.5">
                    <div className="flex items-center justify-between gap-2">
                      <span className="inline-flex items-center gap-1.5 text-xs font-semibold text-brand-fg">
                        <Link2 className="w-3.5 h-3.5" />
                        <span>{isFa ? 'انتخاب کاربر برای اتصال' : 'Select User to Bind'}</span>
                      </span>
                      <button
                        type="button"
                        onClick={() => {
                          setBindingIssueId(null);
                          setSelectedBindUser(null);
                          setBindSearch('');
                        }}
                        aria-label={t('common.close')}
                        className="w-6 h-6 rounded-full inline-flex items-center justify-center text-ink-muted hover:text-ink hover:bg-surface-3 cursor-pointer"
                      >
                        <X className="w-3.5 h-3.5" />
                      </button>
                    </div>

                    {/* Smart Search Input */}
                    <div className="relative">
                      <Search className="w-3.5 h-3.5 text-ink-muted absolute start-3 top-1/2 -translate-y-1/2 pointer-events-none" />
                      <input
                        type="text"
                        value={bindSearch}
                        onChange={(e) => {
                          setBindSearch(e.target.value);
                          setSelectedBindUser(null);
                        }}
                        placeholder={
                          isFa
                            ? 'جستجوی نام، @یوزرنیم یا آیدی عددی تلگرام...'
                            : 'Search name, @username, or Telegram ID...'
                        }
                        className="w-full h-9 ps-8 pe-8 rounded-ctl border border-line bg-surface text-xs text-ink placeholder:text-ink-muted outline-none rs-focus"
                      />
                      {userSearchFetching ? (
                        <Loader2 className="w-3.5 h-3.5 animate-spin text-brand-fg absolute end-2.5 top-1/2 -translate-y-1/2" />
                      ) : bindSearch ? (
                        <button
                          type="button"
                          onClick={() => {
                            setBindSearch('');
                            setSelectedBindUser(null);
                          }}
                          aria-label={t('common.clearSearch')}
                          className="absolute end-1.5 top-1/2 -translate-y-1/2 w-6 h-6 rounded-full inline-flex items-center justify-center text-ink-muted hover:text-ink cursor-pointer"
                        >
                          <X className="w-3 h-3" />
                        </button>
                      ) : null}
                    </div>

                    {/* Selected User Chip */}
                    {selectedBindUser && (
                      <div className="flex items-center justify-between gap-2 rounded-ctl border border-ok/30 bg-ok-soft/60 px-2.5 py-2 text-xs">
                        <div className="flex items-center gap-2 min-w-0">
                          <Avatar
                            name={selectedBindUser.firstName}
                            username={selectedBindUser.username}
                            size="xs"
                            circle
                          />
                          <div className="min-w-0">
                            <div className="font-semibold text-ink truncate">
                              {formatOrphanUserLabel(selectedBindUser)}
                            </div>
                            <bdi dir="ltr" className="text-[10.5px] font-mono text-ok-fg tnum">
                              #{formatId(selectedBindUser.telegramId)}
                            </bdi>
                          </div>
                        </div>
                        <Badge variant="success" size="xs">
                          <Check className="w-3 h-3" />
                          <span>{isFa ? 'انتخاب‌شده' : 'Selected'}</span>
                        </Badge>
                      </div>
                    )}

                    {/* Live Search Results or Empty Hint */}
                    {debouncedBindSearch.length >= 1 &&
                      !selectedBindUser &&
                      (userSearchCandidates.length > 0 ? (
                        <div className="rounded-ctl border border-line bg-surface divide-y divide-line/70 max-h-48 overflow-y-auto">
                          {userSearchCandidates.map((u) => (
                            <button
                              key={u.telegramId}
                              type="button"
                              disabled={u.isBanned}
                              onClick={() => {
                                triggerHaptic('selection');
                                setSelectedBindUser({
                                  telegramId: u.telegramId,
                                  firstName: u.firstName ?? null,
                                  lastName: u.lastName ?? null,
                                  username: u.username ?? null,
                                  isBanned: Boolean(u.isBanned),
                                });
                                setBindSearch(String(u.telegramId));
                              }}
                              className="w-full px-2.5 py-2 flex items-center justify-between gap-2 text-start hover:bg-surface-2 transition-colors cursor-pointer disabled:opacity-45 disabled:cursor-not-allowed"
                            >
                              <div className="flex items-center gap-2 min-w-0">
                                <Avatar name={u.firstName} username={u.username} size="xs" circle />
                                <div className="min-w-0">
                                  <div className="text-xs font-medium text-ink truncate">
                                    {formatOrphanUserLabel(u)}
                                  </div>
                                  <div className="text-[10.5px] text-ink-muted font-mono tnum">
                                    <bdi dir="ltr">#{formatId(u.telegramId)}</bdi>
                                  </div>
                                </div>
                              </div>
                              <div className="flex items-center gap-1 shrink-0">
                                {u.isBanned ? (
                                  <Badge variant="error" size="xs">
                                    {isFa ? 'مسدود' : 'Banned'}
                                  </Badge>
                                ) : (
                                  <Badge variant="neutral" size="xs" className="tnum">
                                    {isFa
                                      ? `${formatNumber(u.activeSubscriptionCount ?? 0)} سرویس`
                                      : `${u.activeSubscriptionCount ?? 0} cfg`}
                                  </Badge>
                                )}
                              </div>
                            </button>
                          ))}
                        </div>
                      ) : !userSearchFetching && !parsedDirectTargetId ? (
                        <p className="text-[11px] text-ink-muted m-0 px-0.5">
                          {isFa
                            ? 'کاربری پیدا نشد. نام، @یوزرنیم یا آیدی عددی تلگرام را بررسی کنید.'
                            : 'No matching users found. Check the name, @username, or Telegram ID.'}
                        </p>
                      ) : null)}

                    <div className="flex items-center justify-end gap-2 pt-0.5">
                      <Button
                        type="button"
                        variant="secondary"
                        size="xs"
                        disabled={resolveMutation.isPending}
                        onClick={() => {
                          setBindingIssueId(null);
                          setSelectedBindUser(null);
                          setBindSearch('');
                        }}
                      >
                        {t('common.cancel')}
                      </Button>
                      <Button
                        type="button"
                        variant="primary"
                        size="xs"
                        loading={
                          resolveMutation.isPending &&
                          resolveMutation.variables?.id === issue.id &&
                          resolveMutation.variables?.action === 'bind'
                        }
                        disabled={!resolvedBindTargetId || isBusy}
                        onClick={() => {
                          if (!resolvedBindTargetId) return;
                          resolveMutation.mutate({
                            id: issue.id,
                            action: 'bind',
                            targetTelegramId: resolvedBindTargetId,
                          });
                        }}
                      >
                        <Link2 className="w-3.5 h-3.5" />
                        <span>
                          {resolvedBindTargetId
                            ? isFa
                              ? `تأیید اتصال به #${formatId(resolvedBindTargetId)}`
                              : `Bind to #${resolvedBindTargetId}`
                            : isFa
                              ? 'تأیید اتصال'
                              : 'Confirm Bind'}
                        </span>
                      </Button>
                    </div>
                  </div>
                )}

                {/* Delete Confirmation OR Action Bar */}
                {isActionableTab ? (
                  isConfirmingDel ? (
                    <div className="flex items-center justify-between gap-2 flex-wrap rounded-ctl border border-danger/30 bg-danger-soft px-3 py-2">
                      <span className="text-[11.5px] text-danger-fg font-medium">
                        {isRemoteUnbound
                          ? isFa
                            ? 'این سرویس برای همیشه از پنل ریموت حذف شود؟'
                            : 'Permanently delete this config from the remote panel?'
                          : isFa
                            ? 'این رکورد محلی از دیتابیس حذف شود؟'
                            : 'Remove this stale local binding from the database?'}
                      </span>
                      <div className="flex items-center gap-1.5 shrink-0">
                        <Button
                          type="button"
                          variant="secondary"
                          size="xs"
                          disabled={resolveMutation.isPending}
                          onClick={() => setConfirmDeleteId(null)}
                        >
                          {t('common.cancel')}
                        </Button>
                        <Button
                          type="button"
                          variant="danger"
                          size="xs"
                          loading={
                            resolveMutation.isPending &&
                            resolveMutation.variables?.id === issue.id &&
                            resolveMutation.variables?.action === 'delete'
                          }
                          onClick={() => resolveMutation.mutate({ id: issue.id, action: 'delete' })}
                        >
                          <Trash2 className="w-3 h-3" />
                          <span>{isFa ? 'تأیید حذف' : 'Confirm Delete'}</span>
                        </Button>
                      </div>
                    </div>
                  ) : (
                    <div className="flex items-center justify-between gap-2 flex-wrap pt-2 border-t border-line/70">
                      <div className="flex items-center gap-1.5 flex-wrap">
                        {isRemoteUnbound && (
                          <>
                            <Button
                              type="button"
                              variant={isBinding ? 'secondary' : 'tonal'}
                              size="xs"
                              disabled={isBusy}
                              onClick={() => openBindPicker(issue)}
                            >
                              <Link2 className="w-3.5 h-3.5" />
                              <span>
                                {isBinding
                                  ? isFa
                                    ? 'بستن انتخابگر'
                                    : 'Close Picker'
                                  : isFa
                                    ? 'اتصال به کاربر'
                                    : 'Bind User'}
                              </span>
                            </Button>

                            <Button
                              type="button"
                              variant="secondary"
                              size="xs"
                              disabled={isBusy}
                              onClick={() => toggleInspect(issue.id)}
                            >
                              <Activity className="w-3.5 h-3.5 text-brand-fg" />
                              <span>
                                {isInspecting
                                  ? isFa
                                    ? 'بستن جزئیات'
                                    : 'Hide Live'
                                  : isFa
                                    ? 'وضعیت زنده'
                                    : 'Inspect'}
                              </span>
                            </Button>
                          </>
                        )}
                      </div>

                      <div className="flex items-center gap-1.5">
                        {orphanStatus === 'open' ? (
                          <Button
                            type="button"
                            variant="secondary"
                            size="xs"
                            disabled={isBusy}
                            loading={
                              resolveMutation.isPending &&
                              resolveMutation.variables?.id === issue.id &&
                              resolveMutation.variables?.action === 'ignore'
                            }
                            onClick={() =>
                              resolveMutation.mutate({ id: issue.id, action: 'ignore' })
                            }
                          >
                            <EyeOff className="w-3.5 h-3.5" />
                            <span>{isFa ? 'نادیده‌گیری' : 'Ignore'}</span>
                          </Button>
                        ) : (
                          <Button
                            type="button"
                            variant="secondary"
                            size="xs"
                            disabled={isBusy}
                            loading={
                              resolveMutation.isPending &&
                              resolveMutation.variables?.id === issue.id &&
                              resolveMutation.variables?.action === 'reopen'
                            }
                            onClick={() =>
                              resolveMutation.mutate({ id: issue.id, action: 'reopen' })
                            }
                          >
                            <RotateCcw className="w-3.5 h-3.5" />
                            <span>{isFa ? 'بازگردانی' : 'Reopen'}</span>
                          </Button>
                        )}

                        <Button
                          type="button"
                          variant="danger"
                          size="xs"
                          disabled={isBusy}
                          onClick={() => {
                            setBindingIssueId(null);
                            setConfirmDeleteId(issue.id);
                          }}
                        >
                          <Trash2 className="w-3.5 h-3.5" />
                          <span>
                            {isRemoteUnbound
                              ? isFa
                                ? 'حذف'
                                : 'Delete'
                              : isFa
                                ? 'حذف رکورد'
                                : 'Remove'}
                          </span>
                        </Button>
                      </div>
                    </div>
                  )
                ) : (
                  <div className="flex items-center justify-between gap-2 pt-2 border-t border-line/70 text-[11px] text-ok-fg tnum">
                    <span className="inline-flex items-center gap-1.5 font-medium">
                      <CheckCircle2 className="w-3.5 h-3.5 shrink-0" />
                      <span>{isFa ? 'حل‌وفصل شده' : 'Resolved'}</span>
                    </span>
                    {issue.resolvedAt && (
                      <span className="text-ink-muted">{formatIsoDate(issue.resolvedAt)}</span>
                    )}
                  </div>
                )}
              </Card>
            );
          })}
        </div>
      )}
    </div>
  );
};
