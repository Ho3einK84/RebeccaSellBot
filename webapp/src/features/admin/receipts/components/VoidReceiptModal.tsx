import React, { useState, useEffect, useId } from 'react';
import { Ban, ShieldAlert } from 'lucide-react';
import { useLanguage } from '@/shared/i18n/LanguageContext.js';
import { useFormatters } from '@/shared/hooks/useFormatters.js';
import { ConfirmModal } from '@/shared/components/ui/ConfirmModal.js';
import { Card } from '@/shared/components/ui/Card.js';
import { Switch } from '@/shared/components/ui/Switch.js';
import { Textarea } from '@/shared/components/ui/Input.js';
import type { TopupReceipt } from '@/shared/types/admin.js';

interface VoidReceiptModalProps {
  receipt: TopupReceipt | null;
  onClose: () => void;
  onConfirm: (
    receipt: TopupReceipt,
    options: { reason?: string; disablePurchasedConfigs: boolean }
  ) => void;
  loading?: boolean;
}

export const VoidReceiptModal: React.FC<VoidReceiptModalProps> = ({
  receipt,
  onClose,
  onConfirm,
  loading = false,
}) => {
  const { t } = useLanguage();
  const { formatMoney, formatId, formatReceiptShortId } = useFormatters();
  const [reason, setReason] = useState('');
  const [disablePurchasedConfigs, setDisablePurchasedConfigs] = useState(true);
  const reasonId = useId();

  useEffect(() => {
    setReason('');
    setDisablePurchasedConfigs(true);
  }, [receipt?.id]);

  if (!receipt) return null;

  const handleClose = () => {
    setReason('');
    setDisablePurchasedConfigs(true);
    onClose();
  };

  return (
    <ConfirmModal
      isOpen={Boolean(receipt)}
      onClose={handleClose}
      onConfirm={() =>
        onConfirm(receipt, {
          reason: reason.trim() || undefined,
          disablePurchasedConfigs,
        })
      }
      maxWidth="md"
      variant="danger"
      icon={<Ban />}
      loading={loading}
      title={t('admin.receipts.voidModalTitle')}
      subtitle={
        <bdi dir="ltr" className="tnum font-medium text-danger-fg">
          #{formatReceiptShortId(receipt.id)}
        </bdi>
      }
      description={t('admin.receipts.voidModalBody', {
        amount: `${formatMoney(receipt.amount)} ${t('common.currency')}`,
      })}
      confirmLabel={
        loading ? t('admin.receipts.voidSubmitting') : t('admin.receipts.voidConfirmBtn')
      }
      details={
        <div className="space-y-3.5">
          <Card subCard padding="sm" className="text-xs space-y-1.5 tnum">
            <div className="flex justify-between gap-2">
              <span className="text-ink-muted">{t('common.userCode')}</span>
              <bdi dir="ltr" className="tnum font-medium text-ink">
                #{formatId(receipt.telegramId)}
              </bdi>
            </div>
            <div className="flex justify-between gap-2">
              <span className="text-ink-muted">{t('common.receiptCode')}</span>
              <bdi dir="ltr" className="tnum font-medium text-ink">
                #{formatReceiptShortId(receipt.id)}
              </bdi>
            </div>
          </Card>

          <Card subCard padding="sm" className="flex items-center justify-between gap-3">
            <div className="min-w-0 space-y-0.5">
              <div className="flex items-center gap-1.5 text-xs font-semibold text-ink">
                <ShieldAlert className="w-3.5 h-3.5 text-warn-fg shrink-0" />
                <span>{t('admin.receipts.voidDisableConfigsLabel')}</span>
              </div>
              <p className="text-[11px] text-ink-muted leading-relaxed m-0">
                {t('admin.receipts.voidDisableConfigsHint')}
              </p>
            </div>
            <Switch
              checked={disablePurchasedConfigs}
              onChange={setDisablePurchasedConfigs}
              ariaLabel={t('admin.receipts.voidDisableConfigsLabel')}
            />
          </Card>

          <div className="space-y-1.5">
            <label htmlFor={reasonId} className="text-xs font-semibold block text-ink">
              {t('admin.receipts.voidReasonLabel')}
            </label>
            <Textarea
              id={reasonId}
              rows={2}
              placeholder={t('admin.receipts.voidReasonPlaceholder')}
              value={reason}
              onChange={(e) => setReason(e.target.value)}
            />
          </div>
        </div>
      }
    />
  );
};
