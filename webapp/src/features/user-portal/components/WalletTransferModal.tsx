import React, { useId, useState } from 'react';
import { Send, Search, UserCheck, AlertCircle, ShieldAlert } from 'lucide-react';
import { useQueryClient } from '@tanstack/react-query';
import { Modal } from '@/shared/components/ui/Modal.js';
import { Button } from '@/shared/components/ui/Button.js';
import { Input } from '@/shared/components/ui/Input.js';
import { Field } from '@/shared/components/ui/Field.js';
import { IconTile } from '@/shared/components/ui/IconTile.js';
import { useLanguage } from '@/shared/i18n/LanguageContext.js';
import { useFormatters } from '@/shared/hooks/useFormatters.js';
import { useHaptic } from '@/shared/hooks/useHaptic.js';
import { useSubmitGuard } from '@/shared/hooks/useSubmitGuard.js';
import { parseSafeCurrencyInput } from '@/shared/lib/formatters.js';
import { api, ApiClientError } from '@/shared/lib/api.js';
import { queryKeys } from '@/shared/lib/queryKeys.js';
import type { RecipientPreview } from '@/shared/types/userPortal.js';

interface WalletTransferModalProps {
  isOpen: boolean;
  onClose: () => void;
  availableBalance: number;
  hasCreditLimit?: boolean;
  debtAmount?: number;
  minAmount: number;
  currency?: string;
  onNotify: (message: string, type?: 'success' | 'error') => void;
}

export const WalletTransferModal: React.FC<WalletTransferModalProps> = ({
  isOpen,
  onClose,
  availableBalance,
  hasCreditLimit = false,
  debtAmount = 0,
  minAmount,
  currency: propCurrency,
  onNotify,
}) => {
  const { t } = useLanguage();
  const { formatToman } = useFormatters();
  const { triggerHaptic } = useHaptic();
  const { runGuarded } = useSubmitGuard();
  const queryClient = useQueryClient();
  const fieldPrefix = useId();

  const currency = propCurrency || t('common.currency');

  const [recipientInput, setRecipientInput] = useState('');
  const [recipient, setRecipient] = useState<RecipientPreview | null>(null);
  const [amountInput, setAmountInput] = useState('');
  const [note, setNote] = useState('');
  const [confirmStep, setConfirmStep] = useState(false);
  const [isLookingUp, setIsLookingUp] = useState(false);
  const [isSending, setIsSending] = useState(false);
  const [errorText, setErrorText] = useState<string | null>(null);

  if (!isOpen) return null;

  const parsedAmount = parseSafeCurrencyInput(amountInput) ?? 0;
  const hasInvalidAmountInput = amountInput.trim().length > 0 && parsedAmount === 0;
  const isAmountValid = parsedAmount >= minAmount && parsedAmount <= availableBalance;

  const resetAndClose = () => {
    if (isSending) return;
    setRecipientInput('');
    setRecipient(null);
    setAmountInput('');
    setNote('');
    setConfirmStep(false);
    setErrorText(null);
    onClose();
  };

  const mapError = (err: unknown): string => {
    if (err instanceof ApiClientError) {
      if (err.code === 'TRANSFER_TARGET_NOT_FOUND')
        return t('user.services.transferTargetNotFound');
      if (err.code === 'TRANSFER_TO_SELF') return t('user.services.transferToSelf');
      if (err.code === 'TRANSFER_TARGET_BANNED') return t('user.services.transferTargetBanned');
      if (err.code === 'INSUFFICIENT_BALANCE') return t('user.shop.insufficientBalance');
      if (err.code === 'TRANSFER_BELOW_MIN') {
        return t('user.wallet.transferMinHint')
          .replace('{min}', formatToman(minAmount))
          .replace('{currency}', currency);
      }
    }
    return t('common.error');
  };

  const handleLookup = async (e: React.FormEvent) => {
    e.preventDefault();
    const trimmed = recipientInput.trim();
    if (!trimmed || isLookingUp) return;
    setIsLookingUp(true);
    setConfirmStep(false);
    setErrorText(null);
    triggerHaptic('light');

    try {
      const res = await api.previewWalletTransfer(trimmed);
      setRecipient(res.recipient);
      triggerHaptic('selection');
    } catch (err) {
      triggerHaptic('error');
      setRecipient(null);
      setErrorText(mapError(err));
    } finally {
      setIsLookingUp(false);
    }
  };

  const handleExecute = async () => {
    if (!recipient || !isAmountValid || isSending) return;
    await runGuarded(async () => {
      setIsSending(true);
      setErrorText(null);
      triggerHaptic('medium');

      try {
        const res = await api.executeWalletTransfer({
          toTelegramId: recipient.telegramId,
          amount: parsedAmount,
          ...(note.trim() ? { note: note.trim() } : {}),
        });
        await queryClient.invalidateQueries({ queryKey: queryKeys.user.profile });
        await queryClient.invalidateQueries({ queryKey: ['user', 'transactions'] });
        triggerHaptic('success');
        onNotify(
          t('user.wallet.transferSuccess')
            .replace('{amount}', formatToman(res.amount))
            .replace('{currency}', currency),
          'success'
        );
        setRecipientInput('');
        setRecipient(null);
        setAmountInput('');
        setNote('');
        setConfirmStep(false);
        setErrorText(null);
        onClose();
      } catch (err) {
        triggerHaptic('error');
        setConfirmStep(false);
        setErrorText(mapError(err));
      } finally {
        setIsSending(false);
      }
    });
  };

  return (
    <Modal
      isOpen={isOpen}
      onClose={resetAndClose}
      maxWidth="sm"
      closeOnBackdrop={!isSending}
      hideCloseButton={isSending}
      title={t('user.wallet.transferModalTitle')}
      subtitle={t('user.wallet.transferModalSubtitle')}
      icon={
        <IconTile tone="brand" size="sm">
          <Send />
        </IconTile>
      }
    >
      <div className="flex flex-col gap-3.5 text-start">
        <div className="rounded-tile border border-line bg-surface-2 px-3 py-2 text-xs flex flex-col gap-1">
          <div className="flex items-center justify-between gap-2">
            <span className="text-ink-muted">{t('user.dashboard.availableBalance')}</span>
            <bdi dir="ltr" className="font-semibold tnum text-ink">
              {formatToman(Math.max(0, availableBalance))} {currency}
            </bdi>
          </div>
          {(hasCreditLimit || debtAmount > 0) && (
            <span className="text-[11px] text-ink-muted leading-snug">
              {t('user.wallet.transferPositiveBalanceNote')}
            </span>
          )}
        </div>

        {/* Step 1: Recipient Lookup */}
        <form onSubmit={(e) => void handleLookup(e)} className="flex flex-col gap-1.5">
          <label htmlFor={`${fieldPrefix}-recipient`} className="text-xs font-medium text-ink-soft">
            {t('user.services.transferRecipientLabel')}
          </label>
          <div className="flex items-center gap-2">
            <Input
              id={`${fieldPrefix}-recipient`}
              type="text"
              dir="ltr"
              value={recipientInput}
              onChange={(e) => {
                setRecipientInput(e.target.value);
                if (recipient) setRecipient(null);
                if (confirmStep) setConfirmStep(false);
                if (errorText) setErrorText(null);
              }}
              placeholder={t('user.services.transferRecipientPlaceholder')}
              disabled={isLookingUp || isSending}
              className="flex-1 min-h-11 font-mono"
            />
            <Button
              type="submit"
              size="md"
              variant="secondary"
              loading={isLookingUp}
              disabled={!recipientInput.trim() || isLookingUp || isSending}
              icon={<Search className="w-4 h-4 shrink-0" />}
            >
              <span>{t('user.services.transferLookup')}</span>
            </Button>
          </div>
        </form>

        {/* Step 2: Verified Recipient + Amount */}
        {recipient && (
          <div className="anim-pop flex flex-col gap-3">
            <div className="rounded-tile border border-ok/30 bg-ok-soft p-3 flex items-center gap-2.5">
              <IconTile tone="ok" size="sm">
                <UserCheck />
              </IconTile>
              <div className="flex flex-col min-w-0">
                <span className="text-xs sm:text-sm font-semibold text-ink truncate">
                  {recipient.displayName}
                </span>
                <span className="text-[11px] font-mono text-ink-soft">
                  <bdi dir="ltr">
                    {recipient.username ? `${recipient.username} · ` : ''}#{recipient.telegramId}
                  </bdi>
                </span>
              </div>
            </div>

            <Field
              htmlFor={`${fieldPrefix}-amount`}
              label={t('user.wallet.transferAmountLabel').replace('{currency}', currency)}
              hint={
                <span className="tnum">
                  {t('user.wallet.transferMinHint')
                    .replace('{min}', formatToman(minAmount))
                    .replace('{currency}', currency)}
                </span>
              }
              error={hasInvalidAmountInput ? t('common.invalidAmount') : undefined}
            >
              {(controlProps) => (
                <Input
                  {...controlProps}
                  type="text"
                  inputMode="numeric"
                  dir="ltr"
                  value={amountInput}
                  onChange={(e) => {
                    setAmountInput(e.target.value);
                    if (confirmStep) setConfirmStep(false);
                    if (errorText) setErrorText(null);
                  }}
                  placeholder={String(minAmount)}
                  disabled={isSending}
                  className="min-h-11 font-mono font-semibold tnum"
                />
              )}
            </Field>

            <Field htmlFor={`${fieldPrefix}-note`} label={t('user.wallet.transferNoteLabel')}>
              {(controlProps) => (
                <Input
                  {...controlProps}
                  type="text"
                  maxLength={120}
                  value={note}
                  onChange={(e) => {
                    setNote(e.target.value);
                    if (confirmStep) setConfirmStep(false);
                  }}
                  placeholder={t('user.wallet.transferNotePlaceholder')}
                  disabled={isSending}
                />
              )}
            </Field>

            {confirmStep ? (
              <div className="rounded-tile border border-warn/35 bg-warn-soft/75 p-3 flex flex-col gap-2.5 anim-pop">
                <div className="flex items-start gap-2 text-xs text-warn-fg leading-relaxed">
                  <ShieldAlert className="w-4 h-4 shrink-0 mt-0.5" />
                  <div className="space-y-0.5">
                    <div className="font-semibold">
                      {t('user.wallet.transferConfirmButton')
                        .replace('{amount}', formatToman(parsedAmount))
                        .replace('{currency}', currency)}
                    </div>
                    <div className="text-[11px] opacity-90">
                      {recipient.displayName} (<bdi dir="ltr">#{recipient.telegramId}</bdi>)
                    </div>
                  </div>
                </div>
                <div className="flex items-center gap-2">
                  <Button
                    type="button"
                    variant="secondary"
                    size="md"
                    className="flex-1"
                    disabled={isSending}
                    onClick={() => setConfirmStep(false)}
                  >
                    {t('common.cancel')}
                  </Button>
                  <Button
                    type="button"
                    variant="primary"
                    size="md"
                    className="flex-1"
                    loading={isSending}
                    disabled={!isAmountValid || isSending}
                    onClick={() => void handleExecute()}
                    icon={<Send className="w-4 h-4 shrink-0" />}
                  >
                    <span>{t('common.confirm')}</span>
                  </Button>
                </div>
              </div>
            ) : (
              <Button
                type="button"
                variant="primary"
                size="md"
                block
                disabled={!isAmountValid || isSending}
                onClick={() => {
                  triggerHaptic('selection');
                  setConfirmStep(true);
                }}
              >
                <Send className="w-4 h-4 shrink-0" />
                <span>
                  {parsedAmount > 0
                    ? t('user.wallet.transferConfirmButton')
                        .replace('{amount}', formatToman(parsedAmount))
                        .replace('{currency}', currency)
                    : t('common.confirm')}
                </span>
              </Button>
            )}
          </div>
        )}

        {errorText && (
          <div
            role="alert"
            className="rounded-tile border border-danger/30 bg-danger-soft p-2.5 text-xs text-danger-fg flex items-start gap-2"
          >
            <AlertCircle className="w-4 h-4 shrink-0 mt-0.5" />
            <span>{errorText}</span>
          </div>
        )}
      </div>
    </Modal>
  );
};
