import React from 'react';
import { Loader2, Shield } from 'lucide-react';
import { useLanguage } from '@/shared/i18n/LanguageContext.js';
import { StatusScreen } from '@/shared/components/ui/StatusScreen.js';
import { AppVersionFooter } from '@/shared/components/ui/VersionBadge.js';

export const AuthLoadingScreen: React.FC = () => {
  const { t, isRtl } = useLanguage();

  return (
    <StatusScreen
      dir={isRtl ? 'rtl' : 'ltr'}
      tone="brand"
      icon={<Shield className="anim-breathe" />}
      title={
        <span className="inline-flex items-center justify-center gap-2">
          <Loader2 className="w-4 h-4 animate-spin text-brand-fg shrink-0" aria-hidden="true" />
          <span>{t('auth.connecting')}</span>
        </span>
      }
      description={t('user.serviceOnlineStatus')}
      footer={<AppVersionFooter className="border-t-0 pt-0" />}
    />
  );
};
