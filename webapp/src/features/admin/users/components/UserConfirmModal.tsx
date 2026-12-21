import React from 'react';
import { AlertTriangle, ShieldCheck } from 'lucide-react';
import { ConfirmModal } from '@/shared/components/ui/ConfirmModal.js';
import { useLanguage } from '@/shared/i18n/LanguageContext.js';

interface UserConfirmModalProps {
  isOpen: boolean;
  onClose: () => void;
  onConfirm: (reason?: string) => void;
  title: string;
  description: string;
  confirmLabel: string;
  cancelLabel?: string;
  variant?: 'danger' | 'warning' | 'primary';
  showReasonInput?: boolean;
  reasonPlaceholder?: string;
  loading?: boolean;
}

export const UserConfirmModal: React.FC<UserConfirmModalProps> = ({
  isOpen,
  onClose,
  onConfirm,
  title,
  description,
  confirmLabel,
  cancelLabel,
  variant = 'danger',
  showReasonInput = false,
  reasonPlaceholder,
  loading = false,
}) => {
  const { t } = useLanguage();

  return (
    <ConfirmModal
      isOpen={isOpen}
      onClose={onClose}
      onConfirm={onConfirm}
      title={title}
      description={description}
      confirmLabel={confirmLabel}
      cancelLabel={cancelLabel}
      variant={variant === 'primary' ? 'success' : variant}
      icon={variant === 'primary' ? <ShieldCheck /> : <AlertTriangle />}
      showReasonInput={showReasonInput}
      reasonLabel={t('admin.users.banReasonLabel')}
      reasonPlaceholder={reasonPlaceholder || t('admin.users.banReasonPlaceholder')}
      loading={loading}
    />
  );
};
