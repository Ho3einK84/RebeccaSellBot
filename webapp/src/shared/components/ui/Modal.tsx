import React, { useEffect, useId, useLayoutEffect, useRef, useState, type ReactNode } from 'react';
import { createPortal } from 'react-dom';
import { X } from 'lucide-react';
import { useThemeTokens } from '@/shared/theme/useThemeTokens.js';
import { useLanguage } from '@/shared/i18n/LanguageContext.js';
import { useTelegramBackButton } from '@/shared/hooks/useTelegramBackButton.js';

const useIsomorphicLayoutEffect = typeof window !== 'undefined' ? useLayoutEffect : useEffect;

const BASE_MODAL_Z_INDEX = 1000;
const MODAL_Z_INDEX_STEP = 10;

interface ModalStackEntry {
  onEscape: () => void;
  zIndex: number;
}
const modalStack: ModalStackEntry[] = [];
let escapeListenerAttached = false;

function handleGlobalModalEscape(e: KeyboardEvent) {
  if (e.key !== 'Escape') return;
  const top = modalStack[modalStack.length - 1];
  if (top) {
    e.stopPropagation();
    top.onEscape();
  }
}

function ensureEscapeListener() {
  if (escapeListenerAttached || typeof window === 'undefined') return;
  window.addEventListener('keydown', handleGlobalModalEscape);
  escapeListenerAttached = true;
}

function nextStackedZIndex(): number {
  const top = modalStack[modalStack.length - 1];
  return top ? top.zIndex + MODAL_Z_INDEX_STEP : BASE_MODAL_Z_INDEX;
}

export interface ModalProps {
  isOpen: boolean;
  onClose: () => void;
  title?: ReactNode;
  subtitle?: ReactNode;
  icon?: ReactNode;
  /** Optional rich header content rendered in the sticky header bar alongside the close button. */
  customHeader?: ReactNode;
  /** Optional sticky footer bar pinned to the bottom of the modal sheet. */
  footer?: ReactNode;
  children: ReactNode;
  maxWidth?: 'sm' | 'md' | 'lg' | 'xl' | '2xl' | '4xl';
  closeOnBackdrop?: boolean;
  hideCloseButton?: boolean;
}

const maxWidthClasses = {
  sm: 'sm:max-w-sm',
  md: 'sm:max-w-md',
  lg: 'sm:max-w-lg',
  xl: 'sm:max-w-xl',
  '2xl': 'sm:max-w-2xl',
  '4xl': 'sm:max-w-4xl',
} as const;

export const Modal: React.FC<ModalProps> = ({
  isOpen,
  onClose,
  title,
  subtitle,
  icon,
  customHeader,
  footer,
  children,
  maxWidth = 'md',
  closeOnBackdrop = true,
  hideCloseButton = false,
}) => {
  const { modalBoxClass } = useThemeTokens();
  const { t } = useLanguage();
  const titleId = useId();

  // Register native Telegram BackButton for EVERY open modal:
  // when `closeOnBackdrop` is false (e.g. irreversible processing modal), claim the
  // top BackButton slot with a no-op handler so presses never leak through to underlying tabs.
  useTelegramBackButton(closeOnBackdrop ? onClose : () => undefined, isOpen);

  const escapeStateRef = useRef({ closeOnBackdrop, onClose });
  escapeStateRef.current = { closeOnBackdrop, onClose };
  const [zIndex, setZIndex] = useState<number>(BASE_MODAL_Z_INDEX);

  useIsomorphicLayoutEffect(() => {
    if (!isOpen || typeof document === 'undefined') return;

    ensureEscapeListener();
    const allocatedZIndex = nextStackedZIndex();
    const entry: ModalStackEntry = {
      zIndex: allocatedZIndex,
      onEscape: () => {
        if (escapeStateRef.current.closeOnBackdrop) {
          escapeStateRef.current.onClose();
        }
      },
    };
    modalStack.push(entry);
    setZIndex(allocatedZIndex);

    return () => {
      const idx = modalStack.indexOf(entry);
      if (idx !== -1) {
        modalStack.splice(idx, 1);
      }
    };
  }, [isOpen]);

  if (!isOpen) return null;

  const hasHeader = Boolean(title || customHeader);

  const modalContent = (
    <div
      role="dialog"
      aria-modal="true"
      aria-labelledby={title && !customHeader ? titleId : undefined}
      style={{ zIndex }}
      className="rs-modal-overlay fixed inset-0 flex items-end sm:items-center justify-center sm:p-4 overscroll-contain"
    >
      {/* Soft frosted backdrop (non-scrollable scroll container traps wheel/touch scroll without body overflow mutation) */}
      <div
        className="fixed inset-0 bg-slate-950/38 dark:bg-black/68 rs-modal-backdrop overflow-hidden overscroll-contain anim-fade touch-none"
        onClick={() => {
          if (closeOnBackdrop) onClose();
        }}
        aria-hidden="true"
      />

      {/* Minimalist Apple Liquid Glass modal / bottom-sheet surface */}
      <div
        onAnimationEnd={(e) => {
          if (e.target !== e.currentTarget) return;
          e.currentTarget
            .querySelectorAll('[data-glass-host]')
            .forEach((host) => host.dispatchEvent(new Event('glass-measure')));
        }}
        className={`rs-modal-sheet relative z-10 w-full ${maxWidthClasses[maxWidth]} max-h-[calc(var(--rs-vvh,var(--rs-vh))-var(--rs-safe-top)-12px)] sm:max-h-[calc(var(--rs-vvh,var(--rs-vh))-var(--rs-safe-top)-32px)] flex flex-col overflow-hidden border-t sm:border rounded-t-[26px] sm:rounded-[24px] anim-sheet sm:anim-modal shadow-[0_-18px_52px_-8px_rgba(15,23,42,0.28)] dark:shadow-[0_-20px_56px_rgba(0,0,0,0.68)] sm:shadow-[var(--shadow-popover)] ${modalBoxClass}`}
      >
        {/* Seamless Sticky Modal Header + Mobile Grab Handle */}
        {hasHeader ? (
          <div className="bg-surface/92 border-b border-line/75 shrink-0 text-start">
            <div className="flex sm:hidden justify-center pt-2.5 pb-1" aria-hidden="true">
              <div className="w-9 h-1 rounded-full bg-ink-muted/25" />
            </div>
            <div className="flex items-start justify-between gap-3 px-4 sm:px-5 pt-2 sm:pt-4 pb-3.5">
              {customHeader ? (
                <div className="min-w-0 flex-1">{customHeader}</div>
              ) : (
                <div className="flex items-center gap-3 min-w-0 flex-1">
                  {icon ? <span className="shrink-0 flex items-center">{icon}</span> : null}
                  <div className="min-w-0 flex-1">
                    {title ? (
                      <h3
                        id={titleId}
                        className="font-semibold text-[15px] sm:text-base text-ink leading-[1.35] m-0 truncate"
                      >
                        {title}
                      </h3>
                    ) : null}
                    {subtitle ? (
                      <div className="mt-0.5 text-[11.5px] text-ink-muted leading-snug line-clamp-2">
                        {subtitle}
                      </div>
                    ) : null}
                  </div>
                </div>
              )}

              {!hideCloseButton ? (
                <button
                  type="button"
                  onClick={onClose}
                  aria-label={t('common.close')}
                  className="w-8 h-8 rounded-full inline-flex items-center justify-center border border-line/80 bg-surface-2/90 text-ink-muted hover:text-ink hover:border-line-strong hover:bg-surface-3 rs-focus press cursor-pointer shrink-0 transition-colors"
                >
                  <X className="w-4 h-4" />
                </button>
              ) : null}
            </div>
          </div>
        ) : (
          <div className="flex sm:hidden justify-center pt-2.5 pb-1 shrink-0" aria-hidden="true">
            <div className="w-9 h-1 rounded-full bg-ink-muted/25" />
          </div>
        )}

        {/* Scrollable Modal Body */}
        <div
          className={`flex-1 overflow-y-auto overscroll-contain px-4 sm:px-5 py-4 text-start ${footer ? '' : 'rs-modal-safe-bottom'}`}
        >
          {children}
        </div>

        {/* Minimalist Sticky Modal Footer */}
        {footer ? (
          <div className="border-t border-line/75 bg-surface/94 shrink-0 rs-modal-safe-bottom">
            <div className="px-4 sm:px-5 py-3">{footer}</div>
          </div>
        ) : null}
      </div>
    </div>
  );

  if (typeof document !== 'undefined' && document.body) {
    return createPortal(modalContent, document.body);
  }

  return modalContent;
};
