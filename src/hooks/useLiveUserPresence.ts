import { useEffect, useState } from 'react';
import {
  resolveSharedPresenceUidByUsername,
  subscribeSharedMemberPresence,
  subscribeSharedMemberPresenceByUsername,
} from '../services/firestoreFoundation';
import { subscribeRtdbMemberPresence } from '../services/rtdbPresence';
import type { PublicProfileProjection } from '../types/database';
import { extractTimestampMs } from '../utils/contextualSearch';
import {
  formatUserPresenceStatus,
  getCalibratedPresenceNowMs,
  mergeRtdbAndFirestorePresence,
  PRESENCE_SCAN_INTERVAL_MS,
  type FormattedPresenceStatus,
  type PresenceCapableProfile,
  type RtdbPresenceRecord,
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
  skipFirestoreSubscription?: boolean;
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
  skipFirestoreSubscription = false,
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
  const [rtdbState, setRtdbState] = useState<{
    uid: string;
    record: RtdbPresenceRecord | null;
  } | null>(null);
  const [resolvedByUsername, setResolvedByUsername] = useState<{
    username: string;
    uid: string | null;
  } | null>(null);
  const [nowMs, setNowMs] = useState<number>(() =>
    getCalibratedPresenceNowMs()
  );

  const matchedLive =
    subKey && liveState?.key === subKey ? liveState.projection : null;
  const resolvedRtdbUid =
    targetUid ||
    (normalizedUsername && resolvedByUsername?.username === normalizedUsername
      ? resolvedByUsername.uid
      : null);

  useEffect(() => {
    if (disabled || targetUid || !normalizedUsername) return;
    let active = true;
    void resolveSharedPresenceUidByUsername(normalizedUsername)
      .then((uid) => {
        if (active) {
          setResolvedByUsername({ username: normalizedUsername, uid });
        }
      })
      .catch(() => undefined);
    return () => {
      active = false;
    };
  }, [disabled, targetUid, normalizedUsername]);

  useEffect(() => {
    if (disabled || !subKey) return;
    let active = true;
    const onSnapshotUpdate = (projection: PublicProfileProjection | null) => {
      if (!active) return;
      setLiveState({ key: subKey, projection });
      setNowMs(getCalibratedPresenceNowMs());
    };
    const unsubPresence = skipFirestoreSubscription
      ? () => {}
      : targetUid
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
  }, [subKey, targetUid, normalizedUsername, disabled, skipFirestoreSubscription]);

  useEffect(() => {
    if (disabled || !resolvedRtdbUid) return;
    let active = true;
    const unsubRtdb = subscribeRtdbMemberPresence(resolvedRtdbUid, (record) => {
      if (!active) return;
      setRtdbState({ uid: resolvedRtdbUid, record });
      setNowMs(getCalibratedPresenceNowMs());
    });
    return () => {
      active = false;
      unsubRtdb();
    };
  }, [disabled, resolvedRtdbUid]);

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

  const firestoreEffectiveProfile: PresenceCapableProfile | null = (() => {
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

  const matchedRtdb =
    resolvedRtdbUid && rtdbState && rtdbState.uid === resolvedRtdbUid
      ? rtdbState.record
      : null;

  const effectiveProfile = mergeRtdbAndFirestorePresence(
    matchedRtdb,
    firestoreEffectiveProfile
  );

  const status = formatUserPresenceStatus(effectiveProfile, nowMs);

  return {
    isOnline: status.state === 'online',
    status,
    liveProjection: matchedLive,
  };
}
