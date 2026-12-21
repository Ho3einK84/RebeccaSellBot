import React, { useId, type ReactNode } from 'react';

export interface FieldProps {
  label?: ReactNode;
  htmlFor?: string;
  hint?: ReactNode;
  error?: ReactNode;
  required?: boolean;
  className?: string;
  children: (controlProps: {
    id: string;
    'aria-invalid'?: 'true';
    'aria-describedby'?: string;
  }) => ReactNode;
}

/**
 * Accessible form field wrapper linking `<label htmlFor>`, hint, and error
 * descriptions via `aria-describedby` and `aria-invalid` only when active.
 */
export const Field: React.FC<FieldProps> = ({
  label,
  htmlFor,
  hint,
  error,
  required = false,
  className = '',
  children,
}) => {
  const autoId = useId();
  const id = htmlFor ?? autoId;
  const hintId = hint ? `${id}-hint` : undefined;
  const errorId = error ? `${id}-error` : undefined;
  const describedBy = [errorId, hintId].filter(Boolean).join(' ') || undefined;

  return (
    <div className={`flex flex-col gap-1.5 text-start ${className}`}>
      {label ? (
        <label htmlFor={id} className="text-xs font-semibold text-ink">
          {label}
          {required ? (
            <span className="text-danger-fg ms-0.5" aria-hidden="true">
              *
            </span>
          ) : null}
        </label>
      ) : null}

      {children({
        id,
        'aria-invalid': error ? 'true' : undefined,
        'aria-describedby': describedBy,
      })}

      {error ? (
        <p id={errorId} role="alert" className="text-[11px] text-danger-fg leading-snug m-0">
          {error}
        </p>
      ) : null}
      {hint ? (
        <p id={hintId} className="text-[11px] text-ink-muted leading-snug m-0">
          {hint}
        </p>
      ) : null}
    </div>
  );
};
