import React, { useMemo } from 'react';
import { ExternalLink, Smartphone, Zap } from 'lucide-react';
import { useLanguage } from '@/shared/i18n/LanguageContext.js';
import { useHaptic } from '@/shared/hooks/useHaptic.js';
import { useCopy } from '@/shared/hooks/useCopy.js';
import { useToast } from '@/shared/components/ui/Toast.js';
import {
  buildClientConnectLinks,
  buildSmartConnectHandoffUrl,
  type ClientConnectLink,
} from '@/shared/lib/deepLinks.js';
import { getAppBaseUrl } from '@/shared/lib/basePath.js';
import { isTelegramWebApp } from '@/shared/lib/telegramNavigation.js';
import { Badge } from '@/shared/components/ui/Badge.js';
import { LiquidGlassButton } from '@/shared/components/ui/GlassPrimitives.js';

interface SmartConnectButtonsProps {
  subUrl: string;
  configUsername?: string;
  handoffToken?: string | null;
}

export const SmartConnectButtons: React.FC<SmartConnectButtonsProps> = ({
  subUrl,
  configUsername,
  handoffToken,
}) => {
  const { t, locale } = useLanguage();
  const { triggerHaptic } = useHaptic();
  const { copy } = useCopy();
  const { notify } = useToast();

  const platform = typeof window !== 'undefined' ? window.Telegram?.WebApp?.platform : undefined;

  const links = useMemo(
    () => buildClientConnectLinks(subUrl, platform, configUsername),
    [subUrl, platform, configUsername]
  );

  if (links.length === 0) return null;

  const recommendedLink = links.find((item) => item.recommended) ?? null;
  const secondaryLinks = links.filter((item) => item !== recommendedLink);

  const getDisplayName = (item: ClientConnectLink) =>
    item.id === 'browser' ? t('user.services.subPageLabel') : item.name;

  const handleOpen = (item: ClientConnectLink) => {
    triggerHaptic('light');
    if (typeof window === 'undefined') return;

    const tg = window.Telegram?.WebApp;
    const inTelegram = isTelegramWebApp();

    if (item.id === 'browser') {
      if (inTelegram && typeof tg?.openLink === 'function') {
        tg.openLink(item.url);
        return;
      }
      window.open(item.url, '_blank', 'noopener,noreferrer');
      return;
    }

    // Inside Telegram Mini App WebViews (Android/iOS/Desktop), direct navigation to
    // custom schemes (`happ://`, `v2rayng://`, etc.) fails with `ERR_UNKNOWN_URL_SCHEME`
    // and replaces the Mini App screen. Hand off via same-origin HTTPS `/open` through
    // `Telegram.WebApp.openLink` so the system browser opens the native client cleanly.
    if (inTelegram) {
      if (typeof tg?.openLink === 'function' && handoffToken) {
        const handoffUrl = buildSmartConnectHandoffUrl({
          origin: getAppBaseUrl(),
          appId: item.id,
          handoffToken,
          lang: locale,
        });
        if (handoffUrl) {
          tg.openLink(handoffUrl);
          return;
        }
      }
      // Never navigate the Telegram WebView directly to a custom scheme when handoffToken is absent.
      void copy(subUrl, 'smart-connect-fallback').then((ok) => {
        if (ok) {
          notify(t('user.services.linkCopied'), 'success');
        }
      });
      return;
    }

    window.location.href = item.url;
  };

  return (
    <div className="flex flex-col gap-2.5 text-start">
      <div className="flex items-center justify-between gap-2">
        <div className="flex items-center gap-1.5 text-xs font-semibold text-ink-soft">
          <Smartphone className="w-3.5 h-3.5 text-brand-fg shrink-0" />
          <span>{t('user.services.smartConnectTitle')}</span>
        </div>
        {recommendedLink ? (
          <Badge variant="primary" size="xs">
            {t('user.services.recommendedBadge')}
          </Badge>
        ) : null}
      </div>
      <p className="text-[11px] text-ink-muted m-0 leading-relaxed">
        {t('user.services.smartConnectHint')}
      </p>

      {recommendedLink ? (
        <LiquidGlassButton
          size="md"
          variant="primary"
          block
          icon={<Zap />}
          onClick={() => handleOpen(recommendedLink)}
        >
          {getDisplayName(recommendedLink)}
        </LiquidGlassButton>
      ) : null}

      {secondaryLinks.length > 0 ? (
        <div className="grid grid-cols-2 sm:grid-cols-3 gap-2">
          {secondaryLinks.map((item) => (
            <button
              key={item.id}
              type="button"
              onClick={() => handleOpen(item)}
              className="min-h-10 px-3 py-2 rounded-tile border border-line bg-surface-2/85 hover:bg-surface-3 hover:border-line-strong text-xs font-medium text-ink-soft hover:text-ink flex items-center justify-between gap-1.5 press rs-focus cursor-pointer transition-colors"
            >
              <span className="truncate font-semibold">{getDisplayName(item)}</span>
              <ExternalLink className="w-3 h-3 opacity-60 shrink-0" />
            </button>
          ))}
        </div>
      ) : null}
    </div>
  );
};
