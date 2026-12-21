import React, { useEffect, useId, useLayoutEffect, useRef, useState, type ReactNode } from 'react';
import { createPortal } from 'react-dom';
import { X } from 'lucide-react';
import { useThemeTokens } from '@/shared/theme/useThemeTokens.js';
import { useLanguage } from '@/shared/i18n/LanguageContext.js';
import { useTelegramBackButton } from '@/shared/hooks/useTelegramBackButton.js';

const useIsomorphicLayoutEffect = typeof window !== 'undefined' ? useLayoutEffect : useEffect;

const BASE_MODAL_Z_INDEX = 1000;
const MODAL_Z_INDEX_STEP = 10;

const FOCUSABLE_SELECTOR =
  'a[href], button:not([disabled]), input:not([disabled]):not([type="hidden"]), select:not([disabled]), textarea:not([disabled]), [tabindex]:not([tabindex="-1"]), details > summary';

interface ModalStackEntry {
  onEscape: () => void;
  getOverlayEl: () => HTMLDivElement | null;
  getSheetEl: () => HTMLDivElement | null;
  zIndex: number;
}
const modalStack: ModalStackEntry[] = [];
let keydownListenerAttached = false;
let rootInertCount = 0;

function setElementInert(el: HTMLElement | null, inert: boolean) {
  if (!el) return;
  const typed = el as HTMLElement & { inert?: boolean };
  typed.inert = inert;
  if (inert) {
    el.setAttribute('aria-hidden', 'true');
  } else {
    el.removeAttribute('aria-hidden');
  }
}

function syncStackedModalInertness() {
  for (let i = 0; i < modalStack.length; i++) {
    const isTop = i === modalStack.length - 1;
    setElementInert(modalStack[i]!.getOverlayEl(), !isTop);
  }
}

function acquireRootInert() {
  if (typeof document === 'undefined') return;
  rootInertCount += 1;
  if (rootInertCount === 1) {
    setElementInert(document.getElementById('root'), true);
  }
}

function releaseRootInert() {
  if (typeof document === 'undefined') return;
  rootInertCount = Math.max(0, rootInertCount - 1);
  if (rootInertCount === 0) {
    setElementInert(document.getElementById('root'), false);
  }
}

function getFocusableElements(container: HTMLElement): HTMLElement[] {
  return Array.from(container.querySelectorAll<HTMLElement>(FOCUSABLE_SELECTOR)).filter(
    (el) => el.offsetParent !== null && !el.hasAttribute('inert')
  );
}

function handleGlobalModalKeydown(e: KeyboardEvent) {
  const top = modalStack[modalStack.length - 1];
  if (!top) return;

  if (e.key === 'Escape') {
    e.stopPropagation();
    top.onEscape();
    return;
  }

  if (e.key === 'Tab') {
    const sheet = top.getSheetEl();
    if (!sheet) return;
    const focusables = getFocusableElements(sheet);
    if (focusables.length === 0) {
      e.preventDefault();
      sheet.focus();
      return;
    }
    const first = focusables[0]!;
    const last = focusables[focusables.length - 1]!;
    const active = document.activeElement as HTMLElement | null;

    if (e.shiftKey) {
      if (!active || active === first || !sheet.contains(active)) {
        e.preventDefault();
        last.focus();
      }
    } else if (!active || active === last || !sheet.contains(active)) {
      e.preventDefault();
      first.focus();
    }
  }
}

function ensureKeydownListener() {
  if (keydownListenerAttached || typeof window === 'undefined') return;
  window.addEventListener('keydown', handleGlobalModalKeydown);
  keydownListenerAttached = true;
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
  /** Accessible dialog name fallback when `customHeader` or no visible `title` is used. */
  ariaLabel?: string;
  /** Optional sticky footer bar pinned to the bottom of the modal sheet. */
  footer?: ReactNode;
  children: ReactNode;
  maxWidth?: 'sm' | 'md' | 'lg' | 'xl' | '2xl' | '4xl';
  closeOnBackdrop?: boolean;
  hideCloseButton?: boolean;
  /** Locks backdrop, Escape, Telegram BackButton, and header close X while an action is pending. */
  busy?: boolean;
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
  ariaLabel,
  footer,
  children,
  maxWidth = 'md',
  closeOnBackdrop = true,
  hideCloseButton = false,
  busy = false,
}) => {
  const { modalBoxClass } = useThemeTokens();
  const { t } = useLanguage();
  const titleId = useId();
  const overlayRef = useRef<HTMLDivElement | null>(null);
  const sheetRef = useRef<HTMLDivElement | null>(null);
  const backdropRef = useRef<HTMLDivElement | null>(null);
  const previousFocusRef = useRef<HTMLElement | null>(null);

  const canDismiss = closeOnBackdrop && !busy;
  const shouldShowCloseButton = !hideCloseButton && canDismiss;

  // Register native Telegram BackButton for EVERY open modal (priority above tabs):
  // when locked (`!canDismiss`), claim the top BackButton slot with a no-op handler so
  // presses never leak through to underlying tabs.
  useTelegramBackButton(canDismiss ? onClose : () => undefined, isOpen, 'modal');

  const escapeStateRef = useRef({ canDismiss, onClose });
  escapeStateRef.current = { canDismiss, onClose };
  const [zIndex, setZIndex] = useState<number>(BASE_MODAL_Z_INDEX);

  useIsomorphicLayoutEffect(() => {
    if (!isOpen || typeof document === 'undefined') return;

    previousFocusRef.current =
      document.activeElement instanceof HTMLElement ? document.activeElement : null;

    ensureKeydownListener();
    acquireRootInert();

    const allocatedZIndex = nextStackedZIndex();
    const entry: ModalStackEntry = {
      zIndex: allocatedZIndex,
      getOverlayEl: () => overlayRef.current,
      getSheetEl: () => sheetRef.current,
      onEscape: () => {
        if (escapeStateRef.current.canDismiss) {
          escapeStateRef.current.onClose();
        }
      },
    };
    modalStack.push(entry);
    syncStackedModalInertness();
    setZIndex(allocatedZIndex);

    // Move focus to the dialog container (`tabIndex={-1}`) rather than the first text input
    // so mobile Telegram WebViews do not auto-pop the soft keyboard on sheet open.
    const rafId =
      typeof requestAnimationFrame === 'function'
        ? requestAnimationFrame(() => {
            syncStackedModalInertness();
            const sheet = sheetRef.current;
            if (sheet && !sheet.contains(document.activeElement)) {
              sheet.focus({ preventScroll: true });
            }
          })
        : 0;

    return () => {
      if (rafId && typeof cancelAnimationFrame === 'function') {
        cancelAnimationFrame(rafId);
      }
      const idx = modalStack.indexOf(entry);
      if (idx !== -1) {
        modalStack.splice(idx, 1);
      }
      releaseRootInert();
      syncStackedModalInertness();

      const prevEl = previousFocusRef.current;
      previousFocusRef.current = null;
      const topAfterClose = modalStack[modalStack.length - 1];
      if (topAfterClose) {
        const topSheet = topAfterClose.getSheetEl();
        if (prevEl && prevEl.isConnected && topSheet?.contains(prevEl)) {
          prevEl.focus({ preventScroll: true });
        } else {
          topSheet?.focus({ preventScroll: true });
        }
      } else if (prevEl && prevEl.isConnected) {
        prevEl.focus({ preventScroll: true });
      }
    };
  }, [isOpen]);

  // Prevent desktop wheel/touch scroll chaining over the backdrop without mutating body overflow.
  useEffect(() => {
    if (!isOpen) return;
    const backdropEl = backdropRef.current;
    if (!backdropEl) return;
    const blockScroll = (e: Event) => {
      e.preventDefault();
    };
    backdropEl.addEventListener('wheel', blockScroll, { passive: false });
    backdropEl.addEventListener('touchmove', blockScroll, { passive: false });
    return () => {
      backdropEl.removeEventListener('wheel', blockScroll);
      backdropEl.removeEventListener('touchmove', blockScroll);
    };
  }, [isOpen]);

  if (!isOpen) return null;

  const hasHeader = Boolean(title || customHeader);
  const labelledById = title && !customHeader ? titleId : undefined;
  const resolvedAriaLabel = !labelledById ? ariaLabel || t('common.close') : undefined;

  const modalContent = (
    <div
      ref={overlayRef}
      role="dialog"
      aria-modal="true"
      aria-labelledby={labelledById}
      aria-label={resolvedAriaLabel}
      aria-busy={busy || undefined}
      style={{ zIndex }}
      className="rs-modal-overlay fixed inset-0 flex items-end sm:items-center justify-center sm:p-4 overscroll-contain"
    >
      {/* Soft frosted backdrop (non-scrollable scroll container + wheel guard traps scroll without mutating root overflow) */}
      <div
        ref={backdropRef}
        className="fixed inset-0 bg-scrim rs-modal-backdrop overflow-hidden overscroll-contain anim-fade touch-none"
        onClick={() => {
          if (canDismiss) onClose();
        }}
        aria-hidden="true"
      />

      {/* Minimalist Apple Liquid Glass modal / bottom-sheet surface */}
      <div
        ref={sheetRef}
        tabIndex={-1}
        onAnimationEnd={(e) => {
          if (e.target !== e.currentTarget) return;
          e.currentTarget
            .querySelectorAll('[data-glass-host]')
            .forEach((host) => host.dispatchEvent(new Event('glass-measure')));
        }}
        className={`rs-modal-sheet relative z-10 w-full ${maxWidthClasses[maxWidth]} max-h-[calc(var(--rs-vvh,var(--rs-vh))-var(--rs-safe-top)-12px)] sm:max-h-[calc(var(--rs-vvh,var(--rs-vh))-var(--rs-safe-top)-32px)] flex flex-col overflow-hidden border-t sm:border rounded-t-sheet sm:rounded-card anim-sheet sm:anim-modal outline-none shadow-[0_-18px_52px_-8px_rgba(15,23,42,0.28)] dark:shadow-[0_-20px_56px_rgba(0,0,0,0.68)] sm:shadow-[var(--shadow-popover)] ${modalBoxClass}`}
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

              {shouldShowCloseButton ? (
                <button
                  type="button"
                  onClick={onClose}
                  aria-label={t('common.close')}
                  className="rs-touch-hit w-9 h-9 rounded-full inline-flex items-center justify-center border border-line/80 bg-surface-2/90 text-ink-muted hover:text-ink hover:border-line-strong hover:bg-surface-3 rs-focus press cursor-pointer shrink-0 transition-colors"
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
