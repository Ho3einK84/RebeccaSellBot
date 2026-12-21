import React, { useState, useMemo, useEffect, useId } from 'react';
import { Wallet, Check, Plus, Minus, Settings2 } from 'lucide-react';
import { useLanguage } from '@/shared/i18n/LanguageContext.js';
import { useFormatters } from '@/shared/hooks/useFormatters.js';
import { parseSafeCurrencyInput } from '@/shared/lib/formatters.js';
import { Modal } from '@/shared/components/ui/Modal.js';
import { Button } from '@/shared/components/ui/Button.js';
import { Card } from '@/shared/components/ui/Card.js';
import { Input } from '@/shared/components/ui/Input.js';
import { IconTile } from '@/shared/components/ui/IconTile.js';
import { SegmentedControl, type SegmentedOption } from '@/shared/components/ui/SegmentedControl.js';
import type { UserProfile, BalanceOperation } from '@/shared/types/admin.js';

interface BalanceModalProps {
  user: UserProfile | null;
  onClose: () => void;
  onSubmit: (data: { operation: BalanceOperation; amount: number; reason: string }) => void;
  loading?: boolean;
}

export const BalanceModal: React.FC<BalanceModalProps> = ({
  user,
  onClose,
  onSubmit,
  loading = false,
}) => {
  const { t } = useLanguage();
  const { formatMoney, formatNumber, formatId, sanitizeDisplayName } = useFormatters();

  const [operation, setOperation] = useState<BalanceOperation>('add');
  const [amountStr, setAmountStr] = useState<string>('');
  const [reason, setReason] = useState<string>('');
  const fieldPrefix = useId();

  useEffect(() => {
    setOperation('add');
    setAmountStr('');
    setReason('');
  }, [user?.telegramId]);

  const parsedAmount = parseSafeCurrencyInput(amountStr, { allowZero: operation === 'set' });
  const numAmount = parsedAmount ?? 0;
  const isValidAmount = parsedAmount !== null;
  const isAmountInvalid = amountStr.trim().length > 0 && !isValidAmount;

  const previewNewBalance = useMemo(() => {
    if (!user) return 0;
    const cur = user.balance;
    if (operation === 'add') return cur + numAmount;
    if (operation === 'deduct') return cur - numAmount;
    return numAmount;
  }, [user, operation, numAmount]);

  const opOptions: SegmentedOption<BalanceOperation>[] = useMemo(
    () => [
      { id: 'add', label: t('admin.modals.balanceOpAdd'), icon: Plus, tone: 'ok' },
      { id: 'deduct', label: t('admin.modals.balanceOpDeduct'), icon: Minus, tone: 'danger' },
      { id: 'set', label: t('admin.modals.balanceOpSet'), icon: Settings2, tone: 'brand' },
    ],
    [t]
  );

  if (!user) return null;

  const handleFormSubmit = (e: React.FormEvent) => {
    e.preventDefault();
    if (!isValidAmount || !reason.trim()) return;
    onSubmit({ operation, amount: numAmount, reason: reason.trim() });
  };

  const handleClose = () => {
    setAmountStr('');
    setReason('');
    setOperation('add');
    onClose();
  };

  const quickAmounts = [50000, 100000, 200000, 500000, 1000000];
  const quickReasons = [
    t('admin.users.quickReasonCard'),
    t('admin.users.quickReasonCompensation'),
    t('admin.users.quickReasonAdjustment'),
  ];

  return (
    <Modal
      isOpen={Boolean(user)}
      onClose={handleClose}
      maxWidth="md"
      closeOnBackdrop={!loading}
      title={t('admin.modals.balanceTitle')}
      icon={
        <IconTile tone="brand" size="sm">
          <Wallet />
        </IconTile>
      }
      subtitle={
        <div className="flex items-center gap-1.5 flex-wrap tnum text-brand-fg">
          <span>{sanitizeDisplayName(user.firstName, user.lastName, '—').displayName}</span>
          {user.username && <bdi dir="ltr">(@{user.username})</bdi>}
          <span className="opacity-40">·</span>
          <bdi dir="ltr">#{formatId(user.telegramId)}</bdi>
        </div>
      }
      footer={
        <div className="flex items-center gap-2.5">
          <Button
            type="button"
            variant="secondary"
            className="flex-1"
            onClick={handleClose}
            disabled={loading}
          >
            {t('common.cancel')}
          </Button>

          <Button
            type="submit"
            form="admin-balance-form"
            variant="primary"
            className="flex-1"
            disabled={loading || !isValidAmount || !reason.trim()}
            loading={loading}
            icon={<Check className="w-3.5 h-3.5" />}
          >
            <span>
              {loading ? t('admin.modals.balanceSubmitting') : t('admin.modals.balanceSubmit')}
            </span>
          </Button>
        </div>
      }
    >
      <form id="admin-balance-form" onSubmit={handleFormSubmit} className="space-y-4">
        <Card subCard padding="sm" className="flex items-center justify-between text-xs">
          <span className="text-ink-soft">{t('admin.users.balanceCurLabel')}</span>
          <span className="font-semibold tnum text-sm sm:text-base text-ink">
            <bdi dir="ltr">{formatMoney(user.balance)}</bdi>{' '}
            <span className="text-xs font-normal text-ink-muted">{t('common.currency')}</span>
          </span>
        </Card>

        <SegmentedControl
          options={opOptions}
          value={operation}
          onChange={setOperation}
          role="group"
          ariaLabel={t('admin.modals.balanceTitle')}
        />

        <div className="space-y-2">
          <label htmlFor={`${fieldPrefix}-amount`} className="text-xs font-semibold block text-ink">
            {t('admin.modals.balanceAmountLabel')}
          </label>
          <Input
            id={`${fieldPrefix}-amount`}
            type="text"
            inputMode="numeric"
            dir="ltr"
            required
            aria-invalid={isAmountInvalid ? 'true' : undefined}
            className="tnum"
            placeholder={t('admin.modals.balanceAmountPlaceholder')}
            value={amountStr}
            onChange={(e) => setAmountStr(e.target.value)}
          />

          <div className="grid grid-cols-3 sm:grid-cols-5 gap-1.5 pt-0.5">
            {quickAmounts.map((quickAmt) => {
              const isSelected = numAmount === quickAmt;
              const label =
                quickAmt >= 1000000
                  ? t('admin.users.quickAmountM', {
                      amount: formatNumber(quickAmt / 1000000),
                    })
                  : t('admin.users.quickAmountK', {
                      amount: formatNumber(quickAmt / 1000),
                    });

              return (
                <button
                  key={quickAmt}
                  type="button"
                  className={`h-8 px-2 rounded-ctl text-xs press rs-focus cursor-pointer border flex items-center justify-center select-none tnum transition-colors ${
                    isSelected
                      ? 'bg-brand-soft border-brand/35 text-brand-fg font-semibold'
                      : 'bg-surface-2 border-line text-ink-soft hover:border-line-strong font-medium'
                  }`}
                  onClick={() => setAmountStr(String(quickAmt))}
                >
                  {label}
                </button>
              );
            })}
          </div>
        </div>

        {isValidAmount && (
          <div className="p-3 rounded-tile border flex items-center justify-between text-xs bg-brand-soft border-brand/25">
            <span className="text-brand-fg font-medium">
              {t('admin.users.balancePreviewLabel')}
            </span>
            <span
              className={`font-semibold tnum text-sm sm:text-base ${
                previewNewBalance < 0 ? 'text-danger-fg' : 'text-ink'
              }`}
            >
              <bdi dir="ltr">{formatMoney(previewNewBalance)}</bdi>{' '}
              <span className="text-xs font-normal text-ink-muted">{t('common.currency')}</span>
            </span>
          </div>
        )}

        <div className="space-y-2">
          <label htmlFor={`${fieldPrefix}-reason`} className="text-xs font-semibold block text-ink">
            {t('admin.modals.balanceReasonLabel')}
          </label>
          <Input
            id={`${fieldPrefix}-reason`}
            type="text"
            required
            placeholder={t('admin.modals.balanceReasonPlaceholder')}
            value={reason}
            onChange={(e) => setReason(e.target.value)}
          />

          <div className="flex flex-wrap gap-1.5 pt-0.5">
            {quickReasons.map((quickReason) => {
              const isSelected = reason === quickReason;
              return (
                <button
                  key={quickReason}
                  type="button"
                  className={`h-8 px-3 rounded-ctl text-xs press rs-focus cursor-pointer border select-none transition-colors ${
                    isSelected
                      ? 'bg-brand-soft border-brand/35 text-brand-fg font-semibold'
                      : 'bg-surface-2 border-line text-ink-muted hover:border-line-strong hover:text-ink'
                  }`}
                  onClick={() => setReason(quickReason)}
                >
                  {quickReason}
                </button>
              );
            })}
          </div>
        </div>
      </form>
    </Modal>
  );
};
