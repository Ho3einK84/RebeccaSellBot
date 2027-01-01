import '../registerAdminLocale.js';
import React, { useState } from 'react';
import {
  Flame,
  Plus,
  Edit3,
  Trash2,
  Clock,
  Tag,
  Package,
  Globe,
  Save,
  ArrowRight,
  CalendarClock,
} from 'lucide-react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { Modal } from '@/shared/components/ui/Modal.js';
import { Button } from '@/shared/components/ui/Button.js';
import { Card } from '@/shared/components/ui/Card.js';
import { Badge, type BadgeVariant } from '@/shared/components/ui/Badge.js';
import { IconTile } from '@/shared/components/ui/IconTile.js';
import { Switch } from '@/shared/components/ui/Switch.js';
import { Input, Select } from '@/shared/components/ui/Input.js';
import { EmptyState } from '@/shared/components/ui/EmptyState.js';
import { AlertBanner } from '@/shared/components/ui/AlertBanner.js';
import { SkeletonList } from '@/shared/components/ui/Skeleton.js';
import { useLanguage } from '@/shared/i18n/LanguageContext.js';
import { useFormatters } from '@/shared/hooks/useFormatters.js';
import { api } from '@/shared/lib/api.js';
import { queryKeys } from '@/shared/lib/queryKeys.js';
import { normalizeInputDigits } from '@/shared/lib/formatters.js';
import type {
  AdminCatalogDiscountDto,
  AdminCatalogDiscountScope,
  AdminCatalogDiscountStatus,
  AdminCatalogDiscountType,
} from '@/shared/types/admin.js';

interface DiscountsModalProps {
  isOpen: boolean;
  onClose: () => void;
  onNotify: (message: string, type?: 'success' | 'error') => void;
}

function toLocalDateTimeInput(iso: string | null | undefined): string {
  if (!iso) return '';
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return '';
  const pad = (n: number) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}T${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

function parsePositiveInt(raw: string): number | null {
  const cleaned = normalizeInputDigits(raw).replace(/,/gu, '').trim();
  if (!cleaned) return null;
  const num = Number(cleaned);
  if (!Number.isSafeInteger(num) || num <= 0) return null;
  return num;
}

export const DiscountsModal: React.FC<DiscountsModalProps> = ({ isOpen, onClose, onNotify }) => {
  const { t, locale } = useLanguage();
  const percentSign = locale === 'fa' ? '٪' : '%';
  const { formatNumber, formatMoney, formatIsoDate } = useFormatters();
  const queryClient = useQueryClient();

  const [editing, setEditing] = useState<AdminCatalogDiscountDto | 'new' | null>(null);
  const [confirmDeleteId, setConfirmDeleteId] = useState<string | null>(null);

  // Form state
  const [title, setTitle] = useState('');
  const [scope, setScope] = useState<AdminCatalogDiscountScope>('all');
  const [targetId, setTargetId] = useState('');
  const [discountType, setDiscountType] = useState<AdminCatalogDiscountType>('percent');
  const [valueInput, setValueInput] = useState('15');
  const [maxCapInput, setMaxCapInput] = useState('');
  const [startsAtInput, setStartsAtInput] = useState('');
  const [expiresAtInput, setExpiresAtInput] = useState('');
  const [active, setActive] = useState(true);
  const [formError, setFormError] = useState<string | null>(null);

  const { data, isLoading, isError, refetch } = useQuery({
    queryKey: queryKeys.discounts,
    queryFn: () => api.getAdminDiscounts(),
    enabled: isOpen,
    staleTime: 20_000,
  });

  const invalidateDiscounts = () => {
    void queryClient.invalidateQueries({ queryKey: queryKeys.discounts });
    void queryClient.invalidateQueries({ queryKey: queryKeys.modulesSummary });
    void queryClient.invalidateQueries({ queryKey: ['admin', 'packages'] });
  };

  const createMutation = useMutation({
    mutationFn: api.createAdminDiscount,
    onSuccess: () => {
      invalidateDiscounts();
      setEditing(null);
      setFormError(null);
      onNotify(t('admin.discounts.createdNotify'), 'success');
    },
    onError: (err: Error) => {
      setFormError(err.message || t('common.error'));
    },
  });

  const updateMutation = useMutation({
    mutationFn: ({
      id,
      payload,
    }: {
      id: string;
      payload: Parameters<typeof api.updateAdminDiscount>[1];
    }) => api.updateAdminDiscount(id, payload),
    onSuccess: () => {
      invalidateDiscounts();
      setEditing(null);
      setFormError(null);
      onNotify(t('admin.discounts.updatedNotify'), 'success');
    },
    onError: (err: Error) => {
      if (editing) {
        setFormError(err.message || t('common.error'));
      } else {
        onNotify(err.message || t('common.error'), 'error');
      }
    },
  });

  const deleteMutation = useMutation({
    mutationFn: (id: string) => api.deleteAdminDiscount(id),
    onSuccess: () => {
      invalidateDiscounts();
      setConfirmDeleteId(null);
      onNotify(t('admin.discounts.deletedNotify'), 'success');
    },
    onError: (err: Error) => {
      setConfirmDeleteId(null);
      onNotify(err.message || t('common.error'), 'error');
    },
  });

  if (!isOpen) return null;

  const discounts = data?.discounts ?? [];
  const summary = data?.summary;
  const categories = data?.targets.categories ?? [];
  const packages = data?.targets.packages ?? [];

  const statusBadge = (
    status: AdminCatalogDiscountStatus
  ): { label: string; variant: BadgeVariant; dot?: boolean } => {
    switch (status) {
      case 'active':
        return { label: t('admin.discounts.statusActive'), variant: 'success', dot: true };
      case 'scheduled':
        return { label: t('admin.discounts.statusScheduled'), variant: 'info', dot: true };
      case 'expired':
        return { label: t('admin.discounts.statusExpired'), variant: 'warning' };
      default:
        return { label: t('admin.discounts.statusInactive'), variant: 'neutral' };
    }
  };

  const openNewForm = () => {
    setFormError(null);
    setTitle('');
    setScope('all');
    setTargetId('');
    setDiscountType('percent');
    setValueInput('15');
    setMaxCapInput('');
    const now = new Date();
    setStartsAtInput(toLocalDateTimeInput(now.toISOString()));
    setExpiresAtInput(toLocalDateTimeInput(new Date(now.getTime() + 72 * 3_600_000).toISOString()));
    setActive(true);
    setEditing('new');
  };

  const openEditForm = (item: AdminCatalogDiscountDto) => {
    setFormError(null);
    setTitle(item.title);
    setScope(item.scope);
    setTargetId(item.targetId ?? '');
    setDiscountType(item.discountType);
    setValueInput(String(item.value));
    setMaxCapInput(item.maxDiscountAmount ? String(item.maxDiscountAmount) : '');
    setStartsAtInput(toLocalDateTimeInput(item.startsAt));
    setExpiresAtInput(toLocalDateTimeInput(item.expiresAt));
    setActive(item.active);
    setEditing(item);
  };

  const handleScopeChange = (nextScope: AdminCatalogDiscountScope) => {
    setScope(nextScope);
    if (nextScope === 'all') {
      setTargetId('');
    } else if (nextScope === 'category') {
      setTargetId(categories[0]?.id ?? '');
    } else if (nextScope === 'package') {
      setTargetId(packages[0]?.id ?? '');
    }
  };

  const applyQuickDuration = (hours: number | null) => {
    const now = new Date();
    setStartsAtInput(toLocalDateTimeInput(now.toISOString()));
    if (hours === null) {
      setExpiresAtInput('');
    } else {
      setExpiresAtInput(
        toLocalDateTimeInput(new Date(now.getTime() + hours * 3_600_000).toISOString())
      );
    }
  };

  const handleSubmit = (e: React.FormEvent) => {
    e.preventDefault();
    setFormError(null);
    const trimmedTitle = title.trim();
    if (!trimmedTitle) {
      setFormError(t('admin.discounts.validationTitleRequired'));
      return;
    }
    if (scope !== 'all' && !targetId.trim()) {
      setFormError(t('admin.discounts.validationTargetRequired'));
      return;
    }
    const parsedVal = parsePositiveInt(valueInput);
    if (!parsedVal || (discountType === 'percent' && parsedVal > 100)) {
      setFormError(t('admin.discounts.validationValueInvalid'));
      return;
    }
    const parsedMaxCap =
      discountType === 'percent' && maxCapInput.trim() ? parsePositiveInt(maxCapInput) : null;
    if (discountType === 'percent' && maxCapInput.trim() && parsedMaxCap === null) {
      setFormError(t('admin.discounts.validationValueInvalid'));
      return;
    }

    const startsDate = startsAtInput.trim() ? new Date(startsAtInput) : new Date();
    const expiresDate = expiresAtInput.trim() ? new Date(expiresAtInput) : null;
    if (
      Number.isNaN(startsDate.getTime()) ||
      (expiresDate &&
        (Number.isNaN(expiresDate.getTime()) || expiresDate.getTime() <= startsDate.getTime()))
    ) {
      setFormError(t('admin.discounts.validationWindowInvalid'));
      return;
    }

    const payload = {
      title: trimmedTitle,
      scope,
      targetId: scope === 'all' ? null : targetId.trim(),
      discountType,
      value: parsedVal,
      maxDiscountAmount: parsedMaxCap,
      startsAt: startsDate.toISOString(),
      expiresAt: expiresDate ? expiresDate.toISOString() : null,
      active,
    };

    if (editing === 'new') {
      createMutation.mutate(payload);
    } else if (editing) {
      updateMutation.mutate({ id: editing.id, payload });
    }
  };

  const renderScopeLabel = (item: AdminCatalogDiscountDto): string => {
    if (item.scope === 'all') return t('admin.discounts.scopeAll');
    if (item.scope === 'category') {
      return `${t('admin.discounts.scopeCategory')}: ${item.targetName ?? item.targetId ?? ''}`;
    }
    return `${t('admin.discounts.scopePackage')}: ${item.targetName ?? item.targetId ?? ''}`;
  };

  const scopeOptions: Array<{
    id: AdminCatalogDiscountScope;
    label: string;
    icon: React.ComponentType<{ className?: string }>;
  }> = [
    { id: 'all', label: t('admin.discounts.scopeAll'), icon: Globe },
    { id: 'category', label: t('admin.discounts.scopeCategory'), icon: Tag },
    { id: 'package', label: t('admin.discounts.scopePackage'), icon: Package },
  ];

  const isSaving = createMutation.isPending || updateMutation.isPending;

  return (
    <Modal
      isOpen={isOpen}
      onClose={onClose}
      busy={isSaving}
      maxWidth="2xl"
      title={t('admin.discounts.title')}
      subtitle={t('admin.discounts.subtitle')}
      icon={
        <IconTile tone="warn" size="sm">
          <Flame />
        </IconTile>
      }
      footer={
        !(isError && !data) && editing ? (
          <div className="flex items-center gap-2.5">
            <Button
              type="button"
              variant="secondary"
              className="flex-1"
              disabled={isSaving}
              onClick={() => setEditing(null)}
            >
              {t('common.cancel')}
            </Button>
            <Button
              type="submit"
              form="admin-discount-form"
              variant="primary"
              className="flex-1"
              loading={isSaving}
              disabled={isSaving}
              icon={<Save className="w-3.5 h-3.5" />}
            >
              <span>
                {editing === 'new' ? t('admin.discounts.createBtn') : t('admin.discounts.saveBtn')}
              </span>
            </Button>
          </div>
        ) : undefined
      }
    >
      <div className="space-y-4">
        {isError && !data ? (
          <AlertBanner
            tone="danger"
            action={
              <Button type="button" size="xs" variant="secondary" onClick={() => void refetch()}>
                {t('common.retry')}
              </Button>
            }
          >
            {t('common.networkError')}
          </AlertBanner>
        ) : editing ? (
          /* Create / Edit Campaign Form */
          <form id="admin-discount-form" onSubmit={handleSubmit} className="space-y-3.5">
            <div className="flex items-center justify-between gap-2">
              <Button
                type="button"
                size="sm"
                variant="secondary"
                disabled={isSaving}
                onClick={() => setEditing(null)}
              >
                <ArrowRight className="w-3.5 h-3.5 ltr:rotate-180" />
                <span>{t('common.back')}</span>
              </Button>
              <span className="text-xs font-semibold text-ink">
                {editing === 'new'
                  ? t('admin.discounts.createTitle')
                  : t('admin.discounts.editTitle')}
              </span>
            </div>

            {formError && <AlertBanner tone="danger">{formError}</AlertBanner>}

            <label className="space-y-1 text-xs block">
              <span className="font-medium text-ink-soft">{t('admin.discounts.titleLabel')}</span>
              <Input
                value={title}
                onChange={(e) => setTitle(e.target.value)}
                placeholder={t('admin.discounts.titlePlaceholder')}
                required
              />
            </label>

            {/* Visual Scope Picker (no manual ID typing) */}
            <div className="space-y-1.5">
              <span className="text-xs font-medium text-ink-soft block">
                {t('admin.discounts.scopeLabel')}
              </span>
              <div className="grid grid-cols-3 gap-2">
                {scopeOptions.map((opt) => {
                  const Icon = opt.icon;
                  const selected = scope === opt.id;
                  return (
                    <button
                      key={opt.id}
                      type="button"
                      onClick={() => handleScopeChange(opt.id)}
                      aria-pressed={selected}
                      className={`flex flex-col items-center justify-center gap-1 rounded-ctl border px-2 py-2.5 text-xs font-medium transition-colors cursor-pointer press rs-focus ${
                        selected
                          ? 'bg-brand-soft border-brand/45 text-brand-fg font-semibold'
                          : 'bg-surface border-line text-ink-soft hover:border-line-strong hover:text-ink'
                      }`}
                    >
                      <Icon className="w-4 h-4 shrink-0" />
                      <span className="truncate max-w-full">{opt.label}</span>
                    </button>
                  );
                })}
              </div>
            </div>

            {scope === 'category' && (
              <label className="space-y-1 text-xs block">
                <span className="font-medium text-ink-soft">
                  {t('admin.discounts.targetCategoryLabel')}
                </span>
                {categories.length === 0 ? (
                  <AlertBanner tone="warn">{t('admin.discounts.noTargetsHint')}</AlertBanner>
                ) : (
                  <Select value={targetId} onChange={(e) => setTargetId(e.target.value)}>
                    {targetId && !categories.some((cat) => cat.id === targetId) && (
                      <option value={targetId}>
                        {editing !== 'new' && editing?.targetId === targetId
                          ? (editing.targetName ?? targetId)
                          : targetId}
                      </option>
                    )}
                    {categories.map((cat) => (
                      <option key={cat.id} value={cat.id}>
                        {cat.name}
                      </option>
                    ))}
                  </Select>
                )}
              </label>
            )}

            {scope === 'package' && (
              <label className="space-y-1 text-xs block">
                <span className="font-medium text-ink-soft">
                  {t('admin.discounts.targetPackageLabel')}
                </span>
                {packages.length === 0 ? (
                  <AlertBanner tone="warn">{t('admin.discounts.noTargetsHint')}</AlertBanner>
                ) : (
                  <Select value={targetId} onChange={(e) => setTargetId(e.target.value)}>
                    {targetId && !packages.some((pkg) => pkg.id === targetId) && (
                      <option value={targetId}>
                        {editing !== 'new' && editing?.targetId === targetId
                          ? (editing.targetName ?? targetId)
                          : targetId}
                      </option>
                    )}
                    {packages.map((pkg) => (
                      <option key={pkg.id} value={pkg.id}>
                        {pkg.name} ({formatNumber(pkg.gbAmount)} GB · {formatMoney(pkg.price)}{' '}
                        {t('common.currency')})
                      </option>
                    ))}
                  </Select>
                )}
              </label>
            )}

            {/* Value & Type */}
            <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
              <label className="space-y-1 text-xs">
                <span className="font-medium text-ink-soft">
                  {t('admin.discounts.discountTypeLabel')}
                </span>
                <Select
                  value={discountType}
                  onChange={(e) => setDiscountType(e.target.value as AdminCatalogDiscountType)}
                >
                  <option value="percent">{t('admin.discounts.typePercent')}</option>
                  <option value="fixed">{t('admin.discounts.typeFixed')}</option>
                </Select>
              </label>

              <label className="space-y-1 text-xs">
                <span className="font-medium text-ink-soft">
                  {discountType === 'percent'
                    ? t('admin.discounts.valuePercentLabel')
                    : t('admin.discounts.valueFixedLabel')}
                </span>
                <Input
                  inputMode="numeric"
                  dir="ltr"
                  value={valueInput}
                  onChange={(e) => setValueInput(normalizeInputDigits(e.target.value))}
                  required
                />
              </label>

              {discountType === 'percent' && (
                <label className="space-y-1 text-xs sm:col-span-2">
                  <span className="font-medium text-ink-soft">
                    {t('admin.discounts.maxCapLabel')}
                  </span>
                  <Input
                    inputMode="numeric"
                    dir="ltr"
                    value={maxCapInput}
                    onChange={(e) => setMaxCapInput(normalizeInputDigits(e.target.value))}
                  />
                </label>
              )}
            </div>

            {/* Schedule & Quick Presets */}
            <Card subCard padding="sm" className="space-y-2.5">
              <div className="flex items-center gap-1.5 text-xs font-semibold text-ink">
                <CalendarClock className="w-3.5 h-3.5 text-brand-fg" />
                <span>{t('admin.discounts.scheduleTitle')}</span>
              </div>

              <div className="space-y-1.5">
                <span className="text-[11px] text-ink-muted block">
                  {t('admin.discounts.quickDurationLabel')}
                </span>
                <div className="flex items-center gap-1.5 flex-wrap">
                  {[
                    { h: 24, label: t('admin.discounts.preset24h') },
                    { h: 72, label: t('admin.discounts.preset3d') },
                    { h: 168, label: t('admin.discounts.preset7d') },
                    { h: 720, label: t('admin.discounts.preset30d') },
                    { h: null, label: t('admin.discounts.presetNoExpiry') },
                  ].map((preset) => (
                    <button
                      key={preset.label}
                      type="button"
                      onClick={() => applyQuickDuration(preset.h)}
                      className="h-7 px-2.5 rounded-full text-[11px] bg-surface border border-line text-ink-soft hover:border-brand/40 hover:text-ink cursor-pointer press"
                    >
                      {preset.label}
                    </button>
                  ))}
                </div>
              </div>

              <div className="grid grid-cols-1 sm:grid-cols-2 gap-2.5">
                <label className="space-y-1 text-xs">
                  <span className="font-medium text-ink-soft">
                    {t('admin.discounts.startsAtLabel')}
                  </span>
                  <Input
                    type="datetime-local"
                    dir="ltr"
                    value={startsAtInput}
                    onChange={(e) => setStartsAtInput(e.target.value)}
                  />
                </label>
                <label className="space-y-1 text-xs">
                  <span className="font-medium text-ink-soft">
                    {t('admin.discounts.expiresAtLabel')}
                  </span>
                  <Input
                    type="datetime-local"
                    dir="ltr"
                    value={expiresAtInput}
                    onChange={(e) => setExpiresAtInput(e.target.value)}
                  />
                </label>
              </div>
            </Card>

            <Card subCard padding="sm" className="flex items-center justify-between gap-3">
              <span className="text-xs font-medium text-ink">
                {t('admin.discounts.activeToggleLabel')}
              </span>
              <Switch checked={active} onChange={setActive} />
            </Card>
          </form>
        ) : (
          /* Campaign List View */
          <>
            <div className="grid grid-cols-3 gap-2">
              <Card subCard padding="sm" className="text-center space-y-0.5">
                <div className="text-[11px] text-ink-muted">{t('admin.discounts.kpiActive')}</div>
                <div className="text-base font-bold text-ok-fg tnum">
                  {formatNumber(summary?.activeCount ?? 0)}
                </div>
              </Card>
              <Card subCard padding="sm" className="text-center space-y-0.5">
                <div className="text-[11px] text-ink-muted">
                  {t('admin.discounts.kpiScheduled')}
                </div>
                <div className="text-base font-bold text-info-fg tnum">
                  {formatNumber(summary?.scheduledCount ?? 0)}
                </div>
              </Card>
              <Card subCard padding="sm" className="text-center space-y-0.5">
                <div className="text-[11px] text-ink-muted">{t('admin.discounts.kpiTotal')}</div>
                <div className="text-base font-bold text-ink tnum">
                  {formatNumber(summary?.totalCount ?? 0)}
                </div>
              </Card>
            </div>

            <div className="flex items-center justify-end">
              <Button size="sm" variant="primary" onClick={openNewForm}>
                <Plus className="w-3.5 h-3.5" />
                <span>{t('admin.discounts.newCampaignBtn')}</span>
              </Button>
            </div>

            {isLoading ? (
              <SkeletonList count={3} />
            ) : discounts.length === 0 ? (
              <EmptyState
                icon={<Flame />}
                tone="warn"
                title={t('admin.discounts.emptyTitle')}
                description={t('admin.discounts.emptyDesc')}
                action={
                  <Button size="sm" variant="primary" onClick={openNewForm}>
                    <Plus className="w-3.5 h-3.5" />
                    <span>{t('admin.discounts.newCampaignBtn')}</span>
                  </Button>
                }
              />
            ) : (
              <div className="space-y-2.5">
                {discounts.map((item, idx) => {
                  const badge = statusBadge(item.status);
                  const valueDisplay =
                    item.discountType === 'percent'
                      ? `${formatNumber(item.value)}${percentSign}`
                      : `${formatMoney(item.value)} ${t('common.currency')}`;
                  return (
                    <Card
                      key={item.id}
                      subCard
                      padding="sm"
                      className={`space-y-2.5 ${idx >= 4 ? 'rs-list-item-auto' : ''}`}
                    >
                      <div className="flex items-start justify-between gap-2">
                        <div className="min-w-0 flex-1 space-y-1">
                          <div className="flex items-center gap-1.5 flex-wrap">
                            <span className="text-[13.5px] font-semibold text-ink truncate">
                              {item.title}
                            </span>
                            <Badge variant={badge.variant} size="xs" dot={badge.dot}>
                              {badge.label}
                            </Badge>
                            <Badge variant="warning" size="xs">
                              {valueDisplay}
                            </Badge>
                          </div>

                          <div className="flex items-center gap-2 flex-wrap text-[11px] text-ink-soft">
                            <span>{renderScopeLabel(item)}</span>
                            {item.maxDiscountAmount ? (
                              <span>
                                ·{' '}
                                {t('admin.discounts.maxCapBadge', {
                                  amount: formatMoney(item.maxDiscountAmount),
                                })}
                              </span>
                            ) : null}
                          </div>

                          <div className="flex items-center gap-1 text-[11px] text-ink-muted tnum">
                            <Clock className="w-3 h-3 shrink-0" />
                            <span>
                              {item.expiresAt
                                ? t('admin.discounts.windowFromTo', {
                                    start: formatIsoDate(item.startsAt),
                                    end: formatIsoDate(item.expiresAt),
                                  })
                                : t('admin.discounts.windowFromOpen', {
                                    start: formatIsoDate(item.startsAt),
                                  })}
                            </span>
                          </div>
                        </div>

                        <Switch
                          checked={item.active}
                          disabled={updateMutation.isPending}
                          ariaLabel={item.title}
                          onChange={(checked) =>
                            updateMutation.mutate({
                              id: item.id,
                              payload: { active: checked },
                            })
                          }
                        />
                      </div>

                      <div className="flex items-center justify-between gap-2 pt-1.5 border-t border-line/60">
                        <Button size="xs" variant="secondary" onClick={() => openEditForm(item)}>
                          <Edit3 className="w-3 h-3" />
                          <span>{t('common.edit')}</span>
                        </Button>

                        {confirmDeleteId === item.id ? (
                          <div className="flex items-center gap-1">
                            <Button
                              size="xs"
                              variant="danger"
                              loading={deleteMutation.isPending}
                              onClick={() => deleteMutation.mutate(item.id)}
                            >
                              {t('admin.discounts.deleteConfirm')}
                            </Button>
                            <Button
                              size="xs"
                              variant="secondary"
                              onClick={() => setConfirmDeleteId(null)}
                            >
                              {t('common.cancel')}
                            </Button>
                          </div>
                        ) : (
                          <Button
                            size="xs"
                            variant="ghost"
                            onClick={() => setConfirmDeleteId(item.id)}
                            aria-label={t('common.delete')}
                            className="text-danger-fg hover:bg-danger-soft"
                          >
                            <Trash2 className="w-3.5 h-3.5" />
                          </Button>
                        )}
                      </div>
                    </Card>
                  );
                })}
              </div>
            )}
          </>
        )}
      </div>
    </Modal>
  );
};
