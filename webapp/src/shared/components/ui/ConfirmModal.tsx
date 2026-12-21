import React, { useEffect, useId, useState, type ReactNode } from 'react';
import { AlertTriangle, ShieldAlert, Trash2, CheckCircle2 } from 'lucide-react';
import { useLanguage } from '@/shared/i18n/LanguageContext.js';
import { Modal } from './Modal.js';
import { Button } from './Button.js';
import { IconTile, type TileTone } from './IconTile.js';
import { Input } from './Input.js';
import { AlertBanner } from './AlertBanner.js';

export type ConfirmModalVariant = 'danger' | 'warning' | 'primary' | 'success';

export interface ConfirmModalProps {
  isOpen: boolean;
  onClose: () => void;
  onConfirm: (reason?: string) => void | Promise<void>;
  title: ReactNode;
  subtitle?: ReactNode;
  description?: ReactNode;
  details?: ReactNode;
  confirmLabel?: string;
  cancelLabel?: string;
  variant?: ConfirmModalVariant;
  icon?: ReactNode;
  loading?: boolean;
  error?: string | null;
  showReasonInput?: boolean;
  reasonLabel?: string;
  reasonPlaceholder?: string;
  reasonRequired?: boolean;
  confirmDisabled?: boolean;
  maxWidth?: 'sm' | 'md';
}

const variantTileTone: Record<ConfirmModalVariant, TileTone> = {
  danger: 'danger',
  warning: 'warn',
  primary: 'brand',
  success: 'ok',
};

const variantButtonType: Record<ConfirmModalVariant, 'danger' | 'primary' | 'success'> = {
  danger: 'danger',
  warning: 'primary',
  primary: 'primary',
  success: 'success',
};

/**
 * Unified destructive/financial confirmation modal replacing duplicated delete/confirm sheets.
 * Locks close controls while `loading`, renders inline errors without closing on failure,
 * and keeps the safe Cancel button cleanly separated from Confirm.
 */
export const ConfirmModal: React.FC<ConfirmModalProps> = ({
  isOpen,
  onClose,
  onConfirm,
  title,
  subtitle,
  description,
  details,
  confirmLabel,
  cancelLabel,
  variant = 'danger',
  icon,
  loading = false,
  error = null,
  showReasonInput = false,
  reasonLabel,
  reasonPlaceholder,
  reasonRequired = false,
  confirmDisabled = false,
  maxWidth = 'sm',
}) => {
  const { t } = useLanguage();
  const [reason, setReason] = useState('');
  const reasonId = useId();

  useEffect(() => {
    if (!isOpen) {
      setReason('');
    }
  }, [isOpen]);

  const DefaultIcon =
    variant === 'danger'
      ? Trash2
      : variant === 'warning'
        ? AlertTriangle
        : variant === 'success'
          ? CheckCircle2
          : ShieldAlert;

  const isConfirmBlocked =
    loading || confirmDisabled || (showReasonInput && reasonRequired && !reason.trim());

  const handleConfirm = () => {
    if (isConfirmBlocked) return;
    void onConfirm(showReasonInput ? reason.trim() || undefined : undefined);
  };

  return (
    <Modal
      isOpen={isOpen}
      onClose={loading ? () => undefined : onClose}
      busy={loading}
      maxWidth={maxWidth}
      title={title}
      subtitle={subtitle}
      icon={
        <IconTile tone={variantTileTone[variant]} size="sm">
          {icon ?? <DefaultIcon />}
        </IconTile>
      }
      footer={
        <div className="flex items-center gap-2.5">
          <Button
            type="button"
            variant="secondary"
            className="flex-1"
            onClick={onClose}
            disabled={loading}
          >
            {cancelLabel ?? t('common.cancel')}
          </Button>
          <Button
            type="button"
            variant={variantButtonType[variant]}
            className="flex-1"
            loading={loading}
            disabled={isConfirmBlocked}
            onClick={handleConfirm}
          >
            {confirmLabel ?? t('common.confirm')}
          </Button>
        </div>
      }
    >
      <div className="space-y-3.5 text-start">
        {description ? (
          <div className="text-xs sm:text-sm text-ink-soft leading-relaxed">{description}</div>
        ) : null}

        {details}

        {showReasonInput ? (
          <div className="space-y-1.5">
            {reasonLabel ? (
              <label htmlFor={reasonId} className="text-xs font-semibold text-ink block">
                {reasonLabel}
              </label>
            ) : null}
            <Input
              id={reasonId}
              type="text"
              value={reason}
              disabled={loading}
              onChange={(e) => setReason(e.target.value)}
              placeholder={reasonPlaceholder}
              aria-label={reasonLabel ?? reasonPlaceholder}
            />
          </div>
        ) : null}

        {error ? <AlertBanner tone="danger">{error}</AlertBanner> : null}
      </div>
    </Modal>
  );
};
