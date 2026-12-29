import React, { useEffect, useState } from 'react';
import { Gift, Plus, Pencil, Trash2, Loader2, Sparkles, Tag, CheckCircle2 } from 'lucide-react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useLanguage } from '@/shared/i18n/LanguageContext.js';
import { useFormatters } from '@/shared/hooks/useFormatters.js';
import { api } from '@/shared/lib/api.js';
import { mapApiErrorToMessage } from '@/shared/lib/errorMessages.js';
import { queryKeys } from '@/shared/lib/queryKeys.js';
import { normalizeInputDigits } from '@/shared/lib/formatters.js';
import { Modal } from '@/shared/components/ui/Modal.js';
import { Button } from '@/shared/components/ui/Button.js';
import { Card } from '@/shared/components/ui/Card.js';
import { Badge } from '@/shared/components/ui/Badge.js';
import { IconTile } from '@/shared/components/ui/IconTile.js';
import { Switch } from '@/shared/components/ui/Switch.js';
import { AlertBanner } from '@/shared/components/ui/AlertBanner.js';
import { SegmentedControl } from '@/shared/components/ui/SegmentedControl.js';
import type {
  AdminPurchaseGiftDto,
  PurchaseGiftRewardType,
  PurchaseGiftTriggerType,
} from '@/shared/types/admin.js';

interface PurchaseGiftsModalProps {
  isOpen: boolean;
  onClose: () => void;
  onNotify: (message: string, type?: 'success' | 'error') => void;
}

export const PurchaseGiftsModal: React.FC<PurchaseGiftsModalProps> = ({
  isOpen,
  onClose,
  onNotify,
}) => {
  const { t } = useLanguage();
  const { formatMoney, formatNumber, formatIsoDate } = useFormatters();
  const queryClient = useQueryClient();

  const [tab, setTab] = useState<'offers' | 'grants'>('offers');
  const [showCreateForm, setShowCreateForm] = useState(false);
  const [editingGiftId, setEditingGiftId] = useState<string | null>(null);
  const [confirmDeleteId, setConfirmDeleteId] = useState<string | null>(null);

  const [title, setTitle] = useState('');
  const [triggerType, setTriggerType] = useState<PurchaseGiftTriggerType>('first_purchase');
  const [targetId, setTargetId] = useState('');
  const [minEarlyDays, setMinEarlyDays] = useState('3');
  const [rewardType, setRewardType] = useState<PurchaseGiftRewardType>('extra_gb');
  const [rewardValue, setRewardValue] = useState('5');
  const [promoDiscountType, setPromoDiscountType] = useState<'discount_percent' | 'discount_fixed'>(
    'discount_percent'
  );
  const [promoValidDays, setPromoValidDays] = useState('30');
  const [maxUsesPerUser, setMaxUsesPerUser] = useState('1');
  const [formError, setFormError] = useState<string | null>(null);

  useEffect(() => {
    if (!isOpen) {
      setShowCreateForm(false);
      setEditingGiftId(null);
      setConfirmDeleteId(null);
      setFormError(null);
    }
  }, [isOpen]);

  const { data, isLoading, isError, refetch } = useQuery({
    queryKey: queryKeys.purchaseGifts,
    queryFn: () => api.getAdminPurchaseGifts(),
    enabled: isOpen,
  });

  const { data: packagesData } = useQuery({
    queryKey: queryKeys.packages({ includeDisabled: true }),
    queryFn: () => api.getAdminPackages({ includeDisabled: true }),
    enabled: isOpen && showCreateForm,
  });

  const invalidateAll = () => {
    void queryClient.invalidateQueries({ queryKey: queryKeys.purchaseGifts });
    void queryClient.invalidateQueries({ queryKey: queryKeys.modulesSummary });
  };

  const resetFormState = () => {
    setShowCreateForm(false);
    setEditingGiftId(null);
    setTitle('');
    setTriggerType('first_purchase');
    setTargetId('');
    setMinEarlyDays('3');
    setRewardType('extra_gb');
    setRewardValue('5');
    setPromoDiscountType('discount_percent');
    setPromoValidDays('30');
    setMaxUsesPerUser('1');
    setFormError(null);
  };

  const openEditForm = (gift: AdminPurchaseGiftDto) => {
    setEditingGiftId(gift.id);
    setTitle(gift.title);
    setTriggerType(gift.triggerType);
    setTargetId(gift.targetId ?? '');
    setMinEarlyDays(gift.minEarlyDays != null ? String(gift.minEarlyDays) : '3');
    setRewardType(gift.rewardType);
    setRewardValue(String(gift.rewardValue));
    setPromoDiscountType(gift.promoDiscountType ?? 'discount_percent');
    setPromoValidDays(gift.promoValidDays != null ? String(gift.promoValidDays) : '30');
    setMaxUsesPerUser(gift.maxUsesPerUser != null ? String(gift.maxUsesPerUser) : '');
    setFormError(null);
    setShowCreateForm(true);
  };

  const createMutation = useMutation({
    mutationFn: api.createAdminPurchaseGift,
    onSuccess: () => {
      invalidateAll();
      onNotify(t('admin.purchaseGifts.createdNotify'), 'success');
      resetFormState();
    },
    onError: (err: unknown) => {
      setFormError(mapApiErrorToMessage(err, t));
    },
  });

  const updateMutation = useMutation({
    mutationFn: ({
      id,
      payload,
    }: {
      id: string;
      payload: Parameters<typeof api.updateAdminPurchaseGift>[1];
    }) => api.updateAdminPurchaseGift(id, payload),
    onSuccess: () => {
      invalidateAll();
      onNotify(t('admin.purchaseGifts.updatedNotify'), 'success');
      resetFormState();
    },
    onError: (err: unknown) => {
      setFormError(mapApiErrorToMessage(err, t));
    },
  });

  const toggleMutation = useMutation({
    mutationFn: ({ id, active }: { id: string; active: boolean }) =>
      api.updateAdminPurchaseGift(id, { active }),
    onSuccess: () => {
      invalidateAll();
    },
    onError: (err: unknown) => onNotify(mapApiErrorToMessage(err, t), 'error'),
  });

  const deleteMutation = useMutation({
    mutationFn: (id: string) => api.deleteAdminPurchaseGift(id),
    onSuccess: () => {
      setConfirmDeleteId(null);
      invalidateAll();
      onNotify(t('admin.purchaseGifts.deletedNotify'), 'success');
    },
    onError: (err: unknown) => onNotify(mapApiErrorToMessage(err, t), 'error'),
  });

  if (!isOpen) return null;

  const gifts = data?.gifts ?? [];
  const recentGrants = data?.recentGrants ?? [];
  const isBusy =
    createMutation.isPending ||
    updateMutation.isPending ||
    toggleMutation.isPending ||
    deleteMutation.isPending;

  const handleSubmit = (e: React.FormEvent) => {
    e.preventDefault();
    setFormError(null);
    const cleanTitle = title.trim();
    if (!cleanTitle) {
      setFormError(t('admin.purchaseGifts.validationTitle'));
      return;
    }
    const parsedReward = Number(normalizeInputDigits(rewardValue));
    if (
      !Number.isSafeInteger(parsedReward) ||
      parsedReward <= 0 ||
      (rewardType === 'promo_code' &&
        promoDiscountType === 'discount_percent' &&
        parsedReward > 100)
    ) {
      setFormError(t('admin.purchaseGifts.validationValue'));
      return;
    }
    const parsedEarlyDays =
      triggerType === 'early_renewal' ? Number(normalizeInputDigits(minEarlyDays)) : null;
    if (
      triggerType === 'early_renewal' &&
      (!Number.isSafeInteger(parsedEarlyDays) ||
        (parsedEarlyDays ?? 0) < 1 ||
        (parsedEarlyDays ?? 0) > 365)
    ) {
      setFormError(t('admin.purchaseGifts.validationEarlyDays'));
      return;
    }
    if ((triggerType === 'package' || triggerType === 'category') && !targetId.trim()) {
      setFormError(t('admin.purchaseGifts.validationTarget'));
      return;
    }
    const parsedMaxUsesRaw = normalizeInputDigits(maxUsesPerUser).trim();
    const parsedMaxUses = parsedMaxUsesRaw ? Number(parsedMaxUsesRaw) : null;
    if (parsedMaxUsesRaw && (!Number.isSafeInteger(parsedMaxUses) || (parsedMaxUses ?? 0) < 1)) {
      setFormError(t('admin.purchaseGifts.validationValue'));
      return;
    }
    const parsedPromoDays =
      rewardType === 'promo_code' ? Number(normalizeInputDigits(promoValidDays) || '30') : null;
    if (
      rewardType === 'promo_code' &&
      (!Number.isSafeInteger(parsedPromoDays) ||
        (parsedPromoDays ?? 0) < 1 ||
        (parsedPromoDays ?? 0) > 365)
    ) {
      setFormError(t('admin.purchaseGifts.validationValue'));
      return;
    }

    const payload = {
      title: cleanTitle,
      triggerType,
      targetId: triggerType === 'package' || triggerType === 'category' ? targetId.trim() : null,
      minEarlyDays: parsedEarlyDays,
      rewardType,
      rewardValue: parsedReward,
      promoDiscountType: rewardType === 'promo_code' ? promoDiscountType : null,
      promoValidDays: parsedPromoDays,
      maxUsesPerUser:
        parsedMaxUses && Number.isSafeInteger(parsedMaxUses) && parsedMaxUses > 0
          ? parsedMaxUses
          : null,
    };

    if (editingGiftId) {
      updateMutation.mutate({ id: editingGiftId, payload });
    } else {
      createMutation.mutate({ ...payload, active: true });
    }
  };

  const formatTriggerLabel = (gift: AdminPurchaseGiftDto): string => {
    switch (gift.triggerType) {
      case 'first_purchase':
        return t('admin.purchaseGifts.triggerFirstPurchase');
      case 'package':
        return `${t('admin.purchaseGifts.triggerPackage')}: ${gift.targetId ?? '—'}`;
      case 'category':
        return `${t('admin.purchaseGifts.triggerCategory')}: ${gift.targetId ?? '—'}`;
      case 'early_renewal':
        return t('admin.purchaseGifts.triggerEarlyRenewalBadge', {
          days: formatNumber(gift.minEarlyDays ?? 1),
        });
      default:
        return gift.triggerType;
    }
  };

  const formatRewardBadge = (
    rType: PurchaseGiftRewardType,
    rVal: number,
    promoType?: string | null
  ): string => {
    switch (rType) {
      case 'extra_gb':
        return `+${formatNumber(rVal)} GB`;
      case 'extra_days':
        return t('admin.purchaseGifts.rewardDaysVal', { days: formatNumber(rVal) });
      case 'wallet_credit':
        return `${formatMoney(rVal)} ${t('common.currency')}`;
      case 'promo_code':
        return promoType === 'discount_fixed'
          ? `${t('admin.purchaseGifts.rewardPromoCode')} (${formatMoney(rVal)} ${t('common.currency')})`
          : `${t('admin.purchaseGifts.rewardPromoCode')} (${formatNumber(rVal)}%)`;
      default:
        return formatNumber(rVal);
    }
  };

  return (
    <Modal
      isOpen={isOpen}
      onClose={onClose}
      busy={isBusy}
      title={t('admin.purchaseGifts.title')}
      subtitle={t('admin.purchaseGifts.subtitle')}
      icon={
        <IconTile tone="accent" size="sm">
          <Gift />
        </IconTile>
      }
      maxWidth="lg"
      footer={
        showCreateForm ? (
          <div className="flex items-center gap-2.5">
            <Button
              type="button"
              variant="secondary"
              className="flex-1"
              onClick={resetFormState}
              disabled={isBusy}
            >
              {t('common.cancel')}
            </Button>
            <Button
              type="submit"
              form="purchase-gift-create-form"
              variant="primary"
              className="flex-1"
              loading={createMutation.isPending || updateMutation.isPending}
              disabled={isBusy}
            >
              {editingGiftId ? t('common.save') : t('admin.purchaseGifts.createBtn')}
            </Button>
          </div>
        ) : (
          <div className="flex items-center gap-2.5">
            <Button type="button" variant="secondary" className="flex-1" onClick={onClose}>
              {t('common.close')}
            </Button>
            <Button
              type="button"
              variant="primary"
              className="flex-1"
              onClick={() => {
                resetFormState();
                setShowCreateForm(true);
              }}
              disabled={isBusy}
            >
              <Plus className="w-4 h-4" />
              <span>{t('admin.purchaseGifts.newOfferBtn')}</span>
            </Button>
          </div>
        )
      }
    >
      {isLoading ? (
        <div className="py-12 flex flex-col items-center justify-center gap-2">
          <Loader2 className="w-6 h-6 animate-spin text-brand-fg" />
          <span className="text-xs text-ink-muted">{t('common.loading')}</span>
        </div>
      ) : showCreateForm ? (
        <form
          id="purchase-gift-create-form"
          onSubmit={handleSubmit}
          className="space-y-3 text-start"
        >
          {formError && <AlertBanner tone="danger">{formError}</AlertBanner>}

          <div className="space-y-1">
            <label htmlFor="pg-title" className="text-xs font-semibold text-ink block">
              {t('admin.purchaseGifts.titleLabel')}
            </label>
            <input
              id="pg-title"
              type="text"
              value={title}
              onChange={(e) => setTitle(e.target.value)}
              placeholder={t('admin.purchaseGifts.titlePlaceholder')}
              maxLength={120}
              required
              className="w-full h-10 px-3 rounded-tile border border-line bg-surface text-ink text-base sm:text-sm outline-none rs-focus"
            />
          </div>

          <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
            <div className="space-y-1">
              <label htmlFor="pg-trigger" className="text-xs font-semibold text-ink block">
                {t('admin.purchaseGifts.triggerLabel')}
              </label>
              <select
                id="pg-trigger"
                value={triggerType}
                onChange={(e) => {
                  setTriggerType(e.target.value as PurchaseGiftTriggerType);
                  setTargetId('');
                }}
                className="w-full h-10 px-3 rounded-tile border border-line bg-surface text-ink text-base sm:text-sm outline-none rs-focus"
              >
                <option value="first_purchase">
                  {t('admin.purchaseGifts.triggerFirstPurchase')}
                </option>
                <option value="early_renewal">
                  {t('admin.purchaseGifts.triggerEarlyRenewal')}
                </option>
                <option value="package">{t('admin.purchaseGifts.triggerPackage')}</option>
                <option value="category">{t('admin.purchaseGifts.triggerCategory')}</option>
              </select>
            </div>

            <div className="space-y-1">
              <label htmlFor="pg-reward-type" className="text-xs font-semibold text-ink block">
                {t('admin.purchaseGifts.rewardTypeLabel')}
              </label>
              <select
                id="pg-reward-type"
                value={rewardType}
                onChange={(e) => setRewardType(e.target.value as PurchaseGiftRewardType)}
                className="w-full h-10 px-3 rounded-tile border border-line bg-surface text-ink text-base sm:text-sm outline-none rs-focus"
              >
                <option value="extra_gb">{t('admin.purchaseGifts.rewardExtraGb')}</option>
                <option value="extra_days">{t('admin.purchaseGifts.rewardExtraDays')}</option>
                <option value="wallet_credit">{t('admin.purchaseGifts.rewardWalletCredit')}</option>
                <option value="promo_code">{t('admin.purchaseGifts.rewardPromoCode')}</option>
              </select>
            </div>
          </div>

          {triggerType === 'early_renewal' && (
            <div className="space-y-1">
              <label htmlFor="pg-early-days" className="text-xs font-semibold text-ink block">
                {t('admin.purchaseGifts.minEarlyDaysLabel')}
              </label>
              <input
                id="pg-early-days"
                type="text"
                inputMode="numeric"
                dir="ltr"
                value={minEarlyDays}
                onChange={(e) => setMinEarlyDays(e.target.value)}
                className="w-full h-10 px-3 rounded-tile border border-line bg-surface text-ink tnum text-base sm:text-sm outline-none rs-focus"
              />
            </div>
          )}

          {triggerType === 'package' && (
            <div className="space-y-1">
              <label htmlFor="pg-target-pkg" className="text-xs font-semibold text-ink block">
                {t('admin.purchaseGifts.targetPackageLabel')}
              </label>
              <select
                id="pg-target-pkg"
                value={targetId}
                onChange={(e) => setTargetId(e.target.value)}
                className="w-full h-10 px-3 rounded-tile border border-line bg-surface text-ink text-base sm:text-sm outline-none rs-focus"
              >
                <option value="">—</option>
                {(packagesData?.packages ?? []).map((p) => (
                  <option key={p.id} value={p.id}>
                    {p.name} ({p.id})
                  </option>
                ))}
              </select>
            </div>
          )}

          {triggerType === 'category' && (
            <div className="space-y-1">
              <label htmlFor="pg-target-cat" className="text-xs font-semibold text-ink block">
                {t('admin.purchaseGifts.targetCategoryLabel')}
              </label>
              <select
                id="pg-target-cat"
                value={targetId}
                onChange={(e) => setTargetId(e.target.value)}
                className="w-full h-10 px-3 rounded-tile border border-line bg-surface text-ink text-base sm:text-sm outline-none rs-focus"
              >
                <option value="">—</option>
                {(packagesData?.categories ?? []).map((c) => (
                  <option key={c.id} value={c.id}>
                    {c.name}
                  </option>
                ))}
              </select>
            </div>
          )}

          <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
            <div className="space-y-1">
              <label htmlFor="pg-reward-val" className="text-xs font-semibold text-ink block">
                {t('admin.purchaseGifts.rewardValueLabel')}
              </label>
              <input
                id="pg-reward-val"
                type="text"
                inputMode="numeric"
                dir="ltr"
                value={rewardValue}
                onChange={(e) => setRewardValue(e.target.value)}
                required
                className="w-full h-10 px-3 rounded-tile border border-line bg-surface text-ink tnum text-base sm:text-sm outline-none rs-focus"
              />
            </div>

            <div className="space-y-1">
              <label htmlFor="pg-max-uses" className="text-xs font-semibold text-ink block">
                {t('admin.purchaseGifts.maxUsesPerUserLabel')}
              </label>
              <input
                id="pg-max-uses"
                type="text"
                inputMode="numeric"
                dir="ltr"
                value={maxUsesPerUser}
                onChange={(e) => setMaxUsesPerUser(e.target.value)}
                placeholder="∞"
                className="w-full h-10 px-3 rounded-tile border border-line bg-surface text-ink tnum text-base sm:text-sm outline-none rs-focus"
              />
            </div>
          </div>

          {rewardType === 'promo_code' && (
            <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
              <div className="space-y-1">
                <label htmlFor="pg-promo-type" className="text-xs font-semibold text-ink block">
                  {t('admin.purchaseGifts.promoTypeLabel')}
                </label>
                <select
                  id="pg-promo-type"
                  value={promoDiscountType}
                  onChange={(e) =>
                    setPromoDiscountType(e.target.value as 'discount_percent' | 'discount_fixed')
                  }
                  className="w-full h-10 px-3 rounded-tile border border-line bg-surface text-ink text-base sm:text-sm outline-none rs-focus"
                >
                  <option value="discount_percent">%</option>
                  <option value="discount_fixed">{t('common.currency')}</option>
                </select>
              </div>
              <div className="space-y-1">
                <label htmlFor="pg-promo-days" className="text-xs font-semibold text-ink block">
                  {t('admin.purchaseGifts.promoValidDaysLabel')}
                </label>
                <input
                  id="pg-promo-days"
                  type="text"
                  inputMode="numeric"
                  dir="ltr"
                  value={promoValidDays}
                  onChange={(e) => setPromoValidDays(e.target.value)}
                  className="w-full h-10 px-3 rounded-tile border border-line bg-surface text-ink tnum text-base sm:text-sm outline-none rs-focus"
                />
              </div>
            </div>
          )}
        </form>
      ) : (
        <div className="space-y-4 text-start">
          {isError && (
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
          )}

          <SegmentedControl
            value={tab}
            onChange={setTab}
            ariaLabel={t('admin.purchaseGifts.title')}
            options={[
              {
                id: 'offers',
                label: t('admin.purchaseGifts.tabOffers'),
                icon: Sparkles,
                count: formatNumber(gifts.length),
              },
              {
                id: 'grants',
                label: t('admin.purchaseGifts.tabGrants'),
                icon: CheckCircle2,
                count: formatNumber(recentGrants.length),
              },
            ]}
          />

          {tab === 'offers' ? (
            gifts.length === 0 ? (
              <Card subCard padding="md" className="text-center py-6">
                <p className="text-xs text-ink-muted m-0">{t('admin.purchaseGifts.emptyOffers')}</p>
              </Card>
            ) : (
              <div className="space-y-2.5">
                {gifts.map((gift) => (
                  <Card key={gift.id} subCard padding="md" className="space-y-2">
                    <div className="flex items-start justify-between gap-2">
                      <div className="min-w-0 space-y-1">
                        <div className="flex items-center gap-1.5 flex-wrap">
                          <span className="text-xs font-semibold text-ink">{gift.title}</span>
                          <Badge variant={gift.active ? 'success' : 'neutral'} size="xs" dot>
                            {gift.active
                              ? t('admin.bankCards.active')
                              : t('admin.bankCards.inactive')}
                          </Badge>
                        </div>
                        <div className="flex items-center gap-1.5 flex-wrap">
                          <Badge variant="info" size="xs">
                            <Tag className="w-3 h-3" />
                            <span>{formatTriggerLabel(gift)}</span>
                          </Badge>
                          <Badge variant="accent" size="xs" className="tnum">
                            {formatRewardBadge(
                              gift.rewardType,
                              gift.rewardValue,
                              gift.promoDiscountType
                            )}
                          </Badge>
                        </div>
                      </div>
                      <div className="flex items-center gap-1.5 shrink-0">
                        <Switch
                          checked={gift.active}
                          disabled={isBusy}
                          onChange={(next) => toggleMutation.mutate({ id: gift.id, active: next })}
                          ariaLabel={gift.title}
                        />
                        <Button
                          type="button"
                          size="xs"
                          variant="ghost"
                          disabled={isBusy}
                          onClick={() => openEditForm(gift)}
                          aria-label={t('common.edit')}
                        >
                          <Pencil className="w-3.5 h-3.5 text-ink-soft" />
                        </Button>
                        {confirmDeleteId === gift.id ? (
                          <div className="flex items-center gap-1">
                            <Button
                              type="button"
                              size="xs"
                              variant="secondary"
                              disabled={isBusy}
                              onClick={() => setConfirmDeleteId(null)}
                            >
                              {t('common.cancel')}
                            </Button>
                            <Button
                              type="button"
                              size="xs"
                              variant="danger"
                              loading={deleteMutation.isPending}
                              disabled={isBusy}
                              onClick={() => deleteMutation.mutate(gift.id)}
                            >
                              {t('common.confirm')}
                            </Button>
                          </div>
                        ) : (
                          <Button
                            type="button"
                            size="xs"
                            variant="ghost"
                            disabled={isBusy}
                            onClick={() => setConfirmDeleteId(gift.id)}
                            aria-label={t('common.delete')}
                          >
                            <Trash2 className="w-3.5 h-3.5 text-danger-fg" />
                          </Button>
                        )}
                      </div>
                    </div>
                  </Card>
                ))}
              </div>
            )
          ) : recentGrants.length === 0 ? (
            <Card subCard padding="md" className="text-center py-6">
              <p className="text-xs text-ink-muted m-0">{t('admin.purchaseGifts.emptyGrants')}</p>
            </Card>
          ) : (
            <div className="space-y-2">
              {recentGrants.map((gr) => {
                const parentGift = gifts.find((g) => g.id === gr.giftId);
                const inferredPromoType =
                  parentGift?.promoDiscountType ??
                  (gr.rewardType === 'promo_code' && gr.rewardValue > 100
                    ? 'discount_fixed'
                    : 'discount_percent');
                return (
                  <Card
                    key={gr.id}
                    subCard
                    padding="sm"
                    className="flex items-center justify-between gap-2 flex-wrap text-xs"
                  >
                    <div className="flex flex-col gap-0.5 min-w-0">
                      <span className="font-mono text-ink tnum">#{gr.telegramId}</span>
                      <span className="text-[11px] text-ink-muted">
                        {formatRewardBadge(gr.rewardType, gr.rewardValue, inferredPromoType)}
                        {gr.generatedPromoCode ? ` · ${gr.generatedPromoCode}` : ''}
                      </span>
                    </div>
                    <div className="flex items-center gap-1.5">
                      <Badge
                        variant={gr.status === 'clawed_back' ? 'warning' : 'success'}
                        size="xs"
                      >
                        {gr.status === 'clawed_back'
                          ? t('admin.purchaseGifts.statusClawedBack')
                          : t('admin.purchaseGifts.statusGranted')}
                      </Badge>
                      <span className="text-[10.5px] text-ink-muted tnum">
                        {formatIsoDate(gr.createdAt)}
                      </span>
                    </div>
                  </Card>
                );
              })}
            </div>
          )}
        </div>
      )}
    </Modal>
  );
};
