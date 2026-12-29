import React, { useCallback, useEffect, useState } from 'react';
import { Trash2, Loader2, CheckCircle2, AlertTriangle, RefreshCw } from 'lucide-react';
import { useQueryClient } from '@tanstack/react-query';
import { Modal } from '@/shared/components/ui/Modal.js';
import { Button } from '@/shared/components/ui/Button.js';
import { IconTile } from '@/shared/components/ui/IconTile.js';
import { useLanguage } from '@/shared/i18n/LanguageContext.js';
import { useFormatters } from '@/shared/hooks/useFormatters.js';
import { useHaptic } from '@/shared/hooks/useHaptic.js';
import { useSubmitGuard } from '@/shared/hooks/useSubmitGuard.js';
import { api, ApiClientError } from '@/shared/lib/api.js';
import { mapApiErrorToMessage } from '@/shared/lib/errorMessages.js';
import { queryKeys } from '@/shared/lib/queryKeys.js';
import type { ConfigRefundQuoteResponse, UserConfigRecord } from '@/shared/types/userPortal.js';

interface ConfigDeleteRefundModalProps {
  isOpen: boolean;
  config: UserConfigRecord | null;
  currency?: string;
  onClose: () => void;
  onDeleted: () => void;
  onNotify: (message: string, type?: 'success' | 'error') => void;
}

export const ConfigDeleteRefundModal: React.FC<ConfigDeleteRefundModalProps> = ({
  isOpen,
  config,
  currency: propCurrency,
  onClose,
  onDeleted,
  onNotify,
}) => {
  const { t } = useLanguage();
  const { formatToman } = useFormatters();
  const { triggerHaptic } = useHaptic();
  const { runGuarded } = useSubmitGuard();
  const queryClient = useQueryClient();

  const currency = propCurrency || t('common.currency');

  const [quote, setQuote] = useState<ConfigRefundQuoteResponse | null>(null);
  const [quoteError, setQuoteError] = useState(false);
  const [isLoadingQuote, setIsLoadingQuote] = useState(false);
  const [isExecuting, setIsExecuting] = useState(false);
  const [confirmNoRefund, setConfirmNoRefund] = useState(false);
  const [quoteAttempt, setQuoteAttempt] = useState(0);

  const retryQuote = useCallback(() => {
    setQuoteAttempt((n) => n + 1);
  }, []);

  useEffect(() => {
    if (!isOpen || !config) return;
    let cancelled = false;
    setIsLoadingQuote(true);
    setQuoteError(false);
    setQuote(null);
    setConfirmNoRefund(false);
    api
      .getUserConfigRefundQuote(config.id)
      .then((res) => {
        if (!cancelled) setQuote(res);
      })
      .catch(() => {
        if (!cancelled) {
          setQuoteError(true);
          setQuote(null);
        }
      })
      .finally(() => {
        if (!cancelled) setIsLoadingQuote(false);
      });
    return () => {
      cancelled = true;
    };
  }, [isOpen, config, quoteAttempt]);

  if (!isOpen || !config) return null;

  const resolveReasonText = (reason?: string) => {
    switch (reason) {
      case 'already_used':
        return t('user.services.refundReasonUsed');
      case 'renewed_service':
        return t('user.services.refundReasonRenewed');
      case 'refund_window_expired':
        return t('user.services.refundReasonWindowExpired');
      case 'referral_reward_attached':
        return t('user.services.refundReasonReferral');
      case 'gift_reward_used':
        return t('user.services.refundReasonGiftUsed');
      default:
        return t('user.services.refundReasonOther');
    }
  };

  const handleDelete = async (withRefund: boolean) => {
    if (isExecuting) return;
    await runGuarded(async () => {
      setIsExecuting(true);
      triggerHaptic('warning');
      try {
        const res = await api.deleteUserConfig(config.id, withRefund);
        await queryClient.invalidateQueries({ queryKey: queryKeys.user.configs });
        await queryClient.invalidateQueries({ queryKey: queryKeys.user.profile });
        await queryClient.invalidateQueries({ queryKey: ['user', 'transactions'] });
        triggerHaptic('success');
        if (res.refunded && res.refundAmount > 0) {
          onNotify(
            t('user.services.deleteRefundSuccess')
              .replace('{amount}', formatToman(res.refundAmount))
              .replace('{currency}', currency),
            'success'
          );
        } else {
          onNotify(t('user.services.deleteConfirmSuccess'), 'success');
        }
        onDeleted();
      } catch (err: unknown) {
        if (err instanceof ApiClientError && err.status === 202) {
          await queryClient.invalidateQueries({ queryKey: queryKeys.user.configs });
          await queryClient.invalidateQueries({ queryKey: queryKeys.user.profile });
          onNotify(t('user.services.deleteRefundPending'), 'success');
          onDeleted();
          return;
        }
        triggerHaptic('error');
        onNotify(mapApiErrorToMessage(err, t), 'error');
      } finally {
        setIsExecuting(false);
      }
    });
  };

  return (
    <Modal
      isOpen={isOpen}
      onClose={isExecuting ? () => undefined : onClose}
      maxWidth="sm"
      busy={isExecuting}
      closeOnBackdrop={!isExecuting}
      hideCloseButton={isExecuting}
      title={t('user.services.deleteModalTitle')}
      subtitle={t('user.services.deleteModalSubtitle')}
      icon={
        <IconTile tone="danger" size="sm">
          <Trash2 />
        </IconTile>
      }
    >
      <div className="flex flex-col gap-3.5 text-start">
        <div className="rounded-tile border border-line bg-surface-2 px-3 py-2 text-xs flex items-center justify-between gap-2">
          <span className="text-ink-muted">{t('user.shop.configUsername')}</span>
          <bdi dir="ltr" className="font-mono font-semibold text-ink">
            {config.configUsername}
          </bdi>
        </div>

        {isLoadingQuote ? (
          <div className="flex items-center justify-center py-6 gap-2 text-xs text-ink-muted">
            <Loader2 className="w-4 h-4 animate-spin text-brand-fg" />
            <span>{t('common.loading')}</span>
          </div>
        ) : quoteError ? (
          <div
            role="alert"
            className="rounded-tile border border-danger/30 bg-danger-soft p-3.5 flex flex-col gap-2.5"
          >
            <div className="flex items-start gap-2.5">
              <AlertTriangle className="w-4 h-4 text-danger-fg shrink-0 mt-0.5" />
              <div className="flex flex-col gap-1">
                <span className="text-xs font-semibold text-danger-fg">
                  {t('common.networkError')}
                </span>
                <span className="text-[11px] text-ink-soft leading-relaxed">
                  {t('user.services.refundReasonOther')}
                </span>
              </div>
            </div>
            <Button
              type="button"
              variant="secondary"
              size="sm"
              onClick={retryQuote}
              disabled={isExecuting}
            >
              <RefreshCw className="w-3.5 h-3.5 shrink-0" />
              <span>{t('common.retry')}</span>
            </Button>
          </div>
        ) : quote?.eligible && (quote.refundAmount ?? 0) > 0 ? (
          <div className="rounded-tile border border-ok/35 bg-ok-soft p-3.5 flex flex-col gap-2">
            <div className="flex items-center gap-2 text-xs sm:text-sm font-semibold text-ok-fg">
              <CheckCircle2 className="w-4 h-4 shrink-0" />
              <span>{t('user.services.refundEligibleTitle')}</span>
            </div>
            <p className="text-xs text-ink-soft m-0 leading-relaxed">
              {t('user.services.refundEligibleDesc')}
            </p>
            <div className="flex items-baseline gap-1.5 text-lg font-bold tnum text-ok-fg">
              <bdi dir="ltr">{formatToman(quote.refundAmount ?? 0)}</bdi>
              <span className="text-xs font-medium">{currency}</span>
            </div>
            {(quote.cashbackWithheld ?? 0) > 0 && (
              <span className="text-[11px] text-ink-muted tnum">
                {t('user.services.refundCashbackWithheld')
                  .replace('{amount}', formatToman(quote.cashbackWithheld ?? 0))
                  .replace('{currency}', currency)}
              </span>
            )}
          </div>
        ) : (
          <div className="rounded-tile border border-warn/30 bg-warn-soft p-3.5 flex items-start gap-2.5">
            <AlertTriangle className="w-4 h-4 text-warn-fg shrink-0 mt-0.5" />
            <div className="flex flex-col gap-1">
              <span className="text-xs font-semibold text-ink">
                {t('user.services.refundIneligibleTitle')}
              </span>
              <span className="text-[11px] text-ink-soft leading-relaxed">
                {resolveReasonText(quote?.reason)}
              </span>
            </div>
          </div>
        )}

        {!isLoadingQuote && (
          <div className="flex flex-col gap-2 pt-1">
            {quote?.eligible && (quote.refundAmount ?? 0) > 0 && !confirmNoRefund && (
              <Button
                type="button"
                variant="primary"
                size="md"
                block
                loading={isExecuting}
                disabled={isExecuting}
                onClick={() => void handleDelete(true)}
                icon={<RefreshCw className="w-4 h-4 shrink-0" />}
              >
                <span>
                  {t('user.services.deleteWithRefundButton')
                    .replace('{amount}', formatToman(quote.refundAmount ?? 0))
                    .replace('{currency}', currency)}
                </span>
              </Button>
            )}

            {!quoteError &&
              (confirmNoRefund ? (
                <div className="rounded-tile border border-danger/35 bg-danger-soft/75 p-3 flex flex-col gap-2.5 anim-pop">
                  <div className="flex items-start gap-2 text-xs text-danger-fg leading-relaxed">
                    <AlertTriangle className="w-4 h-4 shrink-0 mt-0.5" />
                    <span>{t('user.services.deleteWithoutRefundButton')}</span>
                  </div>
                  <div className="flex items-center gap-2">
                    <Button
                      type="button"
                      variant="secondary"
                      size="md"
                      className="flex-1"
                      disabled={isExecuting}
                      onClick={() => setConfirmNoRefund(false)}
                    >
                      {t('common.cancel')}
                    </Button>
                    <Button
                      type="button"
                      variant="danger"
                      size="md"
                      className="flex-1"
                      loading={isExecuting}
                      disabled={isExecuting}
                      onClick={() => void handleDelete(false)}
                      icon={<Trash2 className="w-4 h-4 shrink-0" />}
                    >
                      <span>{t('common.confirm')}</span>
                    </Button>
                  </div>
                </div>
              ) : (
                <Button
                  type="button"
                  variant="danger"
                  size="md"
                  block
                  disabled={isExecuting}
                  onClick={() => {
                    triggerHaptic('warning');
                    setConfirmNoRefund(true);
                  }}
                >
                  <Trash2 className="w-4 h-4 shrink-0" />
                  <span>{t('user.services.deleteWithoutRefundButton')}</span>
                </Button>
              ))}

            {!confirmNoRefund && (
              <Button
                type="button"
                variant="secondary"
                size="md"
                block
                disabled={isExecuting}
                onClick={onClose}
              >
                {t('common.cancel')}
              </Button>
            )}
          </div>
        )}
      </div>
    </Modal>
  );
};
