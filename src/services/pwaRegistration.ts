import { registerSW } from 'virtual:pwa-register';

const CHUNK_RELOAD_KEY = 'lasued_chunk_reload_at';
const CHUNK_RELOAD_COOLDOWN_MS = 30_000;
const RESUME_UPDATE_MIN_INTERVAL_MS = 5 * 60 * 1000;

let hasRegistered = false;
let updateServiceWorkerFn: ((reloadPage?: boolean) => Promise<void>) | null = null;
let lastResumeUpdateCheckAt = 0;

export function isChunkLoadError(error: unknown): boolean {
  const message =
    error instanceof Error
      ? `${error.name} ${error.message}`
      : typeof error === 'string'
        ? error
        : '';
  return /ChunkLoadError|Loading chunk|Failed to fetch dynamically imported module|Importing a module script failed|error loading dynamically imported module/i.test(
    message
  );
}

export function attemptSafeChunkReload(): boolean {
  if (typeof window === 'undefined') return false;
  if (typeof navigator !== 'undefined' && navigator.onLine === false) {
    return false;
  }
  try {
    const now = Date.now();
    const lastRaw = window.sessionStorage.getItem(CHUNK_RELOAD_KEY);
    const lastMs = lastRaw ? Number(lastRaw) : 0;
    if (Number.isFinite(lastMs) && now - lastMs < CHUNK_RELOAD_COOLDOWN_MS) {
      return false;
    }
    window.sessionStorage.setItem(CHUNK_RELOAD_KEY, String(now));
    window.location.reload();
    return true;
  } catch {
    return false;
  }
}

/**
 * Registers the Workbox-powered Service Worker once at application startup.
 * Degrades silently when Service Workers are unsupported or blocked (e.g. private browsing).
 */
export function registerPwaServiceWorker(): void {
  if (hasRegistered) return;
  if (import.meta.env.DEV) return;
  if (typeof window === 'undefined' || !('serviceWorker' in navigator)) {
    return;
  }

  hasRegistered = true;

  try {
    updateServiceWorkerFn = registerSW({
      immediate: true,
      onRegisteredSW(_swUrl, registration) {
        if (!registration) return;
        const triggerUpdateCheck = () => {
          if (typeof navigator !== 'undefined' && navigator.onLine === false) {
            return;
          }
          const now = Date.now();
          if (now - lastResumeUpdateCheckAt < RESUME_UPDATE_MIN_INTERVAL_MS) {
            return;
          }
          lastResumeUpdateCheckAt = now;
          void registration.update().catch(() => undefined);
        };

        // Periodically check for updated SW bundles without interrupting active sessions
        window.setInterval(() => {
          if (typeof navigator !== 'undefined' && navigator.onLine === false) {
            return;
          }
          lastResumeUpdateCheckAt = Date.now();
          void registration.update().catch(() => undefined);
        }, 60 * 60 * 1000);

        if (typeof document !== 'undefined') {
          document.addEventListener('visibilitychange', () => {
            if (document.visibilityState === 'visible') {
              triggerUpdateCheck();
            }
          });
        }
        window.addEventListener('pageshow', (event) => {
          if ((event as PageTransitionEvent).persisted) {
            triggerUpdateCheck();
          }
        });
      },
      onRegisterError() {
        // Non-blocking: web app remains fully usable without Service Worker
      },
    });
  } catch {
    // Ignore registration failures in restricted browser environments
  }
}

export async function triggerServiceWorkerUpdate(): Promise<void> {
  if (!updateServiceWorkerFn) return;
  await updateServiceWorkerFn(true);
}
