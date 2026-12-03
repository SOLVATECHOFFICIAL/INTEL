import {
  deleteDoc,
  deleteField,
  doc,
  getDoc,
  serverTimestamp,
  setDoc,
  updateDoc,
  runTransaction,
  writeBatch,
  type DocumentData,
  type UpdateData,
} from 'firebase/firestore';
import {
  auth,
  db,
  handleFirestoreError,
  OperationType,
  refreshAuthSessionToken,
} from '../lib/firebase';
import {
  BLUEPRINT_LIMITS,
  COLLECTION_NAMES,
  isValidFirestoreId,
  isValidUsername,
  type BadgeType,
  type MediaTargetCollection,
  type PrivateUserData,
  type PublicUserProfile,
  type UsernameReservation,
} from '../types/database';
import {
  buildSanitizedOwnedUsernamesUpdate,
  isDesignatedSupremeAdminUser,
  isPublicSupremeAdminUser,
  isReservedUsername,
  isUndergroundSupremeAdminUser,
  normalizeUsername,
  validateProfileSettingsForm,
  type ProfileSettingsFormInput,
} from '../utils/authValidation';
import { notifyProfileUpdated } from './cacheInvalidation';

function getUsernameReservationOwnerUid(
  reservation: (Partial<UsernameReservation> & { uid?: string }) | null | undefined
): string {
  return reservation?.ownerUID?.trim() || reservation?.uid?.trim() || '';
}
import { normalizeInterestList } from '../utils/feedRanking';
import {
  commitFreshWriteBatchWithRetry,
  runWithFirestoreConnectionRetry,
  runWithPermissionRetry,
} from '../utils/firestoreRetry';
import {
  DEFAULT_NOTIFICATION_PREFS,
  normalizeNotificationPrefs,
  type NotificationPreferences,
} from '../utils/notifications';
import type { CompressedImageResult } from '../utils/imageCompression';
import {
  buildMediaImageFirestoreRecord,
  evictMediaImageCache,
  generateFirestoreDocId,
  primeMediaImageCache,
  type UploadProgressState,
} from './mediaStorage';

class PublicProfileUpdateValidationError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'PublicProfileUpdateValidationError';
  }
}

function buildBaselineCandidateUsernames(uid: string, cleanEmail: string): {
  candidateUsername: string;
  fallbackUsername: string;
} {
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
  return { candidateUsername, fallbackUsername };
}

/**
 * Ensures the signed-in owner's baseline profile and privateUserData records exist
 * without requiring email verification claims or an active (unsuspended) status.
 */
export async function ensurePublicOwnerProfileDoc(uid: string): Promise<void> {
  if (!isValidFirestoreId(uid)) {
    throw new PublicProfileUpdateValidationError(
      'Sign in with a valid account before updating your profile.'
    );
  }
  const currentUser = auth.currentUser?.uid === uid ? auth.currentUser : null;
  if (!currentUser) {
    throw new PublicProfileUpdateValidationError(
      'Sign in to your account before updating your profile.'
    );
  }

  const userRef = doc(db, COLLECTION_NAMES.users, uid);
  const privRef = doc(db, COLLECTION_NAMES.privateUserData, uid);
  const cleanEmail = (currentUser.email ?? '')
    .trim()
    .slice(0, BLUEPRINT_LIMITS.emailMax);
  const isPublicAdmin = isPublicSupremeAdminUser(currentUser);
  const isUnderground = isUndergroundSupremeAdminUser(currentUser);
  const expectedBadge: BadgeType = isPublicAdmin ? 'supreme_admin' : 'none';
  const { candidateUsername, fallbackUsername } = buildBaselineCandidateUsernames(
    uid,
    cleanEmail
  );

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

/**
 * Unrestricted owner profile, username, academic info, bio, and WhatsApp update service.
 * Works anytime for any signed-in account owner — even when suspended or unverified —
 * while keeping non-owner public discovery of suspended accounts isolated.
 */
export async function updatePublicProfileAndUsername(
  uid: string,
  currentUsername: string,
  input: ProfileSettingsFormInput,
  authEmail = ''
): Promise<{ updatedUsername: string }> {
  if (!isValidFirestoreId(uid)) {
    throw new PublicProfileUpdateValidationError('Invalid user UID.');
  }

  const isAdminAllowReserved = isDesignatedSupremeAdminUser(auth.currentUser);
  const validationErrors = validateProfileSettingsForm(input, {
    currentUsername,
    allowReserved: isAdminAllowReserved,
  });
  const firstError = Object.values(validationErrors)[0];
  if (firstError) {
    throw new PublicProfileUpdateValidationError(firstError);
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
    await runWithPermissionRetry(
      () =>
        runTransaction(db, async (tx) => {
          const [publicSnap, privateSnap, newUsernameSnap] = await Promise.all([
            tx.get(publicRef),
            tx.get(privateRef),
            tx.get(newUsernameRef),
          ]);

          const existingPublic = publicSnap.exists()
            ? (publicSnap.data() as PublicUserProfile)
            : null;
          reportedOperation = existingPublic
            ? OperationType.UPDATE
            : OperationType.CREATE;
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
          const oldUsernameSnap = oldUsernameRef
            ? await tx.get(oldUsernameRef)
            : null;

          if (newUsernameSnap.exists()) {
            const existingRes = newUsernameSnap.data() as Partial<UsernameReservation> & {
              uid?: string;
            };
            if (getUsernameReservationOwnerUid(existingRes) !== uid) {
              throw new PublicProfileUpdateValidationError(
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
            const currentAuthUser =
              auth.currentUser?.uid === uid ? auth.currentUser : null;
            const initialBadge: BadgeType = isPublicSupremeAdminUser(
              currentAuthUser
            )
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
            const currentAuthUser =
              auth.currentUser?.uid === uid ? auth.currentUser : null;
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
    if (error instanceof PublicProfileUpdateValidationError) {
      throw error;
    }
    handleFirestoreError(error, reportedOperation, txPath);
  }
}

/**
 * Updates owner privacy visibility toggles (WhatsApp contact visibility and
 * online/last-seen presence visibility) even when suspended or unverified.
 */
export async function updatePublicPrivacySettings(
  uid: string,
  input: { showWhatsappPublicly?: boolean; showOnlineStatus?: boolean }
): Promise<void> {
  if (!isValidFirestoreId(uid)) {
    throw new PublicProfileUpdateValidationError('Invalid user UID.');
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
    const existingSnap = await getDoc(publicRef).catch(() => null);
    if (!existingSnap || !existingSnap.exists()) {
      await ensurePublicOwnerProfileDoc(uid);
    }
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

/**
 * Saves an avatar or cover image for any signed-in owner anytime (even suspended).
 */
export async function savePublicProfileMedia(input: {
  uid: string;
  slot: 'avatar' | 'cover';
  compressed: CompressedImageResult;
  previousImageId?: string;
  username?: string;
  onProgress?: (state: UploadProgressState) => void;
}): Promise<{ imageId: string; dataUrl: string }> {
  if (!isValidFirestoreId(input.uid)) {
    throw new PublicProfileUpdateValidationError(
      'Sign in with a valid account before saving photographs.'
    );
  }

  input.onProgress?.({ percent: 25, label: 'Uploading photo...' });

  const newImageId = generateFirestoreDocId(COLLECTION_NAMES.mediaImages);
  const targetCollection: MediaTargetCollection =
    input.slot === 'avatar' ? 'users_avatar' : 'users_cover';

  const mediaPayload = buildMediaImageFirestoreRecord({
    imageId: newImageId,
    targetCollection,
    targetId: input.uid,
    ownerUID: input.uid,
    compressed: input.compressed,
    createdAtValue: serverTimestamp(),
  });

  input.onProgress?.({ percent: 65, label: 'Saving photo...' });

  const userUpdate: UpdateData<PublicUserProfile> = {
    updatedAt: serverTimestamp(),
  };
  if (input.slot === 'avatar') {
    userUpdate.photoImageId = newImageId;
    userUpdate.photoUrl = '';
  } else {
    userUpdate.coverImageId = newImageId;
    userUpdate.coverUrl = '';
  }

  const writePath = `${COLLECTION_NAMES.mediaImages}/${newImageId}`;
  try {
    const userRef = doc(db, COLLECTION_NAMES.users, input.uid);
    const existingUserSnap = await getDoc(userRef).catch(() => null);
    if (!existingUserSnap || !existingUserSnap.exists()) {
      await ensurePublicOwnerProfileDoc(input.uid);
    }
    await runWithPermissionRetry(
      () =>
        commitFreshWriteBatchWithRetry(
          () => writeBatch(db),
          (batch) => {
            batch.set(
              doc(db, COLLECTION_NAMES.mediaImages, newImageId),
              mediaPayload
            );
            batch.update(userRef, userUpdate);
          }
        ),
      {
        actorUid: input.uid,
        refreshToken: () => refreshAuthSessionToken(input.uid),
      }
    );
  } catch (error) {
    handleFirestoreError(error, OperationType.WRITE, writePath);
  }

  if (
    input.previousImageId &&
    isValidFirestoreId(input.previousImageId) &&
    input.previousImageId !== newImageId
  ) {
    evictMediaImageCache(input.previousImageId);
    void deleteDoc(
      doc(db, COLLECTION_NAMES.mediaImages, input.previousImageId)
    ).catch(() => undefined);
  }
  primeMediaImageCache(newImageId, input.compressed.dataUrl);
  notifyProfileUpdated({
    uid: input.uid,
    username: input.username,
    patch:
      input.slot === 'avatar'
        ? { photoImageId: newImageId, photoUrl: '' }
        : { coverImageId: newImageId, coverUrl: '' },
  });
  input.onProgress?.({ percent: 100, label: 'Saved' });

  return {
    imageId: newImageId,
    dataUrl: input.compressed.dataUrl,
  };
}

/**
 * Removes an avatar or cover image for any signed-in owner anytime (even suspended).
 */
export async function removePublicProfileMedia(input: {
  uid: string;
  slot: 'avatar' | 'cover';
  currentImageId?: string;
  username?: string;
}): Promise<void> {
  if (!isValidFirestoreId(input.uid)) {
    throw new PublicProfileUpdateValidationError(
      'Sign in with a valid account before removing photographs.'
    );
  }

  const userUpdate: UpdateData<PublicUserProfile> = {
    updatedAt: serverTimestamp(),
  };

  if (input.slot === 'avatar') {
    userUpdate.photoImageId = deleteField();
    userUpdate.photoUrl = '';
  } else {
    userUpdate.coverImageId = deleteField();
    userUpdate.coverUrl = '';
  }

  const path = `${COLLECTION_NAMES.users}/${input.uid}`;
  try {
    await runWithPermissionRetry(
      () =>
        commitFreshWriteBatchWithRetry(
          () => writeBatch(db),
          (batch) => {
            batch.update(doc(db, COLLECTION_NAMES.users, input.uid), userUpdate);
          }
        ),
      {
        actorUid: input.uid,
        refreshToken: () => refreshAuthSessionToken(input.uid),
      }
    );
  } catch (error) {
    handleFirestoreError(error, OperationType.DELETE, path);
  }

  if (input.currentImageId && isValidFirestoreId(input.currentImageId)) {
    evictMediaImageCache(input.currentImageId);
    void deleteDoc(
      doc(db, COLLECTION_NAMES.mediaImages, input.currentImageId)
    ).catch(() => undefined);
  }
  notifyProfileUpdated({
    uid: input.uid,
    username: input.username,
    patch:
      input.slot === 'avatar'
        ? { photoImageId: '', photoUrl: '' }
        : { coverImageId: '', coverUrl: '' },
  });
}

/**
 * Saves notification category preferences for any signed-in owner (even suspended).
 */
export async function updatePublicNotificationPreferences(
  uid: string,
  prefs: NotificationPreferences,
  fallbackEmail?: string | null
): Promise<NotificationPreferences> {
  if (!isValidFirestoreId(uid)) {
    throw new PublicProfileUpdateValidationError(
      'Sign in to update notification preferences.'
    );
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
      throw new PublicProfileUpdateValidationError(
        'Initialize your member profile before saving notification preferences.'
      );
    }
    notifyProfileUpdated({ uid, patch: {} });
    return normalized;
  } catch (error) {
    if (error instanceof PublicProfileUpdateValidationError) {
      throw error;
    }
    handleFirestoreError(error, OperationType.UPDATE, path);
  }
}

/**
 * Saves feed topic interests for any signed-in owner (even suspended).
 */
export async function updatePublicInterestCategories(
  uid: string,
  interests: readonly string[],
  fallbackEmail?: string | null
): Promise<string[]> {
  if (!isValidFirestoreId(uid)) {
    throw new PublicProfileUpdateValidationError(
      'Sign in to customise your feed topics.'
    );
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
      throw new PublicProfileUpdateValidationError(
        'Initialize your member profile before saving feed topics.'
      );
    }
    notifyProfileUpdated({ uid, patch: {} });
    return normalized;
  } catch (error) {
    if (error instanceof PublicProfileUpdateValidationError) {
      throw error;
    }
    handleFirestoreError(error, OperationType.UPDATE, path);
  }
}
