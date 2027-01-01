import React from 'react';
import { Check, Copy, GitCommitHorizontal } from 'lucide-react';
import { Badge, type BadgeVariant } from './Badge.js';
import { Card } from './Card.js';
import { useToast } from './Toast.js';
import { useCopy } from '@/shared/hooks/useCopy.js';
import { useLanguage } from '@/shared/i18n/LanguageContext.js';
import { resolveClientAppVersion } from '@/shared/lib/appVersion.js';
import type { AppVersionInfo, ReleaseChannel } from '@/shared/types/api.js';

function channelBadgeVariant(channel: ReleaseChannel): BadgeVariant {
  if (channel === 'dev') return 'warning';
  if (channel === 'prerelease') return 'info';
  return 'success';
}

function channelDotClass(channel: ReleaseChannel): string {
  if (channel === 'dev') return 'bg-warn';
  if (channel === 'prerelease') return 'bg-info';
  return 'bg-ok';
}

function channelShortTag(info: AppVersionInfo): string {
  if (info.channel === 'dev') return info.branch || 'dev';
  if (info.channel === 'prerelease') return 'pre';
  return info.branch || 'main';
}

interface VersionBadgeProps {
  version?: AppVersionInfo | null;
  size?: 'xs' | 'sm';
  showChannel?: boolean;
  className?: string;
}

/**
 * Compact monospace version pill for desktop headers and status areas.
 * Distinguishes official `main` (stable) builds from `dev` and `prerelease` builds at a glance.
 */
export const VersionBadge: React.FC<VersionBadgeProps> = ({
  version,
  size = 'xs',
  showChannel = false,
  className = '',
}) => {
  const { t } = useLanguage();
  const info = resolveClientAppVersion(version);
  const variant: BadgeVariant =
    info.channel === 'dev' ? 'warning' : info.channel === 'prerelease' ? 'info' : 'neutral';
  const channelLabel =
    info.channel === 'dev'
      ? t('version.channelDev')
      : info.channel === 'prerelease'
        ? t('version.channelPrerelease')
        : t('version.channelStable');
  const tooltip = `${info.fullVersion || info.displayVersion} (${channelLabel})`;

  return (
    <Badge
      variant={variant}
      size={size}
      dot={info.channel !== 'stable'}
      title={tooltip}
      className={`shrink-0 ${className}`}
    >
      <bdi dir="ltr" className="font-mono tnum tracking-tight">
        {info.displayVersion}
      </bdi>
      {showChannel ? (
        <span className="hidden sm:inline opacity-75 font-normal">
          · <bdi dir="ltr">{channelShortTag(info)}</bdi>
        </span>
      ) : null}
    </Badge>
  );
};

interface AppVersionFooterProps {
  version?: AppVersionInfo | null;
  detailed?: boolean;
  className?: string;
}

/**
 * Minimal, single-line version signature placed cleanly at the bottom of the WebApp workspace.
 * Displays only the sleek version tag for users, and adds a compact copyable commit chip for admins.
 */
export const AppVersionFooter: React.FC<AppVersionFooterProps> = ({
  version,
  detailed = false,
  className = '',
}) => {
  const { t } = useLanguage();
  const { copy, isCopied } = useCopy();
  const { notify } = useToast();
  const info = resolveClientAppVersion(version);
  const copyTarget = info.fullVersion || info.displayVersion;

  const handleCopy = async () => {
    const ok = await copy(copyTarget, 'footer-app-version');
    if (ok) {
      notify(t('version.copied'), 'success');
    }
  };

  return (
    <footer
      aria-label={t('version.title')}
      className={`mt-4 pt-3 border-t border-line/50 flex items-center justify-center gap-2 text-[11px] text-ink-muted/85 ${className}`}
    >
      <span className="inline-flex items-center gap-1.5">
        <span
          aria-hidden="true"
          className={`w-1.5 h-1.5 rounded-full shrink-0 ${channelDotClass(info.channel)}`}
        />
        <bdi dir="ltr" className="font-mono tnum text-ink-soft">
          {info.displayVersion}
        </bdi>
      </span>

      {detailed && info.commit ? (
        <>
          <span className="opacity-35" aria-hidden="true">
            ·
          </span>
          <button
            type="button"
            onClick={() => void handleCopy()}
            title={t('version.copyBuildId')}
            className="press rs-focus inline-flex h-5 items-center gap-1 rounded-full border border-line/80 bg-surface-2/80 px-2 font-mono tnum text-[10.5px] text-ink-muted hover:border-line-strong hover:text-ink cursor-pointer transition-colors"
          >
            <GitCommitHorizontal className="w-3 h-3 opacity-65 shrink-0" />
            <bdi dir="ltr">{info.commit}</bdi>
            {isCopied('footer-app-version') ? (
              <Check className="w-2.5 h-2.5 text-ok-fg shrink-0" />
            ) : (
              <Copy className="w-2.5 h-2.5 opacity-55 shrink-0" />
            )}
          </button>
        </>
      ) : null}
    </footer>
  );
};

interface AdminVersionCardProps {
  version?: AppVersionInfo | null;
}

/**
 * Clean, minimal build & release metadata card rendered in the Admin More & Settings (`ModulesTab`) view.
 */
export const AdminVersionCard: React.FC<AdminVersionCardProps> = ({ version }) => {
  const { t, locale } = useLanguage();
  const { copy, isCopied } = useCopy();
  const { notify } = useToast();
  const info = resolveClientAppVersion(version);

  const channelLabel =
    info.channel === 'dev'
      ? t('version.channelDev')
      : info.channel === 'prerelease'
        ? t('version.channelPrerelease')
        : t('version.channelStable');
  const branchLabel = channelShortTag(info);
  const fullBuildId = info.fullVersion || info.displayVersion;

  let formattedBuiltAt: string | null = null;
  if (info.builtAt) {
    const parsed = new Date(info.builtAt);
    if (!Number.isNaN(parsed.getTime())) {
      try {
        formattedBuiltAt = new Intl.DateTimeFormat(locale === 'fa' ? 'fa-IR' : 'en-US', {
          dateStyle: 'medium',
          timeStyle: 'short',
        }).format(parsed);
      } catch {
        formattedBuiltAt = parsed.toISOString();
      }
    }
  }

  const handleCopyVersion = async () => {
    const ok = await copy(fullBuildId, 'admin-version-card');
    if (ok) {
      notify(t('version.copied'), 'success');
    }
  };

  return (
    <Card plain padding="none" className="px-3.5 py-2.5 sm:px-4 sm:py-3">
      <div className="flex items-center justify-between gap-3">
        <div className="flex items-center gap-2.5 min-w-0">
          <span
            aria-hidden="true"
            className={`w-2 h-2 rounded-full shrink-0 ${channelDotClass(info.channel)}`}
          />
          <div className="min-w-0">
            <div className="flex items-center gap-1.5 flex-wrap">
              <span className="text-xs font-semibold text-ink">{t('version.title')}</span>
              <bdi dir="ltr" className="font-mono tnum text-xs font-semibold text-ink-soft">
                {info.displayVersion}
              </bdi>
              {info.channel !== 'stable' ? (
                <Badge variant={channelBadgeVariant(info.channel)} size="xs">
                  {channelLabel}
                </Badge>
              ) : null}
            </div>
            <div className="mt-0.5 flex items-center gap-1.5 flex-wrap text-[11px] text-ink-muted">
              <bdi dir="ltr" className="font-mono">
                {branchLabel}
              </bdi>
              {info.commit ? (
                <>
                  <span className="opacity-40" aria-hidden="true">
                    ·
                  </span>
                  <bdi dir="ltr" className="font-mono tnum">
                    {info.commit}
                  </bdi>
                </>
              ) : null}
              {info.dirty ? (
                <span className="text-[10.5px] text-warn-fg">({t('version.dirtyTag')})</span>
              ) : null}
              {formattedBuiltAt ? (
                <>
                  <span className="hidden sm:inline opacity-40" aria-hidden="true">
                    ·
                  </span>
                  <span className="hidden sm:inline tnum">{formattedBuiltAt}</span>
                </>
              ) : null}
            </div>
          </div>
        </div>

        <button
          type="button"
          onClick={() => void handleCopyVersion()}
          title={t('version.copyBuildId')}
          aria-label={t('version.copyBuildId')}
          className="press rs-focus inline-flex h-8 items-center gap-1.5 rounded-full border border-line bg-surface-2/85 px-2.5 sm:px-3 text-[11px] font-medium text-ink-soft hover:border-line-strong hover:text-ink cursor-pointer transition-colors shrink-0"
        >
          {isCopied('admin-version-card') ? (
            <Check className="w-3.5 h-3.5 text-ok-fg shrink-0" />
          ) : (
            <Copy className="w-3.5 h-3.5 shrink-0" />
          )}
          <span className="hidden sm:inline">{t('version.copyBuildId')}</span>
        </button>
      </div>
    </Card>
  );
};
