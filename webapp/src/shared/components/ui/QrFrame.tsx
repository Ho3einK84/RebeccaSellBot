import React, { useEffect, useState } from 'react';
import { AlertCircle, RefreshCw } from 'lucide-react';
import { generateQrDataUrl } from '@/shared/lib/qrcode.js';
import { Button } from './Button.js';
import { useLanguage } from '@/shared/i18n/LanguageContext.js';
import { useHaptic } from '@/shared/hooks/useHaptic.js';

export interface QrFrameProps {
  /** Text/URL encoded in the QR code. */
  value?: string | null;
  /** Accessible alt text for the rendered QR image. */
  alt: string;
  /** Whether generation is active (e.g. parent modal open). Defaults to true. */
  active?: boolean;
  /** Render size preset. */
  size?: 'sm' | 'md' | 'lg';
  /** QR dark module color. Defaults to '#000000'. */
  darkColor?: string;
  /** Fallback text when `value` is empty. */
  emptyText?: string;
  /** Optional error text override. */
  errorText?: string;
  /** Optional retry button label override. */
  retryLabel?: string;
  className?: string;
}

const SIZE_CONFIG = {
  sm: { width: 220, boxClass: 'w-40 h-40', padClass: 'p-2.5' },
  md: { width: 280, boxClass: 'w-[200px] h-[200px] sm:w-[220px] sm:h-[220px]', padClass: 'p-3.5' },
  lg: { width: 320, boxClass: 'w-56 h-56', padClass: 'p-3' },
} as const;

/**
 * Shared high-contrast white-matte QR code canvas with quiet-zone framing,
 * lazy QR generation, loading state, and inline error retry across both themes.
 */
export const QrFrame: React.FC<QrFrameProps> = ({
  value,
  alt,
  active = true,
  size = 'md',
  darkColor = '#000000',
  emptyText,
  errorText,
  retryLabel,
  className = '',
}) => {
  const { t } = useLanguage();
  const { triggerHaptic } = useHaptic();
  const [qrSrc, setQrSrc] = useState<string>('');
  const [hasError, setHasError] = useState(false);
  const [retryKey, setRetryKey] = useState(0);

  const cfg = SIZE_CONFIG[size];

  useEffect(() => {
    setQrSrc('');
    setHasError(false);
    if (!value || !active) return;

    let cancelled = false;
    generateQrDataUrl(value, {
      width: cfg.width,
      margin: 1.5,
      errorCorrectionLevel: 'M',
      color: {
        dark: darkColor,
        light: '#ffffff',
      },
    })
      .then((url) => {
        if (!cancelled) {
          setQrSrc(url);
          setHasError(false);
        }
      })
      .catch(() => {
        if (!cancelled) {
          setQrSrc('');
          setHasError(true);
        }
      });

    return () => {
      cancelled = true;
    };
  }, [value, active, cfg.width, darkColor, retryKey]);

  return (
    <div
      className={`bg-white ${cfg.padClass} rounded-card border border-line shadow-[var(--shadow-card)] inline-flex items-center justify-center ${className}`}
    >
      {!value ? (
        <div
          className={`${cfg.boxClass} flex items-center justify-center text-neutral-600 text-xs text-center px-2`}
        >
          {emptyText ?? t('common.loading')}
        </div>
      ) : hasError ? (
        <div
          className={`${cfg.boxClass} flex flex-col items-center justify-center gap-2 p-2 text-center`}
        >
          <AlertCircle className="w-7 h-7 text-red-700" aria-hidden="true" />
          <span className="text-xs text-red-700 font-medium">
            {errorText ?? t('user.services.qrError')}
          </span>
          <Button
            type="button"
            variant="danger"
            size="xs"
            icon={<RefreshCw className="w-3.5 h-3.5" />}
            onClick={() => {
              triggerHaptic('light');
              setRetryKey((k) => k + 1);
            }}
            className="mt-1"
          >
            <span>{retryLabel ?? t('user.services.qrRetry')}</span>
          </Button>
        </div>
      ) : qrSrc ? (
        <img
          src={qrSrc}
          alt={alt}
          className={`${cfg.boxClass} block object-contain select-none pointer-events-none anim-pop`}
        />
      ) : (
        <div
          className={`${cfg.boxClass} flex items-center justify-center text-neutral-600 text-xs`}
        >
          {t('common.loading')}
        </div>
      )}
    </div>
  );
};
