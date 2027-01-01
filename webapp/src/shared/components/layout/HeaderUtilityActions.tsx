import React, { useContext } from 'react';
import { QueryClientContext } from '@tanstack/react-query';
import { Sun, Moon, Globe, RefreshCw } from 'lucide-react';
import { useLanguage } from '@/shared/i18n/LanguageContext.js';
import { useTheme } from '@/shared/theme/ThemeContext.js';
import { useToast } from '@/shared/components/ui/Toast.js';
import {
  LiquidButtonGroup,
  LiquidButtonGroupItem,
  LiquidButtonGroupSeparator,
} from '@/shared/components/ui/GlassPrimitives.js';

interface HeaderUtilityActionsProps {
  onRefresh?: () => void;
  isRefreshing?: boolean;
}

/**
 * Unified top-bar utility capsule (Theme, Language, Refresh) rendered inside one shared
 * WebGL2 `GlassButtonGroup` lens (with crisp CSS fallback), shared across Admin & User Portal.
 */
export const HeaderUtilityActions: React.FC<HeaderUtilityActionsProps> = ({
  onRefresh,
  isRefreshing = false,
}) => {
  const { t, locale, languageSelectionEnabled, setLocale } = useLanguage();
  const { isDark, toggleTheme } = useTheme();
  const { notify } = useToast();
  const queryClient = useContext(QueryClientContext);

  const handleToggleLanguage = async () => {
    const next = locale === 'fa' ? 'en' : 'fa';
    const ok = await setLocale(next);
    if (ok) {
      void queryClient?.invalidateQueries({ queryKey: ['user'] });
      notify(t('common.langChangeSuccess', undefined, next), 'success');
    } else {
      notify(t('common.langChangeFailed'), 'error');
    }
  };

  return (
    <LiquidButtonGroup size="sm" aria-label={t('common.quickActions')}>
      <LiquidButtonGroupItem
        aria-label={t('common.themeToggle')}
        title={isDark ? t('common.themeLight') : t('common.themeDark')}
        onClick={toggleTheme}
        className="rs-touch-hit !px-2.5"
      >
        {isDark ? (
          <Sun key="sun" className="h-3.5 w-3.5 text-warn-fg anim-pop" />
        ) : (
          <Moon key="moon" className="h-3.5 w-3.5 text-ink-soft anim-pop" />
        )}
      </LiquidButtonGroupItem>

      {languageSelectionEnabled ? (
        <>
          <LiquidButtonGroupSeparator />
          <LiquidButtonGroupItem
            aria-label={t('common.language')}
            title={t('common.switchLang')}
            onClick={() => void handleToggleLanguage()}
            className="rs-touch-hit !px-2.5 text-[11px] font-semibold"
          >
            <Globe className="hidden sm:inline h-3.5 w-3.5 opacity-75 shrink-0" />
            <span>{locale === 'fa' ? 'EN' : 'FA'}</span>
          </LiquidButtonGroupItem>
        </>
      ) : null}

      {onRefresh ? (
        <>
          <LiquidButtonGroupSeparator />
          <LiquidButtonGroupItem
            aria-label={t('common.refresh')}
            title={t('common.refresh')}
            onClick={() => {
              if (!isRefreshing) onRefresh();
            }}
            disabled={isRefreshing}
            className="rs-touch-hit !px-2.5"
          >
            <RefreshCw
              className={`h-3.5 w-3.5 ${isRefreshing ? 'animate-spin text-brand-fg' : ''}`}
            />
          </LiquidButtonGroupItem>
        </>
      ) : null}
    </LiquidButtonGroup>
  );
};
