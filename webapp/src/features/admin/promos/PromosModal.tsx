import '../registerAdminLocale.js';
import React, { useEffect, useMemo, useState } from 'react';
import {
  Ticket,
  Search,
  X,
  Plus,
  Layers,
  Copy,
  Check,
  Edit3,
  Trash2,
  Users,
  ArrowRight,
  Gift,
  Percent,
  Clock,
  Sparkles,
  Save,
} from 'lucide-react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { Modal } from '@/shared/components/ui/Modal.js';
import { Button } from '@/shared/components/ui/Button.js';
import { Card } from '@/shared/components/ui/Card.js';
import { Badge, type BadgeVariant } from '@/shared/components/ui/Badge.js';
import { IconTile } from '@/shared/components/ui/IconTile.js';
import { Switch } from '@/shared/components/ui/Switch.js';
import { Input, Select } from '@/shared/components/ui/Input.js';
import { SegmentedControl } from '@/shared/components/ui/SegmentedControl.js';
import { EmptyState } from '@/shared/components/ui/EmptyState.js';
import { AlertBanner } from '@/shared/components/ui/AlertBanner.js';
import { Pagination } from '@/shared/components/ui/Pagination.js';
import { SkeletonList } from '@/shared/components/ui/Skeleton.js';
import { useLanguage } from '@/shared/i18n/LanguageContext.js';
import { useFormatters } from '@/shared/hooks/useFormatters.js';
import { useCopy } from '@/shared/hooks/useCopy.js';
import { useHaptic } from '@/shared/hooks/useHaptic.js';
import { api } from '@/shared/lib/api.js';
import { queryKeys } from '@/shared/lib/queryKeys.js';
import { normalizeInputDigits } from '@/shared/lib/formatters.js';
import type { AdminPromoDto, AdminPromoStatus, AdminPromoType } from '@/shared/types/admin.js';

interface PromosModalProps {
  isOpen: boolean;
  onClose: () => void;
  onNotify: (message: string, type?: 'success' | 'error') => void;
}

type ModalTab = 'list' | 'single' | 'bulk';
type ChipFilter = 'all' | 'active' | 'gift' | 'discount' | 'expired' | 'exhausted' | 'inactive';

function toLocalDateTimeInputValue(iso: string | null): string {
  if (!iso) return '';
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return '';
  const pad = (n: number) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}T${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

function addHoursToLocalDateTimeInput(hours: number): string {
  const target = new Date(Date.now() + hours * 3_600_000);
  return toLocalDateTimeInputValue(target.toISOString());
}

function parsePositiveIntInput(raw: string): number | null {
  const cleaned = normalizeInputDigits(raw).replace(/,/gu, '').trim();
  if (!cleaned) return null;
  const num = Number(cleaned);
  if (!Number.isSafeInteger(num) || num <= 0) return null;
  return num;
}

function parseNonNegativeIntInput(raw: string): number | null {
  const cleaned = normalizeInputDigits(raw).replace(/,/gu, '').trim();
  if (!cleaned) return 0;
  const num = Number(cleaned);
  if (!Number.isSafeInteger(num) || num < 0) return null;
  return num;
}

export const PromosModal: React.FC<PromosModalProps> = ({ isOpen, onClose, onNotify }) => {
  const { t, locale } = useLanguage();
  const percentSign = locale === 'fa' ? '٪' : '%';
  const { formatNumber, formatMoney, formatIsoDate } = useFormatters();
  const { copy, isCopied } = useCopy();
  const { triggerHaptic } = useHaptic();
  const queryClient = useQueryClient();

  const [activeTab, setActiveTab] = useState<ModalTab>('list');
  const [chipFilter, setChipFilter] = useState<ChipFilter>('all');
  const [search, setSearch] = useState('');
  const [debouncedSearch, setDebouncedSearch] = useState('');
  const [page, setPage] = useState(1);

  useEffect(() => {
    const trimmed = search.trim();
    if (!trimmed) {
      setDebouncedSearch('');
      return;
    }
    const timer = window.setTimeout(() => {
      setDebouncedSearch(trimmed);
    }, 250);
    return () => window.clearTimeout(timer);
  }, [search]);

  // Sub-views inside modal
  const [editingPromo, setEditingPromo] = useState<AdminPromoDto | null>(null);
  const [redemptionsPromo, setRedemptionsPromo] = useState<AdminPromoDto | null>(null);
  const [redemptionsPage, setRedemptionsPage] = useState(1);
  const [confirmDeleteId, setConfirmDeleteId] = useState<string | null>(null);

  // Create form state (shared cleanly between single & bulk modes)
  const [codeInput, setCodeInput] = useState('');
  const [prefixInput, setPrefixInput] = useState('');
  const [bulkCountInput, setBulkCountInput] = useState('10');
  const [promoType, setPromoType] = useState<AdminPromoType>('discount_percent');
  const [valueInput, setValueInput] = useState('20');
  const [maxUsesInput, setMaxUsesInput] = useState('100');
  const [maxUsesPerUserInput, setMaxUsesPerUserInput] = useState('1');
  const [minPurchaseInput, setMinPurchaseInput] = useState('');
  const [maxDiscountInput, setMaxDiscountInput] = useState('');
  const [firstPurchaseOnly, setFirstPurchaseOnly] = useState(false);
  const [expiresAtInput, setExpiresAtInput] = useState('');
  const [formError, setFormError] = useState<string | null>(null);
  const [generatedBulkCodes, setGeneratedBulkCodes] = useState<string[]>([]);

  // Edit form state
  const [editMaxUses, setEditMaxUses] = useState('');
  const [editMaxPerUser, setEditMaxPerUser] = useState('');
  const [editMinPurchase, setEditMinPurchase] = useState('');
  const [editMaxDiscount, setEditMaxDiscount] = useState('');
  const [editFirstPurchaseOnly, setEditFirstPurchaseOnly] = useState(false);
  const [editExpiresAt, setEditExpiresAt] = useState('');
  const [editError, setEditError] = useState<string | null>(null);

  const queryParams = useMemo(() => {
    const status =
      chipFilter === 'active' ||
      chipFilter === 'expired' ||
      chipFilter === 'exhausted' ||
      chipFilter === 'inactive'
        ? chipFilter
        : 'all';
    const type = chipFilter === 'gift' || chipFilter === 'discount' ? chipFilter : 'all';
    return {
      page,
      limit: 12,
      status,
      type,
      search: debouncedSearch || undefined,
    };
  }, [chipFilter, page, debouncedSearch]);

  const { data, isLoading, isError, isFetching, refetch } = useQuery({
    queryKey: queryKeys.promos(queryParams),
    queryFn: () => api.getAdminPromos(queryParams),
    enabled: isOpen,
    staleTime: 20_000,
  });

  const { data: redemptionsData, isLoading: isLoadingRedemptions } = useQuery({
    queryKey: queryKeys.promoRedemptions(redemptionsPromo?.id ?? '', redemptionsPage),
    queryFn: () => api.getAdminPromoRedemptions(redemptionsPromo!.id, redemptionsPage, 15),
    enabled: isOpen && Boolean(redemptionsPromo),
  });

  const invalidatePromos = () => {
    void queryClient.invalidateQueries({ queryKey: ['admin', 'promos'] });
    void queryClient.invalidateQueries({ queryKey: queryKeys.modulesSummary });
  };

  const createMutation = useMutation({
    mutationFn: api.createAdminPromo,
    onSuccess: (res) => {
      invalidatePromos();
      setFormError(null);
      if (res.mode === 'bulk' && res.codes) {
        setGeneratedBulkCodes(res.codes);
        onNotify(
          t('admin.promos.bulkCreatedNotify', { count: formatNumber(res.codes.length) }),
          'success'
        );
      } else {
        setCodeInput('');
        setActiveTab('list');
        setPage(1);
        onNotify(t('admin.promos.createdNotify'), 'success');
      }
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
      payload: Parameters<typeof api.updateAdminPromo>[1];
    }) => api.updateAdminPromo(id, payload),
    onSuccess: () => {
      invalidatePromos();
      setEditingPromo(null);
      setEditError(null);
      onNotify(t('admin.promos.updatedNotify'), 'success');
    },
    onError: (err: Error) => {
      if (editingPromo) {
        setEditError(err.message || t('common.error'));
      } else {
        onNotify(err.message || t('common.error'), 'error');
      }
    },
  });

  const deleteMutation = useMutation({
    mutationFn: (id: string) => api.deleteAdminPromo(id),
    onSuccess: () => {
      invalidatePromos();
      setConfirmDeleteId(null);
      onNotify(t('admin.promos.deletedNotify'), 'success');
    },
    onError: (err: Error) => {
      setConfirmDeleteId(null);
      onNotify(err.message || t('common.error'), 'error');
    },
  });

  if (!isOpen) return null;

  const summary = data?.summary;
  const items = data?.items ?? [];
  const totalPages = data?.totalPages ?? 1;

  const promoStatusBadge = (status: AdminPromoStatus): { label: string; variant: BadgeVariant } => {
    switch (status) {
      case 'active':
        return { label: t('admin.promos.statusActive'), variant: 'success' };
      case 'expired':
        return { label: t('admin.promos.statusExpired'), variant: 'warning' };
      case 'exhausted':
        return { label: t('admin.promos.statusExhausted'), variant: 'error' };
      default:
        return { label: t('admin.promos.statusInactive'), variant: 'neutral' };
    }
  };

  const formatPromoReward = (promo: AdminPromoDto): string => {
    switch (promo.type) {
      case 'discount_percent':
        return `${formatNumber(promo.value)}${percentSign}`;
      case 'discount_fixed':
      case 'gift_credit':
        return `${formatMoney(promo.value)} ${t('common.currency')}`;
      case 'gift_gb':
        return `+${formatNumber(promo.value)} GB`;
    }
  };

  const promoTypeLabel = (type: AdminPromoType): string => {
    switch (type) {
      case 'discount_percent':
        return t('admin.promos.typeShortPercent');
      case 'discount_fixed':
        return t('admin.promos.typeShortFixed');
      case 'gift_credit':
        return t('admin.promos.typeShortCredit');
      case 'gift_gb':
        return t('admin.promos.typeShortGb');
    }
  };

  const valueLabelForType = (type: AdminPromoType): string => {
    switch (type) {
      case 'discount_percent':
        return t('admin.promos.valuePercentLabel');
      case 'discount_fixed':
        return t('admin.promos.valueFixedLabel');
      case 'gift_credit':
        return t('admin.promos.valueCreditLabel');
      case 'gift_gb':
        return t('admin.promos.valueGbLabel');
    }
  };

  const openEditView = (promo: AdminPromoDto) => {
    setEditError(null);
    setEditMaxUses(String(promo.maxUses));
    setEditMaxPerUser(String(promo.maxUsesPerUser));
    setEditMinPurchase(promo.minPurchaseAmount > 0 ? String(promo.minPurchaseAmount) : '');
    setEditMaxDiscount(promo.maxDiscountAmount ? String(promo.maxDiscountAmount) : '');
    setEditFirstPurchaseOnly(promo.firstPurchaseOnly);
    setEditExpiresAt(toLocalDateTimeInputValue(promo.expiresAt));
    setEditingPromo(promo);
  };

  const handleCreateSubmit = (e: React.FormEvent) => {
    e.preventDefault();
    setFormError(null);
    const isBulk = activeTab === 'bulk';
    const parsedVal = parsePositiveIntInput(valueInput);
    if (!parsedVal || (promoType === 'discount_percent' && parsedVal > 100)) {
      setFormError(t('admin.promos.validationValueInvalid'));
      return;
    }

    const parsedMaxUses = maxUsesInput.trim() ? parsePositiveIntInput(maxUsesInput) : 1;
    if (!parsedMaxUses) {
      setFormError(t('admin.promos.validationValueInvalid'));
      return;
    }
    const parsedMaxPerUser = maxUsesPerUserInput.trim()
      ? parsePositiveIntInput(maxUsesPerUserInput)
      : 1;
    if (!parsedMaxPerUser) {
      setFormError(t('admin.promos.validationValueInvalid'));
      return;
    }
    const parsedMinPurchase = parseNonNegativeIntInput(minPurchaseInput);
    if (promoType !== 'gift_credit' && parsedMinPurchase === null) {
      setFormError(t('admin.promos.validationValueInvalid'));
      return;
    }
    const parsedMaxDiscount = maxDiscountInput.trim()
      ? parsePositiveIntInput(maxDiscountInput)
      : null;
    if (promoType === 'discount_percent' && maxDiscountInput.trim() && parsedMaxDiscount === null) {
      setFormError(t('admin.promos.validationValueInvalid'));
      return;
    }

    let isoExpiry: string | null = null;
    if (expiresAtInput.trim()) {
      const d = new Date(expiresAtInput);
      if (Number.isNaN(d.getTime())) {
        setFormError(t('admin.promos.validationValueInvalid'));
        return;
      }
      isoExpiry = d.toISOString();
    }

    if (isBulk) {
      const count = parsePositiveIntInput(bulkCountInput);
      if (!count || count < 1 || count > 50) {
        setFormError(t('admin.promos.validationBulkCountInvalid'));
        return;
      }
      setGeneratedBulkCodes([]);
      createMutation.mutate({
        mode: 'bulk',
        prefix: normalizeInputDigits(prefixInput).trim() || undefined,
        count,
        type: promoType,
        value: parsedVal,
        maxUses: parsedMaxUses,
        maxUsesPerUser: parsedMaxPerUser,
        minPurchaseAmount: promoType === 'gift_credit' ? 0 : (parsedMinPurchase ?? 0),
        maxDiscountAmount: promoType === 'discount_percent' ? parsedMaxDiscount : null,
        firstPurchaseOnly: promoType === 'gift_credit' ? false : firstPurchaseOnly,
        expiresAt: isoExpiry,
      });
      return;
    }

    const cleanCode = normalizeInputDigits(codeInput).trim();
    if (cleanCode.length < 2) {
      setFormError(t('admin.promos.validationCodeRequired'));
      return;
    }

    createMutation.mutate({
      mode: 'single',
      code: cleanCode,
      type: promoType,
      value: parsedVal,
      maxUses: parsedMaxUses,
      maxUsesPerUser: parsedMaxPerUser,
      minPurchaseAmount: promoType === 'gift_credit' ? 0 : (parsedMinPurchase ?? 0),
      maxDiscountAmount: promoType === 'discount_percent' ? parsedMaxDiscount : null,
      firstPurchaseOnly: promoType === 'gift_credit' ? false : firstPurchaseOnly,
      expiresAt: isoExpiry,
    });
  };

  const handleSaveEdit = (e: React.FormEvent) => {
    e.preventDefault();
    if (!editingPromo) return;
    setEditError(null);
    const parsedMaxUses = parsePositiveIntInput(editMaxUses);
    if (!parsedMaxUses) {
      setEditError(t('admin.promos.validationValueInvalid'));
      return;
    }
    const parsedMaxPerUser = parsePositiveIntInput(editMaxPerUser);
    if (!parsedMaxPerUser) {
      setEditError(t('admin.promos.validationValueInvalid'));
      return;
    }
    const parsedMinPurchase = parseNonNegativeIntInput(editMinPurchase);
    if (editingPromo.type !== 'gift_credit' && parsedMinPurchase === null) {
      setEditError(t('admin.promos.validationValueInvalid'));
      return;
    }
    const parsedMaxDiscount = editMaxDiscount.trim()
      ? parsePositiveIntInput(editMaxDiscount)
      : null;
    if (
      editingPromo.type === 'discount_percent' &&
      editMaxDiscount.trim() &&
      parsedMaxDiscount === null
    ) {
      setEditError(t('admin.promos.validationValueInvalid'));
      return;
    }

    let isoExpiry: string | null = null;
    if (editExpiresAt.trim()) {
      const parsedDate = new Date(editExpiresAt);
      if (Number.isNaN(parsedDate.getTime())) {
        setEditError(t('admin.promos.validationValueInvalid'));
        return;
      }
      isoExpiry = parsedDate.toISOString();
    }

    updateMutation.mutate({
      id: editingPromo.id,
      payload: {
        maxUses: parsedMaxUses,
        maxUsesPerUser: parsedMaxPerUser,
        minPurchaseAmount: editingPromo.type === 'gift_credit' ? 0 : (parsedMinPurchase ?? 0),
        maxDiscountAmount: editingPromo.type === 'discount_percent' ? parsedMaxDiscount : null,
        firstPurchaseOnly: editingPromo.type === 'gift_credit' ? false : editFirstPurchaseOnly,
        expiresAt: isoExpiry,
      },
    });
  };

  const handleCopyCode = async (code: string) => {
    const ok = await copy(code, `promo-${code}`);
    if (ok) {
      onNotify(t('admin.promos.copiedCode'), 'success');
    }
  };

  const handleCopyAllBulk = async () => {
    if (generatedBulkCodes.length === 0) return;
    const ok = await copy(generatedBulkCodes.join('\n'), 'bulk-all');
    if (ok) {
      onNotify(
        t('admin.promos.copiedAllCodes', { count: formatNumber(generatedBulkCodes.length) }),
        'success'
      );
    }
  };

  const filterChips: Array<{ id: ChipFilter; label: string }> = [
    { id: 'all', label: t('admin.promos.filterAll') },
    { id: 'active', label: t('admin.promos.filterActive') },
    { id: 'gift', label: t('admin.promos.filterGift') },
    { id: 'discount', label: t('admin.promos.filterDiscount') },
    { id: 'expired', label: t('admin.promos.filterExpired') },
    { id: 'exhausted', label: t('admin.promos.filterExhausted') },
    { id: 'inactive', label: t('admin.promos.filterInactive') },
  ];

  const isPurchasePromo = promoType !== 'gift_credit';
  const isPromoFormBusy = updateMutation.isPending || createMutation.isPending;

  const modalFooter =
    !redemptionsPromo && editingPromo ? (
      <div className="flex items-center gap-2.5">
        <Button
          type="button"
          variant="secondary"
          className="flex-1"
          disabled={updateMutation.isPending}
          onClick={() => setEditingPromo(null)}
        >
          {t('common.cancel')}
        </Button>
        <Button
          type="submit"
          form="admin-promo-edit-form"
          variant="primary"
          className="flex-1"
          loading={updateMutation.isPending}
          disabled={updateMutation.isPending}
          icon={<Save className="w-3.5 h-3.5" />}
        >
          <span>{t('admin.promos.saveEditBtn')}</span>
        </Button>
      </div>
    ) : !redemptionsPromo && activeTab !== 'list' ? (
      <div className="flex items-center gap-2.5">
        <Button
          type="button"
          variant="secondary"
          className="flex-1"
          disabled={createMutation.isPending}
          onClick={() => setActiveTab('list')}
        >
          {t('common.cancel')}
        </Button>
        <Button
          type="submit"
          form="admin-promo-create-form"
          variant="primary"
          className="flex-1"
          loading={createMutation.isPending}
          disabled={createMutation.isPending}
        >
          {activeTab === 'bulk' ? (
            <Layers className="w-3.5 h-3.5" />
          ) : (
            <Plus className="w-3.5 h-3.5" />
          )}
          <span>
            {activeTab === 'bulk'
              ? t('admin.promos.createBulkBtn')
              : t('admin.promos.createSingleBtn')}
          </span>
        </Button>
      </div>
    ) : undefined;

  return (
    <Modal
      isOpen={isOpen}
      onClose={onClose}
      busy={isPromoFormBusy}
      maxWidth="2xl"
      title={t('admin.promos.title')}
      subtitle={t('admin.promos.subtitle')}
      icon={
        <IconTile tone="accent" size="sm">
          <Ticket />
        </IconTile>
      }
      footer={modalFooter}
    >
      <div className="space-y-4">
        {/* Sub-view 1: Redemptions Viewer */}
        {redemptionsPromo ? (
          <div className="space-y-3">
            <div className="flex items-center justify-between gap-2">
              <Button
                size="sm"
                variant="secondary"
                onClick={() => {
                  setRedemptionsPromo(null);
                  setRedemptionsPage(1);
                }}
              >
                <ArrowRight className="w-3.5 h-3.5 ltr:rotate-180" />
                <span>{t('admin.promos.backToList')}</span>
              </Button>
              <Badge variant="info" size="sm">
                <bdi dir="ltr">{redemptionsPromo.code}</bdi>
              </Badge>
            </div>

            <div className="text-xs font-semibold text-ink">
              {t('admin.promos.redemptionsTitle', { code: redemptionsPromo.code })}
            </div>

            {isLoadingRedemptions ? (
              <SkeletonList count={3} />
            ) : !redemptionsData || redemptionsData.items.length === 0 ? (
              <EmptyState
                icon={<Users />}
                tone="neutral"
                title={t('admin.promos.redemptionsEmpty')}
              />
            ) : (
              <div className="space-y-2">
                {redemptionsData.items.map((item) => (
                  <Card key={item.id} subCard padding="sm" className="space-y-1">
                    <div className="flex items-center justify-between gap-2 flex-wrap">
                      <div className="text-xs font-semibold text-ink">
                        {item.firstName || `#${item.telegramId}`}
                        {item.username ? (
                          <span className="ms-1.5 text-ink-muted font-normal">
                            <bdi dir="ltr">@{item.username}</bdi>
                          </span>
                        ) : null}
                      </div>
                      <span className="text-[11px] text-ink-muted tnum">
                        {formatIsoDate(item.redeemedAt)}
                      </span>
                    </div>
                    <div className="flex items-center justify-between gap-2 text-[11px] text-ink-soft">
                      <span className="font-mono">
                        <bdi dir="ltr">#{item.telegramId}</bdi>
                      </span>
                      {item.purchaseAmount != null ? (
                        <span className="tnum font-medium text-brand-fg">
                          {t('admin.promos.redemptionAmount', {
                            amount: `${formatMoney(item.purchaseAmount)} ${t('common.currency')}`,
                          })}
                        </span>
                      ) : null}
                    </div>
                  </Card>
                ))}

                {redemptionsData.totalPages > 1 && (
                  <Pagination
                    page={redemptionsData.page}
                    totalPages={redemptionsData.totalPages}
                    onPageChange={setRedemptionsPage}
                  />
                )}
              </div>
            )}
          </div>
        ) : editingPromo ? (
          /* Sub-view 2: Edit Limits & Expiry */
          <form id="admin-promo-edit-form" onSubmit={handleSaveEdit} className="space-y-3.5">
            <div className="flex items-center justify-between gap-2">
              <Button
                type="button"
                size="sm"
                variant="secondary"
                disabled={updateMutation.isPending}
                onClick={() => setEditingPromo(null)}
              >
                <ArrowRight className="w-3.5 h-3.5 ltr:rotate-180" />
                <span>{t('admin.promos.backToList')}</span>
              </Button>
              <Badge variant="accent" size="sm">
                <bdi dir="ltr">{editingPromo.code}</bdi>
              </Badge>
            </div>

            <div className="text-xs font-semibold text-ink">
              {t('admin.promos.editTitle', { code: editingPromo.code })}
            </div>

            {editError && <AlertBanner tone="danger">{editError}</AlertBanner>}

            <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
              <label className="space-y-1 text-xs">
                <span className="font-medium text-ink-soft">{t('admin.promos.maxUsesLabel')}</span>
                <Input
                  inputMode="numeric"
                  dir="ltr"
                  value={editMaxUses}
                  onChange={(e) => setEditMaxUses(normalizeInputDigits(e.target.value))}
                />
              </label>

              <label className="space-y-1 text-xs">
                <span className="font-medium text-ink-soft">
                  {t('admin.promos.maxUsesPerUserLabel')}
                </span>
                <Input
                  inputMode="numeric"
                  dir="ltr"
                  value={editMaxPerUser}
                  onChange={(e) => setEditMaxPerUser(normalizeInputDigits(e.target.value))}
                />
              </label>

              {editingPromo.type !== 'gift_credit' && (
                <label className="space-y-1 text-xs">
                  <span className="font-medium text-ink-soft">
                    {t('admin.promos.minPurchaseLabel')}
                  </span>
                  <Input
                    inputMode="numeric"
                    dir="ltr"
                    value={editMinPurchase}
                    onChange={(e) => setEditMinPurchase(normalizeInputDigits(e.target.value))}
                  />
                </label>
              )}

              {editingPromo.type === 'discount_percent' && (
                <label className="space-y-1 text-xs">
                  <span className="font-medium text-ink-soft">
                    {t('admin.promos.maxDiscountLabel')}
                  </span>
                  <Input
                    inputMode="numeric"
                    dir="ltr"
                    value={editMaxDiscount}
                    onChange={(e) => setEditMaxDiscount(normalizeInputDigits(e.target.value))}
                  />
                </label>
              )}
            </div>

            <div className="space-y-1.5">
              <label className="space-y-1 text-xs block">
                <span className="font-medium text-ink-soft">
                  {t('admin.promos.expiresAtLabel')}
                </span>
                <Input
                  type="datetime-local"
                  dir="ltr"
                  value={editExpiresAt}
                  onChange={(e) => setEditExpiresAt(e.target.value)}
                />
              </label>
              <div className="flex items-center gap-1.5 flex-wrap">
                <button
                  type="button"
                  onClick={() => setEditExpiresAt('')}
                  className="h-7 px-2.5 rounded-full text-[11px] bg-surface-2 border border-line text-ink-soft hover:text-ink cursor-pointer"
                >
                  {t('admin.promos.presetNoExpiry')}
                </button>
                {[
                  { h: 24, label: t('admin.promos.preset24h') },
                  { h: 72, label: t('admin.promos.preset3d') },
                  { h: 168, label: t('admin.promos.preset7d') },
                  { h: 720, label: t('admin.promos.preset30d') },
                ].map((preset) => (
                  <button
                    key={preset.h}
                    type="button"
                    onClick={() => setEditExpiresAt(addHoursToLocalDateTimeInput(preset.h))}
                    className="h-7 px-2.5 rounded-full text-[11px] bg-surface-2 border border-line text-ink-soft hover:text-ink cursor-pointer"
                  >
                    {preset.label}
                  </button>
                ))}
              </div>
            </div>

            {editingPromo.type !== 'gift_credit' && (
              <Card subCard padding="sm" className="flex items-center justify-between gap-3">
                <span className="text-xs font-medium text-ink">
                  {t('admin.promos.firstPurchaseOnlyLabel')}
                </span>
                <Switch checked={editFirstPurchaseOnly} onChange={setEditFirstPurchaseOnly} />
              </Card>
            )}
          </form>
        ) : (
          /* Main View: KPI + Mode Switch + List / Create Forms */
          <>
            {/* Top KPI Summary */}
            <div className="grid grid-cols-3 gap-2">
              <Card subCard padding="sm" className="text-center space-y-0.5">
                <div className="text-[11px] text-ink-muted">{t('admin.promos.kpiActive')}</div>
                <div className="text-base font-bold text-ok-fg tnum">
                  {formatNumber(summary?.activeCount ?? 0)}
                </div>
              </Card>
              <Card subCard padding="sm" className="text-center space-y-0.5">
                <div className="text-[11px] text-ink-muted">{t('admin.promos.kpiRedemptions')}</div>
                <div className="text-base font-bold text-brand-fg tnum">
                  {formatNumber(summary?.totalRedemptions ?? 0)}
                </div>
              </Card>
              <Card subCard padding="sm" className="text-center space-y-0.5">
                <div className="text-[11px] text-ink-muted">{t('admin.promos.kpiBreakdown')}</div>
                <div className="text-[11.5px] font-semibold text-ink tnum leading-tight pt-1">
                  {t('admin.promos.kpiBreakdownValue', {
                    gift: formatNumber(summary?.giftCount ?? 0),
                    discount: formatNumber(summary?.discountCount ?? 0),
                  })}
                </div>
              </Card>
            </div>

            {/* Mode Switcher */}
            <SegmentedControl<ModalTab>
              value={activeTab}
              onChange={(next) => {
                setActiveTab(next);
                setFormError(null);
              }}
              ariaLabel={t('admin.promos.title')}
              options={[
                { id: 'list', label: t('admin.promos.tabList'), icon: Ticket, tone: 'brand' },
                { id: 'single', label: t('admin.promos.tabCreateSingle'), icon: Plus, tone: 'ok' },
                {
                  id: 'bulk',
                  label: t('admin.promos.tabCreateBulk'),
                  icon: Layers,
                  tone: 'brand',
                },
              ]}
            />

            {activeTab === 'list' ? (
              <div className="space-y-3">
                {/* Search Bar */}
                <div className="relative">
                  <Search className="w-4 h-4 absolute start-3 top-1/2 -translate-y-1/2 text-ink-muted pointer-events-none" />
                  <input
                    type="text"
                    value={search}
                    onChange={(e) => {
                      setSearch(e.target.value);
                      setPage(1);
                    }}
                    placeholder={t('admin.promos.searchPlaceholder')}
                    aria-label={t('admin.promos.searchPlaceholder')}
                    className="w-full h-10 ps-9 pe-9 rounded-ctl border border-line bg-surface-2/70 text-[16px] sm:text-sm text-ink placeholder:text-ink-muted outline-none rs-focus"
                  />
                  {search && (
                    <button
                      type="button"
                      onClick={() => {
                        setSearch('');
                        setPage(1);
                      }}
                      aria-label={t('common.clearSearch')}
                      className="absolute end-2 top-1/2 -translate-y-1/2 w-7 h-7 rounded-full flex items-center justify-center text-ink-muted hover:text-ink cursor-pointer"
                    >
                      <X className="w-3.5 h-3.5" />
                    </button>
                  )}
                </div>

                {/* Filter Chips with RTL-safe horizontal scroll fade */}
                <div className="flex items-center gap-1.5 overflow-x-auto pb-0.5 no-scrollbar overscroll-x-contain touch-pan-x rs-scroll-fade-x">
                  {filterChips.map((chip) => {
                    const active = chipFilter === chip.id;
                    return (
                      <button
                        key={chip.id}
                        type="button"
                        onClick={() => {
                          triggerHaptic('selection');
                          setChipFilter(chip.id);
                          setPage(1);
                        }}
                        aria-pressed={active}
                        className={`h-8 px-3 rounded-full text-xs shrink-0 border cursor-pointer press rs-focus transition-colors ${
                          active
                            ? 'bg-brand-soft border-brand/35 text-brand-fg font-semibold'
                            : 'bg-surface border-line text-ink-soft hover:border-line-strong hover:text-ink font-medium'
                        }`}
                      >
                        {chip.label}
                      </button>
                    );
                  })}
                </div>

                {/* Promo Cards List */}
                {isLoading ? (
                  <SkeletonList count={3} />
                ) : isError && items.length === 0 ? (
                  <AlertBanner
                    tone="danger"
                    action={
                      <Button
                        type="button"
                        size="xs"
                        variant="secondary"
                        onClick={() => void refetch()}
                      >
                        {t('common.retry')}
                      </Button>
                    }
                  >
                    {t('common.networkError')}
                  </AlertBanner>
                ) : items.length === 0 ? (
                  <EmptyState
                    icon={<Ticket />}
                    tone="accent"
                    title={t('admin.promos.emptyTitle')}
                    description={t('admin.promos.emptyDesc')}
                    action={
                      <Button size="sm" variant="primary" onClick={() => setActiveTab('single')}>
                        <Plus className="w-3.5 h-3.5" />
                        <span>{t('admin.promos.tabCreateSingle')}</span>
                      </Button>
                    }
                  />
                ) : (
                  <div className="space-y-2.5">
                    {items.map((promo, idx) => {
                      const badge = promoStatusBadge(promo.status);
                      const ratio =
                        promo.maxUses > 0
                          ? Math.min(100, Math.round((promo.currentUses / promo.maxUses) * 100))
                          : 0;
                      const isGift = promo.type.startsWith('gift_');
                      const copied = isCopied(`promo-${promo.code}`);

                      return (
                        <Card
                          key={promo.id}
                          subCard
                          padding="sm"
                          className={`space-y-2.5 ${idx >= 4 ? 'rs-list-item-auto' : ''}`}
                        >
                          <div className="flex items-start justify-between gap-2">
                            <div className="min-w-0 flex-1 space-y-1">
                              <div className="flex items-center gap-1.5 flex-wrap">
                                <button
                                  type="button"
                                  onClick={() => void handleCopyCode(promo.code)}
                                  title={t('admin.promos.copyCode')}
                                  className="inline-flex items-center gap-1.5 px-2.5 py-1 rounded-ctl bg-surface border border-line hover:border-brand/45 text-xs font-mono font-bold text-ink cursor-pointer press rs-focus"
                                >
                                  <bdi dir="ltr">{promo.code}</bdi>
                                  {copied ? (
                                    <Check className="w-3.5 h-3.5 text-ok-fg shrink-0" />
                                  ) : (
                                    <Copy className="w-3.5 h-3.5 text-ink-muted shrink-0" />
                                  )}
                                </button>
                                <Badge variant={badge.variant} size="xs" dot>
                                  {badge.label}
                                </Badge>
                                <Badge variant={isGift ? 'accent' : 'info'} size="xs">
                                  {isGift ? (
                                    <Gift className="w-3 h-3 me-0.5 inline" />
                                  ) : (
                                    <Percent className="w-3 h-3 me-0.5 inline" />
                                  )}
                                  {promoTypeLabel(promo.type)} · {formatPromoReward(promo)}
                                </Badge>
                              </div>

                              <div className="flex items-center gap-2 flex-wrap text-[11px] text-ink-muted">
                                <span className="inline-flex items-center gap-1">
                                  <Clock className="w-3 h-3 shrink-0" />
                                  {promo.expiresAt
                                    ? formatIsoDate(promo.expiresAt)
                                    : t('admin.promos.noExpiry')}
                                </span>
                                <span>
                                  ·{' '}
                                  {t('admin.promos.perUserBadge', {
                                    count: formatNumber(promo.maxUsesPerUser),
                                  })}
                                </span>
                                {promo.minPurchaseAmount > 0 && (
                                  <span>
                                    ·{' '}
                                    {t('admin.promos.minPurchaseBadge', {
                                      amount: formatMoney(promo.minPurchaseAmount),
                                    })}
                                  </span>
                                )}
                                {promo.maxDiscountAmount && (
                                  <span>
                                    ·{' '}
                                    {t('admin.promos.maxDiscountBadge', {
                                      amount: formatMoney(promo.maxDiscountAmount),
                                    })}
                                  </span>
                                )}
                                {promo.firstPurchaseOnly && (
                                  <Badge variant="warning" size="xs">
                                    {t('admin.promos.firstPurchaseBadge')}
                                  </Badge>
                                )}
                              </div>
                            </div>

                            <Switch
                              checked={promo.active}
                              disabled={updateMutation.isPending}
                              ariaLabel={promo.code}
                              onChange={(checked) =>
                                updateMutation.mutate({
                                  id: promo.id,
                                  payload: { active: checked },
                                })
                              }
                            />
                          </div>

                          {/* Usage Progress Bar */}
                          <div className="space-y-1">
                            <div className="flex items-center justify-between text-[11px] text-ink-soft tnum">
                              <span>
                                {t('admin.promos.usageProgress', {
                                  used: formatNumber(promo.currentUses),
                                  max: formatNumber(promo.maxUses),
                                })}
                              </span>
                              <span className="font-semibold">
                                {formatNumber(ratio)}
                                {percentSign}
                              </span>
                            </div>
                            <div className="h-1.5 rounded-full bg-surface-3 overflow-hidden">
                              <div
                                className={`h-full rounded-full transition-all duration-300 ${
                                  ratio >= 100 ? 'bg-danger' : ratio >= 80 ? 'bg-warn' : 'bg-brand'
                                }`}
                                style={{ width: `${ratio}%` }}
                              />
                            </div>
                          </div>

                          {/* Row Actions */}
                          <div className="flex items-center justify-between gap-2 flex-wrap pt-1.5 border-t border-line/60">
                            <div className="flex items-center gap-1.5 flex-wrap">
                              <Button
                                size="xs"
                                variant="secondary"
                                onClick={() => {
                                  setRedemptionsPromo(promo);
                                  setRedemptionsPage(1);
                                }}
                              >
                                <Users className="w-3 h-3" />
                                <span>
                                  {t('admin.promos.redemptionsBtn')} (
                                  {formatNumber(promo.currentUses)})
                                </span>
                              </Button>
                              <Button
                                size="xs"
                                variant="secondary"
                                onClick={() => openEditView(promo)}
                              >
                                <Edit3 className="w-3 h-3" />
                                <span>{t('admin.promos.editBtn')}</span>
                              </Button>
                            </div>

                            {promo.currentUses > 0 ? (
                              <span
                                className="text-[10.5px] text-ink-muted"
                                title={t('admin.promos.cannotDeleteRedeemedHint')}
                              >
                                {t('admin.promos.cannotDeleteRedeemedHint')}
                              </span>
                            ) : confirmDeleteId === promo.id ? (
                              <div className="flex items-center gap-1">
                                <Button
                                  size="xs"
                                  variant="danger"
                                  loading={deleteMutation.isPending}
                                  onClick={() => deleteMutation.mutate(promo.id)}
                                >
                                  {t('admin.promos.deleteConfirm')}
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
                                onClick={() => setConfirmDeleteId(promo.id)}
                                aria-label={t('admin.promos.deleteBtn')}
                                className="text-danger-fg hover:bg-danger-soft"
                              >
                                <Trash2 className="w-3.5 h-3.5" />
                              </Button>
                            )}
                          </div>
                        </Card>
                      );
                    })}

                    {totalPages > 1 && (
                      <Pagination
                        page={page}
                        totalPages={totalPages}
                        onPageChange={setPage}
                        disabled={isFetching}
                      />
                    )}
                  </div>
                )}
              </div>
            ) : (
              /* Single Create or Bulk Generate Form */
              <form
                id="admin-promo-create-form"
                onSubmit={handleCreateSubmit}
                className="space-y-3.5"
              >
                {formError && <AlertBanner tone="danger">{formError}</AlertBanner>}

                {activeTab === 'bulk' && generatedBulkCodes.length > 0 && (
                  <Card tone="ok" padding="sm" className="space-y-2">
                    <div className="flex items-center justify-between gap-2 flex-wrap">
                      <span className="text-xs font-semibold text-ok-fg inline-flex items-center gap-1.5">
                        <Sparkles className="w-3.5 h-3.5" />
                        {t('admin.promos.bulkGeneratedTitle', {
                          count: formatNumber(generatedBulkCodes.length),
                        })}
                      </span>
                      <Button
                        type="button"
                        size="xs"
                        variant="primary"
                        onClick={() => void handleCopyAllBulk()}
                      >
                        {isCopied('bulk-all') ? (
                          <Check className="w-3.5 h-3.5" />
                        ) : (
                          <Copy className="w-3.5 h-3.5" />
                        )}
                        <span>
                          {t('admin.promos.copyAllCodes', {
                            count: formatNumber(generatedBulkCodes.length),
                          })}
                        </span>
                      </Button>
                    </div>
                    <div
                      dir="ltr"
                      className="max-h-36 overflow-y-auto rounded-ctl bg-surface/85 border border-line p-2.5 font-mono text-xs text-ink select-all space-y-0.5"
                    >
                      {generatedBulkCodes.map((c) => (
                        <div key={c}>{c}</div>
                      ))}
                    </div>
                  </Card>
                )}

                <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                  {activeTab === 'single' ? (
                    <label className="space-y-1 text-xs">
                      <span className="font-medium text-ink-soft">
                        {t('admin.promos.codeLabel')}
                      </span>
                      <Input
                        dir="ltr"
                        value={codeInput}
                        onChange={(e) => setCodeInput(normalizeInputDigits(e.target.value))}
                        placeholder={t('admin.promos.codePlaceholder')}
                        required
                      />
                    </label>
                  ) : (
                    <>
                      <label className="space-y-1 text-xs">
                        <span className="font-medium text-ink-soft">
                          {t('admin.promos.prefixLabel')}
                        </span>
                        <Input
                          dir="ltr"
                          value={prefixInput}
                          onChange={(e) => setPrefixInput(normalizeInputDigits(e.target.value))}
                          placeholder={t('admin.promos.prefixPlaceholder')}
                        />
                      </label>
                      <label className="space-y-1 text-xs">
                        <span className="font-medium text-ink-soft">
                          {t('admin.promos.bulkCountLabel')}
                        </span>
                        <Input
                          inputMode="numeric"
                          dir="ltr"
                          value={bulkCountInput}
                          onChange={(e) => setBulkCountInput(normalizeInputDigits(e.target.value))}
                          required
                        />
                      </label>
                    </>
                  )}

                  <label className="space-y-1 text-xs">
                    <span className="font-medium text-ink-soft">{t('admin.promos.typeLabel')}</span>
                    <Select
                      value={promoType}
                      onChange={(e) => setPromoType(e.target.value as AdminPromoType)}
                    >
                      <option value="discount_percent">
                        {t('admin.promos.typeDiscountPercent')}
                      </option>
                      <option value="discount_fixed">{t('admin.promos.typeDiscountFixed')}</option>
                      <option value="gift_credit">{t('admin.promos.typeGiftCredit')}</option>
                      <option value="gift_gb">{t('admin.promos.typeGiftGb')}</option>
                    </Select>
                  </label>

                  <label className="space-y-1 text-xs">
                    <span className="font-medium text-ink-soft">
                      {valueLabelForType(promoType)}
                    </span>
                    <Input
                      inputMode="numeric"
                      dir="ltr"
                      value={valueInput}
                      onChange={(e) => setValueInput(normalizeInputDigits(e.target.value))}
                      required
                    />
                  </label>

                  <label className="space-y-1 text-xs">
                    <span className="font-medium text-ink-soft">
                      {t('admin.promos.maxUsesLabel')}
                    </span>
                    <Input
                      inputMode="numeric"
                      dir="ltr"
                      value={maxUsesInput}
                      onChange={(e) => setMaxUsesInput(normalizeInputDigits(e.target.value))}
                    />
                  </label>

                  <label className="space-y-1 text-xs">
                    <span className="font-medium text-ink-soft">
                      {t('admin.promos.maxUsesPerUserLabel')}
                    </span>
                    <Input
                      inputMode="numeric"
                      dir="ltr"
                      value={maxUsesPerUserInput}
                      onChange={(e) => setMaxUsesPerUserInput(normalizeInputDigits(e.target.value))}
                    />
                  </label>

                  {isPurchasePromo && (
                    <label className="space-y-1 text-xs">
                      <span className="font-medium text-ink-soft">
                        {t('admin.promos.minPurchaseLabel')}
                      </span>
                      <Input
                        inputMode="numeric"
                        dir="ltr"
                        value={minPurchaseInput}
                        onChange={(e) => setMinPurchaseInput(normalizeInputDigits(e.target.value))}
                      />
                    </label>
                  )}

                  {promoType === 'discount_percent' && (
                    <label className="space-y-1 text-xs">
                      <span className="font-medium text-ink-soft">
                        {t('admin.promos.maxDiscountLabel')}
                      </span>
                      <Input
                        inputMode="numeric"
                        dir="ltr"
                        value={maxDiscountInput}
                        onChange={(e) => setMaxDiscountInput(normalizeInputDigits(e.target.value))}
                      />
                    </label>
                  )}
                </div>

                <div className="space-y-1.5">
                  <label className="space-y-1 text-xs block">
                    <span className="font-medium text-ink-soft">
                      {t('admin.promos.expiresAtLabel')}
                    </span>
                    <Input
                      type="datetime-local"
                      dir="ltr"
                      value={expiresAtInput}
                      onChange={(e) => setExpiresAtInput(e.target.value)}
                    />
                  </label>
                  <div className="flex items-center gap-1.5 flex-wrap">
                    <button
                      type="button"
                      onClick={() => setExpiresAtInput('')}
                      className="h-7 px-2.5 rounded-full text-[11px] bg-surface-2 border border-line text-ink-soft hover:text-ink cursor-pointer"
                    >
                      {t('admin.promos.presetNoExpiry')}
                    </button>
                    {[
                      { h: 24, label: t('admin.promos.preset24h') },
                      { h: 72, label: t('admin.promos.preset3d') },
                      { h: 168, label: t('admin.promos.preset7d') },
                      { h: 720, label: t('admin.promos.preset30d') },
                    ].map((preset) => (
                      <button
                        key={preset.h}
                        type="button"
                        onClick={() => setExpiresAtInput(addHoursToLocalDateTimeInput(preset.h))}
                        className="h-7 px-2.5 rounded-full text-[11px] bg-surface-2 border border-line text-ink-soft hover:text-ink cursor-pointer"
                      >
                        {preset.label}
                      </button>
                    ))}
                  </div>
                </div>

                {isPurchasePromo && (
                  <Card subCard padding="sm" className="flex items-center justify-between gap-3">
                    <span className="text-xs font-medium text-ink">
                      {t('admin.promos.firstPurchaseOnlyLabel')}
                    </span>
                    <Switch checked={firstPurchaseOnly} onChange={setFirstPurchaseOnly} />
                  </Card>
                )}
              </form>
            )}
          </>
        )}
      </div>
    </Modal>
  );
};
