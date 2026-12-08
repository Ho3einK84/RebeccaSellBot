import React, { useEffect, useState } from 'react';
import { Gift, Sparkles, Copy, Check, Phone, CheckCircle2, Wifi, Send } from 'lucide-react';
import { generateQrDataUrl } from '@/shared/lib/qrcode.js';
import { useQueryClient } from '@tanstack/react-query';
import { useLanguage } from '@/shared/i18n/LanguageContext.js';
import { useFormatters } from '@/shared/hooks/useFormatters.js';
import { useHaptic } from '@/shared/hooks/useHaptic.js';
import { useCopy } from '@/shared/hooks/useCopy.js';
import { useTelegramContactVerification } from '@/shared/hooks/useTelegramContactVerification.js';
import { api, ApiClientError } from '@/shared/lib/api.js';
import { queryKeys } from '@/shared/lib/queryKeys.js';
import { Button } from '@/shared/components/ui/Button.js';
import { LiquidActionButton, LiquidGlassButton } from '@/shared/components/ui/GlassPrimitives.js';
import { Badge } from '@/shared/components/ui/Badge.js';
import { Card } from '@/shared/components/ui/Card.js';
import { IconTile } from '@/shared/components/ui/IconTile.js';
import { Modal } from '@/shared/components/ui/Modal.js';
import { SmartConnectButtons } from './SmartConnectButtons.js';
import { ForcedJoinModal, extractForcedJoinPayload } from './ForcedJoinGate.js';
import type {
  ForcedJoinChannelDto,
  TrialClaimResponse,
  UserTrialStatus,
} from '@/shared/types/userPortal.js';

interface FreeTrialBannerProps {
  trial: UserTrialStatus | null | undefined;
  botUsername?: string;
  compact?: boolean;
  onClaimed?: (result: TrialClaimResponse) => void;
  onNotify: (message: string, type?: 'success' | 'error') => void;
}

export const FreeTrialBanner: React.FC<FreeTrialBannerProps> = ({
  trial,
  botUsername,
  compact = false,
  onClaimed,
  onNotify,
}) => {
  const { t } = useLanguage();
  const { formatNumber, formatDecimal } = useFormatters();
  const { triggerHaptic } = useHaptic();
  const queryClient = useQueryClient();

  const [isClaiming, setIsClaiming] = useState(false);
  const [needsPhoneGate, setNeedsPhoneGate] = useState(false);
  const [forcedJoinChannels, setForcedJoinChannels] = useState<ForcedJoinChannelDto[] | null>(null);

  const executeClaim = async (options?: { fromActionButton?: boolean }) => {
    const fromActionButton = options?.fromActionButton ?? false;
    if (isClaiming) {
      if (fromActionButton) throw new Error('TRIAL_CLAIM_IN_PROGRESS');
      return;
    }
    setIsClaiming(true);
    if (!fromActionButton) {
      triggerHaptic('medium');
    }
    try {
      const res = await api.claimUserTrial();
      if (!fromActionButton) {
        triggerHaptic('success');
      }
      await queryClient.invalidateQueries({ queryKey: queryKeys.user.profile });
      await queryClient.invalidateQueries({ queryKey: queryKeys.user.configs });
      await queryClient.invalidateQueries({ queryKey: queryKeys.user.trial });
      setNeedsPhoneGate(false);
      setForcedJoinChannels(null);
      onNotify(t('user.trial.modalTitle'), 'success');
      onClaimed?.(res);
    } catch (err: unknown) {
      if (!fromActionButton) {
        triggerHaptic('error');
      }
      const fjPayload = extractForcedJoinPayload(err);
      if (fjPayload) {
        setForcedJoinChannels(fjPayload.channels);
        if (fromActionButton) throw err;
        return;
      }
      if (err instanceof ApiClientError) {
        if (err.code === 'PHONE_VERIFICATION_REQUIRED') {
          setNeedsPhoneGate(true);
          if (fromActionButton) throw err;
          return;
        }
        if (err.code === 'TRIAL_ALREADY_USED') {
          onNotify(t('user.trial.alreadyUsed'), 'error');
          void queryClient.invalidateQueries({ queryKey: queryKeys.user.profile });
          if (fromActionButton) throw err;
          return;
        }
        if (err.code === 'TRIAL_DISABLED') {
          onNotify(t('user.trial.disabled'), 'error');
          if (fromActionButton) throw err;
          return;
        }
        if (err.code === 'OUT_OF_STOCK') {
          onNotify(t('user.trial.outOfStock'), 'error');
          void queryClient.invalidateQueries({ queryKey: queryKeys.user.profile });
          void queryClient.invalidateQueries({ queryKey: queryKeys.user.trial });
          if (fromActionButton) throw err;
          return;
        }
        if (err.code === 'DAILY_LIMIT_REACHED') {
          onNotify(t('user.trial.dailyLimitReached'), 'error');
          void queryClient.invalidateQueries({ queryKey: queryKeys.user.profile });
          void queryClient.invalidateQueries({ queryKey: queryKeys.user.trial });
          if (fromActionButton) throw err;
          return;
        }
        if (err.code === 'CAPACITY_FULL' || err.code === 'SERVICE_UNAVAILABLE') {
          onNotify(t('user.trial.capacityFull'), 'error');
          void queryClient.invalidateQueries({ queryKey: queryKeys.user.profile });
          void queryClient.invalidateQueries({ queryKey: queryKeys.user.trial });
          if (fromActionButton) throw err;
          return;
        }
      }
      onNotify(t('user.trial.failed'), 'error');
      if (fromActionButton) throw err;
    } finally {
      setIsClaiming(false);
    }
  };

  const phoneVerify = useTelegramContactVerification({
    botUsername,
    onVerified: () => {
      setNeedsPhoneGate(false);
      void executeClaim();
    },
  });

  if (!trial || !trial.enabled || !trial.eligible) return null;

  const isCapacityUnavailable = trial.capacityAvailable === false;
  const showPhonePrompt =
    !isCapacityUnavailable && (needsPhoneGate || Boolean(trial.phoneVerificationRequired));

  return (
    <Card
      tone={isCapacityUnavailable ? 'default' : 'brand'}
      padding={compact ? 'md' : 'lg'}
      className={`rs-editorial-trial flex flex-col gap-3.5 text-start relative overflow-hidden ${
        isCapacityUnavailable ? 'opacity-80' : ''
      }`}
    >
      <div className="flex items-start justify-between gap-3">
        <div className="flex items-start gap-3 min-w-0">
          <IconTile
            tone={isCapacityUnavailable ? 'neutral' : 'brand'}
            size={compact ? 'sm' : 'md'}
            className="shadow-sm"
          >
            <Gift />
          </IconTile>
          <div className="flex flex-col gap-1 min-w-0 flex-1">
            <div className="flex items-center gap-2 flex-wrap">
              <h3 className="text-[13px] sm:text-sm font-semibold text-ink m-0">
                {t('user.trial.title')}
              </h3>
              {isCapacityUnavailable ? (
                <Badge variant="error" size="xs">
                  {t('user.trial.unavailableBadge')}
                </Badge>
              ) : (
                <Badge variant="primary" size="xs">
                  <Sparkles className="w-3 h-3" />
                  <span>{t('user.trial.badge')}</span>
                </Badge>
              )}
            </div>
            <p className="text-xs text-ink-soft m-0 leading-relaxed">
              {isCapacityUnavailable
                ? trial.unavailableReason === 'trial_daily_limit_reached'
                  ? t('user.trial.dailyLimitReached')
                  : trial.unavailableReason === 'trial_out_of_stock'
                    ? t('user.trial.outOfStock')
                    : t('user.trial.capacityFull')
                : showPhonePrompt
                  ? t('user.trial.phoneRequiredDesc')
                  : t('user.trial.desc')
                      .replace('{gb}', formatDecimal(trial.gb))
                      .replace('{days}', formatNumber(trial.days))}
            </p>
          </div>
        </div>
      </div>

      {showPhonePrompt && phoneVerify.statusMessage === 'cancelled' && (
        <p className="text-[11px] text-warn-fg bg-warn-soft border border-warn/20 rounded-ctl px-3 py-2 m-0 leading-relaxed">
          {t('user.trial.phoneCancelledHint')}
        </p>
      )}

      {showPhonePrompt && phoneVerify.statusMessage === 'timeout' && (
        <p className="text-[11px] text-info-fg bg-info-soft border border-info/20 rounded-ctl px-3 py-2 m-0 leading-relaxed">
          {t('user.trial.phoneTimeoutHint')}
        </p>
      )}

      {showPhonePrompt ? (
        <div className="flex flex-col sm:flex-row gap-2.5 pt-0.5">
          <LiquidGlassButton
            type="button"
            variant="primary"
            size="lg"
            loading={phoneVerify.isVerifying || isClaiming}
            disabled={phoneVerify.isVerifying || isClaiming}
            icon={<Phone />}
            onClick={phoneVerify.startVerification}
            className="min-h-11 w-full sm:flex-1"
          >
            {phoneVerify.isVerifying
              ? t('user.shop.verifyPhoneWaiting')
              : t('user.trial.verifyAndClaim')}
          </LiquidGlassButton>
          {phoneVerify.supportsNativeRequestContact && (
            <Button
              type="button"
              variant="secondary"
              size="lg"
              onClick={phoneVerify.openBotFallback}
              className="rounded-full w-full sm:w-auto shrink-0"
            >
              <Send className="w-4 h-4 shrink-0 text-brand-fg" />
              <span>{t('user.shop.verifyPhoneInBot')}</span>
            </Button>
          )}
        </div>
      ) : isCapacityUnavailable ? (
        <Button type="button" variant="secondary" size="md" disabled block>
          <Sparkles className="w-4 h-4 shrink-0" />
          <span>{t('user.trial.unavailableBadge')}</span>
        </Button>
      ) : (
        <div className="flex w-full sm:justify-start">
          <LiquidActionButton
            variant="primary"
            size="md"
            icon={<Sparkles />}
            pendingLabel={t('user.trial.claiming')}
            successLabel={t('user.trial.claimedShort')}
            disabled={isClaiming}
            onAction={() => executeClaim({ fromActionButton: true })}
            onActionError={() => undefined}
            className="w-full justify-center sm:w-auto"
          >
            {t('user.trial.claimCta')}
          </LiquidActionButton>
        </div>
      )}
      <ForcedJoinModal
        isOpen={Boolean(forcedJoinChannels)}
        channels={forcedJoinChannels ?? []}
        action="trial"
        onClose={() => setForcedJoinChannels(null)}
        onVerified={() => {
          setForcedJoinChannels(null);
          void executeClaim();
        }}
        onNotify={onNotify}
      />
    </Card>
  );
};

interface FreeTrialResultModalProps {
  result: TrialClaimResponse | null;
  onClose: () => void;
  onGoToServices: () => void;
  onNotify: (message: string, type?: 'success' | 'error') => void;
}

export const FreeTrialResultModal: React.FC<FreeTrialResultModalProps> = ({
  result,
  onClose,
  onGoToServices,
  onNotify,
}) => {
  const { t } = useLanguage();
  const { copy, isCopied } = useCopy();
  const { triggerHaptic } = useHaptic();
  const [qrSrc, setQrSrc] = useState('');

  useEffect(() => {
    if (!result?.subUrl) {
      setQrSrc('');
      return;
    }
    let cancelled = false;
    generateQrDataUrl(result.subUrl, {
      width: 210,
      margin: 1.5,
      color: { dark: '#000000', light: '#ffffff' },
    })
      .then((url) => {
        if (!cancelled) setQrSrc(url);
      })
      .catch(() => {
        if (!cancelled) setQrSrc('');
      });
    return () => {
      cancelled = true;
    };
  }, [result?.subUrl]);

  if (!result) return null;

  const handleCopy = async () => {
    if (!result.subUrl) return;
    triggerHaptic('light');
    const ok = await copy(result.subUrl, 'trial-sub-url');
    if (ok) onNotify(t('user.services.linkCopied'), 'success');
  };

  return (
    <Modal
      isOpen={Boolean(result)}
      onClose={onClose}
      maxWidth="md"
      title={t('user.trial.modalTitle')}
      subtitle={t('user.trial.modalSubtitle')}
      icon={
        <IconTile tone="ok" size="sm">
          <CheckCircle2 />
        </IconTile>
      }
      footer={
        <div className="flex items-center gap-2">
          <Button type="button" variant="secondary" className="flex-1" onClick={onClose}>
            {t('common.close')}
          </Button>
          <Button
            type="button"
            variant="primary"
            className="flex-1"
            onClick={() => {
              onClose();
              onGoToServices();
            }}
          >
            <Wifi className="w-4 h-4 shrink-0" />
            <span>{t('user.shop.goToServices')}</span>
          </Button>
        </div>
      }
    >
      <div className="flex flex-col gap-4 text-start">
        {qrSrc && (
          <div className="flex justify-center">
            <div className="rounded-tile bg-white p-2.5 border border-line shadow-sm">
              <img src={qrSrc} alt="Trial QR Code" className="w-44 h-44 block" />
            </div>
          </div>
        )}

        <div className="rounded-tile border border-line bg-surface-2 p-3 flex items-center justify-between gap-2">
          <div className="flex flex-col min-w-0">
            <span className="text-[11px] text-ink-muted">{t('user.shop.configUsername')}</span>
            <bdi dir="ltr" className="text-xs sm:text-sm font-mono font-semibold text-ink truncate">
              {result.configUsername}
            </bdi>
          </div>
          {result.subUrl && (
            <Button
              type="button"
              size="sm"
              variant={isCopied('trial-sub-url') ? 'success' : 'secondary'}
              onClick={() => void handleCopy()}
            >
              {isCopied('trial-sub-url') ? (
                <Check className="w-3.5 h-3.5" />
              ) : (
                <Copy className="w-3.5 h-3.5" />
              )}
              <span>
                {isCopied('trial-sub-url') ? t('common.copied') : t('user.services.copyLink')}
              </span>
            </Button>
          )}
        </div>

        {result.subUrl && (
          <SmartConnectButtons
            subUrl={result.subUrl}
            configUsername={result.configUsername}
            handoffToken={result.handoffToken}
          />
        )}
      </div>
    </Modal>
  );
};
