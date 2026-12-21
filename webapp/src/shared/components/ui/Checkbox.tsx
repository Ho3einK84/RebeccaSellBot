import React, { useId, type InputHTMLAttributes, type ReactNode } from 'react';

export interface CheckboxProps extends Omit<InputHTMLAttributes<HTMLInputElement>, 'type'> {
  label?: ReactNode;
  containerClassName?: string;
}

/**
 * Shared accessible checkbox wrapping `.rs-checkbox` with comfortable mobile touch hit target.
 */
export const Checkbox: React.FC<CheckboxProps> = ({
  label,
  id: providedId,
  className = '',
  containerClassName = '',
  disabled,
  ...props
}) => {
  const autoId = useId();
  const id = providedId ?? autoId;

  if (!label) {
    return (
      <input
        id={id}
        type="checkbox"
        disabled={disabled}
        className={`rs-checkbox rs-touch-hit ${className}`}
        {...props}
      />
    );
  }

  return (
    <label
      htmlFor={id}
      className={`inline-flex items-center gap-2.5 min-h-9 select-none ${
        disabled ? 'opacity-50 cursor-not-allowed' : 'cursor-pointer'
      } ${containerClassName}`}
    >
      <input
        id={id}
        type="checkbox"
        disabled={disabled}
        className={`rs-checkbox ${className}`}
        {...props}
      />
      <span className="text-xs text-ink leading-snug">{label}</span>
    </label>
  );
};
