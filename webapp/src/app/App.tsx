import React, { Suspense, lazy, useEffect, useState } from 'react';
import '@/styles/app.css';
import { Providers } from './providers.js';
import { queryClient } from './queryClient.js';
import { queryKeys } from '@/shared/lib/queryKeys.js';
import { useAuth } from '@/features/auth/hooks/useAuth.js';
import { AuthLoadingScreen } from '@/features/auth/components/AuthLoadingScreen.js';
import { AuthErrorScreen } from '@/features/auth/components/AuthErrorScreen.js';
import { useVisualViewport } from '@/shared/hooks/useVisualViewport.js';
import { CHUNK_RELOAD_GUARD_KEY } from '@/shared/components/layout/ErrorBoundary.js';

const AdminLayout = lazy(() =>
  import('@/features/admin/AdminLayout.js').then((m) => ({ default: m.AdminLayout }))
);
const UserPortal = lazy(() =>
  import('@/features/user-portal/UserPortal.js').then((m) => ({ default: m.UserPortal }))
);

export const App: React.FC = () => {
  useVisualViewport();
  const {
    loading,
    error,
    errorCode,
    errorTitle,
    errorLocale,
    supportUrl,
    supportLabel,
    authData,
    retryAuth,
  } = useAuth();
  const [adminViewMode, setAdminViewMode] = useState<'admin' | 'user'>('admin');

  // Clear stale-chunk reload guard only after the app boots and remains mounted
  // cleanly past initial lazy route hydration, preventing infinite reload loops.
  useEffect(() => {
    if (loading || typeof window === 'undefined') return;
    const timer = window.setTimeout(() => {
      try {
        sessionStorage.removeItem(CHUNK_RELOAD_GUARD_KEY);
      } catch {
        // ignore restricted storage
      }
    }, 4000);
    return () => window.clearTimeout(timer);
  }, [loading]);

  return (
    <Providers
      initialLocale={authData?.locale || errorLocale || 'fa'}
      languageSelectionEnabled={authData?.languageSelectionEnabled ?? true}
    >
      {loading ? (
        <AuthLoadingScreen />
      ) : error || !authData ? (
        <AuthErrorScreen
          error={error}
          errorCode={errorCode}
          errorTitle={errorTitle}
          supportUrl={supportUrl}
          supportLabel={supportLabel}
          onRetry={retryAuth}
        />
      ) : (
        <Suspense fallback={<AuthLoadingScreen />}>
          {authData.role === 'admin' ? (
            adminViewMode === 'admin' ? (
              <AdminLayout
                user={authData.user}
                botUsername={authData.botUsername}
                appVersion={authData.appVersion}
                onSwitchToUserPortal={() => {
                  queryClient.removeQueries({ queryKey: queryKeys.user.bootstrap });
                  void queryClient.invalidateQueries({ queryKey: ['user'] });
                  setAdminViewMode('user');
                }}
              />
            ) : (
              <UserPortal
                user={authData.user}
                startParam={authData.startParam}
                appVersion={authData.appVersion}
                isAdminView={true}
                onSwitchToAdmin={() => {
                  void queryClient.invalidateQueries({ queryKey: ['admin'] });
                  setAdminViewMode('admin');
                }}
              />
            )
          ) : (
            <UserPortal
              user={authData.user}
              startParam={authData.startParam}
              appVersion={authData.appVersion}
            />
          )}
        </Suspense>
      )}
    </Providers>
  );
};
