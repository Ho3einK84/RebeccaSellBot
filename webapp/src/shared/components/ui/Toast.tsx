import React, {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
  type ReactNode,
} from 'react';
import { createPortal } from 'react-dom';
import { CheckCircle2, AlertCircle, AlertTriangle, X } from 'lucide-react';
import { useHaptic } from '@/shared/hooks/useHaptic.js';
import { useGlassRuntime } from './glassCapability.js';

export type ToastType = 'success' | 'error' | 'warning';

export interface ToastItem {
  id: string;
  message: string;
  type: ToastType;
}

export interface ToastProps {
  message: string;
  type?: ToastType;
  onDismiss?: () => void;
  dismissLabel?: string;
  className?: string;
}

export const Toast: React.FC<ToastProps> = ({
  message,
  type = 'success',
  onDismiss,
  dismissLabel = 'Dismiss',
  className = '',
}) => {
  const toneConfig = {
    success: {
      accent: 'border-s-ok',
      badge: 'bg-ok-soft text-ok-fg',
      Icon: CheckCircle2,
    },
    error: {
      accent: 'border-s-danger',
      badge: 'bg-danger-soft text-danger-fg',
      Icon: AlertCircle,
    },
    warning: {
      accent: 'border-s-warn',
      badge: 'bg-warn-soft text-warn-fg',
      Icon: AlertTriangle,
    },
  }[type];

  const Icon = toneConfig.Icon;

  return (
    <div
      role={type === 'error' ? 'alert' : 'status'}
      aria-live={type === 'error' ? 'assertive' : 'polite'}
      className={`pointer-events-auto flex items-center gap-2.5 w-full rounded-[22px] border border-line-strong border-s-4 rs-glass-chrome text-ink px-3.5 py-2.5 text-xs font-medium shadow-[var(--shadow-popover)] anim-toast ${toneConfig.accent} ${className}`}
    >
      <span
        className={`w-6 h-6 rounded-full inline-flex items-center justify-center shrink-0 anim-pop ${toneConfig.badge}`}
      >
        <Icon className="w-3.5 h-3.5" />
      </span>
      <span className="flex-1 min-w-0 leading-relaxed text-start">{message}</span>
      {onDismiss ? (
        <button
          type="button"
          onClick={onDismiss}
          className="w-7 h-7 rounded-full inline-flex items-center justify-center text-ink-muted hover:text-ink hover:bg-surface-2/80 rs-focus cursor-pointer shrink-0"
          aria-label={dismissLabel}
        >
          <X className="w-3.5 h-3.5" />
        </button>
      ) : null}
    </div>
  );
};

export interface ToastContainerProps {
  toasts: ToastItem[];
  onDismiss: (id: string) => void;
  dismissLabel?: string;
  className?: string;
}

export const ToastContainer: React.FC<ToastContainerProps> = ({
  toasts,
  onDismiss,
  dismissLabel,
  className = '',
}) => {
  if (toasts.length === 0) return null;

  const content = (
    <div
      className={`fixed inset-x-3.5 sm:inset-x-auto sm:left-1/2 sm:-translate-x-1/2 sm:w-full sm:max-w-sm z-[1200] flex flex-col gap-2 pointer-events-none ${className}`}
      style={{ top: 'calc(0.875rem + var(--rs-safe-top, 0px))' }}
    >
      {toasts.map((toast) => (
        <Toast
          key={toast.id}
          message={toast.message}
          type={toast.type}
          dismissLabel={dismissLabel}
          onDismiss={() => onDismiss(toast.id)}
        />
      ))}
    </div>
  );

  if (typeof document !== 'undefined' && document.body) {
    return createPortal(content, document.body);
  }

  return content;
};

export function enqueueToast(
  current: ToastItem[],
  message: string,
  type: ToastType = 'success',
  customId?: string,
  maxVisible = 3
): { toasts: ToastItem[]; id: string; added: boolean } {
  const existing = current.find((t) => t.message === message && t.type === type);
  if (existing) {
    return { toasts: current, id: existing.id, added: false };
  }

  const id = customId ?? `toast-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`;
  const next = [...current, { id, message, type }];
  const trimmed = next.length > maxVisible ? next.slice(next.length - maxVisible) : next;
  return { toasts: trimmed, id, added: true };
}

export function dequeueToast(current: ToastItem[], id: string): ToastItem[] {
  return current.filter((t) => t.id !== id);
}

export function useToastQueue(defaultTimeout = 3500) {
  const [toasts, setToasts] = useState<ToastItem[]>([]);
  const toastsRef = useRef<ToastItem[]>([]);
  const timersRef = useRef<Map<string, ReturnType<typeof setTimeout>>>(new Map());

  useEffect(() => {
    const timers = timersRef.current;
    return () => {
      for (const timer of timers.values()) {
        clearTimeout(timer);
      }
      timers.clear();
    };
  }, []);

  const dismissToast = useCallback((id: string) => {
    const timer = timersRef.current.get(id);
    if (timer) {
      clearTimeout(timer);
      timersRef.current.delete(id);
    }
    const next = dequeueToast(toastsRef.current, id);
    toastsRef.current = next;
    setToasts(next);
  }, []);

  const showToast = useCallback(
    (message: string, type: ToastType = 'success') => {
      const result = enqueueToast(toastsRef.current, message, type);
      if (!result.added) {
        return result.id;
      }

      toastsRef.current = result.toasts;
      setToasts(result.toasts);

      const timer = setTimeout(() => {
        timersRef.current.delete(result.id);
        const next = dequeueToast(toastsRef.current, result.id);
        toastsRef.current = next;
        setToasts(next);
      }, defaultTimeout);
      timersRef.current.set(result.id, timer);

      return result.id;
    },
    [defaultTimeout]
  );

  const clearAll = useCallback(() => {
    for (const timer of timersRef.current.values()) {
      clearTimeout(timer);
    }
    timersRef.current.clear();
    toastsRef.current = [];
    setToasts([]);
  }, []);

  return { toasts, showToast, dismissToast, clearAll };
}

interface ToastContextValue {
  notify: (message: string, type?: ToastType) => string;
  dismissToast: (id: string) => void;
  clearAll: () => void;
}

const ToastContext = createContext<ToastContextValue | null>(null);

export interface ToastProviderProps {
  children: ReactNode;
  dismissLabel?: string;
  notificationsLabel?: string;
  showLessLabel?: string;
  clearLabel?: string;
}

/**
 * Single unified Hybrid Liquid Glass toast provider shared across Admin Console,
 * User Portal, and Auth flows. Uses verbatim WebGL2 `GlassToaster` (`gather={false}`
 * so Telegram VisualViewport never shifts) on WebGL2 devices, and seamlessly falls
 * back to the CSS Liquid Glass `ToastContainer` on SSR / reduced motion / no WebGL2.
 */
export const ToastProvider: React.FC<ToastProviderProps> = ({
  children,
  dismissLabel,
  notificationsLabel = 'Notifications',
  showLessLabel = 'Show less',
  clearLabel = 'Clear',
}) => {
  const {
    toasts,
    showToast,
    dismissToast: dismissFallbackToast,
    clearAll: clearFallback,
  } = useToastQueue(3600);
  const { triggerHaptic } = useHaptic();
  const { runtime } = useGlassRuntime();

  const glassToaster = useMemo(() => {
    if (!runtime) return null;
    return runtime.createToaster({ duration: 3600 });
  }, [runtime]);

  const recentGlassMapRef = useRef<Map<string, { id: string; at: number }>>(new Map());

  const notify = useCallback(
    (message: string, type: ToastType = 'success') => {
      triggerHaptic(type === 'success' ? 'success' : type === 'warning' ? 'warning' : 'error');

      if (glassToaster) {
        const key = `${type}:${message}`;
        const now = Date.now();
        // Prune expired dedupe entries so recentGlassMapRef never grows unbounded
        if (recentGlassMapRef.current.size > 24) {
          for (const [k, entry] of recentGlassMapRef.current) {
            if (now - entry.at >= 3200) {
              recentGlassMapRef.current.delete(k);
            }
          }
        }
        const prev = recentGlassMapRef.current.get(key);
        if (prev && now - prev.at < 3200) {
          return prev.id;
        }
        const id =
          type === 'error'
            ? glassToaster.error(message, { duration: 3600 })
            : type === 'warning'
              ? glassToaster.warning(message, { duration: 3600 })
              : glassToaster.success(message, { duration: 3600 });
        recentGlassMapRef.current.set(key, { id, at: now });
        return id;
      }

      return showToast(message, type);
    },
    [glassToaster, showToast, triggerHaptic]
  );

  const dismissToast = useCallback(
    (id: string) => {
      glassToaster?.dismiss(id);
      dismissFallbackToast(id);
    },
    [glassToaster, dismissFallbackToast]
  );

  const clearAll = useCallback(() => {
    recentGlassMapRef.current.clear();
    glassToaster?.dismiss();
    clearFallback();
  }, [glassToaster, clearFallback]);

  const GlassToasterComp = runtime?.GlassToaster;

  return (
    <ToastContext.Provider value={{ notify, dismissToast, clearAll }}>
      {children}
      {GlassToasterComp && glassToaster ? (
        <GlassToasterComp
          toaster={glassToaster}
          side="top"
          align="center"
          gather={false}
          maxVisible={3}
          offset={14}
          tint={0.78}
          blur={14}
          aria-label={notificationsLabel}
          labels={{ less: showLessLabel, clear: clearLabel, close: dismissLabel }}
          className="rs-glass-toaster-region"
        />
      ) : null}
      <ToastContainer
        toasts={toasts}
        onDismiss={dismissFallbackToast}
        dismissLabel={dismissLabel}
      />
    </ToastContext.Provider>
  );
};

export function useToast(): ToastContextValue {
  const ctx = useContext(ToastContext);
  if (!ctx) {
    throw new Error('useToast must be used within a ToastProvider');
  }
  return ctx;
}
