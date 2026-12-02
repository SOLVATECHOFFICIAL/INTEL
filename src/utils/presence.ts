import { extractTimestampMs } from './contextualSearch';

export const PRESENCE_SCAN_INTERVAL_MS = 2_000;
export const PRESENCE_ONLINE_WINDOW_MS = 90_000;
export const PRESENCE_HEARTBEAT_INTERVAL_MS = 12_000;
export const PRESENCE_IDLE_TIMEOUT_MS = 60_000;
export const PRESENCE_ACTIVITY_THROTTLE_MS = 4_000;

let serverClockOffsetMs = 0;

export function setPresenceServerClockOffsetMs(offsetMs: number): void {
  if (Number.isFinite(offsetMs) && Math.abs(offsetMs) < 24 * 60 * 60 * 1000) {
    serverClockOffsetMs = offsetMs;
  }
}

export function calibrateServerClockFromHttpDateHeader(
  dateHeader: string | null | undefined,
  localNowMs = Date.now()
): boolean {
  if (!dateHeader || typeof dateHeader !== 'string') {
    return false;
  }
  const serverMs = Date.parse(dateHeader.trim());
  if (!Number.isFinite(serverMs) || !Number.isFinite(localNowMs)) {
    return false;
  }
  const offset = serverMs - localNowMs;
  if (Math.abs(offset) >= 24 * 60 * 60 * 1000) {
    return false;
  }
  serverClockOffsetMs = offset;
  return true;
}

export function shouldApplyServerClockCalibration(input: {
  isSelfDoc: boolean;
  hasPendingWrites: boolean;
  fromCache: boolean;
  lastSelfWriteLocalMs: number;
  serverMs: number | null;
  localNowMs?: number;
}): boolean {
  if (
    !input.isSelfDoc ||
    input.hasPendingWrites ||
    input.fromCache ||
    input.serverMs === null ||
    !Number.isFinite(input.serverMs) ||
    input.lastSelfWriteLocalMs <= 0
  ) {
    return false;
  }
  const now = input.localNowMs ?? Date.now();
  // Only calibrate clock skew from an immediate server echo of our own write
  if (now - input.lastSelfWriteLocalMs > 15_000) {
    return false;
  }
  return Math.abs(input.serverMs - now) < 24 * 60 * 60 * 1000;
}

export function buildFirestoreOfflinePresenceCommitRequest(input: {
  projectId: string;
  firestoreDatabaseId?: string;
  uid: string;
  idToken: string;
}): {
  url: string;
  init: RequestInit;
} | null {
  const projectId = input.projectId.trim();
  const uid = input.uid.trim();
  const idToken = input.idToken.trim();
  if (!projectId || !uid || !idToken) {
    return null;
  }
  const dbId =
    input.firestoreDatabaseId && input.firestoreDatabaseId.trim()
      ? input.firestoreDatabaseId.trim()
      : '(default)';
  const docName = `projects/${projectId}/databases/${dbId}/documents/users/${uid}`;
  const url = `https://firestore.googleapis.com/v1/projects/${encodeURIComponent(projectId)}/databases/${encodeURIComponent(dbId)}/documents:commit`;

  return {
    url,
    init: {
      method: 'POST',
      keepalive: true,
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${idToken}`,
      },
      body: JSON.stringify({
        writes: [
          {
            update: {
              name: docName,
              fields: {
                isOnline: { booleanValue: false },
              },
            },
            updateMask: {
              fieldPaths: ['isOnline'],
            },
            updateTransforms: [
              {
                fieldPath: 'lastSeenAt',
                setToServerValue: 'REQUEST_TIME',
              },
              {
                fieldPath: 'updatedAt',
                setToServerValue: 'REQUEST_TIME',
              },
            ],
          },
        ],
      }),
    },
  };
}

export function getCalibratedPresenceNowMs(explicitNowMs?: number): number {
  if (typeof explicitNowMs === 'number' && Number.isFinite(explicitNowMs)) {
    return explicitNowMs;
  }
  return Date.now() + serverClockOffsetMs;
}

export interface PresenceCapableProfile {
  isOnline?: boolean;
  isRealtimeConnected?: boolean;
  lastSeenAt?: unknown;
  showOnlineStatus?: boolean;
}

export interface RtdbPresenceRecord {
  online?: boolean;
  lastSeen?: unknown;
}

export function mergeRtdbAndFirestorePresence(
  rtdbRecord: RtdbPresenceRecord | null | undefined,
  firestoreProfile: PresenceCapableProfile | null | undefined
): PresenceCapableProfile | null {
  if (!firestoreProfile && !rtdbRecord) {
    return null;
  }
  if (firestoreProfile?.showOnlineStatus === false) {
    return {
      ...firestoreProfile,
      isOnline: false,
      isRealtimeConnected: false,
    };
  }
  if (!rtdbRecord || typeof rtdbRecord.online !== 'boolean') {
    return firestoreProfile ?? null;
  }

  const rtdbLastSeenMs = extractTimestampMs(rtdbRecord.lastSeen);
  const fsLastSeenMs = extractTimestampMs(firestoreProfile?.lastSeenAt);
  const bestLastSeenMs =
    rtdbLastSeenMs !== null && fsLastSeenMs !== null
      ? Math.max(rtdbLastSeenMs, fsLastSeenMs)
      : (rtdbLastSeenMs ?? fsLastSeenMs ?? null);

  return {
    ...(firestoreProfile ?? {}),
    isOnline: rtdbRecord.online,
    isRealtimeConnected: rtdbRecord.online === true,
    lastSeenAt: bestLastSeenMs ?? firestoreProfile?.lastSeenAt,
    showOnlineStatus: firestoreProfile?.showOnlineStatus,
  };
}

export type PresenceVisualState = 'online' | 'recent' | 'offline' | 'hidden';

export interface FormattedPresenceStatus {
  state: PresenceVisualState;
  label: string;
  shortLabel: string;
  lastSeenMs: number | null;
}

export function resolvePresenceLastSeenMs(
  profile: PresenceCapableProfile | null | undefined
): number | null {
  if (!profile || profile.showOnlineStatus === false) {
    return null;
  }
  return extractTimestampMs(profile.lastSeenAt);
}

export function isUserCurrentlyOnline(
  profile: PresenceCapableProfile | null | undefined,
  nowMs?: number
): boolean {
  if (!profile || profile.showOnlineStatus === false) {
    return false;
  }
  if (profile.isOnline !== true) {
    return false;
  }
  if (profile.isRealtimeConnected === true) {
    return true;
  }
  const lastSeenMs = extractTimestampMs(profile.lastSeenAt);
  if (lastSeenMs === null) {
    return false;
  }
  const effectiveNow = getCalibratedPresenceNowMs(nowMs);
  return effectiveNow - lastSeenMs <= PRESENCE_ONLINE_WINDOW_MS;
}

function formatClockTime(ms: number): string {
  try {
    return new Date(ms).toLocaleTimeString('en-NG', {
      hour: 'numeric',
      minute: '2-digit',
    });
  } catch {
    return '';
  }
}

function formatDateLabel(ms: number): string {
  try {
    return new Date(ms).toLocaleDateString('en-NG', {
      month: 'short',
      day: 'numeric',
    });
  } catch {
    return '';
  }
}

function isSameCalendarDay(aMs: number, bMs: number): boolean {
  const a = new Date(aMs);
  const b = new Date(bMs);
  return (
    a.getFullYear() === b.getFullYear() &&
    a.getMonth() === b.getMonth() &&
    a.getDate() === b.getDate()
  );
}

export function formatUserPresenceStatus(
  profile: PresenceCapableProfile | null | undefined,
  nowMs?: number
): FormattedPresenceStatus {
  if (!profile || profile.showOnlineStatus === false) {
    return {
      state: 'hidden',
      label: '',
      shortLabel: '',
      lastSeenMs: null,
    };
  }

  const lastSeenMs = extractTimestampMs(profile.lastSeenAt);
  const effectiveNow = getCalibratedPresenceNowMs(nowMs);
  if (isUserCurrentlyOnline(profile, effectiveNow)) {
    return {
      state: 'online',
      label: 'Online',
      shortLabel: 'Online',
      lastSeenMs,
    };
  }

  if (lastSeenMs === null) {
    return {
      state: 'offline',
      label: 'Offline',
      shortLabel: 'Offline',
      lastSeenMs: null,
    };
  }

  const timeText = formatClockTime(lastSeenMs);
  const diffMs = Math.max(0, effectiveNow - lastSeenMs);
  const diffMinutes = Math.floor(diffMs / 60_000);
  if (diffMinutes < 1) {
    return {
      state: 'recent',
      label: timeText
        ? `Offline · Last seen just now (${timeText})`
        : 'Offline · Last seen just now',
      shortLabel: 'Just now',
      lastSeenMs,
    };
  }
  if (diffMinutes < 60) {
    return {
      state: 'recent',
      label: timeText
        ? `Offline · Last seen ${diffMinutes}m ago (${timeText})`
        : `Offline · Last seen ${diffMinutes}m ago`,
      shortLabel: `${diffMinutes}m ago`,
      lastSeenMs,
    };
  }

  if (isSameCalendarDay(lastSeenMs, effectiveNow)) {
    return {
      state: 'offline',
      label: timeText
        ? `Offline · Last seen today at ${timeText}`
        : 'Offline · Last seen today',
      shortLabel: timeText ? `Today ${timeText}` : 'Today',
      lastSeenMs,
    };
  }

  const yesterdayMs = effectiveNow - 24 * 60 * 60 * 1000;
  if (isSameCalendarDay(lastSeenMs, yesterdayMs)) {
    return {
      state: 'offline',
      label: timeText
        ? `Offline · Last seen yesterday at ${timeText}`
        : 'Offline · Last seen yesterday',
      shortLabel: 'Yesterday',
      lastSeenMs,
    };
  }

  const dateText = formatDateLabel(lastSeenMs);
  return {
    state: 'offline',
    label: dateText
      ? timeText
        ? `Offline · Last seen ${dateText} at ${timeText}`
        : `Offline · Last seen ${dateText}`
      : 'Offline',
    shortLabel: dateText || 'Offline',
    lastSeenMs,
  };
}
