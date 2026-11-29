import React from 'react';
import ReactDOM from 'react-dom/client';
import { App } from '@/app/App.js';

const CHUNK_RELOAD_GUARD_KEY = 'rsbot_chunk_reloaded';

// Automatically recover once from stale hashed asset chunks after a fresh deploy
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

  // Clear reload guard once the app boots cleanly so future deploys can also auto-recover
  try {
    sessionStorage.removeItem(CHUNK_RELOAD_GUARD_KEY);
  } catch {
    // ignore
  }
}

ReactDOM.createRoot(document.getElementById('root')!).render(
  <React.StrictMode>
    <App />
  </React.StrictMode>
);
