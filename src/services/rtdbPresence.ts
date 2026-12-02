import {
  onDisconnect,
  onValue,
  ref,
  serverTimestamp as rtdbServerTimestamp,
  set,
  type Unsubscribe,
} from 'firebase/database';
import { auth, rtdb } from '../lib/firebase';
import { isValidFirestoreId } from '../types/database';
import { isUndergroundSupremeAdminUser } from '../utils/authValidation';
import {
  setPresenceServerClockOffsetMs,
  type RtdbPresenceRecord,
} from '../utils/presence';

interface SharedRtdbPresenceEntry {
  listeners: Set<(record: RtdbPresenceRecord | null) => void>;
  lastRecord: RtdbPresenceRecord | null;
  hasValue: boolean;
  unsub: Unsubscribe | null;
}

const rtdbPresenceRegistry = new Map<string, SharedRtdbPresenceEntry>();
let serverTimeOffsetSubCount = 0;
let serverTimeOffsetUnsub: Unsubscribe | null = null;
let rtdbPermissionBlocked = false;

export function isRtdbPresencePermissionBlocked(): boolean {
  return rtdbPermissionBlocked;
}

function retainRtdbClockOffsetSync(): () => void {
  if (!rtdb) return () => {};
  serverTimeOffsetSubCount += 1;
  if (!serverTimeOffsetUnsub) {
    try {
      serverTimeOffsetUnsub = onValue(
        ref(rtdb, '.info/serverTimeOffset'),
        (snap) => {
          const val = snap.val();
          if (typeof val === 'number' && Number.isFinite(val)) {
            setPresenceServerClockOffsetMs(val);
          }
        },
        () => undefined
      );
    } catch {
      // Non-blocking clock calibration
    }
  }
  return () => {
    serverTimeOffsetSubCount = Math.max(0, serverTimeOffsetSubCount - 1);
    if (serverTimeOffsetSubCount === 0 && serverTimeOffsetUnsub) {
      try {
        serverTimeOffsetUnsub();
      } catch {
        // Ignore cleanup errors
      }
      serverTimeOffsetUnsub = null;
    }
  };
}

/**
 * Subscribes to Firebase Realtime Database `.info/connected` for the signed-in user,
 * registers an automatic server-side `onDisconnect` offline handler before marking online,
 * and marks them offline immediately when their socket/tab/app closes.
 */
export function startRtdbPresenceSession(uid: string): () => void {
  if (!rtdb || !isValidFirestoreId(uid)) {
    return () => {};
  }
  const currentUser = auth.currentUser;
  if (currentUser && currentUser.uid === uid && isUndergroundSupremeAdminUser(currentUser)) {
    return () => {};
  }

  let disposed = false;
  const userPresenceRef = ref(rtdb, `presence/${uid}`);
  const connectedRef = ref(rtdb, '.info/connected');
  const releaseOffset = retainRtdbClockOffsetSync();

  const handlePermissionError = (err: unknown) => {
    const code =
      typeof err === 'object' && err && 'code' in err
        ? String((err as { code?: unknown }).code)
        : '';
    if (/permission_denied|PERMISSION_DENIED/i.test(code) || /permission/i.test(String(err))) {
      rtdbPermissionBlocked = true;
    }
  };

  let onDisconnectCancelable: ReturnType<typeof onDisconnect> | null = null;
  const unsubConnected = onValue(
    connectedRef,
    (snap) => {
      if (disposed || snap.val() !== true) {
        return;
      }
      const activeAuthUser = auth.currentUser;
      if (!activeAuthUser || activeAuthUser.uid !== uid || isUndergroundSupremeAdminUser(activeAuthUser)) {
        return;
      }
      const handler = onDisconnect(userPresenceRef);
      onDisconnectCancelable = handler;
      void handler
        .set({
          online: false,
          lastSeen: rtdbServerTimestamp(),
        })
        .then(() => {
          if (disposed) return;
          return set(userPresenceRef, {
            online: true,
            lastSeen: rtdbServerTimestamp(),
          });
        })
        .then(() => {
          rtdbPermissionBlocked = false;
        })
        .catch(handlePermissionError);
    },
    handlePermissionError
  );

  return () => {
    disposed = true;
    unsubConnected();
    releaseOffset();
    if (onDisconnectCancelable) {
      void onDisconnectCancelable.cancel().catch(() => undefined);
    }
    const activeAuthUser = auth.currentUser;
    if (activeAuthUser && activeAuthUser.uid === uid && !isUndergroundSupremeAdminUser(activeAuthUser)) {
      void set(userPresenceRef, {
        online: false,
        lastSeen: rtdbServerTimestamp(),
      }).catch(() => undefined);
    }
  };
}

export async function markRtdbPresenceOffline(uid: string): Promise<void> {
  if (!rtdb || !isValidFirestoreId(uid)) return;
  try {
    const userPresenceRef = ref(rtdb, `presence/${uid}`);
    await onDisconnect(userPresenceRef)
      .cancel()
      .catch(() => undefined);
    await set(userPresenceRef, {
      online: false,
      lastSeen: rtdbServerTimestamp(),
    });
  } catch {
    // Non-blocking offline flush
  }
}

export function subscribeRtdbMemberPresence(
  targetUid: string,
  onUpdate: (record: RtdbPresenceRecord | null) => void
): Unsubscribe {
  if (!rtdb || !isValidFirestoreId(targetUid)) {
    return () => {};
  }

  let entry = rtdbPresenceRegistry.get(targetUid);
  if (!entry) {
    entry = {
      listeners: new Set(),
      lastRecord: null,
      hasValue: false,
      unsub: null,
    };
    rtdbPresenceRegistry.set(targetUid, entry);
  }

  entry.listeners.add(onUpdate);
  if (entry.hasValue) {
    onUpdate(entry.lastRecord);
  }

  if (!entry.unsub) {
    const activeEntry = entry;
    const targetRef = ref(rtdb, `presence/${targetUid}`);
    activeEntry.unsub = onValue(
      targetRef,
      (snap) => {
        const raw = snap.val();
        const record: RtdbPresenceRecord | null =
          raw && typeof raw === 'object'
            ? {
                online:
                  typeof (raw as { online?: unknown }).online === 'boolean'
                    ? (raw as { online: boolean }).online
                    : undefined,
                lastSeen: (raw as { lastSeen?: unknown }).lastSeen,
              }
            : null;
        activeEntry.hasValue = true;
        activeEntry.lastRecord = record;
        activeEntry.listeners.forEach((cb) => {
          try {
            cb(record);
          } catch {
            // Ignore subscriber errors
          }
        });
      },
      () => {
        activeEntry.hasValue = true;
        activeEntry.lastRecord = null;
      }
    );
  }

  return () => {
    const current = rtdbPresenceRegistry.get(targetUid);
    if (!current) return;
    current.listeners.delete(onUpdate);
    if (current.listeners.size === 0) {
      try {
        current.unsub?.();
      } catch {
        // Ignore cleanup errors
      }
      current.unsub = null;
      rtdbPresenceRegistry.delete(targetUid);
    }
  };
}
