import React, {
  createContext,
  useContext,
  useEffect,
  useRef,
  useState,
  type ButtonHTMLAttributes,
  type HTMLAttributes,
  type ReactNode,
} from 'react';
import { ArrowLeft, ArrowRight, Check, CheckCircle2, Loader2 } from 'lucide-react';
import { useHaptic, type HapticType } from '@/shared/hooks/useHaptic.js';
import { useLanguage } from '@/shared/i18n/LanguageContext.js';
import { useOptionalTheme } from '@/shared/theme/ThemeContext.js';
import { useGlassRuntime, wrapGlassLabel } from './glassCapability.js';

export type GlassControlSize = 'sm' | 'md' | 'lg';
export type LiquidButtonVariant = 'primary' | 'success' | 'danger' | 'tonal' | 'surface' | 'clear';

const buttonSizeClasses: Record<GlassControlSize, string> = {
  sm: 'h-8 min-h-8 px-4 text-[13px] gap-1.5 [&_svg]:size-3.5',
  md: 'h-10 min-h-10 px-5 text-sm gap-2 [&_svg]:size-4',
  lg: 'h-12 min-h-12 px-6 text-[15px] gap-2 [&_svg]:size-[18px]',
};

const iconOnlySquareClasses: Record<GlassControlSize, string> = {
  sm: 'w-8 !px-0',
  md: 'w-10 !px-0',
  lg: 'w-12 !px-0',
};

/**
 * Solid tint classes WITHOUT `background-image` gradients so `GlassLayer` (tinted mode)
 * paints genuine WebGL2 liquid glass with specular bevel & rim catchlights.
 */
const glassTintedVariantClasses: Record<Exclude<LiquidButtonVariant, 'clear'>, string> = {
  primary: 'bg-brand text-brand-ink border border-white/15 shadow-[var(--shadow-brand)]',
  success: 'bg-ok text-ok-ink border border-white/15 shadow-[var(--shadow-ok)]',
  danger: 'bg-danger text-danger-ink border border-white/15 shadow-[var(--shadow-xs)]',
  tonal: 'bg-brand-soft text-brand-fg border border-brand/25',
  surface:
    'bg-surface/92 dark:bg-surface-2/92 text-ink border border-line shadow-[var(--shadow-xs)]',
};

const cssFallbackVariantClasses: Record<LiquidButtonVariant, string> = {
  primary: 'bg-brand hover:bg-brand-hover text-brand-ink border border-white/15 rs-btn-primary',
  success: 'bg-ok hover:bg-ok/90 text-ok-ink border border-white/15 rs-btn-success',
  danger:
    'bg-danger hover:bg-danger/90 text-danger-ink border border-white/15 shadow-[var(--shadow-xs)]',
  tonal:
    'bg-brand-soft hover:bg-brand/20 text-brand-fg border border-brand/25 shadow-[var(--rs-specular-top)]',
  surface:
    'bg-surface/90 dark:bg-surface-2/90 hover:bg-surface-2 text-ink border border-line shadow-[var(--shadow-xs)]',
  clear:
    'border border-white/25 bg-white/14 hover:bg-white/22 text-white rs-backdrop-blur shadow-[var(--rs-specular-top)]',
};

/* ==========================================================================
   1. LiquidGlassLens — Travelling WebGL2 spring lens for Navs & SegmentedControl
   ========================================================================== */

export interface LiquidGlassLensProps {
  value: string | number | null;
  disabled?: boolean;
}

export const LiquidGlassLens: React.FC<LiquidGlassLensProps> = ({ value, disabled = false }) => {
  const { runtime } = useGlassRuntime();
  const theme = useOptionalTheme();
  if (!runtime || disabled) return null;
  const { GlassLens } = runtime;
  return <GlassLens key={theme} value={value} disabled={disabled} />;
};

/* ==========================================================================
   2. LiquidGlassButton — Showcase WebGL2 GlassButton with CSS fallback
   ========================================================================== */

export interface LiquidGlassButtonProps extends Omit<
  ButtonHTMLAttributes<HTMLButtonElement>,
  'children' | 'onClick'
> {
  children?: ReactNode;
  variant?: LiquidButtonVariant;
  material?: 'clear' | 'tinted';
  size?: GlassControlSize;
  icon?: ReactNode;
  iconPosition?: 'start' | 'end';
  tint?: number;
  pull?: boolean;
  tempo?: 'default' | 'quick';
  loading?: boolean;
  block?: boolean;
  haptic?: HapticType;
  onClick?: (event: React.MouseEvent<HTMLButtonElement>) => unknown;
}

export const LiquidGlassButton: React.FC<LiquidGlassButtonProps> = ({
  children,
  variant = 'primary',
  material,
  size = 'md',
  icon,
  iconPosition = 'start',
  tint,
  pull = true,
  tempo = 'quick',
  loading = false,
  block = false,
  haptic = 'light',
  disabled = false,
  className = '',
  type = 'button',
  onClick,
  ...rest
}) => {
  const { runtime } = useGlassRuntime();
  const { triggerHaptic } = useHaptic();
  const { isRtl } = useLanguage();

  const resolvedMaterial = material ?? (variant === 'clear' ? 'clear' : 'tinted');
  const isDisabled = disabled || loading;
  const isIconOnly =
    (children === undefined || children === null || children === '') && Boolean(icon);
  const displayIcon = loading ? <Loader2 className="animate-spin" aria-hidden="true" /> : icon;

  const handleClick = (event: React.MouseEvent<HTMLButtonElement>) => {
    if (isDisabled) return;
    triggerHaptic(haptic);
    return onClick?.(event);
  };

  if (runtime) {
    const { GlassButton } = runtime;
    const toneClass =
      resolvedMaterial === 'clear'
        ? ''
        : glassTintedVariantClasses[variant === 'clear' ? 'surface' : variant];
    return (
      <GlassButton
        type={type}
        material={resolvedMaterial}
        size={size}
        tint={tint}
        pull={pull}
        tempo={tempo}
        icon={displayIcon}
        iconPosition={iconPosition}
        disabled={isDisabled}
        aria-busy={loading || undefined}
        onClick={(event) => handleClick(event as React.MouseEvent<HTMLButtonElement>)}
        className={`${block ? 'w-full' : ''} ${isIconOnly ? iconOnlySquareClasses[size] : ''} ${toneClass} ${className}`}
        {...rest}
      >
        {wrapGlassLabel(children, isRtl ? 'rtl' : 'ltr')}
      </GlassButton>
    );
  }

  return (
    <button
      type={type}
      disabled={isDisabled}
      onClick={handleClick}
      className={`inline-flex shrink-0 cursor-pointer items-center justify-center rounded-full font-semibold whitespace-nowrap select-none outline-none transition-all duration-150 press rs-focus disabled:cursor-not-allowed disabled:opacity-45 [&_svg]:shrink-0 ${
        block ? 'w-full' : ''
      } ${buttonSizeClasses[size]} ${isIconOnly ? iconOnlySquareClasses[size] : ''} ${
        cssFallbackVariantClasses[variant]
      } ${className}`}
      {...rest}
    >
      {displayIcon && iconPosition === 'start' ? displayIcon : null}
      {children}
      {displayIcon && iconPosition === 'end' ? displayIcon : null}
    </button>
  );
};

/* ==========================================================================
   3. LiquidActionButton — Showcase async CTA with gooey droplet + RTL safety
   ========================================================================== */

export interface LiquidActionButtonProps extends Omit<
  ButtonHTMLAttributes<HTMLButtonElement>,
  'children' | 'onClick'
> {
  children: ReactNode;
  onAction: () => unknown;
  onActionError?: (error: unknown) => void;
  pendingLabel?: ReactNode;
  successLabel?: ReactNode;
  errorLabel?: ReactNode;
  resetAfter?: number;
  resetKey?: unknown;
  icon?: ReactNode;
  material?: 'clear' | 'tinted';
  variant?: 'primary' | 'success' | 'clear';
  size?: GlassControlSize;
  tint?: number;
  block?: boolean;
}

export const LiquidActionButton: React.FC<LiquidActionButtonProps> = ({
  children,
  onAction,
  onActionError,
  pendingLabel,
  successLabel,
  errorLabel,
  resetAfter = 0,
  resetKey,
  icon,
  material,
  variant = 'primary',
  size = 'md',
  tint,
  block = false,
  disabled = false,
  className = '',
  type = 'button',
  ...rest
}) => {
  const { runtime } = useGlassRuntime();
  const { triggerHaptic } = useHaptic();
  const { isRtl } = useLanguage();

  const [fallbackState, setFallbackState] = useState<'idle' | 'pending' | 'success'>('idle');
  const [fallbackFailed, setFallbackFailed] = useState(false);
  const aliveRef = useRef(true);

  useEffect(() => {
    aliveRef.current = true;
    return () => {
      aliveRef.current = false;
    };
  }, []);

  useEffect(() => {
    setFallbackState('idle');
    setFallbackFailed(false);
  }, [resetKey]);

  useEffect(() => {
    if (fallbackState !== 'success' || !resetAfter) return;
    const timer = setTimeout(() => {
      if (aliveRef.current) setFallbackState('idle');
    }, resetAfter);
    return () => clearTimeout(timer);
  }, [fallbackState, resetAfter]);

  const resolvedMaterial = material ?? (variant === 'clear' ? 'clear' : 'tinted');
  const dir = isRtl ? 'rtl' : 'ltr';
  const rtlSafeWrap = (node: ReactNode | undefined): ReactNode | undefined => {
    if (node === undefined) return undefined;
    if (typeof node === 'string' || typeof node === 'number') {
      return (
        <span dir={dir} className="inline-block">
          {node}
        </span>
      );
    }
    return node;
  };

  const runActionWithHaptics = async () => {
    triggerHaptic('medium');
    try {
      const result = await onAction();
      triggerHaptic('success');
      return result;
    } catch (error) {
      triggerHaptic('error');
      throw error;
    }
  };

  if (runtime) {
    const { GlassActionButton } = runtime;
    const toneClass =
      resolvedMaterial === 'clear'
        ? ''
        : variant === 'success'
          ? glassTintedVariantClasses.success
          : glassTintedVariantClasses.primary;
    const resolvedIcon = icon ?? <ArrowRight aria-hidden="true" />;

    return (
      <GlassActionButton
        type={type}
        dir="ltr"
        material={resolvedMaterial}
        size={size}
        tint={tint}
        icon={resolvedIcon}
        disabled={disabled}
        pendingLabel={rtlSafeWrap(pendingLabel)}
        successLabel={rtlSafeWrap(successLabel)}
        errorLabel={rtlSafeWrap(errorLabel)}
        resetAfter={resetAfter}
        resetKey={resetKey}
        onAction={runActionWithHaptics}
        onActionError={onActionError}
        className={`${block ? 'w-full justify-center' : ''} ${toneClass} ${className}`}
        {...rest}
      >
        {rtlSafeWrap(children)}
      </GlassActionButton>
    );
  }

  const handleFallbackClick = async () => {
    if (disabled || fallbackState !== 'idle') return;
    setFallbackFailed(false);
    setFallbackState('pending');
    try {
      await runActionWithHaptics();
      if (aliveRef.current) setFallbackState('success');
    } catch (error) {
      if (aliveRef.current) {
        setFallbackState('idle');
        setFallbackFailed(true);
      }
      onActionError?.(error);
    }
  };

  const activeLabel =
    fallbackState === 'pending'
      ? (pendingLabel ?? children)
      : fallbackState === 'success'
        ? (successLabel ?? children)
        : fallbackFailed
          ? (errorLabel ?? children)
          : children;

  const fallbackIcon =
    fallbackState === 'pending' ? (
      <Loader2 className="animate-spin" aria-hidden="true" />
    ) : fallbackState === 'success' ? (
      <Check aria-hidden="true" />
    ) : (
      (icon ?? (isRtl ? <ArrowLeft aria-hidden="true" /> : <ArrowRight aria-hidden="true" />))
    );

  return (
    <button
      type={type}
      disabled={disabled || fallbackState === 'pending'}
      aria-busy={fallbackState === 'pending'}
      onClick={() => void handleFallbackClick()}
      className={`inline-flex shrink-0 cursor-pointer items-center justify-center rounded-full font-semibold whitespace-nowrap select-none outline-none transition-all duration-150 press rs-focus disabled:cursor-not-allowed disabled:opacity-45 [&_svg]:shrink-0 ${
        block ? 'w-full' : ''
      } ${buttonSizeClasses[size]} ${
        fallbackState === 'success'
          ? cssFallbackVariantClasses.success
          : cssFallbackVariantClasses[variant]
      } ${className}`}
      {...rest}
    >
      <span>{activeLabel}</span>
      {fallbackIcon}
    </button>
  );
};

/* ==========================================================================
   4. LiquidButtonGroup — Shared single-lens toolbar for related actions
   ========================================================================== */

interface ButtonGroupContextValue {
  useWebGL: boolean;
  size: GlassControlSize;
}

const ButtonGroupContext = createContext<ButtonGroupContextValue>({
  useWebGL: false,
  size: 'sm',
});

const groupShellSizes: Record<GlassControlSize, string> = {
  sm: 'h-8 p-0.5 gap-0.5 text-xs [&_svg]:size-3.5',
  md: 'h-10 p-1 gap-0.5 text-[13px] [&_svg]:size-4',
  lg: 'h-12 p-1 gap-1 text-sm [&_svg]:size-[18px]',
};

const groupItemFallbackSizes: Record<GlassControlSize, string> = {
  sm: 'h-7 min-w-7 px-2.5 gap-1.5 text-xs [&_svg]:size-3.5',
  md: 'h-8 min-w-8 px-3 gap-1.5 text-[13px] [&_svg]:size-4',
  lg: 'h-10 min-w-10 px-4 gap-2 text-sm [&_svg]:size-[18px]',
};

export interface LiquidButtonGroupProps extends HTMLAttributes<HTMLDivElement> {
  children: ReactNode;
  size?: GlassControlSize;
  material?: 'clear' | 'tinted';
  tint?: number;
  disabled?: boolean;
}

export const LiquidButtonGroup: React.FC<LiquidButtonGroupProps> = ({
  children,
  size = 'sm',
  material = 'tinted',
  tint,
  disabled = false,
  className = '',
  ...rest
}) => {
  const { runtime } = useGlassRuntime();

  if (runtime) {
    const { GlassButtonGroup } = runtime;
    const surfaceClass =
      material === 'clear'
        ? ''
        : 'bg-surface-2/95 dark:bg-surface-3/95 text-ink border border-line';
    return (
      <ButtonGroupContext.Provider value={{ useWebGL: true, size }}>
        <GlassButtonGroup
          size={size}
          material={material}
          tint={tint}
          tempo="quick"
          disabled={disabled}
          className={`${surfaceClass} ${className}`}
          {...rest}
        >
          {children}
        </GlassButtonGroup>
      </ButtonGroupContext.Provider>
    );
  }

  return (
    <ButtonGroupContext.Provider value={{ useWebGL: false, size }}>
      <div
        role="toolbar"
        className={`inline-flex shrink-0 items-center rounded-full border border-line bg-surface-2/80 dark:bg-surface-2/85 shadow-[var(--rs-specular-top)] ${groupShellSizes[size]} ${className}`}
        {...rest}
      >
        {children}
      </div>
    </ButtonGroupContext.Provider>
  );
};

export interface LiquidButtonGroupItemProps extends ButtonHTMLAttributes<HTMLButtonElement> {
  children: ReactNode;
  reveal?: string;
  haptic?: HapticType;
}

export const LiquidButtonGroupItem: React.FC<LiquidButtonGroupItemProps> = ({
  children,
  reveal,
  haptic = 'light',
  className = '',
  onClick,
  disabled,
  type = 'button',
  ...rest
}) => {
  const { useWebGL, size } = useContext(ButtonGroupContext);
  const { runtime } = useGlassRuntime();
  const { triggerHaptic } = useHaptic();
  const { isRtl } = useLanguage();

  const handleClick = (event: React.MouseEvent<HTMLButtonElement>) => {
    if (disabled) return;
    triggerHaptic(haptic);
    onClick?.(event);
  };

  if (useWebGL && runtime) {
    const { GlassButtonGroupItem } = runtime;
    return (
      <GlassButtonGroupItem
        type={type}
        reveal={reveal}
        disabled={disabled}
        onClick={handleClick}
        className={className}
        {...rest}
      >
        {wrapGlassLabel(children, isRtl ? 'rtl' : 'ltr')}
      </GlassButtonGroupItem>
    );
  }

  return (
    <button
      type={type}
      disabled={disabled}
      aria-label={rest['aria-label'] ?? reveal}
      onClick={handleClick}
      className={`inline-flex shrink-0 cursor-pointer items-center justify-center rounded-full font-medium text-ink-soft hover:bg-surface-3/85 hover:text-ink transition-colors rs-focus press disabled:pointer-events-none disabled:opacity-45 [&_svg]:shrink-0 ${groupItemFallbackSizes[size]} ${className}`}
      {...rest}
    >
      {children}
    </button>
  );
};

export const LiquidButtonGroupSeparator: React.FC<{ className?: string }> = ({
  className = '',
}) => {
  const { useWebGL } = useContext(ButtonGroupContext);
  const { runtime } = useGlassRuntime();

  if (useWebGL && runtime) {
    const { GlassButtonGroupSeparator } = runtime;
    return <GlassButtonGroupSeparator className={className} />;
  }

  return (
    <span
      role="separator"
      aria-orientation="vertical"
      className={`mx-0.5 h-3.5 w-px shrink-0 bg-line-strong ${className}`}
    />
  );
};

/* ==========================================================================
   5. LiquidSlideToConfirm — Deliberate payment slide with RTL & tap fallback
   ========================================================================== */

export interface LiquidSlideToConfirmProps {
  /** Instruction displayed inside the slide track. */
  label: string;
  /** Label used for the accessible CSS tap button when WebGL2 or motion is disabled. */
  confirmLabel?: string;
  pendingLabel?: string;
  successLabel?: string;
  errorLabel?: string;
  onConfirm: () => unknown;
  onConfirmError?: (error: unknown) => void;
  size?: GlassControlSize;
  tone?: 'brand' | 'ok' | 'danger';
  disabled?: boolean;
  loading?: boolean;
  resetAfter?: number;
  hapticOnSuccess?: boolean;
  className?: string;
}

const slideToneClasses: Record<'brand' | 'ok' | 'danger', string> = {
  brand: 'bg-brand text-brand-ink',
  ok: 'bg-ok text-ok-ink',
  danger: 'bg-danger text-danger-ink',
};

export const LiquidSlideToConfirm: React.FC<LiquidSlideToConfirmProps> = ({
  label,
  confirmLabel,
  pendingLabel,
  successLabel,
  errorLabel,
  onConfirm,
  onConfirmError,
  size = 'md',
  tone = 'brand',
  disabled = false,
  loading = false,
  resetAfter = 0,
  hapticOnSuccess = true,
  className = '',
}) => {
  const { runtime } = useGlassRuntime();
  const { triggerHaptic } = useHaptic();
  const [fallbackPending, setFallbackPending] = useState(false);
  const fallbackBusyRef = useRef(false);

  const isLoading = loading || fallbackPending;
  const isBlocked = disabled || isLoading;

  const handleConfirmWithHaptics = async () => {
    if (fallbackBusyRef.current) return;
    fallbackBusyRef.current = true;
    setFallbackPending(true);
    triggerHaptic('medium');
    try {
      await onConfirm();
      if (hapticOnSuccess) triggerHaptic('success');
    } catch (error) {
      triggerHaptic('error');
      throw error;
    } finally {
      fallbackBusyRef.current = false;
      setFallbackPending(false);
    }
  };

  if (runtime) {
    const { GlassSlideToConfirm } = runtime;
    return (
      <div className={`w-full ${className}`}>
        <GlassSlideToConfirm
          size={size}
          fillClassName={slideToneClasses[tone]}
          pendingLabel={pendingLabel}
          successLabel={successLabel}
          errorLabel={errorLabel}
          disabled={disabled && !isLoading}
          resetAfter={resetAfter}
          hint={!isBlocked}
          shimmer={!isBlocked}
          onConfirm={handleConfirmWithHaptics}
          onConfirmError={onConfirmError}
        >
          {label}
        </GlassSlideToConfirm>
      </div>
    );
  }

  const fallbackVariant: LiquidButtonVariant =
    tone === 'ok' ? 'success' : tone === 'danger' ? 'danger' : 'primary';

  return (
    <button
      type="button"
      disabled={isBlocked}
      aria-busy={isLoading || undefined}
      onClick={() => void handleConfirmWithHaptics().catch((err) => onConfirmError?.(err))}
      className={`inline-flex w-full shrink-0 cursor-pointer items-center justify-center rounded-full font-semibold whitespace-nowrap select-none outline-none transition-all duration-150 press rs-focus disabled:cursor-not-allowed ${
        disabled && !isLoading ? 'disabled:opacity-45' : 'disabled:opacity-90'
      } [&_svg]:shrink-0 ${buttonSizeClasses[size]} ${cssFallbackVariantClasses[fallbackVariant]} ${className}`}
    >
      {isLoading ? (
        <Loader2 className="animate-spin" aria-hidden="true" />
      ) : (
        <CheckCircle2 aria-hidden="true" />
      )}
      <span>{isLoading && pendingLabel ? pendingLabel : (confirmLabel ?? label)}</span>
    </button>
  );
};
