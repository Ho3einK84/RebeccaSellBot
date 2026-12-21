import React, { useRef } from 'react';
import { FileImage, Upload } from 'lucide-react';
import { AlertBanner } from './AlertBanner.js';

export interface ReceiptDropzoneProps {
  selectedFile: { name: string } | null;
  onFileSelect: (event: React.ChangeEvent<HTMLInputElement>) => void;
  disabled?: boolean;
  error?: string | null;
  uploadLabel: string;
  uploadHint?: string;
  changeLabel?: string;
  compact?: boolean;
  accept?: string;
}

/**
 * Shared native receipt file picker dropzone used across both ForApp manual fallback
 * and standard manual card-to-card upload flows.
 */
export const ReceiptDropzone: React.FC<ReceiptDropzoneProps> = ({
  selectedFile,
  onFileSelect,
  disabled = false,
  error = null,
  uploadLabel,
  uploadHint,
  changeLabel,
  compact = false,
  accept = 'image/jpeg,image/png,image/webp,application/pdf',
}) => {
  const inputRef = useRef<HTMLInputElement | null>(null);

  return (
    <div className="flex flex-col gap-2.5">
      <input
        ref={inputRef}
        type="file"
        accept={accept}
        onChange={onFileSelect}
        className="hidden"
      />
      <button
        type="button"
        onClick={() => inputRef.current?.click()}
        disabled={disabled}
        className={`w-full ${compact ? 'p-3.5 gap-1' : 'p-4 gap-1.5'} rounded-tile border-2 border-dashed flex flex-col items-center justify-center text-center cursor-pointer transition-colors rs-focus disabled:opacity-50 disabled:cursor-not-allowed ${
          selectedFile
            ? 'border-ok/50 bg-ok-soft/50 text-ok-fg'
            : 'border-line-strong bg-surface-2 hover:bg-surface-3 text-ink-soft'
        }`}
      >
        {selectedFile ? (
          <>
            <FileImage className={compact ? 'w-5 h-5' : 'w-6 h-6'} aria-hidden="true" />
            <span className="text-xs font-semibold truncate max-w-full px-2">
              {selectedFile.name}
            </span>
            {!compact && changeLabel ? (
              <span className="text-[11px] underline">{changeLabel}</span>
            ) : null}
          </>
        ) : (
          <>
            <Upload
              className={`${compact ? 'w-5 h-5' : 'w-6 h-6'} text-brand-fg`}
              aria-hidden="true"
            />
            <span className="text-xs font-semibold text-ink">{uploadLabel}</span>
            {!compact && uploadHint ? (
              <span className="text-[11px] text-ink-muted">{uploadHint}</span>
            ) : null}
          </>
        )}
      </button>

      {error ? <AlertBanner tone="danger">{error}</AlertBanner> : null}
    </div>
  );
};
