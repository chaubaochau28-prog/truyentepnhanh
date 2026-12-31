import { createRoot } from 'react-dom/client';
import { registerSW } from 'virtual:pwa-register';
import App from './App.tsx';
import { ErrorBoundary } from './components/ErrorBoundary.tsx';
import './index.css';

// Recover automatically once if a stale cached index.html references an old hashed JS chunk
window.addEventListener('vite:preloadError', (event) => {
  event.preventDefault();
  try {
    const key = '2cdrop_chunk_reload_at';
    const last = Number(sessionStorage.getItem(key) || '0');
    if (Date.now() - last > 10000) {
      sessionStorage.setItem(key, String(Date.now()));
      window.location.reload();
    }
  } catch {
    window.location.reload();
  }
});

if (import.meta.env.PROD) {
  try {
    const updateSW = registerSW({
      immediate: true,
      onNeedRefresh() {
        void updateSW(true);
      },
      onRegisterError() {
        // Never block app rendering if SW registration fails
      },
    });
  } catch {
    // Ignore SW registration errors on restricted browsers
  }
} else if (typeof navigator !== 'undefined' && 'serviceWorker' in navigator) {
  // Clean up any leftover dev-mode Service Worker that could serve stale cached HTML/chunks
  void navigator.serviceWorker
    .getRegistrations()
    .then((regs) => Promise.all(regs.map((r) => r.unregister())))
    .catch(() => {});
  if (typeof caches !== 'undefined') {
    void caches
      .keys()
      .then((keys) =>
        Promise.all(
          keys
            .filter((k) => k.includes('workbox') || k.includes('precache'))
            .map((k) => caches.delete(k))
        )
      )
      .catch(() => {});
  }
}

const rootEl = document.getElementById('root');
if (rootEl) {
  createRoot(rootEl).render(
    <ErrorBoundary>
      <App />
    </ErrorBoundary>
  );
}
