import { useEffect, useState } from 'react';
import {
  subscribeSharedMemberPresence,
  subscribeSharedMemberPresenceByUsername,
} from '../services/firestoreFoundation';
import type { PublicProfileProjection } from '../types/database';
import { extractTimestampMs } from '../utils/contextualSearch';
import {
  formatUserPresenceStatus,
  getCalibratedPresenceNowMs,
  PRESENCE_SCAN_INTERVAL_MS,
  type FormattedPresenceStatus,
  type PresenceCapableProfile,
} from '../utils/presence';

// Single shared 2-second clock ticker across the entire UI (avoids per-card intervals)
const clockTickListeners = new Set<(nowMs: number) => void>();
let sharedClockTimer: number | null = null;

function subscribePresenceClockTick(
  listener: (nowMs: number) => void
): () => void {
  clockTickListeners.add(listener);
  if (sharedClockTimer === null && typeof window !== 'undefined') {
    sharedClockTimer = window.setInterval(() => {
      if (
        typeof document !== 'undefined' &&
        document.visibilityState === 'hidden'
      ) {
        return;
      }
      const now = getCalibratedPresenceNowMs();
      clockTickListeners.forEach((cb) => {
        try {
          cb(now);
        } catch {
          // Ignore listener errors
        }
      });
    }, PRESENCE_SCAN_INTERVAL_MS);
  }

  return () => {
    clockTickListeners.delete(listener);
    if (clockTickListeners.size === 0 && sharedClockTimer !== null) {
      window.clearInterval(sharedClockTimer);
      sharedClockTimer = null;
    }
  };
}

export interface UseLiveUserPresenceOptions {
  targetUid?: string | null;
  targetUsername?: string | null;
  fallbackProfile?: PresenceCapableProfile | null;
  disabled?: boolean;
}

export interface LiveUserPresenceResult {
  isOnline: boolean;
  status: FormattedPresenceStatus;
  liveProjection: PublicProfileProjection | null;
}

export function useLiveUserPresence({
  targetUid,
  targetUsername = null,
  fallbackProfile = null,
  disabled = false,
}: UseLiveUserPresenceOptions): LiveUserPresenceResult {
  const normalizedUsername = targetUsername?.trim().toLowerCase() || null;
  const subKey = targetUid
    ? `uid:${targetUid}`
    : normalizedUsername
      ? `uname:${normalizedUsername}`
      : null;

  const [liveState, setLiveState] = useState<{
    key: string;
    projection: PublicProfileProjection | null;
  } | null>(null);
  const [nowMs, setNowMs] = useState<number>(() =>
    getCalibratedPresenceNowMs()
  );

  useEffect(() => {
    if (disabled || !subKey) return;
    let active = true;
    const onSnapshotUpdate = (projection: PublicProfileProjection | null) => {
      if (!active) return;
      setLiveState({ key: subKey, projection });
      setNowMs(getCalibratedPresenceNowMs());
    };
    const unsubPresence = targetUid
      ? subscribeSharedMemberPresence(targetUid, onSnapshotUpdate)
      : normalizedUsername
        ? subscribeSharedMemberPresenceByUsername(
            normalizedUsername,
            onSnapshotUpdate
          )
        : () => {};
    const unsubTick = subscribePresenceClockTick((nextNow) => {
      if (active) setNowMs(nextNow);
    });
    return () => {
      active = false;
      unsubPresence();
      unsubTick();
    };
  }, [subKey, targetUid, normalizedUsername, disabled]);

  if (disabled) {
    return {
      isOnline: false,
      status: {
        state: 'hidden',
        label: '',
        shortLabel: '',
        lastSeenMs: null,
      },
      liveProjection: null,
    };
  }

  const matchedLive =
    subKey && liveState?.key === subKey ? liveState.projection : null;

  const effectiveProfile: PresenceCapableProfile | null = (() => {
    if (matchedLive && fallbackProfile) {
      const liveMs = extractTimestampMs(matchedLive.lastSeenAt) ?? 0;
      const fallbackMs = extractTimestampMs(fallbackProfile.lastSeenAt) ?? 0;
      if (fallbackMs > liveMs) {
        return {
          ...matchedLive,
          ...fallbackProfile,
        };
      }
      return {
        ...fallbackProfile,
        ...matchedLive,
      };
    }
    return matchedLive ?? fallbackProfile;
  })();

  const status = formatUserPresenceStatus(effectiveProfile, nowMs);

  return {
    isOnline: status.state === 'online',
    status,
    liveProjection: matchedLive,
  };
}
