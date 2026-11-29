import { useEffect, useRef } from 'react';
import { onIdTokenChanged } from 'firebase/auth';
import { auth } from '../lib/firebase';
import {
  flushOfflinePresenceWithKeepalive,
  updateUserPresenceStatus,
} from '../services/firestoreFoundation';
import {
  PRESENCE_ACTIVITY_THROTTLE_MS,
  PRESENCE_HEARTBEAT_INTERVAL_MS,
  PRESENCE_IDLE_TIMEOUT_MS,
  PRESENCE_SCAN_INTERVAL_MS,
} from '../utils/presence';

interface UseUserPresenceOptions {
  uid: string | null;
  isEnabled: boolean;
  isUndergroundAdmin: boolean;
  isSuspended: boolean;
  showOnlineStatus?: boolean;
  activeRouteKey: string;
}

/**
 * Wires real-time Online / Last Seen presence strictly to live sessions:
 * - Marks Online immediately on sign-in/mount and retries every 2s until confirmed
 * - Keeps Online alive across brief tab/app switches (so multi-account checks stay accurate)
 * - Flushes Offline + REQUEST_TIME via keepalive commit when closing the tab/browser officially
 */
export function useUserPresence({
  uid,
  isEnabled,
  isUndergroundAdmin,
  isSuspended,
  showOnlineStatus,
  activeRouteKey,
}: UseUserPresenceOptions): void {
  const shouldTrack =
    Boolean(uid) &&
    isEnabled &&
    !isUndergroundAdmin &&
    !isSuspended &&
    showOnlineStatus !== false;

  const lastWriteAtRef = useRef(0);
  const lastMovementAtRef = useRef(0);
  const lastOnlineStateRef = useRef<boolean | null>(null);
  const trackedUidRef = useRef<string | null>(null);
  const cachedTokenRef = useRef<string | null>(null);
  const inFlightRef = useRef(false);

  // Maintain synchronous access to latest Firebase ID token for keepalive close commits
  useEffect(() => {
    if (!shouldTrack || !uid) {
      cachedTokenRef.current = null;
      return;
    }
    let active = true;
    const syncToken = async () => {
      const current = auth.currentUser;
      if (!current || current.uid !== uid) return;
      try {
        const token = await current.getIdToken();
        if (active && token) {
          cachedTokenRef.current = token;
        }
      } catch {
        // Ignore transient token fetch errors
      }
    };
    void syncToken();
    const unsub = onIdTokenChanged(auth, (nextUser) => {
      if (!active) return;
      if (!nextUser || nextUser.uid !== uid) {
        cachedTokenRef.current = null;
        return;
      }
      void nextUser
        .getIdToken()
        .then((token) => {
          if (active && token) {
            cachedTokenRef.current = token;
          }
        })
        .catch(() => undefined);
    });
    return () => {
      active = false;
      unsub();
    };
  }, [shouldTrack, uid]);

  useEffect(() => {
    if (!shouldTrack || !uid) {
      if (trackedUidRef.current && lastOnlineStateRef.current === true) {
        flushOfflinePresenceWithKeepalive(
          trackedUidRef.current,
          cachedTokenRef.current
        );
        void updateUserPresenceStatus(trackedUidRef.current, false);
      }
      trackedUidRef.current = null;
      lastOnlineStateRef.current = null;
      lastWriteAtRef.current = 0;
      lastMovementAtRef.current = 0;
      inFlightRef.current = false;
      return;
    }

    trackedUidRef.current = uid;
    let disposed = false;

    const pushPresence = (online: boolean, force = false) => {
      if (disposed) return;
      const now = Date.now();
      if (
        !force &&
        lastOnlineStateRef.current === online &&
        now - lastWriteAtRef.current < PRESENCE_ACTIVITY_THROTTLE_MS
      ) {
        return;
      }
      if (inFlightRef.current && !force) {
        return;
      }
      inFlightRef.current = true;
      void updateUserPresenceStatus(uid, online)
        .then((ok) => {
          if (disposed) return;
          if (ok) {
            lastOnlineStateRef.current = online;
            lastWriteAtRef.current = Date.now();
            const current = auth.currentUser;
            if (current && current.uid === uid) {
              void current
                .getIdToken()
                .then((token) => {
                  if (!disposed && token) cachedTokenRef.current = token;
                })
                .catch(() => undefined);
            }
          } else {
            // Reset confirmed state so next 2s scan immediately retries
            lastOnlineStateRef.current = null;
          }
        })
        .finally(() => {
          inFlightRef.current = false;
        });
    };

    const isNavigatorOnline = () =>
      typeof navigator === 'undefined' || navigator.onLine !== false;

    const isVisibleAndOnline = () =>
      typeof document !== 'undefined' &&
      document.visibilityState === 'visible' &&
      isNavigatorOnline();

    // Mark active immediately on sign-in / account switch / mount
    if (isNavigatorOnline()) {
      lastMovementAtRef.current = Date.now();
      pushPresence(true, true);
    }

    const handleUserMovement = () => {
      if (!isVisibleAndOnline()) return;
      lastMovementAtRef.current = Date.now();
      const wasOffline = lastOnlineStateRef.current !== true;
      pushPresence(true, wasOffline);
    };

    const handleVisibilityChange = () => {
      if (document.visibilityState === 'visible' && isNavigatorOnline()) {
        lastMovementAtRef.current = Date.now();
        pushPresence(true, true);
      }
    };

    const handleFocus = () => {
      if (isVisibleAndOnline()) {
        lastMovementAtRef.current = Date.now();
        pushPresence(true, lastOnlineStateRef.current !== true);
      }
    };

    const handleOnline = () => {
      if (isNavigatorOnline()) {
        lastMovementAtRef.current = Date.now();
        pushPresence(true, true);
      }
    };

    const handleOffline = () => {
      lastOnlineStateRef.current = false;
    };

    const handleOfficialPageExit = () => {
      lastOnlineStateRef.current = false;
      flushOfflinePresenceWithKeepalive(uid, cachedTokenRef.current);
      void updateUserPresenceStatus(uid, false);
    };

    // 2-second background presence scanner verifying confirmed state & active heartbeat
    const scanTimer = window.setInterval(() => {
      if (!isNavigatorOnline()) {
        lastOnlineStateRef.current = false;
        return;
      }

      const isVisible =
        typeof document === 'undefined' ||
        document.visibilityState === 'visible';
      const now = Date.now();
      const idleMs = now - lastMovementAtRef.current;

      if (isVisible && idleMs > PRESENCE_IDLE_TIMEOUT_MS) {
        if (lastOnlineStateRef.current === true) {
          pushPresence(false, true);
        }
        return;
      }

      if (!isVisible) {
        // Keep brief tab-switch sessions alive up to 60s if still open, then let timeout expire cleanly
        if (
          idleMs <= PRESENCE_IDLE_TIMEOUT_MS &&
          (lastOnlineStateRef.current !== true ||
            now - lastWriteAtRef.current >= PRESENCE_HEARTBEAT_INTERVAL_MS * 2)
        ) {
          pushPresence(true, true);
        }
        return;
      }

      if (
        lastOnlineStateRef.current !== true ||
        now - lastWriteAtRef.current >= PRESENCE_HEARTBEAT_INTERVAL_MS
      ) {
        pushPresence(true, true);
      }
    }, PRESENCE_SCAN_INTERVAL_MS);

    window.addEventListener('pointerdown', handleUserMovement, { passive: true });
    window.addEventListener('keydown', handleUserMovement, { passive: true });
    window.addEventListener('scroll', handleUserMovement, { passive: true });
    window.addEventListener('touchstart', handleUserMovement, { passive: true });
    window.addEventListener('mousemove', handleUserMovement, { passive: true });
    window.addEventListener('focus', handleFocus);
    window.addEventListener('online', handleOnline);
    window.addEventListener('offline', handleOffline);
    window.addEventListener('pagehide', handleOfficialPageExit);
    window.addEventListener('beforeunload', handleOfficialPageExit);
    document.addEventListener('visibilitychange', handleVisibilityChange);

    return () => {
      disposed = true;
      window.clearInterval(scanTimer);
      window.removeEventListener('pointerdown', handleUserMovement);
      window.removeEventListener('keydown', handleUserMovement);
      window.removeEventListener('scroll', handleUserMovement);
      window.removeEventListener('touchstart', handleUserMovement);
      window.removeEventListener('mousemove', handleUserMovement);
      window.removeEventListener('focus', handleFocus);
      window.removeEventListener('online', handleOnline);
      window.removeEventListener('offline', handleOffline);
      window.removeEventListener('pagehide', handleOfficialPageExit);
      window.removeEventListener('beforeunload', handleOfficialPageExit);
      document.removeEventListener('visibilitychange', handleVisibilityChange);
    };
  }, [shouldTrack, uid]);

  // Immediate heartbeat when user navigates between views/profiles
  useEffect(() => {
    if (!shouldTrack || !uid) return;
    if (
      typeof document !== 'undefined' &&
      document.visibilityState === 'visible' &&
      (typeof navigator === 'undefined' || navigator.onLine !== false)
    ) {
      const now = Date.now();
      lastMovementAtRef.current = now;
      if (
        lastOnlineStateRef.current !== true ||
        now - lastWriteAtRef.current >= 2_000
      ) {
        void updateUserPresenceStatus(uid, true).then((ok) => {
          if (ok) {
            lastOnlineStateRef.current = true;
            lastWriteAtRef.current = Date.now();
          }
        });
      }
    }
  }, [shouldTrack, uid, activeRouteKey]);
}
