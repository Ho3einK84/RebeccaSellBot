import React, { useMemo, useState } from 'react';
import { BookOpen, Download, Loader2, Smartphone, Star, Zap } from 'lucide-react';
import { useQuery } from '@tanstack/react-query';
import { useLanguage } from '@/shared/i18n/LanguageContext.js';
import { useHaptic } from '@/shared/hooks/useHaptic.js';
import { useCopy } from '@/shared/hooks/useCopy.js';
import { useFormatters } from '@/shared/hooks/useFormatters.js';
import { api } from '@/shared/lib/api.js';
import { queryKeys } from '@/shared/lib/queryKeys.js';
import {
  buildClientConnectLinks,
  buildSmartConnectHandoffUrl,
  type SmartConnectCustomAppId,
} from '@/shared/lib/deepLinks.js';
import { getAppBaseUrl } from '@/shared/lib/basePath.js';
import { isTelegramWebApp } from '@/shared/lib/telegramNavigation.js';
import type {
  UserConfigRecord,
  UserDeviceTutorialDto,
  UserTutorialOs,
} from '@/shared/types/userPortal.js';
import { Modal } from '@/shared/components/ui/Modal.js';
import { Button } from '@/shared/components/ui/Button.js';
import { Card } from '@/shared/components/ui/Card.js';
import { Badge } from '@/shared/components/ui/Badge.js';
import { IconTile } from '@/shared/components/ui/IconTile.js';
import { AlertBanner } from '@/shared/components/ui/AlertBanner.js';
import { LiquidGlassButton } from '@/shared/components/ui/GlassPrimitives.js';

interface UserTutorialsModalProps {
  isOpen: boolean;
  onClose: () => void;
  configs?: UserConfigRecord[];
  onNotify?: (message: string, type?: 'success' | 'error') => void;
}

const ALL_OS: readonly UserTutorialOs[] = ['android', 'ios', 'windows', 'macos'];

export function detectUserTutorialOs(): UserTutorialOs {
  if (typeof window === 'undefined') return 'android';
  const tgPlatform = (window.Telegram?.WebApp?.platform || '').toLowerCase();
  if (tgPlatform === 'android' || tgPlatform === 'android_x') return 'android';
  if (tgPlatform === 'ios') return 'ios';
  if (tgPlatform === 'macos') return 'macos';

  const ua = typeof navigator !== 'undefined' ? navigator.userAgent.toLowerCase() : '';
  const maxTouchPoints = typeof navigator !== 'undefined' ? navigator.maxTouchPoints || 0 : 0;
  if (/iphone|ipad|ipod/u.test(ua)) return 'ios';
  if (/macintosh/u.test(ua) && maxTouchPoints > 1) return 'ios';
  if (/android/u.test(ua)) return 'android';
  if (/macintosh|mac os x/u.test(ua)) return 'macos';
  if (/windows|win32|win64/u.test(ua)) return 'windows';
  if (tgPlatform === 'tdesktop') return 'windows';
  return 'android';
}

export const UserTutorialsModal: React.FC<UserTutorialsModalProps> = ({
  isOpen,
  onClose,
  configs = [],
  onNotify,
}) => {
  const { t, locale } = useLanguage();
  const { triggerHaptic } = useHaptic();
  const { copy } = useCopy();
  const { formatNumber } = useFormatters();

  const detectedOs = useMemo(() => detectUserTutorialOs(), []);
  const orderedOs = useMemo<UserTutorialOs[]>(
    () => [detectedOs, ...ALL_OS.filter((os) => os !== detectedOs)],
    [detectedOs]
  );

  const [selectedOs, setSelectedOs] = useState<UserTutorialOs>(detectedOs);

  const connectableConfigs = useMemo(
    () =>
      configs.filter(
        (cfg) =>
          Boolean(cfg.subUrl) && cfg.panelStatus !== 'disabled' && cfg.panelStatus !== 'expired'
      ),
    [configs]
  );
  const [selectedConfigId, setSelectedConfigId] = useState<string>('');
  const activeConfig =
    connectableConfigs.find((c) => c.id === selectedConfigId) ?? connectableConfigs[0] ?? null;

  const { data, isLoading, isError, refetch } = useQuery({
    queryKey: queryKeys.user.tutorials,
    queryFn: () => api.getUserTutorials(),
    enabled: isOpen,
    staleTime: 5 * 60_000,
  });

  const allTutorials = useMemo(() => data?.tutorials ?? [], [data?.tutorials]);
  const isDisabledGlobally = data?.enabled === false;
  const availableOs = useMemo<UserTutorialOs[]>(() => {
    if (!data) return orderedOs;
    const present = new Set(allTutorials.map((item) => item.os));
    return orderedOs.filter((os) => present.has(os));
  }, [data, allTutorials, orderedOs]);

  const effectiveOs = availableOs.includes(selectedOs)
    ? selectedOs
    : (availableOs[0] ?? detectedOs);

  if (!isOpen) return null;

  const osLabels: Record<UserTutorialOs, string> = {
    android: t('user.tutorials.osAndroid'),
    ios: t('user.tutorials.osIos'),
    windows: t('user.tutorials.osWindows'),
    macos: t('user.tutorials.osMacos'),
  };

  const tutorials = allTutorials.filter((item) => item.os === effectiveOs);

  const handleInstall = (url: string) => {
    triggerHaptic('light');
    if (typeof window === 'undefined' || !url) return;
    if (isTelegramWebApp() && typeof window.Telegram?.WebApp?.openLink === 'function') {
      window.Telegram.WebApp.openLink(url);
      return;
    }
    window.open(url, '_blank', 'noopener,noreferrer');
  };

  const handleSmartConnect = (app: UserDeviceTutorialDto) => {
    if (!app.smartConnectAppId || !activeConfig?.subUrl) return;
    triggerHaptic('medium');
    const inTelegram = isTelegramWebApp();
    const tg = typeof window !== 'undefined' ? window.Telegram?.WebApp : undefined;

    if (inTelegram) {
      if (typeof tg?.openLink === 'function' && activeConfig.handoffToken) {
        const handoffUrl = buildSmartConnectHandoffUrl({
          origin: getAppBaseUrl(),
          appId: app.smartConnectAppId as SmartConnectCustomAppId,
          handoffToken: activeConfig.handoffToken,
          lang: locale,
        });
        if (handoffUrl) {
          tg.openLink(handoffUrl);
          return;
        }
      }
      void copy(activeConfig.subUrl, `tut-sub-${app.id}`).then((ok) => {
        if (ok) onNotify?.(t('user.tutorials.copyLinkFallback'), 'success');
      });
      return;
    }

    const links = buildClientConnectLinks(
      activeConfig.subUrl,
      effectiveOs,
      activeConfig.configUsername
    );
    const matched = links.find((l) => l.id === app.smartConnectAppId);
    if (matched && typeof window !== 'undefined') {
      window.location.href = matched.url;
    }
  };

  return (
    <Modal
      isOpen={isOpen}
      onClose={onClose}
      title={t('user.tutorials.title')}
      subtitle={t('user.tutorials.subtitle')}
      icon={
        <IconTile tone="info" size="sm">
          <BookOpen />
        </IconTile>
      }
      maxWidth="lg"
      footer={
        <Button type="button" variant="secondary" size="sm" block onClick={onClose}>
          {t('common.close')}
        </Button>
      }
    >
      <div className="space-y-4">
        {/* Single-row horizontally scrollable OS tabs (only OS with enabled tutorials) */}
        {!isDisabledGlobally && availableOs.length > 0 && (
          <div
            role="tablist"
            aria-label={t('user.tutorials.title')}
            className="flex items-center gap-1.5 overflow-x-auto pb-1 rs-scroll-fade-x"
          >
            {availableOs.map((os) => {
              const isSelected = effectiveOs === os;
              const isDetected = os === detectedOs;
              return (
                <button
                  key={os}
                  id={`tut-tab-${os}`}
                  type="button"
                  role="tab"
                  aria-selected={isSelected}
                  onClick={() => {
                    triggerHaptic('selection');
                    setSelectedOs(os);
                  }}
                  className={`relative shrink-0 min-h-10 px-3.5 py-2 rounded-tile text-xs font-semibold transition-colors flex items-center gap-1.5 cursor-pointer rs-focus border ${
                    isSelected
                      ? 'bg-brand-soft text-brand-fg border-brand/40 after:content-[""] after:absolute after:inset-x-2 after:bottom-0 after:border-b-2 after:border-brand'
                      : 'bg-surface-2/80 text-ink-soft border-line hover:bg-surface-3 hover:text-ink'
                  }`}
                >
                  <span>{osLabels[os]}</span>
                  {isDetected && (
                    <Badge variant={isSelected ? 'primary' : 'info'} size="xs">
                      {t('user.tutorials.yourDeviceBadge')}
                    </Badge>
                  )}
                </button>
              );
            })}
          </div>
        )}

        {/* Optional service picker for direct SmartConnect handoff */}
        {connectableConfigs.length > 1 && activeConfig ? (
          <div className="flex items-center justify-between gap-2 rounded-tile border border-line bg-surface-2/75 px-3 py-2">
            <label
              htmlFor="tut-active-service"
              className="text-[11.5px] font-medium text-ink-soft shrink-0 flex items-center gap-1.5"
            >
              <Smartphone className="w-3.5 h-3.5 text-brand-fg" />
              <span>{t('user.tutorials.selectServiceLabel')}</span>
            </label>
            <select
              id="tut-active-service"
              value={activeConfig.id}
              onChange={(e) => setSelectedConfigId(e.target.value)}
              className="min-w-0 max-w-[180px] h-9 sm:h-8 px-2 rounded-ctl border border-line bg-surface text-base sm:text-xs text-ink font-mono rs-focus"
            >
              {connectableConfigs.map((cfg) => (
                <option key={cfg.id} value={cfg.id}>
                  {cfg.userLabel || cfg.configUsername}
                </option>
              ))}
            </select>
          </div>
        ) : connectableConfigs.length === 0 ? (
          <AlertBanner tone="info">{t('user.tutorials.noActiveServiceHint')}</AlertBanner>
        ) : null}

        {/* OS Tab Panel */}
        <div role="tabpanel" aria-labelledby={`tut-tab-${effectiveOs}`} className="space-y-3">
          {isLoading ? (
            <div className="py-10 flex items-center justify-center text-ink-muted">
              <Loader2 className="w-5 h-5 animate-spin" />
            </div>
          ) : isError ? (
            <AlertBanner
              tone="danger"
              action={
                <Button type="button" size="xs" variant="secondary" onClick={() => void refetch()}>
                  {t('common.retry')}
                </Button>
              }
            >
              {t('common.networkError')}
            </AlertBanner>
          ) : isDisabledGlobally || availableOs.length === 0 ? (
            <Card padding="lg" className="text-center text-xs text-ink-muted">
              {t('user.tutorials.disabledError')}
            </Card>
          ) : tutorials.length === 0 ? (
            <Card padding="lg" className="text-center text-xs text-ink-muted">
              {t('user.tutorials.emptyOs')}
            </Card>
          ) : (
            tutorials.map((app) => {
              const steps = locale === 'en' ? app.stepsEn : app.stepsFa;
              const canSmartConnect = Boolean(app.smartConnectAppId && activeConfig?.subUrl);
              return (
                <Card key={app.id} padding="md" className="space-y-3">
                  <div className="flex items-center justify-between gap-2 flex-wrap">
                    <h3 className="text-sm font-bold text-ink m-0">{app.appName}</h3>
                    {app.recommended && (
                      <Badge variant="primary" size="xs">
                        <Star className="w-3 h-3 inline me-0.5" />
                        {t('user.tutorials.recommendedBadge')}
                      </Badge>
                    )}
                  </div>

                  <ol className="space-y-1.5 m-0 p-0 list-none">
                    {steps.map((step, idx) => (
                      <li
                        key={idx}
                        className="flex items-start gap-2 text-xs text-ink-soft leading-relaxed"
                      >
                        <span className="tnum inline-flex items-center justify-center w-5 h-5 rounded-full bg-brand-soft text-brand-fg text-[10.5px] font-bold shrink-0 mt-0.5">
                          {formatNumber(idx + 1)}
                        </span>
                        <span className="flex-1 min-w-0">{step}</span>
                      </li>
                    ))}
                  </ol>

                  <div className="flex items-center gap-2 flex-wrap pt-2 border-t border-line/60">
                    {canSmartConnect && (
                      <LiquidGlassButton
                        type="button"
                        size="sm"
                        variant="primary"
                        icon={<Zap />}
                        onClick={() => handleSmartConnect(app)}
                        className="flex-1 min-w-[140px]"
                      >
                        {t('user.tutorials.smartConnectBtn')}
                      </LiquidGlassButton>
                    )}
                    {app.installUrl && (
                      <Button
                        type="button"
                        size="sm"
                        variant={canSmartConnect ? 'secondary' : 'primary'}
                        onClick={() => handleInstall(app.installUrl)}
                        className={canSmartConnect ? 'shrink-0' : 'flex-1'}
                      >
                        <Download className="w-3.5 h-3.5" />
                        <span>{t('user.tutorials.installBtn')}</span>
                      </Button>
                    )}
                  </div>
                </Card>
              );
            })
          )}
        </div>
      </div>
    </Modal>
  );
};
