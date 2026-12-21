import React from 'react';
import { AlertTriangle } from 'lucide-react';
import { ConfirmModal } from '@/shared/components/ui/ConfirmModal.js';
import { AlertBanner } from '@/shared/components/ui/AlertBanner.js';
import { useLanguage } from '@/shared/i18n/LanguageContext.js';
import type { PanelSummary } from '@/shared/types/admin.js';

interface DeletePanelModalProps {
  panel: PanelSummary | null;
  isOpen: boolean;
  onClose: () => void;
  onConfirm: (panelId: string) => Promise<void>;
  loading: boolean;
}

export const DeletePanelModal: React.FC<DeletePanelModalProps> = ({
  panel,
  isOpen,
  onClose,
  onConfirm,
  loading,
}) => {
  const { t } = useLanguage();

  if (!panel) return null;

  const handleDelete = async () => {
    try {
      await onConfirm(panel.id);
      onClose();
    } catch {
      // Handled by caller notification
    }
  };

  return (
    <ConfirmModal
      isOpen={isOpen}
      onClose={onClose}
      onConfirm={handleDelete}
      title={t('admin.panels.deleteModalTitle')}
      description={t('admin.panels.deleteConfirmPrompt', { name: panel.name })}
      confirmLabel={t('admin.panels.confirmDeleteBtn')}
      variant="danger"
      icon={<AlertTriangle />}
      loading={loading}
      details={
        <AlertBanner tone="danger">
          <p className="font-semibold m-0">{t('admin.panels.deleteWarningTitle')}</p>
          <p className="m-0 mt-0.5 text-xs leading-relaxed">
            {t('admin.panels.deleteWarningDesc')}
          </p>
        </AlertBanner>
      }
    />
  );
};
