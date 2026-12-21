import React, { useCallback, useEffect, useRef, useState } from 'react';
import {
  ShieldX,
  AlertTriangle,
  ExternalLink,
  X,
  Lock,
  Ticket,
  MessageCircle,
  RefreshCw,
} from 'lucide-react';
import { useLanguage } from '@/shared/i18n/LanguageContext.js';
import { useTelegramBackButton } from '@/shared/hooks/useTelegramBackButton.js';
import { api } from '@/shared/lib/api.js';
import { isTelegramWebApp } from '@/shared/lib/telegramNavigation.js';
import { StatusScreen } from '@/shared/components/ui/StatusScreen.js';
import { Button, getButtonClassName } from '@/shared/components/ui/Button.js';
import { AppVersionFooter } from '@/shared/components/ui/VersionBadge.js';
import { resolveClientAppVersion } from '@/shared/lib/appVersion.js';
import type { AppVersionInfo } from '@/shared/types/api.js';

interface AuthErrorScreenProps {
  error: string | null;
  errorCode?: string | null;
  errorTitle?: string | null;
  supportUrl?: string | null;
  supportLabel?: string | null;
  onRetry?: () => void;
}

export const AuthErrorScreen: React.FC<AuthErrorScreenProps> = ({
  error,
  errorCode,
  errorTitle,
  supportUrl,
  supportLabel,
  onRetry,
}) => {
  const { t, isRtl } = useLanguage();
  const initialEnvBotRef = useRef<string>(
    ((import.meta.env.VITE_BOT_USERNAME as string | undefined) || '').replace(/^@/, '').trim()
  );
  const [resolvedBotUsername, setResolvedBotUsername] = useState<string>(initialEnvBotRef.current);
  const [serverVersion, setServerVersion] = useState<AppVersionInfo | null>(null);

  useEffect(() => {
    let cancelled = false;
    api
      .getBotInfo()
      .then((res) => {
        if (cancelled) return;
        if (!initialEnvBotRef.current && res.username) {
          setResolvedBotUsername(res.username.replace(/^@/, '').trim());
        }
        if (res.appVersion) {
          setServerVersion(res.appVersion);
        }
      })
      .catch(() => {
        // Graceful fallback to build-time metadata & tg:// when backend info is unreachable
      });
    return () => {
      cancelled = true;
    };
  }, []);

  const inTelegram = isTelegramWebApp();

  const handleClose = useCallback(() => {
    if (window.Telegram?.WebApp?.close) {
      window.Telegram.WebApp.close();
    } else {
      window.close();
    }
  }, []);

  useTelegramBackButton(handleClose, inTelegram, 'modal');

  const isBanned = errorCode === 'USER_BANNED' || error?.trim().toLowerCase() === 'user is banned';
  const isRegistrationClosed = errorCode === 'REGISTRATION_CLOSED';
  const isRegistrationInviteOnly = errorCode === 'REGISTRATION_INVITE_ONLY';
  const isRegistrationBlocked = isRegistrationClosed || isRegistrationInviteOnly;
  const isTelegramOnly =
    !isBanned && !isRegistrationBlocked && (error === 'telegramOnly' || error?.includes('ربات'));
  const isRetryable = Boolean(onRetry) && !isBanned && !isRegistrationBlocked && !isTelegramOnly;

  const displayTitle = isBanned
    ? t('user.accountBannedTitle')
    : isRegistrationBlocked
      ? errorTitle ||
        (isRegistrationInviteOnly
          ? t('auth.registrationInviteOnlyTitle')
          : t('auth.registrationClosedTitle'))
      : t('auth.authErrorTitle');

  const displayError = isBanned
    ? t('user.accountBannedDesc')
    : isRegistrationBlocked
      ? error ||
        (isRegistrationInviteOnly
          ? t('auth.registrationInviteOnlyMessage')
          : t('auth.registrationClosedMessage'))
      : isTelegramOnly
        ? t('auth.telegramOnly')
        : errorCode === 'NETWORK_ERROR' || errorCode === 'REQUEST_TIMEOUT'
          ? t('common.networkError')
          : error || t('auth.authFailed');

  const openInTelegramUrl = resolvedBotUsername ? `https://t.me/${resolvedBotUsername}` : 'tg://';

  return (
    <StatusScreen
      dir={isRtl ? 'rtl' : 'ltr'}
      tone={isBanned ? 'danger' : isRegistrationBlocked || isTelegramOnly ? 'warn' : 'danger'}
      icon={
        isRegistrationInviteOnly ? (
          <Ticket />
        ) : isRegistrationClosed ? (
          <Lock />
        ) : isTelegramOnly ? (
          <AlertTriangle />
        ) : (
          <ShieldX />
        )
      }
      title={displayTitle}
      description={<span className="whitespace-pre-line">{displayError}</span>}
      actions={
        <>
          {supportUrl && (isBanned || isRegistrationBlocked) ? (
            <a
              href={supportUrl}
              target="_blank"
              rel="noopener noreferrer"
              className={getButtonClassName({
                variant: 'primary',
                size: 'md',
                block: true,
                className: 'no-underline',
              })}
            >
              <MessageCircle className="w-4 h-4 shrink-0" />
              <span>{supportLabel || t('user.contactSupport')}</span>
            </a>
          ) : null}

          {isRetryable ? (
            <Button type="button" variant="primary" size="md" block onClick={onRetry}>
              <RefreshCw className="w-4 h-4 shrink-0" />
              <span>{t('common.retry')}</span>
            </Button>
          ) : null}

          {!isBanned ? (
            <a
              href={openInTelegramUrl}
              target="_blank"
              rel="noopener noreferrer"
              className={getButtonClassName({
                variant:
                  isRetryable || (supportUrl && isRegistrationBlocked) ? 'secondary' : 'primary',
                size: 'md',
                block: true,
                className: 'no-underline',
              })}
            >
              <ExternalLink className="w-4 h-4 shrink-0" />
              <span>{t('auth.openInTelegram')}</span>
            </a>
          ) : null}

          {inTelegram ? (
            <Button type="button" variant="secondary" block onClick={handleClose}>
              <X className="w-4 h-4 shrink-0" />
              <span>{t('auth.closeWindow')}</span>
            </Button>
          ) : null}
        </>
      }
      footer={
        <AppVersionFooter
          version={resolveClientAppVersion(serverVersion)}
          className="border-t-0 pt-0"
        />
      }
    />
  );
};
