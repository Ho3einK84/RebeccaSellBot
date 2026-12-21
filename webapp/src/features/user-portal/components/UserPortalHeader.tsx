import React from 'react';
import { Shield, Copy, Check, Wallet } from 'lucide-react';
import { useLanguage } from '@/shared/i18n/LanguageContext.js';
import { useFormatters } from '@/shared/hooks/useFormatters.js';
import { useHaptic } from '@/shared/hooks/useHaptic.js';
import { useCopy } from '@/shared/hooks/useCopy.js';
import { TopBar } from '@/shared/components/layout/TopBar.js';
import { HeaderUtilityActions } from '@/shared/components/layout/HeaderUtilityActions.js';
import { Avatar } from '@/shared/components/ui/Avatar.js';
import { Badge } from '@/shared/components/ui/Badge.js';
import { useToast } from '@/shared/components/ui/Toast.js';
import type { TelegramWebAppUser } from '@/shared/types/telegram.js';
import type { UserGroupSummary } from '@/shared/types/userPortal.js';

interface UserPortalHeaderProps {
  user: TelegramWebAppUser;
  group?: UserGroupSummary | null;
  onRefresh: () => void;
  isAdminView?: boolean;
  onSwitchToAdmin?: () => void;
  balance?: number;
  currency?: string;
  onOpenWallet?: () => void;
  isRefreshing?: boolean;
}

export const UserPortalHeader: React.FC<UserPortalHeaderProps> = ({
  user,
  group,
  onRefresh,
  isAdminView = false,
  onSwitchToAdmin,
  balance,
  currency,
  onOpenWallet,
  isRefreshing = false,
}) => {
  const { t } = useLanguage();
  const { sanitizeDisplayName, formatId, formatToman } = useFormatters();
  const { triggerHaptic } = useHaptic();
  const { copy, isCopied } = useCopy();
  const { notify } = useToast();

  const { displayName } = sanitizeDisplayName(user.first_name, user.last_name, t('user.guestUser'));
  const displayCurrency = currency || t('common.currency');
  const groupLabel = group ? [group.badge, group.name].filter(Boolean).join(' ').trim() : '';
  const isNegativeBalance = typeof balance === 'number' && balance < 0;

  const handleCopyId = async () => {
    const ok = await copy(String(user.id), 'portal-header-id');
    if (ok) {
      notify(t('user.copiedId'), 'success');
    }
  };

  const hasBalanceOrAdminSwitch = balance !== undefined || Boolean(isAdminView && onSwitchToAdmin);

  return (
    <TopBar
      icon={
        <Avatar
          name={displayName}
          username={user.username}
          photoUrl={user.photo_url}
          size="sm"
          circle
          className="sm:w-10 sm:h-10 shrink-0 ring-1 ring-line-strong"
        />
      }
      title={displayName}
      badge={
        isAdminView || groupLabel ? (
          <div className="hidden sm:flex items-center gap-1.5 shrink-0">
            {groupLabel ? (
              <Badge variant="warning" size="xs" className="shrink-0">
                <span>{groupLabel}</span>
              </Badge>
            ) : null}
            {isAdminView ? (
              <Badge variant="primary" size="xs" className="shrink-0">
                <Shield className="w-3 h-3" />
                <span>{t('user.adminViewBadge')}</span>
              </Badge>
            ) : null}
          </div>
        ) : null
      }
      subtitle={
        <span className="inline-flex items-center gap-1.5 min-w-0 truncate max-w-full">
          {user.username ? (
            <bdi dir="ltr" className="tnum text-[11px] font-medium text-brand-fg truncate">
              @{user.username}
            </bdi>
          ) : (
            <span className="text-[11px] text-ink-muted truncate">{t('user.userPortalBadge')}</span>
          )}
          {!hasBalanceOrAdminSwitch ? (
            <>
              <span className="opacity-40 text-ink-muted">·</span>
              <button
                type="button"
                onClick={() => void handleCopyId()}
                className="rs-touch-hit inline-flex items-center gap-1 tnum text-[11px] font-medium text-ink-soft hover:text-ink cursor-pointer shrink-0 rs-focus rounded"
                title={t('common.copy')}
                aria-label={t('common.copy')}
              >
                <bdi dir="ltr">#{formatId(user.id)}</bdi>
                {isCopied('portal-header-id') ? (
                  <Check className="h-3 w-3 text-ok-fg shrink-0" />
                ) : (
                  <Copy className="h-2.5 w-2.5 opacity-60 shrink-0" />
                )}
              </button>
            </>
          ) : null}
          {groupLabel ? (
            <span className="sm:hidden inline-flex items-center gap-1 text-[10.5px] font-medium text-warn-fg truncate">
              <span className="opacity-40 text-ink-muted">·</span>
              <span className="truncate">{groupLabel}</span>
            </span>
          ) : null}
        </span>
      }
      actions={<HeaderUtilityActions onRefresh={onRefresh} isRefreshing={isRefreshing} />}
      footer={
        hasBalanceOrAdminSwitch ? (
          <>
            <div className="flex min-w-0 flex-1 items-center gap-1.5 flex-wrap">
              <button
                type="button"
                onClick={() => void handleCopyId()}
                className="press rs-focus inline-flex h-8 items-center gap-1 rounded-full border border-line bg-surface-2/80 px-2.5 tnum text-[11px] font-medium text-ink-soft hover:border-line-strong hover:text-ink cursor-pointer shrink-0 transition-colors"
                title={t('common.copy')}
                aria-label={t('common.copy')}
              >
                <bdi dir="ltr" className="tnum text-ink">
                  #{formatId(user.id)}
                </bdi>
                {isCopied('portal-header-id') ? (
                  <Check className="h-3 w-3 text-ok-fg shrink-0" />
                ) : (
                  <Copy className="h-3 w-3 opacity-60 shrink-0" />
                )}
              </button>

              {balance !== undefined ? (
                <button
                  type="button"
                  onClick={() => {
                    triggerHaptic('selection');
                    onOpenWallet?.();
                  }}
                  className="press rs-focus inline-flex h-8 items-center gap-1.5 rounded-full border border-line bg-surface-2/80 px-3 text-[11px] font-medium text-ink hover:border-line-strong hover:bg-surface-3 cursor-pointer shrink-0 transition-colors"
                  title={t('user.dashboard.walletBalance')}
                >
                  <Wallet
                    className={`h-3 w-3 shrink-0 ${isNegativeBalance ? 'text-danger-fg' : 'text-ok-fg'}`}
                  />
                  <bdi
                    dir="ltr"
                    className={`tnum font-semibold ${isNegativeBalance ? 'text-danger-fg' : 'text-ok-fg'}`}
                  >
                    {formatToman(balance)}
                  </bdi>
                  <span className="text-ink-muted">{displayCurrency}</span>
                </button>
              ) : null}
            </div>

            {isAdminView && onSwitchToAdmin ? (
              <div className="ms-auto flex items-center shrink-0">
                <button
                  type="button"
                  onClick={() => {
                    triggerHaptic('selection');
                    onSwitchToAdmin();
                  }}
                  title={t('user.backToAdmin')}
                  className="inline-flex h-8 items-center gap-1.5 rounded-full border border-brand/25 bg-brand-soft px-3 text-[11px] font-medium text-brand-fg hover:bg-brand/20 rs-focus press cursor-pointer shrink-0 transition-colors"
                >
                  <Shield className="w-3.5 h-3.5 shrink-0" />
                  {balance !== undefined ? (
                    <>
                      <span className="sm:hidden">{t('user.backToAdminShort')}</span>
                      <span className="hidden sm:inline">{t('user.backToAdmin')}</span>
                    </>
                  ) : (
                    <span>{t('user.backToAdmin')}</span>
                  )}
                </button>
              </div>
            ) : null}
          </>
        ) : undefined
      }
    />
  );
};
