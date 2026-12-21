import React from 'react';
import { CheckCircle2 } from 'lucide-react';
import { useLanguage } from '@/shared/i18n/LanguageContext.js';
import { useFormatters } from '@/shared/hooks/useFormatters.js';
import { formatReceiptShortId } from '@/shared/lib/formatters.js';
import { ConfirmModal } from '@/shared/components/ui/ConfirmModal.js';
import { Card } from '@/shared/components/ui/Card.js';
import { AlertBanner } from '@/shared/components/ui/AlertBanner.js';
import type { TopupReceipt } from '@/shared/types/admin.js';

interface BatchApproveModalProps {
  receipts: TopupReceipt[];
  isOpen: boolean;
  onClose: () => void;
  onConfirm: (receipts: TopupReceipt[]) => void;
  loading?: boolean;
}

export const BatchApproveModal: React.FC<BatchApproveModalProps> = ({
  receipts,
  isOpen,
  onClose,
  onConfirm,
  loading = false,
}) => {
  const { t } = useLanguage();
  const { formatMoney, formatNumber, formatId } = useFormatters();

  if (!isOpen || receipts.length === 0) return null;

  const totalAmount = receipts.reduce((sum, r) => sum + r.amount, 0);

  return (
    <ConfirmModal
      isOpen={isOpen}
      onClose={onClose}
      onConfirm={() => onConfirm(receipts)}
      title={t('admin.receipts.batchApproveTitle')}
      confirmLabel={t('admin.receipts.batchApproveConfirmBtn')}
      variant="success"
      icon={<CheckCircle2 />}
      maxWidth="md"
      loading={loading}
      details={
        <div className="space-y-3.5">
          <AlertBanner tone="warn">
            {t('admin.receipts.batchApproveConfirmBody', {
              count: formatNumber(receipts.length),
              amount: `${formatMoney(totalAmount)} ${t('common.currency')}`,
            })}
          </AlertBanner>

          <Card subCard padding="sm" className="max-h-52 overflow-y-auto space-y-1.5 text-xs">
            {receipts.map((rec) => (
              <div
                key={rec.id}
                className="flex items-center justify-between p-2 rounded-ctl bg-surface border border-line tnum text-[11px]"
              >
                <div className="flex items-center gap-2">
                  <bdi dir="ltr" className="tnum font-medium text-ink-muted">
                    #{formatReceiptShortId(rec.id)}
                  </bdi>
                  <span className="tnum text-ink-soft">
                    {t('common.idLabel')}{' '}
                    <bdi dir="ltr" className="font-medium">
                      #{formatId(rec.telegramId)}
                    </bdi>
                  </span>
                </div>
                <span className="font-semibold text-ok-fg">
                  <bdi dir="ltr">{formatMoney(rec.amount)}</bdi>{' '}
                  <span className="font-normal text-[10px] text-ink-muted">
                    {t('common.currency')}
                  </span>
                </span>
              </div>
            ))}
          </Card>

          <div className="flex items-center justify-between px-1 text-xs">
            <span className="text-ink-muted">
              {t('admin.receipts.batchSelectedCount', { count: formatNumber(receipts.length) })}
            </span>
            <span className="font-semibold tnum text-sm text-ink">
              <bdi dir="ltr">{formatMoney(totalAmount)}</bdi>{' '}
              <span className="font-normal text-xs text-ink-muted">{t('common.currency')}</span>
            </span>
          </div>
        </div>
      }
    />
  );
};
