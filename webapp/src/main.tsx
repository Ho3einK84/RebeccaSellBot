import React from 'react';
import ReactDOM from 'react-dom/client';
import { App } from '@/app/App.js';
import { CHUNK_RELOAD_GUARD_KEY } from '@/shared/components/layout/ErrorBoundary.js';

// Automatically recover once from stale hashed asset chunks after a fresh deploy.
// Note: CHUNK_RELOAD_GUARD_KEY is intentionally cleared inside App.tsx ONLY after
// React mounts and remains stable, preventing infinite reload loops on persistent errors.
if (typeof window !== 'undefined') {
  window.addEventListener('vite:preloadError', (event) => {
    try {
      if (sessionStorage.getItem(CHUNK_RELOAD_GUARD_KEY) !== '1') {
        sessionStorage.setItem(CHUNK_RELOAD_GUARD_KEY, '1');
        event.preventDefault();
        window.location.reload();
      }
    } catch {
      // sessionStorage unavailable (e.g. restricted webview); allow ErrorBoundary fallback
    }
  });
}

ReactDOM.createRoot(document.getElementById('root')!).render(
  <React.StrictMode>
    <App />
  </React.StrictMode>
);
