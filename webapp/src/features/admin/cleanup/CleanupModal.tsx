import React, { useState } from 'react';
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
} from 'lucide-react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { Modal } from '@/shared/components/ui/Modal.js';
import { Button } from '@/shared/components/ui/Button.js';
import { Card } from '@/shared/components/ui/Card.js';
import { Badge } from '@/shared/components/ui/Badge.js';
import { Input, Select } from '@/shared/components/ui/Input.js';
import { IconTile } from '@/shared/components/ui/IconTile.js';
import { useLanguage } from '@/shared/i18n/LanguageContext.js';
import { useFormatters } from '@/shared/hooks/useFormatters.js';
import { api } from '@/shared/lib/api.js';
import { queryKeys } from '@/shared/lib/queryKeys.js';

interface CleanupModalProps {
  isOpen: boolean;
  onClose: () => void;
  onNotify: (msg: string, type?: 'success' | 'error') => void;
}

type CleanupSubTab = 'expired' | 'orphans' | 'manual_review' | 'prune';

export const CleanupModal: React.FC<CleanupModalProps> = ({ isOpen, onClose, onNotify }) => {
  const { locale } = useLanguage();
  const { formatMoney, formatNumber } = useFormatters();
  const queryClient = useQueryClient();
  const isFa = locale === 'fa';

  const [tab, setTab] = useState<CleanupSubTab>('expired');
  // Expired filter state
  const [statuses, setStatuses] = useState<string[]>(['expired', 'limited']);
  const [minDaysExpired, setMinDaysExpired] = useState<string>('7');
  const [panelId, setPanelId] = useState<string>('');
  const [excludeVip, setExcludeVip] = useState<boolean>(true);
  const [verifyLivePanel, setVerifyLivePanel] = useState<boolean>(true);
  const [selectedIds, setSelectedIds] = useState<Set<string>>(new Set());

  // Auto-cleanup settings draft
  const [autoEnabled, setAutoEnabled] = useState<string>('');
  const [graceDays, setGraceDays] = useState<string>('');

  // Orphans state
  const [orphanStatus, setOrphanStatus] = useState<'open' | 'ignored' | 'resolved'>('open');
  const [bindTargets, setBindTargets] = useState<Record<string, string>>({});

  // Data prune result
  const [pruneSummary, setPruneSummary] = useState<Record<string, number> | null>(null);

  const { data: panelsData } = useQuery({
    queryKey: queryKeys.panels,
    queryFn: () => api.getAdminPanels(),
    enabled: isOpen,
    staleTime: 60_000,
  });

  const expiredParams = {
    statuses: statuses.join(','),
    minDaysExpired: Number(minDaysExpired) || 0,
    panelId: panelId || undefined,
    excludeVipGroups: excludeVip,
  };

  const {
    data: previewData,
    isLoading: previewLoading,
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

  const {
    data: manualReviewData,
    isLoading: manualReviewLoading,
    refetch: refetchManualReview,
  } = useQuery({
    queryKey: queryKeys.cleanupManualReview,
    queryFn: () => api.getCleanupManualReview(),
    enabled: isOpen && tab === 'manual_review',
  });

  const executeExpiredMutation = useMutation({
    mutationFn: () =>
      api.executeCleanupExpired({
        configIds: Array.from(selectedIds),
        verifyLivePanel,
      }),
    onSuccess: (res) => {
      setSelectedIds(new Set());
      onNotify(
        isFa
          ? `حذف شد: ${formatNumber(res.deleted)} | رد شد: ${formatNumber(res.skipped)} | خطا: ${formatNumber(res.failed)}`
          : `Deleted: ${res.deleted} | Skipped: ${res.skipped} | Failed: ${res.failed}`,
        res.failed > 0 ? 'error' : 'success'
      );
      void refetchPreview();
    },
    onError: (err) => onNotify(err instanceof Error ? err.message : 'Cleanup failed', 'error'),
  });

  const saveSettingsMutation = useMutation({
    mutationFn: () => {
      const payload: Record<string, string> = {};
      if (autoEnabled) payload.expired_cleanup_enabled = autoEnabled;
      if (graceDays) payload.expired_cleanup_grace_days = graceDays;
      return api.updateCleanupSettings(payload);
    },
    onSuccess: () => {
      onNotify(
        isFa ? 'تنظیمات پاکسازی خودکار ذخیره شد.' : 'Auto-cleanup settings saved.',
        'success'
      );
      void refetchPreview();
    },
    onError: (err) => onNotify(err instanceof Error ? err.message : 'Save failed', 'error'),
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
    onError: (err) => onNotify(err instanceof Error ? err.message : 'Scan failed', 'error'),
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
      onNotify(isFa ? 'مورد Orphan حل‌وفصل شد.' : 'Orphan resolved.', 'success');
      void refetchOrphans();
    },
    onError: (err) => onNotify(err instanceof Error ? err.message : 'Resolve failed', 'error'),
  });

  const resolveManualMutation = useMutation({
    mutationFn: (payload: { intentId: string; resolution: 'complete' | 'refund_release' }) =>
      api.resolveCleanupManualReview(payload.intentId, { resolution: payload.resolution }),
    onSuccess: () => {
      onNotify(isFa ? 'سفارش بررسی دستی حل‌وفصل شد.' : 'Manual review intent resolved.', 'success');
      void refetchManualReview();
    },
    onError: (err) => onNotify(err instanceof Error ? err.message : 'Resolve failed', 'error'),
  });

  const pruneMutation = useMutation({
    mutationFn: () => api.runCleanupDataPrune(),
    onSuccess: (res) => {
      setPruneSummary(res.summary);
      onNotify(
        isFa ? 'پاکسازی جداول عملیاتی با موفقیت انجام شد.' : 'Data pruning finished.',
        'success'
      );
    },
    onError: (err) => onNotify(err instanceof Error ? err.message : 'Prune failed', 'error'),
  });

  const toggleStatus = (st: string) => {
    setStatuses((prev) =>
      prev.includes(st) ? (prev.length > 1 ? prev.filter((x) => x !== st) : prev) : [...prev, st]
    );
  };

  const candidates = previewData?.candidates ?? [];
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
    >
      <div className="space-y-4">
        {/* Sub-tabs */}
        <div className="flex items-center gap-1.5 flex-wrap border-b border-line pb-2">
          {[
            { id: 'expired' as const, fa: 'منقضی / غیرفعال', en: 'Expired', icon: Trash2 },
            { id: 'orphans' as const, fa: 'کانفیگ‌های Orphan', en: 'Orphans', icon: Puzzle },
            {
              id: 'manual_review' as const,
              fa: `بررسی دستی (${formatNumber(manualIntents.length)})`,
              en: `Manual Review (${manualIntents.length})`,
              icon: AlertTriangle,
            },
            { id: 'prune' as const, fa: 'پاکسازی دیتابیس', en: 'DB Prune', icon: Database },
          ].map((item) => {
            const Icon = item.icon;
            return (
              <Button
                key={item.id}
                variant={tab === item.id ? 'primary' : 'secondary'}
                size="xs"
                onClick={() => setTab(item.id)}
              >
                <Icon className="w-3.5 h-3.5" />
                <span>{isFa ? item.fa : item.en}</span>
              </Button>
            );
          })}
        </div>

        {/* Tab 1: Expired / Inactive */}
        {tab === 'expired' && (
          <div className="space-y-3">
            <Card padding="md" className="space-y-3">
              <div className="flex items-center gap-3 flex-wrap">
                {(['expired', 'limited', 'disabled', 'on_hold'] as const).map((st) => (
                  <label
                    key={st}
                    className="inline-flex items-center gap-1.5 text-xs text-ink cursor-pointer"
                  >
                    <input
                      type="checkbox"
                      checked={statuses.includes(st)}
                      onChange={() => toggleStatus(st)}
                    />
                    <span>{st}</span>
                  </label>
                ))}
              </div>
              <div className="grid grid-cols-1 sm:grid-cols-3 gap-2.5 items-end">
                <div className="space-y-1">
                  <label className="text-[11px] text-ink-muted block">
                    {isFa ? 'حداقل روز پس از انقضا' : 'Min days expired'}
                  </label>
                  <Input
                    type="number"
                    min={0}
                    dir="ltr"
                    value={minDaysExpired}
                    onChange={(e) => setMinDaysExpired(e.target.value)}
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
                <label className="inline-flex items-center gap-1.5 text-xs text-ink cursor-pointer pb-2">
                  <input
                    type="checkbox"
                    checked={excludeVip}
                    onChange={(e) => setExcludeVip(e.target.checked)}
                  />
                  <span>{isFa ? 'محافظت از گروه‌های VIP' : 'Exclude VIP groups'}</span>
                </label>
              </div>
              <div className="flex items-center justify-between gap-2 flex-wrap pt-2 border-t border-line">
                <label className="inline-flex items-center gap-1.5 text-xs text-ok-fg font-medium cursor-pointer">
                  <input
                    type="checkbox"
                    checked={verifyLivePanel}
                    onChange={(e) => setVerifyLivePanel(e.target.checked)}
                  />
                  <span>
                    {isFa
                      ? 'بررسی زنده روی پنل قبل از حذف (تضمین عدم حذف فعال)'
                      : 'Verify live panel status before deleting'}
                  </span>
                </label>
                <div className="flex items-center gap-1.5">
                  <Button variant="secondary" size="xs" onClick={() => void refetchPreview()}>
                    <RefreshCw className="w-3.5 h-3.5" />
                    <span>{isFa ? 'پیش‌نمایش' : 'Preview'}</span>
                  </Button>
                  <Button
                    variant="danger"
                    size="xs"
                    disabled={selectedIds.size === 0 || executeExpiredMutation.isPending}
                    onClick={() => executeExpiredMutation.mutate()}
                  >
                    <Trash2 className="w-3.5 h-3.5" />
                    <span>
                      {isFa
                        ? `حذف انتخاب‌شده‌ها (${formatNumber(selectedIds.size)})`
                        : `Delete Selected (${selectedIds.size})`}
                    </span>
                  </Button>
                </div>
              </div>
            </Card>

            {/* Candidates List */}
            <div className="space-y-1.5">
              <div className="flex items-center justify-between px-1">
                <span className="text-xs text-ink-muted">
                  {isFa
                    ? `${formatNumber(candidates.length)} کاندیدا یافت شد`
                    : `${candidates.length} candidates found`}
                </span>
                {candidates.length > 0 && (
                  <button
                    type="button"
                    onClick={toggleSelectAll}
                    className="text-xs text-brand-fg hover:underline cursor-pointer"
                  >
                    {selectedIds.size === candidates.length
                      ? isFa
                        ? 'لغو انتخاب همه'
                        : 'Deselect all'
                      : isFa
                        ? 'انتخاب همه'
                        : 'Select all'}
                  </button>
                )}
              </div>
              {previewLoading ? (
                <p className="text-xs text-ink-muted text-center py-4">...</p>
              ) : candidates.length === 0 ? (
                <p className="text-xs text-ink-muted text-center py-4">
                  {isFa ? 'موردی با این فیلتر یافت نشد.' : 'No matching configs.'}
                </p>
              ) : (
                <div className="max-h-60 overflow-y-auto space-y-1.5">
                  {candidates.map((c) => {
                    const checked = selectedIds.has(c.id);
                    return (
                      <label
                        key={c.id}
                        className="flex items-center justify-between gap-2 rounded-ctl border border-line bg-surface-2 px-3 py-2 cursor-pointer"
                      >
                        <div className="flex items-center gap-2 min-w-0">
                          <input
                            type="checkbox"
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
                            <div
                              dir="ltr"
                              className="text-xs font-mono font-semibold text-ink truncate"
                            >
                              {c.configUsername}
                            </div>
                            <div className="text-[11px] text-ink-muted">
                              TG: {c.telegramId} • {c.panelId}
                              {c.daysExpired !== null ? ` • ${c.daysExpired}d` : ''}
                            </div>
                          </div>
                        </div>
                        <Badge variant="warning" size="xs">
                          {c.panelStatus ?? 'unknown'}
                        </Badge>
                      </label>
                    );
                  })}
                </div>
              )}
            </div>

            {/* Auto-cleanup quick settings */}
            <Card padding="md" className="space-y-2">
              <span className="text-xs font-semibold text-ink block">
                {isFa ? 'تنظیمات پاکسازی خودکار زمان‌بندی‌شده' : 'Scheduled Auto-Cleanup Settings'}
              </span>
              <div className="grid grid-cols-1 sm:grid-cols-3 gap-2 items-end">
                <Select
                  compact
                  value={autoEnabled || previewData?.settings?.expired_cleanup_enabled || 'false'}
                  onChange={(e) => setAutoEnabled(e.target.value)}
                >
                  <option value="true">{isFa ? 'فعال' : 'Enabled'}</option>
                  <option value="false">{isFa ? 'غیرفعال' : 'Disabled'}</option>
                </Select>
                <Input
                  type="number"
                  min={1}
                  dir="ltr"
                  value={graceDays || previewData?.settings?.expired_cleanup_grace_days || '14'}
                  onChange={(e) => setGraceDays(e.target.value)}
                  placeholder="Grace days"
                />
                <Button
                  variant="secondary"
                  size="sm"
                  disabled={saveSettingsMutation.isPending}
                  onClick={() => saveSettingsMutation.mutate()}
                >
                  <Save className="w-3.5 h-3.5" />
                  <span>{isFa ? 'ذخیره تنظیمات' : 'Save Settings'}</span>
                </Button>
              </div>
            </Card>
          </div>
        )}

        {/* Tab 2: Orphans */}
        {tab === 'orphans' && (
          <div className="space-y-3">
            <div className="flex items-center justify-between gap-2 flex-wrap">
              <div className="flex items-center gap-1.5">
                {(['open', 'ignored', 'resolved'] as const).map((st) => (
                  <Button
                    key={st}
                    variant={orphanStatus === st ? 'primary' : 'secondary'}
                    size="xs"
                    onClick={() => setOrphanStatus(st)}
                  >
                    {st}
                  </Button>
                ))}
              </div>
              <Button
                variant="primary"
                size="xs"
                disabled={scanOrphansMutation.isPending}
                onClick={() => scanOrphansMutation.mutate()}
              >
                <RefreshCw className="w-3.5 h-3.5" />
                <span>{isFa ? 'اسکن زنده پنل‌ها' : 'Scan Panels Now'}</span>
              </Button>
            </div>

            {orphansLoading ? (
              <p className="text-xs text-ink-muted text-center py-6">...</p>
            ) : orphans.length === 0 ? (
              <p className="text-xs text-ink-muted text-center py-6">
                {isFa ? 'مورد Orphan یافت نشد.' : 'No orphan issues found.'}
              </p>
            ) : (
              <div className="space-y-2 max-h-80 overflow-y-auto">
                {orphans.map((issue) => {
                  const targetInput =
                    bindTargets[issue.id] ??
                    (issue.suggestedOwnerTelegramId ? String(issue.suggestedOwnerTelegramId) : '');
                  return (
                    <Card key={issue.id} padding="md" className="space-y-2">
                      <div className="flex items-center justify-between gap-2 flex-wrap">
                        <div className="min-w-0">
                          <div dir="ltr" className="text-xs font-mono font-semibold text-ink">
                            {issue.configUsername}
                          </div>
                          <div className="text-[11px] text-ink-muted">
                            {issue.panelId} • {issue.kind}
                            {issue.localOwnerTelegramId
                              ? ` • TG: ${issue.localOwnerTelegramId}`
                              : ''}
                          </div>
                        </div>
                        <Badge
                          variant={issue.kind === 'remote_unbound' ? 'info' : 'warning'}
                          size="xs"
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
                          {issue.kind === 'remote_unbound' && (
                            <>
                              <Input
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
                                variant="primary"
                                size="xs"
                                disabled={!Number(targetInput) || resolveOrphanMutation.isPending}
                                onClick={() =>
                                  resolveOrphanMutation.mutate({
                                    id: issue.id,
                                    action: 'bind',
                                    targetTelegramId: Number(targetInput),
                                  })
                                }
                              >
                                <Link2 className="w-3 h-3" />
                                <span>{isFa ? 'اتصال به کاربر' : 'Bind'}</span>
                              </Button>
                            </>
                          )}
                          <Button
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
                          <Button
                            variant="danger"
                            size="xs"
                            disabled={resolveOrphanMutation.isPending}
                            onClick={() =>
                              resolveOrphanMutation.mutate({ id: issue.id, action: 'delete' })
                            }
                          >
                            <Trash2 className="w-3 h-3" />
                            <span>{isFa ? 'حذف' : 'Delete'}</span>
                          </Button>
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
              <p className="text-xs text-ink-muted text-center py-6">...</p>
            ) : manualIntents.length === 0 ? (
              <p className="text-xs text-ink-muted text-center py-6">
                {isFa
                  ? 'هیچ سفارش معلق نیازمند بررسی دستی وجود ندارد.'
                  : 'No orders require manual review.'}
              </p>
            ) : (
              manualIntents.map((intent) => (
                <Card key={intent.id} padding="md" className="space-y-2">
                  <div className="flex items-center justify-between gap-2 flex-wrap">
                    <div className="space-y-0.5">
                      <div className="text-xs font-semibold text-ink">
                        TG: {intent.telegramId} • {formatMoney(intent.amount)}{' '}
                        {isFa ? 'تومان' : 'Toman'}
                      </div>
                      <div className="text-[11px] text-ink-muted font-mono">
                        {intent.type} • {intent.configUsername ?? '—'} • retries:{' '}
                        {intent.retryCount}
                      </div>
                    </div>
                    <Badge variant="error" size="xs">
                      needs_manual_review
                    </Badge>
                  </div>
                  {intent.errorMessage && (
                    <p className="text-[11px] text-danger-fg m-0">{intent.errorMessage}</p>
                  )}
                  <div className="flex items-center justify-end gap-2">
                    <Button
                      variant="secondary"
                      size="xs"
                      disabled={resolveManualMutation.isPending}
                      onClick={() =>
                        resolveManualMutation.mutate({
                          intentId: intent.id,
                          resolution: 'refund_release',
                        })
                      }
                    >
                      <span>{isFa ? 'بازگشت وجه و آزادسازی' : 'Refund & Release'}</span>
                    </Button>
                    <Button
                      variant="primary"
                      size="xs"
                      disabled={resolveManualMutation.isPending}
                      onClick={() =>
                        resolveManualMutation.mutate({
                          intentId: intent.id,
                          resolution: 'complete',
                        })
                      }
                    >
                      <CheckCircle2 className="w-3.5 h-3.5" />
                      <span>{isFa ? 'تکمیل سفارش' : 'Mark Completed'}</span>
                    </Button>
                  </div>
                </Card>
              ))
            )}
          </div>
        )}

        {/* Tab 4: Manual DB Data Pruning */}
        {tab === 'prune' && (
          <Card padding="md" className="space-y-3">
            <p className="text-xs text-ink-muted m-0 leading-relaxed">
              {isFa
                ? 'با اجرای این عملیات، رکوردهای منقضی و قدیمی جداول عملیاتی (لاگ‌های تحویل اعلان، نشست‌های قدیمی، سفارش‌های منقضی و...) مطابق سیاست نگهداری پاکسازی می‌شوند.'
                : 'Runs the database retention sweeper immediately to prune expired operational rows (notification logs, stale sessions, expired checkouts, etc.).'}
            </p>
            <Button
              variant="primary"
              size="sm"
              disabled={pruneMutation.isPending}
              onClick={() => pruneMutation.mutate()}
            >
              <Database className="w-4 h-4" />
              <span>{isFa ? 'اجرای پاکسازی دستی دیتابیس' : 'Run Data Pruning Now'}</span>
            </Button>
            {pruneSummary && (
              <div className="rounded-ctl border border-line bg-surface-2 p-3 space-y-1">
                {Object.entries(pruneSummary).map(([table, count]) => (
                  <div key={table} className="flex items-center justify-between text-xs">
                    <span className="font-mono text-ink-muted">{table}</span>
                    <span className="font-semibold tnum text-ink">{formatNumber(count)}</span>
                  </div>
                ))}
              </div>
            )}
          </Card>
        )}
      </div>
    </Modal>
  );
};
