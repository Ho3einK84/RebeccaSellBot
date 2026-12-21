import React from 'react';
import { QrCode, Copy, Check, ExternalLink } from 'lucide-react';
import { Modal } from '@/shared/components/ui/Modal.js';
import { Button } from '@/shared/components/ui/Button.js';
import { IconTile } from '@/shared/components/ui/IconTile.js';
import { QrFrame } from '@/shared/components/ui/QrFrame.js';
import { useToast } from '@/shared/components/ui/Toast.js';
import { useLanguage } from '@/shared/i18n/LanguageContext.js';
import { useCopy } from '@/shared/hooks/useCopy.js';
import { useHaptic } from '@/shared/hooks/useHaptic.js';

interface QrCodeModalProps {
  isOpen: boolean;
  onClose: () => void;
  subUrl: string;
  configUsername: string;
}

export const QrCodeModal: React.FC<QrCodeModalProps> = ({
  isOpen,
  onClose,
  subUrl,
  configUsername,
}) => {
  const { t } = useLanguage();
  const { copy, isCopied } = useCopy();
  const { triggerHaptic } = useHaptic();
  const { notify } = useToast();

  const handleCopy = async () => {
    triggerHaptic('light');
    const ok = await copy(subUrl, 'qr-sub-url');
    if (ok) {
      notify(t('user.services.linkCopied'), 'success');
    }
  };

  const handleOpenLink = () => {
    triggerHaptic('light');
    if (!subUrl) return;
    if (window.Telegram?.WebApp?.openLink) {
      window.Telegram.WebApp.openLink(subUrl);
    } else {
      window.open(subUrl, '_blank', 'noopener,noreferrer');
    }
  };

  return (
    <Modal
      isOpen={isOpen}
      onClose={onClose}
      title={t('user.services.qrTitle')}
      subtitle={<bdi dir="ltr">{configUsername}</bdi>}
      icon={
        <IconTile tone="brand" size="sm">
          <QrCode />
        </IconTile>
      }
      maxWidth="sm"
    >
      <div className="flex flex-col items-center text-center gap-3.5 pt-1">
        <p className="text-xs text-ink-muted m-0 max-w-[260px] leading-relaxed">
          {t('user.services.qrHint')}
        </p>

        <QrFrame value={subUrl} active={isOpen} alt={t('user.services.qrTitle')} size="md" />

        {/* Action Button: Copy Subscription Link */}
        <div className="w-full flex flex-col gap-2 mt-1">
          <Button
            type="button"
            variant={isCopied('qr-sub-url') ? 'success' : 'primary'}
            size="md"
            block
            onClick={() => void handleCopy()}
          >
            {isCopied('qr-sub-url') ? (
              <>
                <Check className="w-4 h-4 anim-pop" />
                <span>{t('user.services.linkCopied')}</span>
              </>
            ) : (
              <>
                <Copy className="w-4 h-4" />
                <span>{t('user.services.copyLink')}</span>
              </>
            )}
          </Button>

          {/* Quick open or close */}
          <div className="flex gap-2">
            <Button
              type="button"
              variant="secondary"
              size="sm"
              onClick={handleOpenLink}
              className="flex-1"
            >
              <ExternalLink className="w-3.5 h-3.5" />
              <span>{t('user.services.openLink')}</span>
            </Button>

            <Button
              type="button"
              variant="secondary"
              size="sm"
              onClick={onClose}
              className="flex-1"
            >
              <span>{t('common.close')}</span>
            </Button>
          </div>
        </div>
      </div>
    </Modal>
  );
};
