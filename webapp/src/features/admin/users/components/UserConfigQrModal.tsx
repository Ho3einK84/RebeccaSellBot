import React, { useId } from 'react';
import { QrCode, Copy, Check } from 'lucide-react';
import { Modal } from '@/shared/components/ui/Modal.js';
import { Button } from '@/shared/components/ui/Button.js';
import { IconTile } from '@/shared/components/ui/IconTile.js';
import { QrFrame } from '@/shared/components/ui/QrFrame.js';
import { useLanguage } from '@/shared/i18n/LanguageContext.js';
import { useThemeTokens } from '@/shared/theme/useThemeTokens.js';
import type { UserConfigItem } from '@/shared/types/admin.js';

interface UserConfigQrModalProps {
  config: UserConfigItem | null;
  onClose: () => void;
  onCopy: (text: string, key: string) => void;
  isCopied: boolean;
}

export const UserConfigQrModal: React.FC<UserConfigQrModalProps> = ({
  config,
  onClose,
  onCopy,
  isCopied,
}) => {
  const { t } = useLanguage();
  const { textMuted } = useThemeTokens();
  const subUrlInputId = useId();

  if (!config) return null;

  return (
    <Modal
      isOpen={Boolean(config)}
      onClose={onClose}
      maxWidth="sm"
      title={t('admin.users.qrModalTitle')}
      subtitle={<bdi dir="ltr">{config.configUsername}</bdi>}
      icon={
        <IconTile tone="brand" size="sm">
          <QrCode />
        </IconTile>
      }
      footer={
        <Button type="button" variant="secondary" size="sm" block onClick={onClose}>
          {t('common.close')}
        </Button>
      }
    >
      <div className="space-y-4 text-center">
        <div className="flex justify-center items-center py-1">
          <QrFrame
            value={config.subUrl}
            active={Boolean(config)}
            alt={config.configUsername}
            size="lg"
            darkColor="#0f172a"
            emptyText={t('admin.users.noSubUrl')}
          />
        </div>

        {config.subUrl ? (
          <div className="space-y-2 text-start">
            <label htmlFor={subUrlInputId} className={`text-xs font-medium block ${textMuted}`}>
              {t('admin.users.subUrlLabel')}
            </label>
            <div className="flex items-center gap-2">
              <input
                id={subUrlInputId}
                type="text"
                readOnly
                dir="ltr"
                value={config.subUrl}
                className="w-full h-10 sm:h-9 px-3 text-base sm:text-xs tnum rounded-ctl border outline-none truncate select-all bg-surface-2 border-line text-ink-soft"
              />
              <Button
                type="button"
                size="sm"
                variant={isCopied ? 'success' : 'secondary'}
                onClick={() => onCopy(config.subUrl!, `qr-${config.id}`)}
              >
                {isCopied ? <Check className="w-3.5 h-3.5" /> : <Copy className="w-3.5 h-3.5" />}
                <span>{isCopied ? t('common.copied') : t('common.copy')}</span>
              </Button>
            </div>
          </div>
        ) : (
          <p className={`text-xs m-0 ${textMuted}`}>{t('admin.users.noSubUrl')}</p>
        )}
      </div>
    </Modal>
  );
};
