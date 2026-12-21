import React from 'react';
import { Check, Copy, ShieldCheck } from 'lucide-react';
import { Badge } from './Badge.js';
import { formatCardNumberSpaced } from '@/shared/lib/formatters.js';

export interface BankCardHeroProps {
  bankName: string;
  cardNumber: string;
  cardHolder?: string | null;
  cardNumberLabel: string;
  cardHolderLabel: string;
  copyLabel: string;
  copiedLabel: string;
  copied: boolean;
  onCopy: () => void;
  badgeText?: string;
  showChip?: boolean;
}

/**
 * Shared anodized dark obsidian bank card hero used in both ForApp auto-transfer
 * and manual card-to-card deposit flows.
 */
export const BankCardHero: React.FC<BankCardHeroProps> = ({
  bankName,
  cardNumber,
  cardHolder,
  cardNumberLabel,
  cardHolderLabel,
  copyLabel,
  copiedLabel,
  copied,
  onCopy,
  badgeText,
  showChip = false,
}) => {
  return (
    <div className="rounded-card rs-hero-bank text-obsidian-ink p-4 sm:p-5 flex flex-col justify-between gap-4">
      <div className="flex items-center justify-between gap-2">
        {showChip ? (
          <div
            className="w-10 h-7 rounded-md bg-gradient-to-br from-amber-200/30 via-amber-300/20 to-amber-500/15 border border-amber-300/45 shadow-[inset_0_1px_0_rgba(255,255,255,0.28)] flex items-center justify-center"
            aria-hidden="true"
          >
            <div className="w-6 h-4 border border-amber-300/40 rounded-xs grid grid-cols-2" />
          </div>
        ) : (
          <div className="flex items-center gap-1.5 text-xs font-medium text-white/80">
            <ShieldCheck className="w-4 h-4 text-obsidian-info" aria-hidden="true" />
            <span>{bankName}</span>
          </div>
        )}

        {showChip ? (
          <div className="flex items-center gap-1.5 text-xs font-medium text-white/80">
            <ShieldCheck className="w-4 h-4 text-obsidian-info" aria-hidden="true" />
            <span>{bankName}</span>
          </div>
        ) : badgeText ? (
          <Badge variant="success" size="xs">
            {badgeText}
          </Badge>
        ) : null}
      </div>

      <div className="flex flex-col gap-1 my-1">
        <span className="text-[11px] text-white/65">{cardNumberLabel}</span>
        <bdi
          dir="ltr"
          className="font-mono text-lg sm:text-xl font-semibold tracking-wider text-obsidian-warn text-start select-all"
        >
          {formatCardNumberSpaced(cardNumber)}
        </bdi>
      </div>

      <div className="flex items-center justify-between pt-3 border-t border-obsidian-line gap-3">
        <div className="flex flex-col min-w-0">
          <span className="text-[11px] text-white/65">{cardHolderLabel}</span>
          <span className="text-xs sm:text-sm font-semibold text-obsidian-ink truncate">
            {cardHolder || '—'}
          </span>
        </div>

        <button
          type="button"
          onClick={onCopy}
          aria-label={copyLabel}
          className={`min-h-11 px-3.5 rounded-ctl font-medium text-xs inline-flex items-center justify-center gap-1.5 press rs-focus cursor-pointer shrink-0 border transition-colors ${
            copied
              ? 'bg-ok border-ok text-ok-ink'
              : 'bg-white/12 hover:bg-white/20 text-obsidian-ink border-white/20'
          }`}
        >
          {copied ? (
            <Check className="w-3.5 h-3.5 anim-pop" aria-hidden="true" />
          ) : (
            <Copy className="w-3.5 h-3.5" aria-hidden="true" />
          )}
          <span>{copied ? copiedLabel : copyLabel}</span>
        </button>
      </div>
    </div>
  );
};
