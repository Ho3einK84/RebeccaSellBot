import React, { useState, useEffect, useId } from 'react';
import { XCircle } from 'lucide-react';
import { useLanguage } from '@/shared/i18n/LanguageContext.js';
import { useFormatters } from '@/shared/hooks/useFormatters.js';
import { ConfirmModal } from '@/shared/components/ui/ConfirmModal.js';
import { Textarea } from '@/shared/components/ui/Input.js';
import type { TopupReceipt } from '@/shared/types/admin.js';

interface RejectReceiptModalProps {
  receipt: TopupReceipt | null;
  onClose: () => void;
  onConfirm: (receipt: TopupReceipt, reason: string) => void;
  loading?: boolean;
}

export const RejectReceiptModal: React.FC<RejectReceiptModalProps> = ({
  receipt,
  onClose,
  onConfirm,
  loading = false,
}) => {
  const { t } = useLanguage();
  const { formatId, formatReceiptShortId } = useFormatters();
  const [selectedPreset, setSelectedPreset] = useState<string>('');
  const [reason, setReason] = useState<string>('');
  const reasonId = useId();

  useEffect(() => {
    setSelectedPreset('');
    setReason('');
  }, [receipt?.id]);

  if (!receipt) return null;

  const presets = [
    { key: 'unclear', label: t('admin.receipts.reasons.unclear') },
    { key: 'not_received', label: t('admin.receipts.reasons.notReceived') },
    { key: 'duplicate', label: t('admin.receipts.reasons.duplicate') },
    { key: 'amount_mismatch', label: t('admin.receipts.reasons.mismatch') },
    { key: 'other', label: t('admin.receipts.reasons.other') },
  ];

  const handleSelectPreset = (presetKey: string) => {
    setSelectedPreset(presetKey);
    if (presetKey !== 'other') {
      setReason('');
    }
  };

  const handleConfirm = () => {
    const presetObj = presets.find((p) => p.key === selectedPreset);
    const finalReason =
      reason.trim() || (selectedPreset && selectedPreset !== 'other' ? presetObj?.label : '') || '';
    if (!finalReason) return;
    onConfirm(receipt, finalReason);
  };

  const handleClose = () => {
    setSelectedPreset('');
    setReason('');
    onClose();
  };

  return (
    <ConfirmModal
      isOpen={Boolean(receipt)}
      onClose={handleClose}
      onConfirm={handleConfirm}
      maxWidth="md"
      variant="danger"
      icon={<XCircle />}
      loading={loading}
      confirmDisabled={
        (!selectedPreset && !reason.trim()) || (selectedPreset === 'other' && !reason.trim())
      }
      title={t('admin.modals.rejectTitle')}
      description={t('admin.modals.rejectConfirm', {
        id: `#${formatReceiptShortId(receipt.id)}`,
        userId: formatId(receipt.telegramId),
      })}
      confirmLabel={loading ? t('admin.modals.rejectSubmitting') : t('admin.modals.rejectSubmit')}
      details={
        <div className="space-y-3">
          <div className="space-y-2">
            <label htmlFor={reasonId} className="text-xs font-semibold block text-ink">
              {t('admin.modals.rejectReasonLabel')}
            </label>
            <div className="flex flex-wrap gap-1.5">
              {presets.map((preset) => {
                const isSelected = selectedPreset === preset.key;
                return (
                  <button
                    key={preset.key}
                    type="button"
                    aria-pressed={isSelected}
                    className={`px-3 py-1.5 rounded-ctl text-xs press rs-focus cursor-pointer border ${
                      isSelected
                        ? 'bg-danger-soft border-danger/35 text-danger-fg font-semibold'
                        : 'bg-surface-2 border-line text-ink-soft hover:border-line-strong hover:bg-surface-3'
                    }`}
                    onClick={() => handleSelectPreset(preset.key)}
                  >
                    {preset.label}
                  </button>
                );
              })}
            </div>
          </div>

          <Textarea
            id={reasonId}
            rows={2}
            placeholder={t('admin.modals.rejectReasonPlaceholder')}
            value={reason}
            onChange={(e) => setReason(e.target.value)}
          />
        </div>
      }
    />
  );
};
