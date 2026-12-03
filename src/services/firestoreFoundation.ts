import {
  collection,
  deleteDoc,
  doc,
  getDoc,
  getDocFromServer,
  getDocs,
  limit,
  onSnapshot,
  query,
  runTransaction,
  serverTimestamp,
  setDoc,
  startAfter,
  updateDoc,
  where,
  writeBatch,
  type DocumentData,
  type Query,
  type QueryDocumentSnapshot,
  type QuerySnapshot,
  type Unsubscribe,
  type UpdateData,
} from 'firebase/firestore';
import type { User } from 'firebase/auth';
import {
  auth,
  db,
  ensureVerifiedEmailTokenClaim,
  FIREBASE_RUNTIME_INFO,
  handleFirestoreError,
  OperationType,
  refreshAuthSessionToken,
} from '../lib/firebase';
import {
  computeResilientSnapshotRetryDelayMs,
  isFirestoreInternalAssertionError,
  isFirestoreTargetIdConflictError,
  isPermissionDeniedError,
  isTransientFirestoreConnectionError,
  runWithPermissionRetry,
} from '../utils/firestoreRetry';
import {
  BLUEPRINT_LIMITS,
  COLLECTION_NAMES,
  SUBCOLLECTION_NAMES,
  computeTotalOrdinaryPostLikes,
  isMarketplaceListingExpired,
  isSafeMediaUrl,
  isValidFirestoreId,
  isValidUsername,
  validateAnonymousPostPayload,
  type AnonymousComment,
  type AnonymousPost,
  type BadgeType,
  type CampusEvent,
  type CommunityPost,
  type FollowEdge,
  type MarketplaceListing,
  type NotificationEventType,
  type NotificationItem,
  type Opportunity,
  type PostReaction,
  type PrivateUserData,
  type PublicProfileProjection,
  type PublicUserProfile,
  type TrustedContact,
  type UserRole,
  type UserRoleRecord,
  type UsernameReservation,
} from '../types/database';
import {
  buildSanitizedOwnedUsernamesUpdate,
  isDesignatedSupremeAdminUser,
  isFirebaseErrorCode,
  isProfileAccessibleByDirectInteraction,
  isPublicSupremeAdminUser,
  isReservedUsername,
  isUndergroundSupremeAdminUser,
  normalizeUsername,
  resolveAuthoritativeMappingRole,
  toPublicProfileProjection,
  validateProfileSettingsForm,
  validateUsernameCandidate,
  type ProfileSettingsFormInput,
} from '../utils/authValidation';
import {
  BoundedLruMap,
  SingleFlightRegistry,
  withOperationTimeout,
} from '../utils/cacheSync';
import {
  notifyFollowToggled,
  notifyProfileUpdated,
  registerFoundationProjectionInvalidator,
} from './cacheInvalidation';
import { runWithFirestoreConnectionRetry } from '../utils/firestoreRetry';
import {
  extractTimestampMs,
  filterAnonymousPosts,
  filterCampusEvents,
  filterCommunityPosts,
  filterMarketplaceListings,
  filterMemberMatches,
  filterOpportunities,
  filterTrustedContacts,
  type SearchableCommunityPostItem,
} from '../utils/contextualSearch';
import {
  normalizeInterestList,
  sortLatestCommunityPosts,
  type ForYouRankingOptions,
} from '../utils/feedRanking';
import {
  DEFAULT_NOTIFICATION_PREFS,
  buildAnonymousLikeMilestoneNotificationId,
  buildAnonymousReplyNotificationId,
  buildMarketplaceExpiredNotificationId,
  normalizeNotificationPrefs,
  shouldEmitActivityNotification,
  summarizeNotificationExcerpt,
  type NotificationPreferences,
} from '../utils/notifications';
import type { FeedTabId } from '../types/platform';
import {
  buildFirestoreOfflinePresenceCommitRequest,
  setPresenceServerClockOffsetMs,
  shouldApplyServerClockCalibration,
} from '../utils/presence';
import {
  fetchConfiguredVapidPublicKey,
  triggerBestEffortPushDispatch,
} from './webPush';
import {
  fetchCollectionDocsPaginated,
  fetchPublishedCollectionCached,
  fetchPublishedCommentsPool,
  fetchSingleFieldCollectionCached,
} from './firestoreNoIndex';
import {
  filterAndSortActiveMarketplaceListings,
  filterUnreadNotificationsSummaryClient,
  sliceWithOffsetCursor,
  sortTimestampedDesc,
} from '../utils/noIndexSortFilter';

export interface InitializeMemberProfileInput {
  uid: string;
  authEmail: string;
  fullName: string;
  username: string;
  whatsappNumber: string;
  department: string;
  level: string;
  photoUrl?: string;
}

export interface UsernameAvailabilityResult {
  available: boolean;
  normalized: string;
  reason?: string;
}

export interface CommunityPostWithAuthor {
  post: CommunityPost;
  author: PublicProfileProjection | null;
}

export interface MemberProfileBundle {
  targetUid: string;
  profile: PublicProfileProjection;
  resolvedUsername: string;
  redirectedFrom?: string;
  isOwnProfile: boolean;
  isFollowing: boolean;
  isSuspended: boolean;
  canPublishOrdinaryPosts: boolean;
  totalLikesReceived: number;
  posts: CommunityPost[];
  likedPosts: CommunityPostWithAuthor[];
  listings: MarketplaceListing[];
}

export interface HomeSearchResult {
  members: PublicProfileProjection[];
  posts: CommunityPostWithAuthor[];
}

function sortByCreatedAtDesc<T extends { createdAt: unknown }>(items: T[]): T[] {
  return [...items].sort((a, b) => {
    const aMs = extractTimestampMs(a.createdAt) ?? 0;
    const bMs = extractTimestampMs(b.createdAt) ?? 0;
    return bMs - aMs;
  });
}

function sortCommunityPosts(items: CommunityPost[]): CommunityPost[] {
  return sortByCreatedAtDesc(items);
}

export function getUsernameReservationOwnerUid(
  reservation: (Partial<UsernameReservation> & { uid?: string }) | null | undefined
): string {
  return reservation?.ownerUID?.trim() || reservation?.uid?.trim() || '';
}

export async function checkUsernameAvailability(
  username: string,
  currentUid?: string,
  options?: { allowReserved?: boolean }
): Promise<UsernameAvailabilityResult> {
  const normalized = normalizeUsername(username);
  const allowReserved =
    options?.allowReserved ?? isDesignatedSupremeAdminUser(auth.currentUser);
  const validationError = validateUsernameCandidate(normalized, {
    allowReserved,
  });
  if (validationError) {
    return { available: false, normalized, reason: validationError };
  }

  const path = `${COLLECTION_NAMES.usernames}/${normalized}`;
  try {
    const snap = await getDoc(doc(db, COLLECTION_NAMES.usernames, normalized));
    if (!snap.exists()) {
      return { available: true, normalized };
    }
    const reservation = snap.data() as Partial<UsernameReservation> & { uid?: string };
    const reservationOwnerUid = getUsernameReservationOwnerUid(reservation);
    if (currentUid && reservationOwnerUid === currentUid) {
      return {
        available: true,
        normalized,
        reason: 'This username already belongs to your account.',
      };
    }
    return {
      available: false,
      normalized,
      reason: 'That username is already taken. Choose another.',
    };
  } catch (error) {
    handleFirestoreError(error, OperationType.GET, path);
  }
}

export async function isUsernameAvailable(username: string): Promise<boolean> {
  const result = await checkUsernameAvailability(username);
  return result.available;
}

export async function fetchUserRoleRecord(
  uid: string
): Promise<UserRoleRecord | null> {
  if (!isValidFirestoreId(uid)) {
    return null;
  }

  const path = `${COLLECTION_NAMES.userRoles}/${uid}`;
  try {
    const snapshot = await getDoc(doc(db, COLLECTION_NAMES.userRoles, uid));
    if (!snapshot.exists()) {
      return null;
    }
    return snapshot.data() as UserRoleRecord;
  } catch (error) {
    handleFirestoreError(error, OperationType.GET, path);
  }
}

function subscribeWithTargetRecovery(options: {
  label: string;
  path: string;
  attach: (
    onError: (error: unknown) => void,
    onHealthySnapshot: () => void
  ) => Unsubscribe;
  shouldContinue?: () => boolean;
  onRecoverFallback?: (error: unknown) => void;
  onTransientError?: (error: unknown) => void;
  onFatalError?: (error: unknown) => void;
  maxRecoveries?: number;
}): Unsubscribe {
  let disposed = false;
  let activeUnsubscribe: Unsubscribe = () => {};
  let retryTimer: ReturnType<typeof setTimeout> | null = null;
  let recoveryAttempt = 0;
  const maxRecoveries = options.maxRecoveries ?? 6;

  const clearRetryTimer = () => {
    if (retryTimer !== null) {
      clearTimeout(retryTimer);
      retryTimer = null;
    }
  };

  const detachActive = () => {
    const prev = activeUnsubscribe;
    activeUnsubscribe = () => {};
    try {
      prev();
    } catch {
      // Ignore detach cleanup errors from already-closed Watch streams
    }
  };

  const start = () => {
    if (disposed) return;
    if (options.shouldContinue && !options.shouldContinue()) return;

    detachActive();
    let generationClosed = false;

    const unsubscribe = options.attach(
      (error) => {
        if (disposed || generationClosed) return;
        if (options.shouldContinue && !options.shouldContinue()) return;

        if (isFirestoreInternalAssertionError(error)) {
          generationClosed = true;
          options.onFatalError?.(error);
          return;
        }

        if (
          isFirestoreTargetIdConflictError(error) ||
          isTransientFirestoreConnectionError(error)
        ) {
          generationClosed = true;
          detachActive();
          options.onTransientError?.(error);
          options.onRecoverFallback?.(error);

          if (recoveryAttempt < maxRecoveries) {
            const delayMs = computeResilientSnapshotRetryDelayMs(
              recoveryAttempt,
              Math.random() * 180
            );
            recoveryAttempt += 1;
            clearRetryTimer();
            retryTimer = setTimeout(() => {
              retryTimer = null;
              start();
            }, delayMs);
          }
          return;
        }

        options.onFatalError?.(error);
      },
      () => {
        recoveryAttempt = 0;
      }
    );

    if (disposed || generationClosed) {
      try {
        unsubscribe();
      } catch {
        // Ignore immediate cleanup error
      }
      return;
    }
    activeUnsubscribe = unsubscribe;
  };

  start();

  return () => {
    disposed = true;
    clearRetryTimer();
    detachActive();
  };
}

export function subscribeUserRoleRecord(
  uid: string,
  onRole: (record: UserRoleRecord | null) => void,
  onError?: (error: unknown) => void
): Unsubscribe {
  const path = `${COLLECTION_NAMES.userRoles}/${uid}`;
  return subscribeWithTargetRecovery({
    label: 'userRoles',
    path,
    shouldContinue: () => auth.currentUser?.uid === uid,
    attach: (handleListenerError, onHealthySnapshot) =>
      onSnapshot(
        doc(db, COLLECTION_NAMES.userRoles, uid),
        (snapshot) => {
          onHealthySnapshot();
          onRole(snapshot.exists() ? (snapshot.data() as UserRoleRecord) : null);
        },
        handleListenerError
      ),
    onRecoverFallback: () => {
      void getDoc(doc(db, COLLECTION_NAMES.userRoles, uid))
        .then((snap) => {
          if (auth.currentUser?.uid === uid) {
            onRole(snap.exists() ? (snap.data() as UserRoleRecord) : null);
          }
        })
        .catch(() => undefined);
    },
    onTransientError: (error) => {
      console.warn('Role subscription paused while recovering:', path, error);
      onError?.(error);
    },
    onFatalError: (error) => {
      onError?.(error);
      if (isPermissionDeniedError(error)) {
        handleFirestoreError(error, OperationType.GET, path);
      } else {
        console.warn('Role subscription error:', path, error);
      }
    },
  });
}

export async function fetchPublicMemberProfile(
  uid: string
): Promise<PublicUserProfile | null> {
  if (!isValidFirestoreId(uid)) {
    return null;
  }

  const path = `${COLLECTION_NAMES.users}/${uid}`;
  const userRef = doc(db, COLLECTION_NAMES.users, uid);
  try {
    let snapshot;
    if (typeof navigator === 'undefined' || navigator.onLine !== false) {
      try {
        snapshot = await withOperationTimeout(
          getDocFromServer(userRef),
          4_000,
          'Timed out contacting server for profile.'
        );
      } catch (serverErr) {
        if (isPermissionDeniedError(serverErr)) throw serverErr;
        snapshot = await withOperationTimeout(
          getDoc(userRef),
          4_500,
          'Timed out loading member profile.'
        );
      }
    } else {
      snapshot = await withOperationTimeout(
        getDoc(userRef),
        4_500,
        'Timed out loading member profile.'
      );
    }
    if (!snapshot.exists()) {
      return null;
    }
    return snapshot.data() as PublicUserProfile;
  } catch (error) {
    handleFirestoreError(error, OperationType.GET, path);
  }
}

let presencePermissionBlocked = false;
const presencePermissionListeners = new Set<(blocked: boolean) => void>();
let lastSelfPresenceWriteLocalMs = 0;

function setPresencePermissionBlocked(next: boolean): void {
  if (presencePermissionBlocked === next) return;
  presencePermissionBlocked = next;
  presencePermissionListeners.forEach((listener) => {
    try {
      listener(next);
    } catch {
      // Ignore listener errors
    }
  });
}

export function isPresencePermissionBlocked(): boolean {
  return presencePermissionBlocked;
}

export function subscribePresencePermissionBlocked(
  listener: (blocked: boolean) => void
): () => void {
  presencePermissionListeners.add(listener);
  listener(presencePermissionBlocked);
  return () => {
    presencePermissionListeners.delete(listener);
  };
}

function calibrateServerClockFromProfile(
  profileDoc: PublicUserProfile,
  options: {
    hasPendingWrites: boolean;
    fromCache: boolean;
    isSelfDoc: boolean;
  }
): PublicUserProfile {
  const serverMs = extractTimestampMs(profileDoc.lastSeenAt);
  if (
    shouldApplyServerClockCalibration({
      isSelfDoc: options.isSelfDoc,
      hasPendingWrites: options.hasPendingWrites,
      fromCache: options.fromCache,
      lastSelfWriteLocalMs: lastSelfPresenceWriteLocalMs,
      serverMs,
    }) &&
    serverMs !== null
  ) {
    setPresenceServerClockOffsetMs(serverMs - Date.now());
  }
  if (
    options.hasPendingWrites &&
    profileDoc.isOnline === true &&
    profileDoc.lastSeenAt == null &&
    !(options.isSelfDoc && presencePermissionBlocked)
  ) {
    return {
      ...profileDoc,
      lastSeenAt: Date.now(),
    };
  }
  return profileDoc;
}

export function subscribePublicMemberProfile(
  uid: string,
  onProfile: (profile: PublicUserProfile | null) => void,
  onError?: (error: unknown) => void
): Unsubscribe {
  const path = `${COLLECTION_NAMES.users}/${uid}`;
  return subscribeWithTargetRecovery({
    label: 'users',
    path,
    shouldContinue: () => auth.currentUser?.uid === uid,
    attach: (handleListenerError, onHealthySnapshot) =>
      onSnapshot(
        doc(db, COLLECTION_NAMES.users, uid),
        (snapshot) => {
          onHealthySnapshot();
          if (!snapshot.exists()) {
            onProfile(null);
            return;
          }
          const rawProfile = snapshot.data() as PublicUserProfile;
          onProfile(
            calibrateServerClockFromProfile(rawProfile, {
              hasPendingWrites: snapshot.metadata.hasPendingWrites,
              fromCache: snapshot.metadata.fromCache,
              isSelfDoc: auth.currentUser?.uid === uid,
            })
          );
        },
        handleListenerError
      ),
    onRecoverFallback: () => {
      void getDoc(doc(db, COLLECTION_NAMES.users, uid))
        .then((snap) => {
          if (auth.currentUser?.uid === uid) {
            onProfile(
              snap.exists() ? (snap.data() as PublicUserProfile) : null
            );
          }
        })
        .catch(() => undefined);
    },
    onTransientError: (error) => {
      console.warn('Profile subscription paused while recovering:', path, error);
      onError?.(error);
    },
    onFatalError: (error) => {
      onError?.(error);
      if (isPermissionDeniedError(error)) {
        handleFirestoreError(error, OperationType.GET, path);
      } else {
        console.warn('Profile subscription error:', path, error);
      }
    },
  });
}

export function subscribeMemberPresenceSnapshot(
  targetUid: string,
  onPresenceUpdate: (projection: PublicProfileProjection | null) => void
): Unsubscribe {
  if (!isValidFirestoreId(targetUid)) {
    return () => {};
  }
  const path = `${COLLECTION_NAMES.users}/${targetUid}`;
  return subscribeWithTargetRecovery({
    label: 'member_presence',
    path,
    attach: (handleListenerError, onHealthySnapshot) =>
      onSnapshot(
        doc(db, COLLECTION_NAMES.users, targetUid),
        (snapshot) => {
          onHealthySnapshot();
          if (!snapshot.exists()) {
            onPresenceUpdate(null);
            return;
          }
          const rawDoc = snapshot.data() as PublicUserProfile;
          const profileDoc = calibrateServerClockFromProfile(rawDoc, {
            hasPendingWrites: snapshot.metadata.hasPendingWrites,
            fromCache: snapshot.metadata.fromCache,
            isSelfDoc: auth.currentUser?.uid === targetUid,
          });
          if (!isProfileAccessibleByDirectInteraction(profileDoc, auth.currentUser?.uid ?? null)) {
            if (profileDoc.accountStatus === 'suspended') {
              suspendedOrUnavailableAuthorCache.set(profileDoc.uid, Date.now());
            }
            onPresenceUpdate(null);
            return;
          }
          if (profileDoc.accountStatus === 'suspended') {
            suspendedOrUnavailableAuthorCache.set(profileDoc.uid, Date.now());
          } else {
            suspendedOrUnavailableAuthorCache.delete(profileDoc.uid);
          }
          const projection = toPublicProfileProjection(profileDoc);
          if (isProfileAccessibleByDirectInteraction(profileDoc)) {
            publicProjectionCache.set(profileDoc.uid, {
              projection,
              fetchedAt: Date.now(),
            });
          }
          onPresenceUpdate(projection);
        },
        handleListenerError
      ),
    onFatalError: () => {
      // Non-blocking: profile remains visible with last synced snapshot
    },
  });
}

const SHARED_PRESENCE_CLEANUP_GRACE_MS = 1500;

interface SharedPresenceEntry {
  listeners: Set<(projection: PublicProfileProjection | null) => void>;
  lastProjection: PublicProfileProjection | null;
  hasSnapshot: boolean;
  unsub: Unsubscribe | null;
  pendingCleanupTimer: ReturnType<typeof setTimeout> | null;
}

const sharedPresenceRegistry = new Map<string, SharedPresenceEntry>();
const usernameToUidPresenceCache = new Map<string, string>();

export function subscribeSharedMemberPresenceByUsername(
  rawUsername: string,
  onPresenceUpdate: (projection: PublicProfileProjection | null) => void
): Unsubscribe {
  const normalized = normalizeUsername(rawUsername);
  if (!isValidUsername(normalized)) {
    return () => {};
  }
  const cachedUid = usernameToUidPresenceCache.get(normalized);
  if (cachedUid) {
    return subscribeSharedMemberPresence(cachedUid, onPresenceUpdate);
  }
  let active = true;
  let innerUnsub: Unsubscribe | null = null;
  void foundationSingleFlight
    .run(`uid:${normalized}`, () => resolveUsernameToUidInternal(normalized))
    .then((resolved) => {
      if (!active || !resolved?.uid) return;
      usernameToUidPresenceCache.set(normalized, resolved.uid);
      innerUnsub = subscribeSharedMemberPresence(resolved.uid, onPresenceUpdate);
    })
    .catch(() => undefined);
  return () => {
    active = false;
    innerUnsub?.();
    innerUnsub = null;
  };
}

export async function resolveSharedPresenceUidByUsername(
  rawUsername: string
): Promise<string | null> {
  const normalized = normalizeUsername(rawUsername);
  if (!isValidUsername(normalized)) return null;
  const cached = usernameToUidPresenceCache.get(normalized);
  if (cached) return cached;
  const resolved = await foundationSingleFlight
    .run(`uid:${normalized}`, () => resolveUsernameToUidInternal(normalized))
    .catch(() => null);
  if (resolved?.uid) {
    usernameToUidPresenceCache.set(normalized, resolved.uid);
    return resolved.uid;
  }
  return null;
}

export function subscribeSharedMemberPresence(
  targetUid: string,
  onPresenceUpdate: (projection: PublicProfileProjection | null) => void
): Unsubscribe {
  if (!isValidFirestoreId(targetUid)) {
    return () => {};
  }

  let entry = sharedPresenceRegistry.get(targetUid);
  if (!entry) {
    entry = {
      listeners: new Set(),
      lastProjection: publicProjectionCache.get(targetUid)?.projection ?? null,
      hasSnapshot: false,
      unsub: null,
      pendingCleanupTimer: null,
    };
    sharedPresenceRegistry.set(targetUid, entry);
  } else if (entry.pendingCleanupTimer !== null) {
    clearTimeout(entry.pendingCleanupTimer);
    entry.pendingCleanupTimer = null;
  }

  entry.listeners.add(onPresenceUpdate);
  if (entry.hasSnapshot || entry.lastProjection) {
    onPresenceUpdate(entry.lastProjection);
  }

  if (!entry.unsub) {
    const activeEntry = entry;
    activeEntry.unsub = subscribeMemberPresenceSnapshot(
      targetUid,
      (projection) => {
        activeEntry.hasSnapshot = true;
        activeEntry.lastProjection = projection;
        if (projection?.username) {
          usernameToUidPresenceCache.set(
            projection.username.trim().toLowerCase(),
            targetUid
          );
        }
        activeEntry.listeners.forEach((listener) => {
          try {
            listener(projection);
          } catch {
            // Ignore subscriber callback errors
          }
        });
      }
    );
  }

  return () => {
    const current = sharedPresenceRegistry.get(targetUid);
    if (!current) return;
    current.listeners.delete(onPresenceUpdate);
    if (current.listeners.size === 0 && current.pendingCleanupTimer === null) {
      current.pendingCleanupTimer = setTimeout(() => {
        current.pendingCleanupTimer = null;
        if (current.listeners.size > 0) return;
        try {
          current.unsub?.();
        } catch {
          // Ignore cleanup errors
        }
        current.unsub = null;
        if (sharedPresenceRegistry.get(targetUid) === current) {
          sharedPresenceRegistry.delete(targetUid);
        }
      }, SHARED_PRESENCE_CLEANUP_GRACE_MS);
    }
  };
}

export async function fetchFreshMemberPresenceSnapshot(
  targetUid: string
): Promise<PublicProfileProjection | null> {
  if (!isValidFirestoreId(targetUid)) return null;
  if (typeof navigator !== 'undefined' && navigator.onLine === false) {
    return null;
  }
  const userRef = doc(db, COLLECTION_NAMES.users, targetUid);
  try {
    let snap;
    try {
      snap = await getDocFromServer(userRef);
    } catch {
      snap = await getDoc(userRef);
    }
    if (!snap.exists()) return null;
    const rawDoc = snap.data() as PublicUserProfile;
    const profileDoc = calibrateServerClockFromProfile(rawDoc, {
      hasPendingWrites: snap.metadata.hasPendingWrites,
      fromCache: snap.metadata.fromCache,
      isSelfDoc: auth.currentUser?.uid === targetUid,
    });
    if (
      !isProfileAccessibleByDirectInteraction(
        profileDoc,
        auth.currentUser?.uid ?? null
      )
    ) {
      if (profileDoc.accountStatus === 'suspended') {
        suspendedOrUnavailableAuthorCache.set(profileDoc.uid, Date.now());
      }
      return null;
    }
    if (profileDoc.accountStatus === 'suspended') {
      suspendedOrUnavailableAuthorCache.set(profileDoc.uid, Date.now());
    } else {
      suspendedOrUnavailableAuthorCache.delete(profileDoc.uid);
    }
    const projection = toPublicProfileProjection(profileDoc);
    if (isProfileAccessibleByDirectInteraction(profileDoc)) {
      publicProjectionCache.set(profileDoc.uid, {
        projection,
        fetchedAt: Date.now(),
      });
    }
    return projection;
  } catch {
    return null;
  }
}

export function flushOfflinePresenceWithKeepalive(
  uid: string,
  cachedIdToken: string | null
): void {
  if (
    typeof fetch !== 'function' ||
    !isValidFirestoreId(uid) ||
    !cachedIdToken
  ) {
    return;
  }
  const currentUser = auth.currentUser;
  if (currentUser && currentUser.uid === uid && isUndergroundSupremeAdminUser(currentUser)) {
    return;
  }
  const req = buildFirestoreOfflinePresenceCommitRequest({
    projectId: FIREBASE_RUNTIME_INFO.projectId,
    firestoreDatabaseId: FIREBASE_RUNTIME_INFO.firestoreDatabaseId,
    uid,
    idToken: cachedIdToken,
  });
  if (!req) return;
  try {
    void fetch(req.url, req.init).catch(() => undefined);
  } catch {
    // Non-blocking keepalive flush
  }
}

export async function updateUserPresenceStatus(
  uid: string,
  isOnline: boolean
): Promise<boolean> {
  if (!isValidFirestoreId(uid)) return false;
  const currentUser = auth.currentUser;
  if (!currentUser || currentUser.uid !== uid) {
    return false;
  }
  if (isUndergroundSupremeAdminUser(currentUser)) {
    return false;
  }
  try {
    lastSelfPresenceWriteLocalMs = Date.now();
    await updateDoc(doc(db, COLLECTION_NAMES.users, uid), {
      isOnline: Boolean(isOnline),
      lastSeenAt: serverTimestamp(),
      updatedAt: serverTimestamp(),
    });
    setPresencePermissionBlocked(false);
    const cached = publicProjectionCache.get(uid);
    if (cached?.projection) {
      publicProjectionCache.set(uid, {
        projection: {
          ...cached.projection,
          isOnline: Boolean(isOnline),
          lastSeenAt: Date.now(),
        },
        fetchedAt: Date.now(),
      });
    }
    return true;
  } catch (error) {
    if (isPermissionDeniedError(error)) {
      if (!presencePermissionBlocked) {
        console.warn(
          'Presence update blocked by Firestore Rules. Publish the updated firestore.rules in Firebase Console so isOnline & lastSeenAt can save.'
        );
      }
      publicProjectionCache.delete(uid);
      setPresencePermissionBlocked(true);
    }
    return false;
  }
}

export async function createInitialMemberAccountDocs(
  input: InitializeMemberProfileInput
): Promise<void> {
  const normalizedUsername = normalizeUsername(input.username);
  const normalizedName = input.fullName.trim();

  if (!isValidFirestoreId(input.uid)) {
    throw new Error('Invalid user UID.');
  }

  const usernameError = validateUsernameCandidate(normalizedUsername);
  if (usernameError) {
    throw new Error(usernameError);
  }

  if (
    normalizedName.length < BLUEPRINT_LIMITS.fullNameMin ||
    normalizedName.length > BLUEPRINT_LIMITS.fullNameMax
  ) {
    throw new Error('Full name violates length requirements.');
  }
  if (input.photoUrl && !isSafeMediaUrl(input.photoUrl)) {
    throw new Error('Invalid profile photo URL.');
  }

  const available = await isUsernameAvailable(normalizedUsername);
  if (!available) {
    throw new Error('That username is already taken. Please choose another.');
  }

  const memberId = `LI-${input.uid.slice(0, 12)}`;
  const cleanWhatsapp = input.whatsappNumber
    .trim()
    .slice(0, BLUEPRINT_LIMITS.phoneMax);
  const cleanDepartment = input.department
    .trim()
    .slice(0, BLUEPRINT_LIMITS.departmentMax);
  const cleanLevel = input.level.trim().slice(0, BLUEPRINT_LIMITS.levelMax);

  if (!cleanWhatsapp || cleanWhatsapp.length < 7) {
    throw new Error('A valid WhatsApp number is compulsory.');
  }
  if (cleanDepartment.length < 2) {
    throw new Error('Department or unit is compulsory.');
  }
  if (cleanLevel.length < 2) {
    throw new Error('Academic level or campus status is compulsory.');
  }

  const batch = writeBatch(db);

  batch.set(doc(db, COLLECTION_NAMES.usernames, normalizedUsername), {
    username: normalizedUsername,
    ownerUID: input.uid,
    isPrimary: true,
    createdAt: serverTimestamp(),
  });

  const currentUser =
    auth.currentUser?.uid === input.uid ? auth.currentUser : null;
  const isUndergroundAdmin = isUndergroundSupremeAdminUser(currentUser);
  const isPublicSupremeAdmin = isPublicSupremeAdminUser(currentUser);

  const initialBadge: BadgeType = isPublicSupremeAdmin ? 'supreme_admin' : 'none';

  const publicProfilePayload: Record<string, unknown> = {
    uid: input.uid,
    memberId,
    fullName: normalizedName,
    username: normalizedUsername,
    department: cleanDepartment,
    level: cleanLevel,
    publicWhatsapp: cleanWhatsapp,
    showWhatsappPublicly: true,
    badge: initialBadge,
    accountStatus: 'active',
    isHiddenFromDirectory: isUndergroundAdmin,
    followersCount: 0,
    followingCount: 0,
    createdAt: serverTimestamp(),
    updatedAt: serverTimestamp(),
  };

  if (input.photoUrl?.trim() && isSafeMediaUrl(input.photoUrl.trim())) {
    publicProfilePayload.photoUrl = input.photoUrl.trim();
  }

  batch.set(
    doc(db, COLLECTION_NAMES.users, input.uid),
    publicProfilePayload
  );

  if (isUndergroundAdmin || isPublicSupremeAdmin) {
    batch.set(doc(db, COLLECTION_NAMES.userRoles, input.uid), {
      uid: input.uid,
      role: 'supreme_admin',
      badge: 'supreme_admin',
      isPermanentOwner: false,
      isHiddenFromDirectory: isUndergroundAdmin,
      grantedBy: input.uid,
      updatedAt: serverTimestamp(),
    });
  }

  const privatePayload: Record<string, unknown> = {
    uid: input.uid,
    authEmail: input.authEmail.trim().slice(0, BLUEPRINT_LIMITS.emailMax),
    whatsappNumber: cleanWhatsapp,
    ownedUsernames: [normalizedUsername],
    notificationPrefs: { ...DEFAULT_NOTIFICATION_PREFS },
    ...(isUndergroundAdmin ? { showSupremeAdminBadge: false } : {}),
    updatedAt: serverTimestamp(),
  };

  batch.set(
    doc(db, COLLECTION_NAMES.privateUserData, input.uid),
    privatePayload
  );

  const writePath = `${COLLECTION_NAMES.users}/${input.uid}`;
  try {
    await batch.commit();
  } catch (error) {
    handleFirestoreError(error, OperationType.WRITE, writePath);
  }
}

export async function ensureDesignatedSupremeAdminAccountState(
  user: User | null
): Promise<void> {
  if (!user || !isDesignatedSupremeAdminUser(user) || !isValidFirestoreId(user.uid)) {
    return;
  }
  const isUnderground = isUndergroundSupremeAdminUser(user);
  const expectedPublicBadge: BadgeType = isUnderground ? 'none' : 'supreme_admin';
  const roleRef = doc(db, COLLECTION_NAMES.userRoles, user.uid);
  const userRef = doc(db, COLLECTION_NAMES.users, user.uid);
  const privRef = doc(db, COLLECTION_NAMES.privateUserData, user.uid);

  try {
    await ensureVerifiedEmailTokenClaim(user);
    await runWithPermissionRetry(
      async () => {
        const [roleSnap, userSnap, privSnap] = await Promise.all([
          getDoc(roleRef),
          getDoc(userRef),
          getDoc(privRef),
        ]);

    const roleData = roleSnap.exists() ? (roleSnap.data() as UserRoleRecord) : null;
    if (
      !roleData ||
      roleData.role !== 'supreme_admin' ||
      roleData.badge !== 'supreme_admin' ||
      roleData.isPermanentOwner !== false ||
      roleData.isHiddenFromDirectory !== isUnderground
    ) {
      const rolePayload = {
        uid: user.uid,
        role: 'supreme_admin' as const,
        badge: 'supreme_admin' as const,
        isPermanentOwner: false,
        isHiddenFromDirectory: isUnderground,
        grantedBy: user.uid,
        updatedAt: serverTimestamp(),
      };
      if (roleSnap.exists()) {
        await updateDoc(roleRef, rolePayload);
      } else {
        await setDoc(roleRef, rolePayload);
      }
    }

    if (!userSnap.exists()) {
      const cleanEmail = (user.email ?? '').trim().slice(0, BLUEPRINT_LIMITS.emailMax);
      const rawPrefix = (cleanEmail.split('@')[0] ?? 'member')
        .toLowerCase()
        .replace(/[^a-z0-9_]/g, '_')
        .replace(/_+/g, '_')
        .replace(/^_+|_+$/g, '')
        .slice(0, 14);
      const uidSuffix = user.uid.toLowerCase().replace(/[^a-z0-9]/g, '').slice(0, 8) || 'user';
      let candidateUsername = `${rawPrefix || 'campus'}_${uidSuffix}`.slice(0, 32);
      if (candidateUsername.length < 3) {
        candidateUsername = `member_${uidSuffix}`.slice(0, 32);
      }
      const displayName = isUnderground
        ? 'Campus Member'
        : (user.displayName?.trim() || 'LASUED Intel Official').slice(
            0,
            BLUEPRINT_LIMITS.fullNameMax
          );
      const safeFullName = displayName.length >= 2 ? displayName : 'Campus Member';
      const usernameRef = doc(db, COLLECTION_NAMES.usernames, candidateUsername);

      await runTransaction(db, async (tx) => {
        const [freshUserSnap, freshPrivSnap, freshUsernameSnap] = await Promise.all([
          tx.get(userRef),
          tx.get(privRef),
          tx.get(usernameRef),
        ]);
        if (freshUserSnap.exists()) {
          return;
        }
        const finalUsername =
          !freshUsernameSnap.exists() ||
          getUsernameReservationOwnerUid(
            freshUsernameSnap.data() as Partial<UsernameReservation> & { uid?: string }
          ) === user.uid
            ? candidateUsername
            : `intel_u_${user.uid.toLowerCase().replace(/[^a-z0-9]/g, '').slice(0, 16)}`;
        const finalUsernameRef = doc(db, COLLECTION_NAMES.usernames, finalUsername);
        const finalUsernameSnap =
          finalUsername === candidateUsername
            ? freshUsernameSnap
            : await tx.get(finalUsernameRef);

        if (!finalUsernameSnap.exists()) {
          tx.set(finalUsernameRef, {
            username: finalUsername,
            ownerUID: user.uid,
            isPrimary: true,
            createdAt: serverTimestamp(),
          });
        }

        tx.set(userRef, {
          uid: user.uid,
          memberId: `LI-${user.uid.slice(0, 12)}`,
          fullName: safeFullName,
          username: finalUsername,
          department: 'General Studies',
          level: 'Member',
          showWhatsappPublicly: false,
          badge: expectedPublicBadge,
          accountStatus: 'active',
          isHiddenFromDirectory: isUnderground,
          followersCount: 0,
          followingCount: 0,
          createdAt: serverTimestamp(),
          updatedAt: serverTimestamp(),
        });

        if (!freshPrivSnap.exists() && cleanEmail.length >= 3) {
          tx.set(privRef, {
            uid: user.uid,
            authEmail: cleanEmail,
            ownedUsernames: [finalUsername],
            notificationPrefs: { ...DEFAULT_NOTIFICATION_PREFS },
            ...(isUnderground ? { showSupremeAdminBadge: false } : {}),
            updatedAt: serverTimestamp(),
          });
        }
      });
    } else {
      const userData = userSnap.data() as PublicUserProfile;
      const missingStatus = userData.accountStatus !== 'active' && userData.accountStatus !== 'suspended';
      const missingFollowers = typeof userData.followersCount !== 'number';
      const missingFollowing = typeof userData.followingCount !== 'number';
      if (
        userData.badge !== expectedPublicBadge ||
        userData.isHiddenFromDirectory !== isUnderground ||
        missingStatus ||
        missingFollowers ||
        missingFollowing
      ) {
        await updateDoc(userRef, {
          badge: expectedPublicBadge,
          isHiddenFromDirectory: isUnderground,
          updatedAt: serverTimestamp(),
          ...(missingStatus ? { accountStatus: 'active' } : {}),
          ...(missingFollowers ? { followersCount: 0 } : {}),
          ...(missingFollowing ? { followingCount: 0 } : {}),
        });
        notifyProfileUpdated({
          uid: user.uid,
          patch: {
            badge: expectedPublicBadge,
          },
        });
      }
    }

        if (isUnderground && privSnap.exists()) {
          const privData = privSnap.data() as PrivateUserData;
          if (privData.showSupremeAdminBadge !== false) {
            await updateDoc(privRef, {
              showSupremeAdminBadge: false,
              updatedAt: serverTimestamp(),
            });
          }
        }
      },
      {
        actorUid: user.uid,
        refreshToken: () => refreshAuthSessionToken(user.uid),
      }
    );
  } catch {
    // Non-blocking role & privacy synchronization
  }
}

export async function ensureBaselineMemberProfileDoc(
  uid: string
): Promise<void> {
  if (!isValidFirestoreId(uid)) {
    throw new Error('Sign in with a valid account before updating your profile.');
  }
  const currentUser = auth.currentUser?.uid === uid ? auth.currentUser : null;
  if (!currentUser) {
    throw new Error('Sign in to your account before updating your profile.');
  }

  const userRef = doc(db, COLLECTION_NAMES.users, uid);
  const privRef = doc(db, COLLECTION_NAMES.privateUserData, uid);
  const cleanEmail = (currentUser.email ?? '')
    .trim()
    .slice(0, BLUEPRINT_LIMITS.emailMax);
  const isPublicAdmin = isPublicSupremeAdminUser(currentUser);
  const isUnderground = isUndergroundSupremeAdminUser(currentUser);
  const expectedBadge: BadgeType = isPublicAdmin ? 'supreme_admin' : 'none';

  const rawPrefix = (cleanEmail.split('@')[0] ?? 'member')
    .toLowerCase()
    .replace(/[^a-z0-9_]/g, '_')
    .replace(/_+/g, '_')
    .replace(/^_+|_+$/g, '')
    .slice(0, 14);
  const uidSuffix =
    uid.toLowerCase().replace(/[^a-z0-9]/g, '').slice(0, 8) || 'user';
  let candidateUsername = `${rawPrefix || 'member'}_${uidSuffix}`.slice(0, 32);
  if (candidateUsername.length < 3 || isReservedUsername(candidateUsername)) {
    candidateUsername = `member_${uidSuffix}`.slice(0, 32);
  }
  const fallbackUsername = `intel_u_${
    uid.toLowerCase().replace(/[^a-z0-9]/g, '').slice(0, 16) || 'user'
  }`.slice(0, 32);

  const rawDisplayName = isUnderground
    ? 'Campus Member'
    : (currentUser.displayName?.trim() || 'LASUED Member').slice(
        0,
        BLUEPRINT_LIMITS.fullNameMax
      );
  const safeFullName =
    rawDisplayName.length >= BLUEPRINT_LIMITS.fullNameMin
      ? rawDisplayName
      : 'LASUED Member';

  await ensureVerifiedEmailTokenClaim(currentUser);
  await runWithPermissionRetry(
    () =>
      runTransaction(db, async (tx) => {
        const usernameRef = doc(db, COLLECTION_NAMES.usernames, candidateUsername);
        const [freshUserSnap, freshPrivSnap, freshUsernameSnap] =
          await Promise.all([
            tx.get(userRef),
            tx.get(privRef),
            tx.get(usernameRef),
          ]);
        if (freshUserSnap.exists()) {
          return;
        }

        const canUseCandidate =
          !freshUsernameSnap.exists() ||
          getUsernameReservationOwnerUid(
            freshUsernameSnap.data() as Partial<UsernameReservation> & {
              uid?: string;
            }
          ) === uid;
        const finalUsername = canUseCandidate
          ? candidateUsername
          : fallbackUsername;
        const finalUsernameRef = doc(
          db,
          COLLECTION_NAMES.usernames,
          finalUsername
        );
        const finalUsernameSnap =
          finalUsername === candidateUsername
            ? freshUsernameSnap
            : await tx.get(finalUsernameRef);

        if (!finalUsernameSnap.exists()) {
          tx.set(finalUsernameRef, {
            username: finalUsername,
            ownerUID: uid,
            isPrimary: true,
            createdAt: serverTimestamp(),
          });
        }

        tx.set(userRef, {
          uid,
          memberId: `LI-${uid.slice(0, 12)}`,
          fullName: safeFullName,
          username: finalUsername,
          showWhatsappPublicly: false,
          badge: expectedBadge,
          accountStatus: 'active',
          isHiddenFromDirectory: isUnderground,
          followersCount: 0,
          followingCount: 0,
          createdAt: serverTimestamp(),
          updatedAt: serverTimestamp(),
        });

        if (!freshPrivSnap.exists() && cleanEmail.length >= 3) {
          tx.set(privRef, {
            uid,
            authEmail: cleanEmail,
            ownedUsernames: [finalUsername],
            notificationPrefs: { ...DEFAULT_NOTIFICATION_PREFS },
            ...(isUnderground ? { showSupremeAdminBadge: false } : {}),
            updatedAt: serverTimestamp(),
          });
        }
      }),
    {
      actorUid: uid,
      refreshToken: () => refreshAuthSessionToken(uid),
    }
  );
}

class DomainValidationError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'DomainValidationError';
  }
}

export async function updateMemberAccountProfileAndUsername(
  uid: string,
  currentUsername: string,
  input: ProfileSettingsFormInput,
  authEmail = ''
): Promise<{ updatedUsername: string }> {
  if (!isValidFirestoreId(uid)) {
    throw new DomainValidationError('Invalid user UID.');
  }

  const isAdminAllowReserved = isDesignatedSupremeAdminUser(auth.currentUser);
  const validationErrors = validateProfileSettingsForm(input, {
    currentUsername,
    allowReserved: isAdminAllowReserved,
  });
  const firstError = Object.values(validationErrors)[0];
  if (firstError) {
    throw new DomainValidationError(firstError);
  }

  const cleanFullName = input.fullName
    .trim()
    .slice(0, BLUEPRINT_LIMITS.fullNameMax);
  const cleanUsername = normalizeUsername(input.username);
  const cleanBio = input.bio.trim().slice(0, BLUEPRINT_LIMITS.bioMax);
  const cleanDepartment = input.department
    .trim()
    .slice(0, BLUEPRINT_LIMITS.departmentMax);
  const cleanFaculty = input.faculty.trim().slice(0, BLUEPRINT_LIMITS.facultyMax);
  const cleanLevel = input.level.trim().slice(0, BLUEPRINT_LIMITS.levelMax);
  const cleanAccountCategory = input.accountCategory
    .trim()
    .slice(0, BLUEPRINT_LIMITS.accountCategoryMax);
  const cleanWhatsapp = input.publicWhatsapp
    .trim()
    .slice(0, BLUEPRINT_LIMITS.phoneMax);
  const cleanPhotoUrl = input.photoUrl.trim().slice(0, BLUEPRINT_LIMITS.urlMax);
  const cleanCoverUrl = input.coverUrl.trim().slice(0, BLUEPRINT_LIMITS.urlMax);
  const cleanAuthEmail = (
    authEmail.trim() ||
    auth.currentUser?.email?.trim() ||
    ''
  ).slice(0, BLUEPRINT_LIMITS.emailMax);

  const publicRef = doc(db, COLLECTION_NAMES.users, uid);
  const privateRef = doc(db, COLLECTION_NAMES.privateUserData, uid);
  const newUsernameRef = doc(db, COLLECTION_NAMES.usernames, cleanUsername);
  const txPath = `${COLLECTION_NAMES.users}/${uid}`;
  let reportedOperation: OperationType = OperationType.UPDATE;

  try {
    await ensureVerifiedEmailTokenClaim(auth.currentUser);
    await runWithPermissionRetry(
      () =>
        runTransaction(db, async (tx) => {
          // Perform all Firestore transaction reads before any writes.
          const [publicSnap, privateSnap, newUsernameSnap] = await Promise.all([
            tx.get(publicRef),
            tx.get(privateRef),
            tx.get(newUsernameRef),
          ]);

      const existingPublic = publicSnap.exists()
        ? (publicSnap.data() as PublicUserProfile)
        : null;
      reportedOperation = existingPublic ? OperationType.UPDATE : OperationType.CREATE;
      const existingUsername = existingPublic
        ? normalizeUsername(existingPublic.username || currentUsername)
        : normalizeUsername(currentUsername);
      const isChangingUsername =
        !existingPublic ||
        (isValidUsername(existingUsername) && cleanUsername !== existingUsername);

      const oldUsernameRef =
        existingPublic &&
        isChangingUsername &&
        isValidUsername(existingUsername) &&
        existingUsername !== cleanUsername
          ? doc(db, COLLECTION_NAMES.usernames, existingUsername)
          : null;
      const oldUsernameSnap = oldUsernameRef ? await tx.get(oldUsernameRef) : null;

      if (newUsernameSnap.exists()) {
        const existingRes = newUsernameSnap.data() as Partial<UsernameReservation> & {
          uid?: string;
        };
        if (getUsernameReservationOwnerUid(existingRes) !== uid) {
          throw new DomainValidationError(
            `Username @${cleanUsername} is already claimed by another member.`
          );
        }
        if (
          !existingRes.ownerUID ||
          existingRes.isPrimary !== true ||
          Boolean(existingRes.redirectToUsername)
        ) {
          tx.update(newUsernameRef, {
            ...(!existingRes.ownerUID ? { ownerUID: uid } : {}),
            isPrimary: true,
            redirectToUsername: '',
            updatedAt: serverTimestamp(),
          });
        }
      } else {
        tx.set(newUsernameRef, {
          username: cleanUsername,
          ownerUID: uid,
          isPrimary: true,
          createdAt: serverTimestamp(),
        });
      }

      if (oldUsernameRef && oldUsernameSnap?.exists()) {
        const oldRes = oldUsernameSnap.data() as Partial<UsernameReservation> & {
          uid?: string;
        };
        if (getUsernameReservationOwnerUid(oldRes) === uid) {
          tx.update(oldUsernameRef, {
            ...(!oldRes.ownerUID ? { ownerUID: uid } : {}),
            isPrimary: false,
            redirectToUsername: cleanUsername,
            updatedAt: serverTimestamp(),
          });
        }
      }

      const nextShowWhatsappPublicly =
        typeof input.showWhatsappPublicly === 'boolean'
          ? input.showWhatsappPublicly
          : existingPublic
          ? existingPublic.showWhatsappPublicly
          : true;

      if (!existingPublic) {
        const currentAuthUser = auth.currentUser?.uid === uid ? auth.currentUser : null;
        const initialBadge: BadgeType = isPublicSupremeAdminUser(currentAuthUser)
          ? 'supreme_admin'
          : 'none';
        const initialHidden = isUndergroundSupremeAdminUser(currentAuthUser);

        const createPayload: Record<string, unknown> = {
          uid,
          memberId: `LI-${uid.slice(0, 12)}`,
          fullName: cleanFullName,
          username: cleanUsername,
          department: cleanDepartment,
          level: cleanLevel,
          publicWhatsapp: cleanWhatsapp,
          showWhatsappPublicly: nextShowWhatsappPublicly,
          badge: initialBadge,
          accountStatus: 'active',
          isHiddenFromDirectory: initialHidden,
          followersCount: 0,
          followingCount: 0,
          createdAt: serverTimestamp(),
          updatedAt: serverTimestamp(),
        };
        if (cleanBio) createPayload.bio = cleanBio;
        if (cleanFaculty) createPayload.faculty = cleanFaculty;
        if (cleanAccountCategory) {
          createPayload.accountCategory = cleanAccountCategory;
        }
        if (cleanPhotoUrl) createPayload.photoUrl = cleanPhotoUrl;
        if (cleanCoverUrl) createPayload.coverUrl = cleanCoverUrl;

        tx.set(publicRef, createPayload);
      } else {
        tx.update(publicRef, {
          fullName: cleanFullName,
          username: cleanUsername,
          bio: cleanBio,
          department: cleanDepartment,
          faculty: cleanFaculty,
          level: cleanLevel,
          accountCategory: cleanAccountCategory,
          photoUrl: cleanPhotoUrl,
          coverUrl: cleanCoverUrl,
          publicWhatsapp: cleanWhatsapp,
          showWhatsappPublicly: nextShowWhatsappPublicly,
          updatedAt: serverTimestamp(),
        });
      }

      if (privateSnap.exists()) {
        const privateData = privateSnap.data() as PrivateUserData;
        const ownedList = buildSanitizedOwnedUsernamesUpdate({
          primaryUsername: cleanUsername,
          previousUsername: existingUsername,
          existingOwnedUsernames: privateData.ownedUsernames,
        });

        tx.update(privateRef, {
          whatsappNumber: cleanWhatsapp,
          ownedUsernames: ownedList,
          updatedAt: serverTimestamp(),
        });
      } else if (cleanAuthEmail.length >= 3) {
        const currentAuthUser = auth.currentUser?.uid === uid ? auth.currentUser : null;
        const ownedList = buildSanitizedOwnedUsernamesUpdate({
          primaryUsername: cleanUsername,
          previousUsername: existingUsername,
        });
        tx.set(privateRef, {
          uid,
          authEmail: cleanAuthEmail,
          whatsappNumber: cleanWhatsapp,
          ownedUsernames: ownedList,
          notificationPrefs: { ...DEFAULT_NOTIFICATION_PREFS },
          ...(isUndergroundSupremeAdminUser(currentAuthUser)
            ? { showSupremeAdminBadge: false }
            : {}),
          updatedAt: serverTimestamp(),
        });
      }
        }),
      {
        actorUid: uid,
        refreshToken: () => refreshAuthSessionToken(uid),
      }
    );

    notifyProfileUpdated({
      uid,
      username: cleanUsername,
      previousUsername: normalizeUsername(currentUsername),
      patch: {
        fullName: cleanFullName,
        username: cleanUsername,
        bio: cleanBio,
        department: cleanDepartment,
        faculty: cleanFaculty,
        level: cleanLevel,
        accountCategory: cleanAccountCategory,
        photoUrl: cleanPhotoUrl,
        coverUrl: cleanCoverUrl,
        publicWhatsapp: cleanWhatsapp,
        ...(typeof input.showWhatsappPublicly === 'boolean'
          ? { showWhatsappPublicly: input.showWhatsappPublicly }
          : {}),
      },
    });

    return { updatedUsername: cleanUsername };
  } catch (error) {
    if (error instanceof DomainValidationError) {
      throw error;
    }
    handleFirestoreError(error, reportedOperation, txPath);
  }
}

export async function updateMemberPrivacySettings(
  uid: string,
  input: { showWhatsappPublicly?: boolean; showOnlineStatus?: boolean }
): Promise<void> {
  if (!isValidFirestoreId(uid)) {
    throw new DomainValidationError('Invalid user UID.');
  }
  const hasWhatsappUpdate = typeof input.showWhatsappPublicly === 'boolean';
  const hasOnlineUpdate = typeof input.showOnlineStatus === 'boolean';
  if (!hasWhatsappUpdate && !hasOnlineUpdate) {
    return;
  }

  const publicRef = doc(db, COLLECTION_NAMES.users, uid);
  const path = `${COLLECTION_NAMES.users}/${uid}`;

  const updatePayload: UpdateData<DocumentData> = {
    updatedAt: serverTimestamp(),
  };
  const cachePatch: Partial<PublicUserProfile> = {};

  if (hasWhatsappUpdate) {
    const val = Boolean(input.showWhatsappPublicly);
    updatePayload.showWhatsappPublicly = val;
    cachePatch.showWhatsappPublicly = val;
  }
  if (hasOnlineUpdate) {
    const val = Boolean(input.showOnlineStatus);
    updatePayload.showOnlineStatus = val;
    cachePatch.showOnlineStatus = val;
    if (!val) {
      updatePayload.isOnline = false;
      updatePayload.lastSeenAt = serverTimestamp();
      cachePatch.isOnline = false;
    }
  }

  try {
    await ensureVerifiedEmailTokenClaim(auth.currentUser);
    await runWithPermissionRetry(
      async () => {
        const batch = writeBatch(db);
        batch.update(publicRef, updatePayload);
        await batch.commit();
      },
      {
        actorUid: uid,
        refreshToken: () => refreshAuthSessionToken(uid),
      }
    );
    notifyProfileUpdated({
      uid,
      patch: cachePatch,
    });
  } catch (error) {
    handleFirestoreError(error, OperationType.UPDATE, path);
  }
}

export async function updateMemberProfileSettings(
  uid: string,
  input: ProfileSettingsFormInput,
  currentUsername = '',
  authEmail = ''
): Promise<void> {
  await updateMemberAccountProfileAndUsername(
    uid,
    currentUsername,
    input,
    authEmail
  );
}

async function resolveUsernameToUidInternal(
  rawUsername: string
): Promise<{ uid: string; resolvedUsername: string; redirectedFrom?: string } | null> {
  const initialUsername = normalizeUsername(rawUsername);
  if (!isValidUsername(initialUsername)) {
    return null;
  }

  let current = initialUsername;
  const visited = new Set<string>();

  for (let hop = 0; hop < 4; hop += 1) {
    if (visited.has(current)) break;
    visited.add(current);

    const path = `${COLLECTION_NAMES.usernames}/${current}`;
    try {
      const snap = await withOperationTimeout(
        getDoc(doc(db, COLLECTION_NAMES.usernames, current)),
        4_500,
        'Timed out resolving member username.'
      );
      if (!snap.exists()) {
        return null;
      }
      const data = snap.data() as Partial<UsernameReservation> & { uid?: string };
      if (
        data.redirectToUsername &&
        isValidUsername(data.redirectToUsername) &&
        data.redirectToUsername !== current
      ) {
        current = data.redirectToUsername;
        continue;
      }
      const resolvedUid = getUsernameReservationOwnerUid(data);
      if (!resolvedUid) {
        return null;
      }
      return {
        uid: resolvedUid,
        resolvedUsername: current,
        redirectedFrom: current !== initialUsername ? initialUsername : undefined,
      };
    } catch (error) {
      handleFirestoreError(error, OperationType.GET, path);
    }
  }

  return null;
}

const foundationSingleFlight = new SingleFlightRegistry();
const PUBLIC_PROJECTION_TTL_MS = 60 * 1000;
const PRIVATE_USER_DATA_TTL_MS = 30 * 1000;
const publicProjectionCache = new BoundedLruMap<
  string,
  { projection: PublicProfileProjection | null; fetchedAt: number }
>(250);
const suspendedOrUnavailableAuthorCache = new BoundedLruMap<string, number>(500);
const privateUserDataCache = new Map<
  string,
  { data: PrivateUserData | null; fetchedAt: number }
>();

export function isAuthorUidPubliclySuspendedOrUnavailable(uid: string): boolean {
  if (!uid) return true;
  const cachedUnavailableAt = suspendedOrUnavailableAuthorCache.get(uid);
  if (
    cachedUnavailableAt &&
    Date.now() - cachedUnavailableAt <= PUBLIC_PROJECTION_TTL_MS
  ) {
    return true;
  }
  const cachedProjection = publicProjectionCache.get(uid);
  if (
    cachedProjection &&
    Date.now() - cachedProjection.fetchedAt <= PUBLIC_PROJECTION_TTL_MS &&
    cachedProjection.projection?.accountStatus === 'suspended'
  ) {
    return true;
  }
  return false;
}

export function filterCommunityPostsByAccessibleAuthors<
  T extends { post: CommunityPost; author: PublicProfileProjection | null },
>(entries: readonly T[], viewerUid?: string | null): T[] {
  return entries.filter((entry) => {
    if (entry.author) {
      return entry.author.accountStatus !== 'suspended';
    }
    if (viewerUid && entry.post.ownerUID === viewerUid) {
      return true;
    }
    return (
      entry.post.authorRole === 'supreme_admin' &&
      !isAuthorUidPubliclySuspendedOrUnavailable(entry.post.ownerUID)
    );
  });
}

export function getCachedPublicProfileProjection(
  uid: string
): PublicProfileProjection | null {
  const cached = publicProjectionCache.get(uid);
  if (!cached || Date.now() - cached.fetchedAt > PUBLIC_PROJECTION_TTL_MS) {
    return null;
  }
  return cached.projection;
}

registerFoundationProjectionInvalidator({
  invalidateUid: (uid) => {
    if (uid) {
      publicProjectionCache.delete(uid);
      suspendedOrUnavailableAuthorCache.delete(uid);
      privateUserDataCache.delete(uid);
    } else {
      publicProjectionCache.clear();
      suspendedOrUnavailableAuthorCache.clear();
      privateUserDataCache.clear();
    }
  },
});

export async function fetchMemberProfileBundleByUsername(
  rawUsername: string,
  viewerUid: string | null,
  options: { preferCache?: boolean } = {}
): Promise<MemberProfileBundle | null> {
  const flightKey = `profile:${normalizeUsername(rawUsername)}:${viewerUid ?? 'guest'}`;
  return foundationSingleFlight.run(flightKey, async () => {
    const resolved = await resolveUsernameToUidInternal(rawUsername);
    if (!resolved) {
      return null;
    }

  const userPath = `${COLLECTION_NAMES.users}/${resolved.uid}`;
  const userRef = doc(db, COLLECTION_NAMES.users, resolved.uid);
  let profileDoc: PublicUserProfile | null = null;

  try {
    let snap;
    if (
      !options.preferCache &&
      (typeof navigator === 'undefined' || navigator.onLine !== false)
    ) {
      try {
        snap = await withOperationTimeout(
          getDocFromServer(userRef),
          3_800,
          'Timed out refreshing member profile.'
        );
      } catch (serverErr) {
        if (isPermissionDeniedError(serverErr)) throw serverErr;
        snap = await withOperationTimeout(
          getDoc(userRef),
          4_500,
          'Timed out loading member profile.'
        );
      }
    } else {
      snap = await withOperationTimeout(
        getDoc(userRef),
        4_500,
        'Timed out loading member profile.'
      );
    }
    if (!snap.exists()) {
      return null;
    }
    profileDoc = calibrateServerClockFromProfile(
      snap.data() as PublicUserProfile,
      {
        hasPendingWrites: snap.metadata.hasPendingWrites,
        fromCache: snap.metadata.fromCache,
        isSelfDoc: viewerUid === resolved.uid,
      }
    );
  } catch (error) {
    // Hidden profiles reject public reads cleanly as unavailable
    if (
      typeof error === 'object' &&
      error !== null &&
      'code' in error &&
      (error as { code?: string }).code === 'permission-denied'
    ) {
      return null;
    }
    handleFirestoreError(error, OperationType.GET, userPath);
  }

  if (!profileDoc) {
    return null;
  }

  if (!isProfileAccessibleByDirectInteraction(profileDoc, viewerUid)) {
    return null;
  }

  const profileProjection = toPublicProfileProjection(profileDoc);
  if (isProfileAccessibleByDirectInteraction(profileDoc)) {
    publicProjectionCache.set(profileDoc.uid, {
      projection: profileProjection,
      fetchedAt: Date.now(),
    });
  }

  const baseCanPublishOrdinaryPosts =
    profileDoc.badge === 'verified' ||
    profileDoc.badge === 'moderator' ||
    profileDoc.badge === 'supreme_admin' ||
    Boolean(profileDoc.isHiddenFromDirectory && profileDoc.hasPublicActivity) ||
    (viewerUid === profileDoc.uid &&
      isDesignatedSupremeAdminUser(auth.currentUser));

  const checkIsFollowing = async (): Promise<boolean> => {
    if (!viewerUid || viewerUid === profileDoc.uid) return false;
    const followId = `${viewerUid}_${profileDoc.uid}`;
    const followPath = `${COLLECTION_NAMES.follows}/${followId}`;
    try {
      const followSnap = await withOperationTimeout(
        getDoc(doc(db, COLLECTION_NAMES.follows, followId)),
        4_000,
        'Timed out checking follow status.'
      );
      return followSnap.exists();
    } catch (error) {
      if (isFirebaseErrorCode(error, 'permission-denied')) {
        handleFirestoreError(error, OperationType.GET, followPath);
      }
      return false;
    }
  };

  const fetchMemberPosts = async (): Promise<CommunityPost[]> => {
    if (!baseCanPublishOrdinaryPosts) return [];
    const postsPath = COLLECTION_NAMES.posts;
    try {
      const pool = await fetchPublishedCollectionCached<CommunityPost>(
        COLLECTION_NAMES.posts,
        2400
      );
      return sortCommunityPosts(
        pool.items.filter((post) => post.ownerUID === profileDoc.uid)
      );
    } catch (error) {
      handleFirestoreError(error, OperationType.LIST, postsPath);
    }
  };

  const fetchMemberListings = async (): Promise<MarketplaceListing[]> => {
    const listingsPath = COLLECTION_NAMES.marketplaceListings;
    try {
      const pool = await fetchSingleFieldCollectionCached<MarketplaceListing>({
        collectionName: COLLECTION_NAMES.marketplaceListings,
        filter: { field: 'status', op: '==', value: 'active' },
        maxDocs: 1500,
      });
      return filterAndSortActiveMarketplaceListings(
        pool.items,
        Date.now(),
        profileDoc.uid
      );
    } catch (error) {
      handleFirestoreError(error, OperationType.LIST, listingsPath);
    }
  };

  const [isFollowing, posts, listings, likedPosts] = await Promise.all([
    checkIsFollowing(),
    fetchMemberPosts(),
    fetchMemberListings(),
    fetchLikedOrdinaryPostsByUid(profileDoc.uid).catch(
      () => [] as CommunityPostWithAuthor[]
    ),
  ]);

  const anonymousLikesReceived = Math.max(
    0,
    Math.floor(profileDoc.anonymousLikesReceivedCount ?? 0)
  );
  const totalLikesReceived =
    computeTotalOrdinaryPostLikes(posts) + anonymousLikesReceived;

  return {
    targetUid: profileDoc.uid,
    profile: profileProjection,
    resolvedUsername: profileDoc.username,
    redirectedFrom:
      resolved.redirectedFrom ||
      (normalizeUsername(rawUsername) !== profileDoc.username
        ? normalizeUsername(rawUsername)
        : undefined),
    isOwnProfile: viewerUid === profileDoc.uid,
    isFollowing,
    isSuspended: profileDoc.accountStatus === 'suspended',
    canPublishOrdinaryPosts: baseCanPublishOrdinaryPosts || posts.length > 0,
    totalLikesReceived,
    posts,
    likedPosts,
    listings,
  };
  });
}

/**
 * Fetches ONLY public ordinary posts liked by the specified user.
 * Strictly filters targetCollection == 'posts' so anonymous likes never leak.
 */
export async function fetchLikedOrdinaryPostsByUid(
  targetUid: string,
  maxItems = 45
): Promise<CommunityPostWithAuthor[]> {
  if (!isValidFirestoreId(targetUid)) {
    return [];
  }

  const q = query(
    collection(db, COLLECTION_NAMES.postReactions),
    where('ownerUID', '==', targetUid),
    limit(300)
  );
  const reactionSnap = await withOperationTimeout(
    getDocs(q),
    5_500,
    'Timed out loading liked posts.'
  );
  const reactionEntries = reactionSnap.docs
    .map((item) => item.data() as PostReaction)
    .filter((item) => item.targetCollection === 'posts')
    .sort((a, b) => {
      const aMs = extractTimestampMs(a.createdAt) ?? 0;
      const bMs = extractTimestampMs(b.createdAt) ?? 0;
      return bMs - aMs;
    })
    .slice(0, maxItems);

  const uniquePostIds = Array.from(
    new Set(
      reactionEntries
        .map((entry) => entry.targetId)
        .filter(isValidFirestoreId)
    )
  );
  if (uniquePostIds.length === 0) {
    return [];
  }

  const postSnaps = await Promise.allSettled(
    uniquePostIds.map((postId) =>
      withOperationTimeout(
        getDoc(doc(db, COLLECTION_NAMES.posts, postId)),
        4_500,
        'Timed out loading liked post.'
      )
    )
  );

  const posts: CommunityPost[] = [];
  for (const res of postSnaps) {
    if (res.status === 'fulfilled' && res.value.exists()) {
      const data = res.value.data() as CommunityPost;
      if (data.status === 'published') {
        posts.push(data);
      }
    }
  }

  const authorMap = await fetchPublicProfileProjectionsByUids(
    posts.map((post) => post.ownerUID)
  );

  return filterCommunityPostsByAccessibleAuthors(
    posts.map((post) => ({
      post,
      author: authorMap.get(post.ownerUID) ?? null,
    }))
  );
}

export async function followMemberByUsername(
  actorUid: string,
  targetUsername: string
): Promise<void> {
  if (!isValidFirestoreId(actorUid)) {
    throw new Error('Sign in to follow campus members.');
  }
  const resolved = await resolveUsernameToUidInternal(targetUsername);
  if (!resolved) {
    throw new Error('This member account could not be found.');
  }
  if (resolved.uid === actorUid) {
    throw new Error('You cannot follow your own account.');
  }

  if (
    auth.currentUser?.uid === actorUid &&
    isDesignatedSupremeAdminUser(auth.currentUser)
  ) {
    await ensureDesignatedSupremeAdminAccountState(auth.currentUser);
  }

  const targetUid = resolved.uid;
  const followId = `${actorUid}_${targetUid}`;
  const followRef = doc(db, COLLECTION_NAMES.follows, followId);
  const targetRef = doc(db, COLLECTION_NAMES.users, targetUid);
  const actorRef = doc(db, COLLECTION_NAMES.users, actorUid);
  const isSilentUndergroundActor =
    auth.currentUser?.uid === actorUid &&
    isUndergroundSupremeAdminUser(auth.currentUser);

  let createdFollowNotifId: string | null = null;
  const runFollowTransaction = () =>
    runWithFirestoreConnectionRetry(() =>
      runTransaction(db, async (tx) => {
        createdFollowNotifId = null;
        const [followSnap, targetSnap, actorSnap] = await Promise.all([
          tx.get(followRef),
          tx.get(targetRef),
          tx.get(actorRef),
        ]);

        if (followSnap.exists()) {
          return;
        }
        if (!targetSnap.exists()) {
          throw new Error('This member account is no longer active.');
        }
        const targetData = targetSnap.data() as PublicUserProfile;
        if (targetData.accountStatus === 'suspended') {
          throw new Error('Suspended accounts cannot be followed.');
        }
        if (!actorSnap.exists()) {
          throw new DomainValidationError(
            'Complete and save your profile in Account Settings before following members.'
          );
        }
        const actorData = actorSnap.data() as PublicUserProfile;
        if (actorData.accountStatus === 'suspended') {
          throw new DomainValidationError(
            'Suspended accounts cannot follow other members.'
          );
        }

        tx.set(followRef, {
          followerUid: actorUid,
          targetUid,
          createdAt: serverTimestamp(),
        });

        tx.update(targetRef, {
          followersCount: (targetData.followersCount ?? 0) + 1,
          updatedAt: serverTimestamp(),
        });

        tx.update(actorRef, {
          followingCount: (actorData.followingCount ?? 0) + 1,
          updatedAt: serverTimestamp(),
        });

        const safeActorName = (actorData.fullName?.trim() || 'Campus Member').slice(0, 100);
        const safeActorUsername = (actorData.username?.trim() || 'member').slice(0, 32);
        const notifId = doc(collection(db, COLLECTION_NAMES.notifications)).id;
        const notifRef = doc(db, COLLECTION_NAMES.notifications, notifId);
        const notifPayload: Record<string, unknown> = isSilentUndergroundActor
          ? {
              id: notifId,
              recipientUid: targetUid,
              eventType: 'follow',
              title: 'New campus follower',
              body: 'Someone started following your campus updates.',
              isRead: false,
              createdAt: serverTimestamp(),
            }
          : {
              id: notifId,
              recipientUid: targetUid,
              eventType: 'follow',
              title: `${safeActorName} started following you`.slice(0, 160),
              body: `@${safeActorUsername} is now following your campus profile.`.slice(0, 500),
              targetPath: `/?view=profile&username=${safeActorUsername}`.slice(0, 256),
              actorUid,
              actorUsername: safeActorUsername,
              actorName: safeActorName,
              isRead: false,
              createdAt: serverTimestamp(),
            };
        if (!isSilentUndergroundActor) {
          if (actorData.photoImageId && isValidFirestoreId(actorData.photoImageId)) {
            notifPayload.actorPhotoImageId = actorData.photoImageId;
          } else if (actorData.photoUrl && isSafeMediaUrl(actorData.photoUrl)) {
            notifPayload.actorPhotoUrl = actorData.photoUrl.slice(0, 512);
          }
        }
        tx.set(notifRef, notifPayload);
        createdFollowNotifId = notifId;
      })
    );

  try {
    try {
      await runFollowTransaction();
    } catch (firstErr) {
      if (
        firstErr instanceof DomainValidationError &&
        auth.currentUser?.uid === actorUid &&
        isDesignatedSupremeAdminUser(auth.currentUser)
      ) {
        await ensureDesignatedSupremeAdminAccountState(auth.currentUser);
        await runFollowTransaction();
      } else {
        throw firstErr;
      }
    }
    notifyFollowToggled({ targetUsername, following: true });
    if (createdFollowNotifId) {
      void triggerBestEffortPushDispatch({
        notificationId: createdFollowNotifId,
        recipientUid: targetUid,
      });
    }
  } catch (error) {
    if (error instanceof DomainValidationError || (error instanceof Error && !('code' in error))) {
      throw error;
    }
    handleFirestoreError(
      error,
      OperationType.WRITE,
      `${COLLECTION_NAMES.follows}/${followId}`
    );
  }
}

export async function unfollowMemberByUsername(
  actorUid: string,
  targetUsername: string
): Promise<void> {
  if (!isValidFirestoreId(actorUid)) {
    throw new Error('Sign in to manage followed accounts.');
  }
  const resolved = await resolveUsernameToUidInternal(targetUsername);
  if (!resolved) {
    throw new Error('This member account could not be found.');
  }
  if (resolved.uid === actorUid) {
    return;
  }

  const targetUid = resolved.uid;
  const followId = `${actorUid}_${targetUid}`;
  const followRef = doc(db, COLLECTION_NAMES.follows, followId);
  const targetRef = doc(db, COLLECTION_NAMES.users, targetUid);
  const actorRef = doc(db, COLLECTION_NAMES.users, actorUid);

  try {
    await runWithFirestoreConnectionRetry(() =>
      runTransaction(db, async (tx) => {
        const [followSnap, targetSnap, actorSnap] = await Promise.all([
        tx.get(followRef),
        tx.get(targetRef),
        tx.get(actorRef),
      ]);

      if (!followSnap.exists()) {
        return;
      }

      tx.delete(followRef);

      if (targetSnap.exists()) {
        const targetData = targetSnap.data() as PublicUserProfile;
        if ((targetData.followersCount ?? 0) > 0) {
          tx.update(targetRef, {
            followersCount: targetData.followersCount - 1,
            updatedAt: serverTimestamp(),
          });
        }
      }

      if (actorSnap.exists()) {
        const actorData = actorSnap.data() as PublicUserProfile;
        if ((actorData.followingCount ?? 0) > 0) {
          tx.update(actorRef, {
            followingCount: actorData.followingCount - 1,
            updatedAt: serverTimestamp(),
          });
        }
        }
      })
    );
    notifyFollowToggled({ targetUsername, following: false });
  } catch (error) {
    handleFirestoreError(
      error,
      OperationType.DELETE,
      `${COLLECTION_NAMES.follows}/${followId}`
    );
  }
}

export async function fetchPublicProfileProjectionsByUids(
  uids: string[]
): Promise<Map<string, PublicProfileProjection>> {
  const uniqueUids = Array.from(new Set(uids.filter(isValidFirestoreId)));
  const result = new Map<string, PublicProfileProjection>();
  if (uniqueUids.length === 0) return result;

  const now = Date.now();
  const missingUids: string[] = [];

  for (const uid of uniqueUids) {
    const unavailableAt = suspendedOrUnavailableAuthorCache.get(uid);
    if (unavailableAt && now - unavailableAt <= PUBLIC_PROJECTION_TTL_MS) {
      continue;
    }
    const cached = publicProjectionCache.get(uid);
    if (cached && now - cached.fetchedAt <= PUBLIC_PROJECTION_TTL_MS) {
      if (cached.projection && cached.projection.accountStatus !== 'suspended') {
        result.set(uid, cached.projection);
      }
    } else {
      missingUids.push(uid);
    }
  }

  if (missingUids.length === 0) {
    return result;
  }

  const CONCURRENCY = 16;
  for (let i = 0; i < missingUids.length; i += CONCURRENCY) {
    const chunk = missingUids.slice(i, i + CONCURRENCY);
    const settled = await Promise.allSettled(
      chunk.map((uid) =>
        foundationSingleFlight.run(`proj:${uid}`, async () => {
          try {
            const snap = await withOperationTimeout(
              getDoc(doc(db, COLLECTION_NAMES.users, uid)),
              4_500,
              'Timed out loading author projection.'
            );
            if (!snap.exists()) {
              suspendedOrUnavailableAuthorCache.set(uid, Date.now());
              publicProjectionCache.set(uid, {
                projection: null,
                fetchedAt: Date.now(),
              });
              return null;
            }
            const profile = snap.data() as PublicUserProfile;
            if (profile.accountStatus === 'suspended') {
              suspendedOrUnavailableAuthorCache.set(uid, Date.now());
              publicProjectionCache.set(uid, {
                projection: null,
                fetchedAt: Date.now(),
              });
              return null;
            }
            if (!isProfileAccessibleByDirectInteraction(profile)) {
              suspendedOrUnavailableAuthorCache.delete(uid);
              publicProjectionCache.set(uid, {
                projection: null,
                fetchedAt: Date.now(),
              });
              return null;
            }
            suspendedOrUnavailableAuthorCache.delete(uid);
            const projection = toPublicProfileProjection(profile);
            publicProjectionCache.set(uid, {
              projection,
              fetchedAt: Date.now(),
            });
            return { uid, projection };
          } catch (error) {
            if (isPermissionDeniedError(error)) {
              suspendedOrUnavailableAuthorCache.set(uid, Date.now());
              publicProjectionCache.set(uid, {
                projection: null,
                fetchedAt: Date.now(),
              });
              return null;
            }
            throw error;
          }
        })
      )
    );

    for (const entry of settled) {
      if (entry.status === 'fulfilled' && entry.value) {
        result.set(entry.value.uid, entry.value.projection);
      }
    }
  }
  return result;
}

export interface FollowDirectoryPageResult {
  items: PublicProfileProjection[];
  nextCursor: QueryDocumentSnapshot<DocumentData> | null;
  hasMore: boolean;
}

export async function fetchFollowDirectoryPage(input: {
  username: string;
  kind: 'followers' | 'following';
  pageSize?: number;
  cursor?: QueryDocumentSnapshot<DocumentData> | null;
}): Promise<FollowDirectoryPageResult> {
  const resolved = await resolveUsernameToUidInternal(input.username);
  if (!resolved) {
    return { items: [], nextCursor: null, hasMore: false };
  }
  const pageSize = Math.max(5, Math.min(50, input.pageSize ?? 25));
  const field = input.kind === 'followers' ? 'targetUid' : 'followerUid';

  try {
    const q = query(
      collection(db, COLLECTION_NAMES.follows),
      where(field, '==', resolved.uid),
      ...(input.cursor ? [startAfter(input.cursor)] : []),
      limit(pageSize + 1)
    );
    const snap = await getDocs(q);
    const hasMore = snap.docs.length > pageSize;
    const pageDocs = snap.docs.slice(0, pageSize);
    const nextCursor =
      hasMore && pageDocs.length > 0 ? pageDocs[pageDocs.length - 1] : null;
    const targetUids = pageDocs.map((item) => {
      const edge = item.data() as FollowEdge;
      return input.kind === 'followers' ? edge.followerUid : edge.targetUid;
    });
    const map = await fetchPublicProfileProjectionsByUids(targetUids);
    const items = targetUids
      .map((uid) => map.get(uid))
      .filter((item): item is PublicProfileProjection => Boolean(item));
    return { items, nextCursor, hasMore };
  } catch (error) {
    handleFirestoreError(error, OperationType.LIST, COLLECTION_NAMES.follows);
  }
}

export async function fetchFollowersListByUsername(
  username: string
): Promise<PublicProfileProjection[]> {
  const page = await fetchFollowDirectoryPage({
    username,
    kind: 'followers',
    pageSize: 50,
  });
  return page.items;
}

export async function fetchFollowingListByUsername(
  username: string
): Promise<PublicProfileProjection[]> {
  const page = await fetchFollowDirectoryPage({
    username,
    kind: 'following',
    pageSize: 50,
  });
  return page.items;
}

export async function fetchViewerFollowingUsernames(
  viewerUid: string | null
): Promise<Set<string>> {
  if (!viewerUid || !isValidFirestoreId(viewerUid)) {
    return new Set();
  }

  try {
    const q = query(
      collection(db, COLLECTION_NAMES.follows),
      where('followerUid', '==', viewerUid),
      limit(200)
    );
    const snap = await getDocs(q);
    const targetUids = snap.docs.map(
      (item) => (item.data() as FollowEdge).targetUid
    );
    const profiles = await fetchPublicProfileProjectionsByUids(targetUids);
    return new Set(
      Array.from(profiles.values()).map((profile) =>
        profile.username.toLowerCase()
      )
    );
  } catch (error) {
    handleFirestoreError(error, OperationType.LIST, COLLECTION_NAMES.follows);
  }
}

export function subscribeViewerFollowUsernames(
  viewerUid: string,
  uidToUsernameCache: Map<string, string>,
  onUpdate: (state: {
    followingUsernames: Set<string>;
    followerUsernames: Set<string>;
  }) => void
): Unsubscribe {
  if (!isValidFirestoreId(viewerUid)) {
    return () => {};
  }

  let active = true;
  let followingUids: string[] = [];
  let followerUids: string[] = [];

  const syncResolvedSets = async () => {
    const missing = Array.from(
      new Set([...followingUids, ...followerUids])
    ).filter((uid) => isValidFirestoreId(uid) && !uidToUsernameCache.has(uid));

    if (missing.length > 0) {
      const profiles = await fetchPublicProfileProjectionsByUids(missing).catch(
        () => new Map<string, PublicProfileProjection>()
      );
      for (const uid of missing) {
        const proj = profiles.get(uid);
        if (proj?.username) {
          uidToUsernameCache.set(uid, proj.username.toLowerCase());
        }
      }
    }

    if (!active) return;

    const followingUsernames = new Set<string>();
    for (const uid of followingUids) {
      const uname = uidToUsernameCache.get(uid);
      if (uname) followingUsernames.add(uname);
    }

    const followerUsernames = new Set<string>();
    for (const uid of followerUids) {
      const uname = uidToUsernameCache.get(uid);
      if (uname) followerUsernames.add(uname);
    }

    onUpdate({ followingUsernames, followerUsernames });
  };

  const followingQuery = query(
    collection(db, COLLECTION_NAMES.follows),
    where('followerUid', '==', viewerUid),
    limit(250)
  );
  const followersQuery = query(
    collection(db, COLLECTION_NAMES.follows),
    where('targetUid', '==', viewerUid),
    limit(250)
  );

  const unsubFollowing = subscribeWithTargetRecovery({
    label: 'follows_following',
    path: COLLECTION_NAMES.follows,
    shouldContinue: () => active && auth.currentUser?.uid === viewerUid,
    attach: (handleListenerError, onHealthySnapshot) =>
      onSnapshot(
        followingQuery,
        (snapshot) => {
          onHealthySnapshot();
          followingUids = snapshot.docs.map(
            (item) => (item.data() as FollowEdge).targetUid
          );
          void syncResolvedSets();
        },
        handleListenerError
      ),
    onRecoverFallback: () => {
      void getDocs(followingQuery)
        .then((snapshot) => {
          if (!active || auth.currentUser?.uid !== viewerUid) return;
          followingUids = snapshot.docs.map(
            (item) => (item.data() as FollowEdge).targetUid
          );
          void syncResolvedSets();
        })
        .catch(() => undefined);
    },
    onTransientError: (error) => {
      console.warn('Following listener paused while recovering:', error);
    },
    onFatalError: (error) => {
      if (isPermissionDeniedError(error)) {
        handleFirestoreError(error, OperationType.LIST, COLLECTION_NAMES.follows);
      } else {
        console.warn('Following listener error:', error);
      }
    },
  });

  const unsubFollowers = subscribeWithTargetRecovery({
    label: 'follows_followers',
    path: COLLECTION_NAMES.follows,
    shouldContinue: () => active && auth.currentUser?.uid === viewerUid,
    attach: (handleListenerError, onHealthySnapshot) =>
      onSnapshot(
        followersQuery,
        (snapshot) => {
          onHealthySnapshot();
          followerUids = snapshot.docs.map(
            (item) => (item.data() as FollowEdge).followerUid
          );
          void syncResolvedSets();
        },
        handleListenerError
      ),
    onRecoverFallback: () => {
      void getDocs(followersQuery)
        .then((snapshot) => {
          if (!active || auth.currentUser?.uid !== viewerUid) return;
          followerUids = snapshot.docs.map(
            (item) => (item.data() as FollowEdge).followerUid
          );
          void syncResolvedSets();
        })
        .catch(() => undefined);
    },
    onTransientError: (error) => {
      console.warn('Followers listener paused while recovering:', error);
    },
    onFatalError: (error) => {
      if (isPermissionDeniedError(error)) {
        handleFirestoreError(error, OperationType.LIST, COLLECTION_NAMES.follows);
      } else {
        console.warn('Followers listener error:', error);
      }
    },
  });

  return () => {
    active = false;
    unsubFollowing();
    unsubFollowers();
  };
}

export type CommunityFeedCursor =
  | { mode: 'firestore'; docSnap: QueryDocumentSnapshot<DocumentData> }
  | { mode: 'offset'; offset: number };

export interface CommunityFeedPageResult {
  items: CommunityPostWithAuthor[];
  nextCursor: CommunityFeedCursor | null;
  hasMore: boolean;
  followingCount: number;
  followedUids: string[];
}

async function fetchViewerFollowedUidList(viewerUid: string): Promise<string[]> {
  const followsSnap = await withOperationTimeout(
    getDocs(
      query(
        collection(db, COLLECTION_NAMES.follows),
        where('followerUid', '==', viewerUid),
        limit(100)
      )
    ),
    5_500,
    'Timed out loading followed accounts.'
  );
  return followsSnap.docs
    .map((item) => (item.data() as FollowEdge).targetUid)
    .filter(isValidFirestoreId);
}

async function fetchPublishedPostsPoolNoIndex(): Promise<CommunityPost[]> {
  const pool = await fetchPublishedCollectionCached<CommunityPost>(
    COLLECTION_NAMES.posts,
    2400
  );
  return pool.items.filter((post) => post.status === 'published');
}

export async function fetchCommunityFeedPage(input: {
  tab: FeedTabId;
  viewerUid: string | null;
  pageSize?: number;
  cursor?: CommunityFeedCursor | null;
  followedUids?: string[];
  rankingOptions?: Omit<ForYouRankingOptions, 'followedUids' | 'authorMap'>;
}): Promise<CommunityFeedPageResult> {
  const pageSize = Math.max(1, Math.min(30, input.pageSize ?? 12));
  const offset =
    input.cursor?.mode === 'offset' ? Math.max(0, input.cursor.offset) : 0;

  const runFetch = async (): Promise<CommunityFeedPageResult> => {
    try {
      const shouldFetchFollows = Boolean(
        input.viewerUid && isValidFirestoreId(input.viewerUid) && !input.followedUids
      );

      if (input.tab === 'following') {
        if (!input.viewerUid || !isValidFirestoreId(input.viewerUid)) {
          return {
            items: [],
            nextCursor: null,
            hasMore: false,
            followingCount: 0,
            followedUids: [],
          };
        }
        const [resolvedFollowedUids, allPosts] = await Promise.all([
          shouldFetchFollows
            ? fetchViewerFollowedUidList(input.viewerUid).catch(() => [] as string[])
            : Promise.resolve(input.followedUids ?? []),
          fetchPublishedPostsPoolNoIndex(),
        ]);

        if (resolvedFollowedUids.length === 0) {
          return {
            items: [],
            nextCursor: null,
            hasMore: false,
            followingCount: 0,
            followedUids: [],
          };
        }

        const followedSet = new Set(resolvedFollowedUids);
        const allMatching = sortLatestCommunityPosts(
          allPosts.filter(
            (post) =>
              followedSet.has(post.ownerUID) &&
              !isAuthorUidPubliclySuspendedOrUnavailable(post.ownerUID)
          )
        );
        const page = sliceWithOffsetCursor(allMatching, pageSize, offset);
        const authorMap = await fetchPublicProfileProjectionsByUids(
          page.items.map((p) => p.ownerUID)
        );
        return {
          items: filterCommunityPostsByAccessibleAuthors(
            page.items.map((post) => ({
              post,
              author: authorMap.get(post.ownerUID) ?? null,
            }))
          ),
          nextCursor:
            page.nextOffset !== null
              ? { mode: 'offset', offset: page.nextOffset }
              : null,
          hasMore: page.hasMore,
          followingCount: resolvedFollowedUids.length,
          followedUids: resolvedFollowedUids,
        };
      }

      // 'latest' or 'for-you': fetch posts pool and followed UIDs concurrently
      const [resolvedFollowedUids, allPosts] = await Promise.all([
        shouldFetchFollows && input.viewerUid
          ? fetchViewerFollowedUidList(input.viewerUid).catch(() => [] as string[])
          : Promise.resolve(input.followedUids ?? []),
        fetchPublishedPostsPoolNoIndex(),
      ]);

      if (input.tab === 'latest') {
        const ordered = sortLatestCommunityPosts(
          allPosts.filter(
            (post) => !isAuthorUidPubliclySuspendedOrUnavailable(post.ownerUID)
          )
        );
        const page = sliceWithOffsetCursor(ordered, pageSize, offset);
        const authorMap = await fetchPublicProfileProjectionsByUids(
          page.items.map((p) => p.ownerUID)
        );
        return {
          items: filterCommunityPostsByAccessibleAuthors(
            page.items.map((post) => ({
              post,
              author: authorMap.get(post.ownerUID) ?? null,
            }))
          ),
          nextCursor:
            page.nextOffset !== null
              ? { mode: 'offset', offset: page.nextOffset }
              : null,
          hasMore: page.hasMore,
          followingCount: resolvedFollowedUids.length,
          followedUids: resolvedFollowedUids,
        };
      }

      // 'for-you': newest-first feed with hydrated non-suspended author filtering
      const orderedForYou = sortLatestCommunityPosts(
        allPosts.filter(
          (post) => !isAuthorUidPubliclySuspendedOrUnavailable(post.ownerUID)
        )
      );
      const page = sliceWithOffsetCursor(orderedForYou, pageSize, offset);
      const authorMap = await fetchPublicProfileProjectionsByUids(
        page.items.map((p) => p.ownerUID)
      );

      if (offset === 0) {
        const remainingUids = orderedForYou
          .slice(pageSize, pageSize + 40)
          .map((p) => p.ownerUID)
          .filter((uid) => !authorMap.has(uid));
        if (remainingUids.length > 0) {
          void fetchPublicProfileProjectionsByUids(remainingUids).catch(
            () => undefined
          );
        }
      }

      return {
        items: filterCommunityPostsByAccessibleAuthors(
          page.items.map((post) => ({
            post,
            author: authorMap.get(post.ownerUID) ?? null,
          }))
        ),
        nextCursor:
          page.nextOffset !== null
            ? { mode: 'offset', offset: page.nextOffset }
            : null,
        hasMore: page.hasMore,
        followingCount: resolvedFollowedUids.length,
        followedUids: resolvedFollowedUids,
      };
    } catch (error) {
      handleFirestoreError(error, OperationType.LIST, COLLECTION_NAMES.posts);
    }
  };

  if (!input.cursor) {
    const flightKey = `feed:${input.tab}:${input.viewerUid ?? 'guest'}:${pageSize}`;
    return foundationSingleFlight.run(flightKey, runFetch);
  }
  return runFetch();
}

export async function fetchPublicCommunityFeed(
  maxItems = 15
): Promise<CommunityPost[]> {
  const path = COLLECTION_NAMES.posts;
  try {
    const allPosts = await fetchPublishedPostsPoolNoIndex();
    return sortLatestCommunityPosts(allPosts).slice(0, maxItems);
  } catch (error) {
    handleFirestoreError(error, OperationType.LIST, path);
  }
}

export async function fetchPublicCommunityFeedWithAuthors(
  maxItems = 20
): Promise<CommunityPostWithAuthor[]> {
  const posts = await fetchPublicCommunityFeed(Math.min(maxItems * 2, 60));
  const authorMap = await fetchPublicProfileProjectionsByUids(
    posts.map((post) => post.ownerUID)
  );
  return filterCommunityPostsByAccessibleAuthors(
    posts.map((post) => ({
      post,
      author: authorMap.get(post.ownerUID) ?? null,
    }))
  ).slice(0, maxItems);
}

export async function fetchFollowingFeedPosts(
  viewerUid: string,
  maxItems = 25
): Promise<{
  followingCount: number;
  items: CommunityPostWithAuthor[];
}> {
  const res = await fetchCommunityFeedPage({
    tab: 'following',
    viewerUid,
    pageSize: maxItems,
  });
  return {
    followingCount: res.followingCount,
    items: res.items,
  };
}

export type AnonymousFeedPageCursor =
  | { mode: 'firestore'; docSnap: QueryDocumentSnapshot<DocumentData> }
  | { mode: 'offset'; offset: number };

export interface AnonymousFeedPageResult {
  items: AnonymousPost[];
  nextCursor: AnonymousFeedPageCursor | null;
  hasMore: boolean;
}

export async function fetchPublicAnonymousFeedPage(
  options: {
    pageSize?: number;
    cursor?: AnonymousFeedPageCursor | null;
  } = {}
): Promise<AnonymousFeedPageResult> {
  const path = COLLECTION_NAMES.anonymousPosts;
  const pageSize = Math.max(1, Math.min(30, options.pageSize ?? 12));
  const offset =
    options.cursor?.mode === 'offset' ? Math.max(0, options.cursor.offset) : 0;

  const runFetch = async (): Promise<AnonymousFeedPageResult> => {
    try {
      const pool = await fetchPublishedCollectionCached<AnonymousPost>(
        COLLECTION_NAMES.anonymousPosts,
        2400
      );
      const sorted = sortByCreatedAtDesc(
        pool.items.filter((post) => post.status === 'published')
      );
      const page = sliceWithOffsetCursor(sorted, pageSize, offset);
      return {
        items: page.items,
        nextCursor:
          page.nextOffset !== null
            ? { mode: 'offset', offset: page.nextOffset }
            : null,
        hasMore: page.hasMore,
      };
    } catch (error) {
      handleFirestoreError(error, OperationType.LIST, path);
    }
  };

  if (!options.cursor) {
    return foundationSingleFlight.run(`anon:${pageSize}`, runFetch);
  }
  return runFetch();
}

export async function fetchPublicAnonymousFeed(
  maxItems = 15
): Promise<AnonymousPost[]> {
  const res = await fetchPublicAnonymousFeedPage({ pageSize: maxItems });
  return res.items;
}

export async function searchHomeScope(
  rawQuery: string
): Promise<HomeSearchResult> {
  try {
    const [usersSnap, postsSnap] = await Promise.all([
      getDocs(
        query(
          collection(db, COLLECTION_NAMES.users),
          where('isHiddenFromDirectory', '==', false),
          limit(80)
        )
      ),
      getDocs(
        query(
          collection(db, COLLECTION_NAMES.posts),
          where('status', '==', 'published'),
          limit(60)
        )
      ),
    ]);

    const userProfiles = usersSnap.docs.map(
      (item) => item.data() as PublicUserProfile
    );
    const activeProfiles = userProfiles.filter(
      (profile) => !profile.isHiddenFromDirectory && profile.accountStatus !== 'suspended'
    );
    const suspendedUids = new Set(
      userProfiles
        .filter((profile) => profile.accountStatus === 'suspended')
        .map((profile) => profile.uid)
    );
    const userMap = new Map<string, PublicProfileProjection>();
    for (const profile of activeProfiles) {
      userMap.set(profile.uid, toPublicProfileProjection(profile));
    }

    const rawPosts = postsSnap.docs.map((item) => item.data() as CommunityPost);
    const missingAuthorUids = rawPosts
      .map((post) => post.ownerUID)
      .filter(
        (uid) =>
          !userMap.has(uid) &&
          !suspendedUids.has(uid) &&
          !isAuthorUidPubliclySuspendedOrUnavailable(uid)
      );
    if (missingAuthorUids.length > 0) {
      const extraAuthors = await fetchPublicProfileProjectionsByUids(missingAuthorUids);
      extraAuthors.forEach((proj, uid) => userMap.set(uid, proj));
    }

    const members = filterMemberMatches(activeProfiles, rawQuery).slice(0, 20);
    const postItems: SearchableCommunityPostItem[] = filterCommunityPostsByAccessibleAuthors(
      rawPosts
        .filter((post) => !suspendedUids.has(post.ownerUID))
        .map((post) => ({
          post,
          author: userMap.get(post.ownerUID) ?? null,
        }))
    );

    const posts = filterCommunityPosts(postItems, rawQuery).slice(0, 20);
    return { members, posts };
  } catch (error) {
    handleFirestoreError(error, OperationType.LIST, COLLECTION_NAMES.users);
  }
}

export async function searchAnonymousScope(
  rawQuery: string
): Promise<AnonymousPost[]> {
  try {
    const snap = await getDocs(
      query(
        collection(db, COLLECTION_NAMES.anonymousPosts),
        where('status', '==', 'published'),
        limit(80)
      )
    );
    const rawDocs = snap.docs.map(
      (item) => item.data() as Record<string, unknown>
    );
    return filterAnonymousPosts(rawDocs, rawQuery).slice(0, 25);
  } catch (error) {
    handleFirestoreError(
      error,
      OperationType.LIST,
      COLLECTION_NAMES.anonymousPosts
    );
  }
}

export async function searchMarketplaceScope(
  rawQuery: string
): Promise<MarketplaceListing[]> {
  try {
    const snap = await getDocs(
      query(
        collection(db, COLLECTION_NAMES.marketplaceListings),
        where('status', '==', 'active'),
        limit(80)
      )
    );
    const listings = snap.docs.map((item) => item.data() as MarketplaceListing);
    const sellers = await fetchPublicProfileProjectionsByUids(
      listings.map((item) => item.ownerUID)
    );
    const activeListings = listings.filter((item) => {
      const seller = sellers.get(item.ownerUID);
      return Boolean(seller && seller.accountStatus !== 'suspended');
    });
    return filterMarketplaceListings(activeListings, rawQuery).slice(0, 25);
  } catch (error) {
    handleFirestoreError(
      error,
      OperationType.LIST,
      COLLECTION_NAMES.marketplaceListings
    );
  }
}

export async function searchTrustedCircleScope(
  rawQuery: string
): Promise<TrustedContact[]> {
  try {
    const snap = await getDocs(
      query(collection(db, COLLECTION_NAMES.trustedContacts), limit(80))
    );
    const contacts = snap.docs.map((item) => item.data() as TrustedContact);
    return filterTrustedContacts(contacts, rawQuery).slice(0, 25);
  } catch (error) {
    handleFirestoreError(
      error,
      OperationType.LIST,
      COLLECTION_NAMES.trustedContacts
    );
  }
}

export async function searchOpportunitiesScope(
  rawQuery: string
): Promise<Opportunity[]> {
  try {
    const snap = await getDocs(
      query(
        collection(db, COLLECTION_NAMES.opportunities),
        where('status', '==', 'active'),
        limit(80)
      )
    );
    const opportunities = snap.docs.map((item) => item.data() as Opportunity);
    return filterOpportunities(opportunities, rawQuery).slice(0, 25);
  } catch (error) {
    handleFirestoreError(
      error,
      OperationType.LIST,
      COLLECTION_NAMES.opportunities
    );
  }
}

export async function searchEventsScope(
  rawQuery: string
): Promise<CampusEvent[]> {
  try {
    const snap = await getDocs(
      query(
        collection(db, COLLECTION_NAMES.events),
        where('published', '==', true),
        limit(80)
      )
    );
    const events = snap.docs.map((item) => item.data() as CampusEvent);
    return filterCampusEvents(events, rawQuery).slice(0, 25);
  } catch (error) {
    handleFirestoreError(error, OperationType.LIST, COLLECTION_NAMES.events);
  }
}

const INITIAL_NOTIFICATION_PAGE_SIZE = 150;

export interface NotificationPageCursor {
  mode: 'offset';
  offset: number;
}

export interface NotificationSubscriptionSnapshot {
  items: NotificationItem[];
  oldestDoc: NotificationPageCursor | null;
  hasMore: boolean;
}

export async function fetchPrivateUserData(
  uid: string,
  options: { forceRefresh?: boolean } = {}
): Promise<PrivateUserData | null> {
  if (!isValidFirestoreId(uid)) return null;
  const cached = privateUserDataCache.get(uid);
  if (
    !options.forceRefresh &&
    cached &&
    Date.now() - cached.fetchedAt < PRIVATE_USER_DATA_TTL_MS
  ) {
    return cached.data;
  }

  return foundationSingleFlight.run(`priv:${uid}`, async () => {
    try {
      const snap = await withOperationTimeout(
        getDoc(doc(db, COLLECTION_NAMES.privateUserData, uid)),
        5_000,
        'Timed out loading private account settings.'
      );
      const data = snap.exists() ? (snap.data() as PrivateUserData) : null;
      privateUserDataCache.set(uid, { data, fetchedAt: Date.now() });
      return data;
    } catch (error) {
      if (isFirebaseErrorCode(error, 'permission-denied')) {
        return null;
      }
      handleFirestoreError(
        error,
        OperationType.GET,
        `${COLLECTION_NAMES.privateUserData}/${uid}`
      );
    }
  });
}

export async function updateNotificationPreferences(
  uid: string,
  prefs: NotificationPreferences,
  fallbackEmail?: string | null
): Promise<NotificationPreferences> {
  if (!isValidFirestoreId(uid)) {
    throw new Error('Sign in to update notification preferences.');
  }
  const normalized = normalizeNotificationPrefs(prefs);
  const ref = doc(db, COLLECTION_NAMES.privateUserData, uid);
  const path = `${COLLECTION_NAMES.privateUserData}/${uid}`;
  const resolvedEmail =
    fallbackEmail?.trim() || auth.currentUser?.email?.trim() || '';
  try {
    const existingSnap = await getDoc(ref);
    if (existingSnap.exists()) {
      await runWithFirestoreConnectionRetry(() =>
        updateDoc(ref, {
          notificationPrefs: normalized,
          updatedAt: serverTimestamp(),
        })
      );
    } else if (resolvedEmail.length >= 3) {
      await runWithFirestoreConnectionRetry(() =>
        setDoc(ref, {
          uid,
          authEmail: resolvedEmail.slice(0, 160),
          notificationPrefs: normalized,
          updatedAt: serverTimestamp(),
        })
      );
    } else {
      throw new Error(
        'Initialize your member profile before saving notification preferences.'
      );
    }
    privateUserDataCache.delete(uid);
    return normalized;
  } catch (error) {
    handleFirestoreError(error, OperationType.UPDATE, path);
  }
}

export async function updatePrivateUserInterests(
  uid: string,
  interests: readonly string[],
  fallbackEmail?: string | null
): Promise<string[]> {
  if (!isValidFirestoreId(uid)) {
    throw new Error('Sign in to customise your feed topics.');
  }
  const normalized = normalizeInterestList(interests);
  const ref = doc(db, COLLECTION_NAMES.privateUserData, uid);
  const path = `${COLLECTION_NAMES.privateUserData}/${uid}`;
  const resolvedEmail =
    fallbackEmail?.trim() || auth.currentUser?.email?.trim() || '';
  try {
    const existingSnap = await getDoc(ref);
    if (existingSnap.exists()) {
      await runWithFirestoreConnectionRetry(() =>
        updateDoc(ref, {
          interestCategories: normalized,
          updatedAt: serverTimestamp(),
        })
      );
    } else if (resolvedEmail.length >= 3) {
      await runWithFirestoreConnectionRetry(() =>
        setDoc(ref, {
          uid,
          authEmail: resolvedEmail.slice(0, 160),
          interestCategories: normalized,
          updatedAt: serverTimestamp(),
        })
      );
    } else {
      throw new Error('Initialize your member profile before saving feed topics.');
    }
    privateUserDataCache.delete(uid);
    return normalized;
  } catch (error) {
    handleFirestoreError(error, OperationType.UPDATE, path);
  }
}

export function subscribeUserNotifications(
  uid: string,
  onUpdate: (snapshot: NotificationSubscriptionSnapshot) => void,
  onError?: (error: Error) => void
): Unsubscribe {
  const path = COLLECTION_NAMES.notifications;
  let disposed = false;

  const notificationsQuery = query(
    collection(db, COLLECTION_NAMES.notifications),
    where('recipientUid', '==', uid),
    limit(600)
  );

  const activeUnsubscribe = subscribeWithTargetRecovery({
    label: 'notifications',
    path,
    shouldContinue: () => !disposed && auth.currentUser?.uid === uid,
    attach: (handleListenerError, onHealthySnapshot) =>
      onSnapshot(
        notificationsQuery,
        (snapshot) => {
          onHealthySnapshot();
          const sorted = sortByCreatedAtDesc(
            snapshot.docs.map((item) => item.data() as NotificationItem)
          );
          const pageItems = sorted.slice(0, INITIAL_NOTIFICATION_PAGE_SIZE);
          const hasMore = sorted.length > INITIAL_NOTIFICATION_PAGE_SIZE;
          onUpdate({
            items: pageItems,
            oldestDoc: hasMore
              ? { mode: 'offset', offset: pageItems.length }
              : null,
            hasMore,
          });
        },
        handleListenerError
      ),
    onFatalError: (error) => {
      onError?.(
        error instanceof Error
          ? error
          : new Error('Unable to sync notifications.')
      );
      if (!isFirebaseErrorCode(error, 'permission-denied')) {
        console.warn('Notification subscription warning:', path, error);
      }
    },
  });

  return () => {
    disposed = true;
    activeUnsubscribe();
  };
}

export interface UnreadNotificationSummaryItem {
  id: string;
  eventType: NotificationEventType;
}

export function subscribeUnreadNotificationsSummary(
  uid: string,
  onUpdate: (items: UnreadNotificationSummaryItem[] | null) => void
): Unsubscribe {
  if (!isValidFirestoreId(uid)) {
    onUpdate(null);
    return () => {};
  }
  const notificationsQuery = query(
    collection(db, COLLECTION_NAMES.notifications),
    where('recipientUid', '==', uid),
    limit(1200)
  );
  return subscribeWithTargetRecovery({
    label: 'notifications_unread_summary',
    path: COLLECTION_NAMES.notifications,
    shouldContinue: () => auth.currentUser?.uid === uid,
    attach: (handleListenerError, onHealthySnapshot) =>
      onSnapshot(
        notificationsQuery,
        (snapshot) => {
          onHealthySnapshot();
          const summary = filterUnreadNotificationsSummaryClient(
            snapshot.docs.map((docSnap) => ({
              ...(docSnap.data() as Partial<NotificationItem>),
              id: docSnap.id,
            }))
          );
          onUpdate(summary);
        },
        handleListenerError
      ),
    onFatalError: () => {
      onUpdate(null);
    },
  });
}

export async function fetchOlderUserNotificationsPage(
  uid: string,
  cursorDoc: NotificationPageCursor | null,
  pageSize = 30
): Promise<{
  items: NotificationItem[];
  oldestDoc: NotificationPageCursor | null;
  hasMore: boolean;
}> {
  if (!isValidFirestoreId(uid) || !cursorDoc || cursorDoc.mode !== 'offset') {
    return { items: [], oldestDoc: null, hasMore: false };
  }
  const safeSize = Math.max(1, Math.min(50, pageSize));
  try {
    const res = await fetchCollectionDocsPaginated<NotificationItem>({
      collectionName: COLLECTION_NAMES.notifications,
      filter: { field: 'recipientUid', op: '==', value: uid },
      maxDocs: 2400,
    });
    const sorted = sortByCreatedAtDesc(res.items);
    const page = sliceWithOffsetCursor(sorted, safeSize, cursorDoc.offset);
    return {
      items: page.items,
      oldestDoc:
        page.nextOffset !== null
          ? { mode: 'offset', offset: page.nextOffset }
          : null,
      hasMore: page.hasMore,
    };
  } catch (error) {
    handleFirestoreError(
      error,
      OperationType.LIST,
      COLLECTION_NAMES.notifications
    );
  }
}

export async function markNotificationAsRead(
  notificationId: string
): Promise<void> {
  if (!isValidFirestoreId(notificationId)) return;
  const path = `${COLLECTION_NAMES.notifications}/${notificationId}`;
  try {
    await runWithFirestoreConnectionRetry(() =>
      updateDoc(doc(db, COLLECTION_NAMES.notifications, notificationId), {
        isRead: true,
      })
    );
  } catch (error) {
    handleFirestoreError(error, OperationType.UPDATE, path);
  }
}

export async function markNotificationAsUnread(
  notificationId: string
): Promise<void> {
  if (!isValidFirestoreId(notificationId)) return;
  const path = `${COLLECTION_NAMES.notifications}/${notificationId}`;
  try {
    await runWithFirestoreConnectionRetry(() =>
      updateDoc(doc(db, COLLECTION_NAMES.notifications, notificationId), {
        isRead: false,
      })
    );
  } catch (error) {
    handleFirestoreError(error, OperationType.UPDATE, path);
  }
}

export async function markAllNotificationsAsRead(
  notifications: readonly NotificationItem[],
  extraUnreadIds?: readonly string[]
): Promise<void> {
  const unreadIds = Array.from(
    new Set([
      ...notifications
        .filter((item) => !item.isRead && isValidFirestoreId(item.id))
        .map((item) => item.id),
      ...(extraUnreadIds ?? []).filter((id) => isValidFirestoreId(id)),
    ])
  );
  if (unreadIds.length === 0) return;

  const CHUNK_SIZE = 380;
  try {
    for (let i = 0; i < unreadIds.length; i += CHUNK_SIZE) {
      const batch = writeBatch(db);
      for (const id of unreadIds.slice(i, i + CHUNK_SIZE)) {
        batch.update(doc(db, COLLECTION_NAMES.notifications, id), {
          isRead: true,
        });
      }
      await batch.commit();
    }
  } catch (error) {
    handleFirestoreError(error, OperationType.UPDATE, COLLECTION_NAMES.notifications);
  }
}

export async function deleteUserNotification(
  notificationId: string
): Promise<void> {
  if (!isValidFirestoreId(notificationId)) return;
  const path = `${COLLECTION_NAMES.notifications}/${notificationId}`;
  try {
    await runWithFirestoreConnectionRetry(() =>
      deleteDoc(doc(db, COLLECTION_NAMES.notifications, notificationId))
    );
  } catch (error) {
    handleFirestoreError(error, OperationType.DELETE, path);
  }
}

export async function createSafeMemberNotification(input: {
  id: string;
  recipientUid: string;
  eventType: NotificationEventType;
  title: string;
  body?: string;
  targetPath?: string;
  actorUid?: string | null;
  targetImageId?: string;
  targetImageUrl?: string;
}): Promise<void> {
  if (!isValidFirestoreId(input.id) || !isValidFirestoreId(input.recipientUid)) {
    return;
  }

  const requiresActor =
    input.eventType === 'reaction' ||
    input.eventType === 'comment' ||
    input.eventType === 'reply' ||
    input.eventType === 'mention';

  if (requiresActor) {
    if (
      !shouldEmitActivityNotification({
        actorUid: input.actorUid,
        recipientUid: input.recipientUid,
      })
    ) {
      return;
    }
  } else if (input.actorUid && input.actorUid === input.recipientUid) {
    return;
  }

  try {
    const notifRef = doc(db, COLLECTION_NAMES.notifications, input.id);
    if (auth.currentUser?.uid === input.recipientUid) {
      const existingSnap = await getDoc(notifRef).catch(() => null);
      if (existingSnap?.exists()) {
        return;
      }
    }

    const payload: Record<string, unknown> = {
      id: input.id,
      recipientUid: input.recipientUid,
      eventType: input.eventType,
      title: input.title.trim().slice(0, 160),
      isRead: false,
      createdAt: serverTimestamp(),
    };

    const cleanBody = input.body?.trim().slice(0, 500);
    if (cleanBody) {
      payload.body = cleanBody;
    }
    const cleanTargetPath = input.targetPath?.trim().slice(0, 256);
    if (cleanTargetPath) {
      payload.targetPath = cleanTargetPath;
    }

    const hideUndergroundActor = Boolean(
      input.actorUid &&
        auth.currentUser?.uid === input.actorUid &&
        isUndergroundSupremeAdminUser(auth.currentUser)
    );

    if (
      !hideUndergroundActor &&
      input.eventType !== 'anonymous_reply' &&
      input.eventType !== 'anonymous_reaction' &&
      input.actorUid &&
      isValidFirestoreId(input.actorUid)
    ) {
      payload.actorUid = input.actorUid;
      const cachedActor = publicProjectionCache.get(input.actorUid);
      if (
        cachedActor?.projection &&
        Date.now() - cachedActor.fetchedAt <= PUBLIC_PROJECTION_TTL_MS
      ) {
        const actor = cachedActor.projection;
        if (actor.username) {
          payload.actorUsername = actor.username.slice(0, 32);
        }
        if (actor.fullName) {
          payload.actorName = actor.fullName.slice(0, 100);
        }
        if (actor.photoImageId && isValidFirestoreId(actor.photoImageId)) {
          payload.actorPhotoImageId = actor.photoImageId;
        } else if (actor.photoUrl && isSafeMediaUrl(actor.photoUrl)) {
          payload.actorPhotoUrl = actor.photoUrl.slice(0, 512);
        }
      } else {
        try {
          const actorSnap = await getDoc(
            doc(db, COLLECTION_NAMES.users, input.actorUid)
          );
          if (actorSnap.exists()) {
            const actor = actorSnap.data() as PublicUserProfile;
            if (isProfileAccessibleByDirectInteraction(actor)) {
              publicProjectionCache.set(actor.uid, {
                projection: toPublicProfileProjection(actor),
                fetchedAt: Date.now(),
              });
            }
            if (actor.username) {
              payload.actorUsername = actor.username.slice(0, 32);
            }
            if (actor.fullName) {
              payload.actorName = actor.fullName.slice(0, 100);
            }
            if (actor.photoImageId && isValidFirestoreId(actor.photoImageId)) {
              payload.actorPhotoImageId = actor.photoImageId;
            } else if (actor.photoUrl && isSafeMediaUrl(actor.photoUrl)) {
              payload.actorPhotoUrl = actor.photoUrl.slice(0, 512);
            }
          }
        } catch {
          // Actor hydration is non-blocking; actorUid remains attached
        }
      }
    }

    if (input.targetImageId && isValidFirestoreId(input.targetImageId)) {
      payload.targetImageId = input.targetImageId;
    } else if (input.targetImageUrl && isSafeMediaUrl(input.targetImageUrl)) {
      payload.targetImageUrl = input.targetImageUrl.slice(0, 512);
    }

    await setDoc(notifRef, payload);
    void triggerBestEffortPushDispatch({
      notificationId: input.id,
      recipientUid: input.recipientUid,
    });
  } catch (error) {
    if (
      !isFirebaseErrorCode(error, 'permission-denied') &&
      !isFirebaseErrorCode(error, 'already-exists')
    ) {
      console.warn('Background notification write skipped:', error);
    }
  }
}

function readSyncedIdCache(storageKey: string): Set<string> {
  if (typeof window === 'undefined') return new Set();
  try {
    const raw = window.localStorage.getItem(storageKey);
    if (!raw) return new Set();
    const parsed = JSON.parse(raw);
    return Array.isArray(parsed)
      ? new Set(parsed.filter((v): v is string => typeof v === 'string'))
      : new Set();
  } catch {
    return new Set();
  }
}

function writeSyncedIdCache(storageKey: string, ids: Set<string>): void {
  if (typeof window === 'undefined') return;
  try {
    const trimmed = Array.from(ids).slice(-250);
    window.localStorage.setItem(storageKey, JSON.stringify(trimmed));
  } catch {
    // Ignore storage quota errors
  }
}

function readLikeCountBaselineMap(storageKey: string): Record<string, number> | null {
  if (typeof window === 'undefined') return null;
  try {
    const raw = window.localStorage.getItem(storageKey);
    if (!raw) return null;
    const parsed = JSON.parse(raw);
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return null;
    const result: Record<string, number> = {};
    for (const [key, val] of Object.entries(parsed as Record<string, unknown>)) {
      if (typeof val === 'number' && Number.isFinite(val)) {
        result[key] = Math.max(0, Math.floor(val));
      }
    }
    return result;
  } catch {
    return null;
  }
}

function writeLikeCountBaselineMap(
  storageKey: string,
  map: Record<string, number>
): void {
  if (typeof window === 'undefined') return;
  try {
    const entries = Object.entries(map).slice(-250);
    window.localStorage.setItem(storageKey, JSON.stringify(Object.fromEntries(entries)));
  } catch {
    // Ignore storage quota errors
  }
}

export async function syncOwnAnonymousReplyNotifications(
  uid: string,
  existingNotificationIds: ReadonlySet<string>
): Promise<void> {
  if (!isValidFirestoreId(uid)) return;
  const cacheKey = `lasued_intel_synced_anon_notifs_${uid}`;
  const syncedCache = readSyncedIdCache(cacheKey);
  existingNotificationIds.forEach((id) => syncedCache.add(id));

  try {
    const [privateSnap, historySnap, vapidKey] = await Promise.all([
      getDoc(doc(db, COLLECTION_NAMES.privateUserData, uid)),
      getDocs(
        query(
          collection(
            db,
            COLLECTION_NAMES.privateUserData,
            uid,
            SUBCOLLECTION_NAMES.anonymousHistory
          ),
          limit(100)
        )
      ).catch(() => null),
      fetchConfiguredVapidPublicKey().catch(() => null),
    ]);
    const privateData = privateSnap.exists()
      ? (privateSnap.data() as PrivateUserData)
      : null;
    const ownedPostSet = new Set(privateData?.ownedAnonymousPostIds ?? []);
    if (historySnap) {
      for (const item of historySnap.docs) {
        const data = item.data() as { postId?: unknown };
        const candidateId =
          typeof data.postId === 'string' && isValidFirestoreId(data.postId)
            ? data.postId
            : item.id;
        if (isValidFirestoreId(candidateId)) {
          ownedPostSet.add(candidateId);
        }
      }
    }
    const ownedCommentSet = new Set(privateData?.ownedAnonymousCommentIds ?? []);

    if (ownedPostSet.size === 0 && ownedCommentSet.size === 0) {
      return;
    }

    const commentsPool = await fetchPublishedCommentsPool(
      COLLECTION_NAMES.anonymousComments
    );
    const sortedComments = sortTimestampedDesc(
      commentsPool.items as unknown as AnonymousComment[]
    ).slice(0, 400);

    const candidates: Array<{
      comment: AnonymousComment;
      isDirectReply: boolean;
      isThreadReply: boolean;
    }> = [];
    for (const comment of sortedComments) {
      if (ownedCommentSet.has(comment.id)) continue;
      const isDirectReply = Boolean(
        (comment.replyToCommentId && ownedCommentSet.has(comment.replyToCommentId)) ||
          (!comment.replyToCommentId &&
            comment.parentCommentId &&
            ownedCommentSet.has(comment.parentCommentId))
      );
      const isThreadReply = Boolean(
        !isDirectReply &&
          comment.parentCommentId &&
          ownedCommentSet.has(comment.parentCommentId)
      );
      const isCommentOnOwnPost = ownedPostSet.has(comment.postId);
      if (!isDirectReply && !isThreadReply && !isCommentOnOwnPost) continue;

      const notifId = buildAnonymousReplyNotificationId(comment.id);
      if (syncedCache.has(notifId)) continue;
      candidates.push({ comment, isDirectReply, isThreadReply });
    }

    for (const candidate of candidates) {
      const notifId = buildAnonymousReplyNotificationId(candidate.comment.id);
      const notifRef = doc(db, COLLECTION_NAMES.notifications, notifId);
      try {
        const snap = await getDoc(notifRef).catch(() => null);
        if (snap?.exists()) {
          syncedCache.add(notifId);
          continue;
        }
        const excerpt = summarizeNotificationExcerpt(candidate.comment.body, 140);
        const title = candidate.isDirectReply
          ? 'Someone replied to your anonymous comment'
          : candidate.isThreadReply
            ? 'New reply in your anonymous comment thread'
            : candidate.comment.parentCommentId
              ? 'New reply on your anonymous post'
              : 'New comment on your anonymous post';
        await setDoc(notifRef, {
          id: notifId,
          recipientUid: uid,
          eventType: 'anonymous_reply',
          title,
          ...(excerpt ? { body: excerpt } : {}),
          targetPath: `/?view=anonymous&postId=${candidate.comment.postId}&commentId=${candidate.comment.id}`,
          isRead: false,
          createdAt: serverTimestamp(),
        });
        syncedCache.add(notifId);
        void triggerBestEffortPushDispatch({
          notificationId: notifId,
          recipientUid: uid,
        });
      } catch {
        // Ignore individual duplicate/rule races
      }
    }

    // Client-fallback anonymous reaction sync when server push/Admin SDK is not configured
    if (!vapidKey) {
      const likeCacheKey = `lasued_anon_like_counts_${uid}`;
      const existingBaseline = readLikeCountBaselineMap(likeCacheKey);
      const nextBaseline: Record<string, number> = existingBaseline
        ? { ...existingBaseline }
        : {};
      const shouldEmitIncrements = existingBaseline !== null;

      const ownedPostIds = Array.from(ownedPostSet).slice(0, 60);
      const postSnaps = await Promise.all(
        ownedPostIds.map((postId) =>
          getDoc(doc(db, COLLECTION_NAMES.anonymousPosts, postId)).catch(() => null)
        )
      );

      for (const snap of postSnaps) {
        if (!snap?.exists()) continue;
        const post = snap.data() as AnonymousPost;
        if (post.status !== 'published') continue;
        const currentLikes = Math.max(0, Math.floor(Number(post.likesCount ?? 0)));
        const key = `p_${post.id}`;
        const prevLikes = nextBaseline[key] ?? 0;
        nextBaseline[key] = currentLikes;

        if (shouldEmitIncrements && currentLikes > prevLikes) {
          const notifId = buildAnonymousLikeMilestoneNotificationId(
            'anonymousPosts',
            post.id,
            currentLikes
          );
          if (!syncedCache.has(notifId)) {
            const notifRef = doc(db, COLLECTION_NAMES.notifications, notifId);
            try {
              const existingNotif = await getDoc(notifRef).catch(() => null);
              if (!existingNotif?.exists()) {
                const excerpt = summarizeNotificationExcerpt(post.body, 120);
                await setDoc(notifRef, {
                  id: notifId,
                  recipientUid: uid,
                  eventType: 'anonymous_reaction',
                  title: 'Someone liked your anonymous post',
                  ...(excerpt ? { body: excerpt } : {}),
                  targetPath: `/?view=anonymous&postId=${post.id}`,
                  isRead: false,
                  createdAt: serverTimestamp(),
                });
              }
              syncedCache.add(notifId);
            } catch {
              // Ignore rule/duplicate race
            }
          }
        }
      }

      for (const comment of sortedComments) {
        if (!ownedCommentSet.has(comment.id) || comment.status !== 'published') continue;
        const currentLikes = Math.max(0, Math.floor(Number(comment.likesCount ?? 0)));
        const key = `c_${comment.id}`;
        const prevLikes = nextBaseline[key] ?? 0;
        nextBaseline[key] = currentLikes;

        if (shouldEmitIncrements && currentLikes > prevLikes) {
          const notifId = buildAnonymousLikeMilestoneNotificationId(
            'anonymousComments',
            comment.id,
            currentLikes
          );
          if (!syncedCache.has(notifId)) {
            const notifRef = doc(db, COLLECTION_NAMES.notifications, notifId);
            try {
              const existingNotif = await getDoc(notifRef).catch(() => null);
              if (!existingNotif?.exists()) {
                const excerpt = summarizeNotificationExcerpt(comment.body, 120);
                await setDoc(notifRef, {
                  id: notifId,
                  recipientUid: uid,
                  eventType: 'anonymous_reaction',
                  title: 'Someone liked your anonymous comment',
                  ...(excerpt ? { body: excerpt } : {}),
                  targetPath: `/?view=anonymous&postId=${comment.postId}&commentId=${comment.id}`,
                  isRead: false,
                  createdAt: serverTimestamp(),
                });
              }
              syncedCache.add(notifId);
            } catch {
              // Ignore rule/duplicate race
            }
          }
        }
      }

      writeLikeCountBaselineMap(likeCacheKey, nextBaseline);
    }

    writeSyncedIdCache(cacheKey, syncedCache);
  } catch {
    // Non-blocking background sync
  }
}

export async function syncOwnExpiredMarketplaceNotifications(
  uid: string,
  existingNotificationIds: ReadonlySet<string>
): Promise<void> {
  if (!isValidFirestoreId(uid)) return;
  const cacheKey = `lasued_intel_synced_mkt_exp_${uid}`;
  const syncedCache = readSyncedIdCache(cacheKey);
  existingNotificationIds.forEach((id) => syncedCache.add(id));

  try {
    const snap = await getDocs(
      query(
        collection(db, COLLECTION_NAMES.marketplaceListings),
        where('ownerUID', '==', uid),
        limit(40)
      )
    );
    const nowMs = Date.now();

    for (const item of snap.docs) {
      const listing = item.data() as MarketplaceListing;
      if (listing.approvalStatus !== 'approved') continue;
      const expMs = extractTimestampMs(listing.expiresAt);
      const isExpired =
        listing.status === 'expired' ||
        (listing.status === 'active' &&
          expMs !== null &&
          isMarketplaceListingExpired(expMs, nowMs));
      if (!isExpired) continue;

      const notifId = buildMarketplaceExpiredNotificationId(listing.id);
      if (syncedCache.has(notifId)) continue;

      const notifRef = doc(db, COLLECTION_NAMES.notifications, notifId);
      try {
        const existingSnap = await getDoc(notifRef).catch(() => null);
        if (existingSnap?.exists()) {
          syncedCache.add(notifId);
          continue;
        }
        const payload: Record<string, unknown> = {
          id: notifId,
          recipientUid: uid,
          eventType: 'marketplace_expired',
          title: `Marketplace listing expired: ${listing.title}`.slice(0, 160),
          body: 'Your 7-day Campus Marketplace listing window ended. You can renew it from your listing menu.',
          targetPath: `/?view=marketplace&listingId=${listing.id}`,
          isRead: false,
          createdAt: serverTimestamp(),
        };
        const firstImageId = listing.mediaItems?.[0]?.imageId;
        if (firstImageId && isValidFirestoreId(firstImageId)) {
          payload.targetImageId = firstImageId;
        }
        await setDoc(notifRef, payload);
        syncedCache.add(notifId);
        void triggerBestEffortPushDispatch({
          notificationId: notifId,
          recipientUid: uid,
        });
      } catch {
        // Non-blocking
      }
    }

    writeSyncedIdCache(cacheKey, syncedCache);
  } catch {
    // Non-blocking background sync
  }
}

async function collectAllQueryDocRefs(
  baseQuery: Query<DocumentData>
): Promise<Array<ReturnType<typeof doc>>> {
  const refs: Array<ReturnType<typeof doc>> = [];
  let cursor: QueryDocumentSnapshot<DocumentData> | null = null;
  const PAGE_SIZE = 200;

  while (true) {
    const q: Query<DocumentData> = cursor
      ? query(baseQuery, startAfter(cursor), limit(PAGE_SIZE))
      : query(baseQuery, limit(PAGE_SIZE));
    const snap: QuerySnapshot<DocumentData> | null = await getDocs(q).catch(
      () => null
    );
    if (!snap || snap.empty) break;
    for (const item of snap.docs) {
      refs.push(item.ref);
    }
    if (snap.size < PAGE_SIZE) break;
    cursor = snap.docs[snap.docs.length - 1];
  }

  return refs;
}

/**
 * Deletes the authenticated member's own profile, private account data,
 * claimed username reservations, outgoing & incoming follows, saved posts,
 * notifications, authored posts/comments/reactions/listings/media, and push
 * subscriptions prior to calling Firebase Auth deleteUser().
 */
export async function deleteOwnMemberFirestoreData(uid: string): Promise<void> {
  if (!isValidFirestoreId(uid)) {
    throw new Error('Invalid user UID.');
  }

  const privateRef = doc(db, COLLECTION_NAMES.privateUserData, uid);
  const publicRef = doc(db, COLLECTION_NAMES.users, uid);

  const [privateSnap, publicSnap] = await Promise.all([
    getDoc(privateRef),
    getDoc(publicRef),
  ]);

  const usernameCandidates = new Set<string>();
  if (privateSnap.exists()) {
    const pData = privateSnap.data() as PrivateUserData;
    for (const uname of pData.ownedUsernames ?? []) {
      if (isValidUsername(uname)) usernameCandidates.add(uname);
    }
  }
  if (publicSnap.exists()) {
    const uData = publicSnap.data() as PublicUserProfile;
    if (isValidUsername(uData.username)) {
      usernameCandidates.add(uData.username);
    }
  }

  // Paginate & clean up all outgoing follows atomically with target followersCount decrements
  let followCursor: QueryDocumentSnapshot<DocumentData> | null = null;
  while (true) {
    const q: Query<DocumentData> = followCursor
      ? query(
          collection(db, COLLECTION_NAMES.follows),
          where('followerUid', '==', uid),
          startAfter(followCursor),
          limit(100)
        )
      : query(
          collection(db, COLLECTION_NAMES.follows),
          where('followerUid', '==', uid),
          limit(100)
        );
    const outgoingFollowsSnap: QuerySnapshot<DocumentData> = await getDocs(q);
    if (outgoingFollowsSnap.empty) break;

    for (const edgeDoc of outgoingFollowsSnap.docs) {
      const edge = edgeDoc.data() as FollowEdge;
      const followRef = doc(db, COLLECTION_NAMES.follows, edgeDoc.id);
      const targetRef = doc(db, COLLECTION_NAMES.users, edge.targetUid);
      await runTransaction(db, async (tx) => {
        const targetSnap = await tx.get(targetRef);
        tx.delete(followRef);
        if (targetSnap.exists()) {
          const targetData = targetSnap.data() as PublicUserProfile;
          if ((targetData.followersCount ?? 0) > 0) {
            tx.update(targetRef, {
              followersCount: targetData.followersCount - 1,
              updatedAt: serverTimestamp(),
            });
          }
        }
      });
    }

    if (outgoingFollowsSnap.size < 100) break;
    followCursor = outgoingFollowsSnap.docs[outgoingFollowsSnap.docs.length - 1];
  }

  // Collect all paginated user-owned documents across collections
  const [
    savedRefs,
    notifRefs,
    anonHistRefs,
    pushSubRefs,
    postRefs,
    commentRefs,
    reactionRefs,
    listingRefs,
    mediaRefs,
    incomingFollowRefs,
  ] = await Promise.all([
    collectAllQueryDocRefs(
      query(collection(db, COLLECTION_NAMES.savedPosts), where('ownerUID', '==', uid))
    ),
    collectAllQueryDocRefs(
      query(
        collection(db, COLLECTION_NAMES.notifications),
        where('recipientUid', '==', uid)
      )
    ),
    collectAllQueryDocRefs(
      query(
        collection(
          db,
          COLLECTION_NAMES.privateUserData,
          uid,
          SUBCOLLECTION_NAMES.anonymousHistory
        )
      )
    ),
    collectAllQueryDocRefs(
      query(
        collection(
          db,
          COLLECTION_NAMES.privateUserData,
          uid,
          SUBCOLLECTION_NAMES.pushSubscriptions
        )
      )
    ),
    collectAllQueryDocRefs(
      query(collection(db, COLLECTION_NAMES.posts), where('ownerUID', '==', uid))
    ),
    collectAllQueryDocRefs(
      query(
        collection(db, COLLECTION_NAMES.postComments),
        where('ownerUID', '==', uid)
      )
    ),
    collectAllQueryDocRefs(
      query(
        collection(db, COLLECTION_NAMES.postReactions),
        where('ownerUID', '==', uid)
      )
    ),
    collectAllQueryDocRefs(
      query(
        collection(db, COLLECTION_NAMES.marketplaceListings),
        where('ownerUID', '==', uid)
      )
    ),
    collectAllQueryDocRefs(
      query(collection(db, COLLECTION_NAMES.mediaImages), where('ownerUID', '==', uid))
    ),
    collectAllQueryDocRefs(
      query(collection(db, COLLECTION_NAMES.follows), where('targetUid', '==', uid))
    ),
  ]);

  const deleteRefs: Array<ReturnType<typeof doc>> = [
    ...savedRefs,
    ...notifRefs,
    ...anonHistRefs,
    ...pushSubRefs,
    ...postRefs,
    ...commentRefs,
    ...reactionRefs,
    ...listingRefs,
    ...mediaRefs,
  ];

  for (const uname of usernameCandidates) {
    const uRef = doc(db, COLLECTION_NAMES.usernames, uname);
    const uSnap = await getDoc(uRef);
    if (
      uSnap.exists() &&
      getUsernameReservationOwnerUid(
        uSnap.data() as Partial<UsernameReservation> & { uid?: string }
      ) === uid
    ) {
      deleteRefs.push(uRef);
    }
  }

  if (privateSnap.exists()) {
    deleteRefs.push(privateRef);
  }
  if (publicSnap.exists()) {
    deleteRefs.push(publicRef);
  }

  try {
    const CHUNK_SIZE = 380;
    for (let i = 0; i < deleteRefs.length; i += CHUNK_SIZE) {
      const batch = writeBatch(db);
      for (const ref of deleteRefs.slice(i, i + CHUNK_SIZE)) {
        batch.delete(ref);
      }
      await batch.commit();
    }

    // Delete incoming follow edges in a final pass after users/{uid} is deleted
    for (let i = 0; i < incomingFollowRefs.length; i += CHUNK_SIZE) {
      const batch = writeBatch(db);
      for (const ref of incomingFollowRefs.slice(i, i + CHUNK_SIZE)) {
        batch.delete(ref);
      }
      await batch.commit().catch(() => undefined);
    }
  } catch (error) {
    handleFirestoreError(
      error,
      OperationType.DELETE,
      `${COLLECTION_NAMES.users}/${uid}`
    );
  }
}

export interface CreateAnonymousPostInput {
  postId: string;
  category: string;
  body: string;
  authorUid: string;
  authorRole: UserRole;
}

/**
 * Atomically writes the public anonymous post (with ZERO author identifiers)
 * and the isolated identity mapping doc required by firestore.rules.
 */
export async function createAnonymousPostAtomically(
  input: CreateAnonymousPostInput
): Promise<void> {
  if (!isValidFirestoreId(input.authorUid)) {
    throw new Error('Invalid author UID.');
  }

  const publicDoc: Record<string, unknown> = {
    id: input.postId,
    category: input.category.trim(),
    body: input.body.trim(),
    status: 'published',
    visibility: 'public',
    likesCount: 0,
    commentsCount: 0,
    createdAt: serverTimestamp(),
    updatedAt: serverTimestamp(),
  };

  validateAnonymousPostPayload(publicDoc);

  const currentUser =
    auth.currentUser?.uid === input.authorUid ? auth.currentUser : null;
  let mappingRole: UserRole;
  try {
    const roleSnap = await getDoc(
      doc(db, COLLECTION_NAMES.userRoles, input.authorUid)
    );
    const rawRoleDoc = roleSnap.exists()
      ? (roleSnap.data() as Partial<UserRoleRecord>)
      : null;
    mappingRole = resolveAuthoritativeMappingRole(
      currentUser,
      rawRoleDoc,
      input.authorRole
    );
  } catch {
    mappingRole = resolveAuthoritativeMappingRole(
      currentUser,
      undefined,
      input.authorRole
    );
  }

  const batch = writeBatch(db);
  batch.set(doc(db, COLLECTION_NAMES.anonymousPosts, input.postId), publicDoc);
  batch.set(
    doc(db, COLLECTION_NAMES.anonymousIdentityMappings, input.postId),
    {
      entryId: input.postId,
      entryType: 'anonymousPosts',
      authorUid: input.authorUid,
      authorRole: mappingRole,
      createdAt: serverTimestamp(),
    }
  );
  batch.set(
    doc(
      db,
      COLLECTION_NAMES.privateUserData,
      input.authorUid,
      SUBCOLLECTION_NAMES.anonymousHistory,
      input.postId
    ),
    {
      postId: input.postId,
      createdAt: serverTimestamp(),
    }
  );

  const path = `${COLLECTION_NAMES.anonymousPosts}/${input.postId}`;
  try {
    await batch.commit();
  } catch (error) {
    handleFirestoreError(error, OperationType.CREATE, path);
  }
}

export async function resolveUserUidsByUsernames(
  usernames: readonly string[],
  excludeUids: ReadonlySet<string> = new Set()
): Promise<Array<{ username: string; uid: string }>> {
  const normalized = Array.from(
    new Set(
      usernames
        .map((u) => u.trim().toLowerCase())
        .filter((u) => /^[a-z0-9_]{3,32}$/.test(u))
    )
  ).slice(0, 8);

  if (normalized.length === 0) return [];

  const resolved: Array<{ username: string; uid: string }> = [];
  const seenUids = new Set<string>(excludeUids);

  await Promise.all(
    normalized.map(async (username) => {
      try {
        let currentKey = username;
        for (let hop = 0; hop < 3; hop += 1) {
          const snap = await getDoc(
            doc(db, COLLECTION_NAMES.usernames, currentKey)
          );
          if (!snap.exists()) break;
          const data = snap.data() as {
            ownerUID?: string;
            uid?: string;
            redirectToUsername?: string;
          };
          const resolvedUid = data.ownerUID ?? data.uid;
          if (resolvedUid && isValidFirestoreId(resolvedUid)) {
            if (!seenUids.has(resolvedUid)) {
              seenUids.add(resolvedUid);
              resolved.push({ username, uid: resolvedUid });
            }
            break;
          }
          if (
            data.redirectToUsername &&
            /^[a-z0-9_]{3,32}$/.test(data.redirectToUsername.toLowerCase())
          ) {
            currentKey = data.redirectToUsername.toLowerCase();
            continue;
          }
          break;
        }
      } catch {
        // Non-blocking mention lookup
      }
    })
  );

  return resolved;
}

/**
 * Paginates across all non-hidden, active directory member UIDs so campus-wide
 * announcements, events, opportunities, and official updates never drop users
 * past a single query limit.
 */
export async function fetchAllActiveDirectoryRecipientUids(options?: {
  excludeUid?: string;
  maxRecipients?: number;
}): Promise<string[]> {
  const maxRecipients = options?.maxRecipients ?? 10_000;
  const excludeUid = options?.excludeUid;
  const res = await fetchCollectionDocsPaginated<PublicUserProfile>({
    collectionName: COLLECTION_NAMES.users,
    filter: { field: 'isHiddenFromDirectory', op: '==', value: false },
    batchSize: 400,
    maxDocs: maxRecipients,
  });

  const collected = new Set<string>();
  for (const p of res.items) {
    if (
      p.accountStatus === 'active' &&
      !p.isHiddenFromDirectory &&
      isValidFirestoreId(p.uid) &&
      p.uid !== excludeUid
    ) {
      collected.add(p.uid);
      if (collected.size >= maxRecipients) break;
    }
  }
  return Array.from(collected);
}


