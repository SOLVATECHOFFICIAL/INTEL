import React, { useEffect, useRef, useState } from 'react';
import { Loader2, X } from 'lucide-react';
import { useFirebase } from '../../context/firebaseContext';
import {
  checkUsernameAvailability,
  updateMemberAccountProfileAndUsername,
} from '../../services/firestoreFoundation';
import { BLUEPRINT_LIMITS, type PublicUserProfile } from '../../types/database';
import {
  ACCOUNT_CATEGORY_OPTIONS,
  CAMPUS_STATUS_OPTIONS,
  formatFirestoreOrAppError,
  isDesignatedSupremeAdminUser,
  normalizeUsername,
  validateProfileSettingsForm,
  validateUsernameCandidate,
  type ProfileSettingsFormInput,
  type ProfileSettingsValidationErrors,
} from '../../utils/authValidation';
import {
  ProfileMediaUploaders,
  type ProfileMediaUploadersHandle,
} from '../media/ProfileMediaUploaders';

interface EditProfileModalProps {
  uid: string;
  authEmail: string;
  profile: PublicUserProfile | null;
  isSuspended: boolean;
  onRefreshAccount: () => Promise<void>;
  onSaved: (updatedUsername: string) => void;
  onClose: () => void;
}

export const EditProfileModal: React.FC<EditProfileModalProps> = ({
  uid,
  authEmail,
  profile,
  isSuspended,
  onRefreshAccount,
  onSaved,
  onClose,
}) => {
  const { user } = useFirebase();
  const allowReservedUsername = isDesignatedSupremeAdminUser(user);
  const mediaUploadersRef = useRef<ProfileMediaUploadersHandle | null>(null);
  const currentUsername = profile?.username ?? '';

  const [fullName, setFullName] = useState(
    profile?.fullName ?? user?.displayName ?? ''
  );
  const [username, setUsername] = useState(profile?.username ?? '');
  const [bio, setBio] = useState(profile?.bio ?? '');
  const [department, setDepartment] = useState(profile?.department ?? '');
  const [faculty, setFaculty] = useState(profile?.faculty ?? '');
  const [level, setLevel] = useState(profile?.level ?? '');
  const [accountCategory, setAccountCategory] = useState(
    profile?.accountCategory ?? ''
  );
  const [publicWhatsapp, setPublicWhatsapp] = useState(
    profile?.publicWhatsapp ?? ''
  );

  const [errors, setErrors] = useState<ProfileSettingsValidationErrors>({});
  const [usernameStatus, setUsernameStatus] = useState<{
    state: 'idle' | 'checking' | 'available' | 'taken';
    message?: string;
  }>({ state: 'idle' });
  const [saving, setSaving] = useState(false);
  const [statusMessage, setStatusMessage] = useState<string | null>(null);
  const [errorMessage, setErrorMessage] = useState<string | null>(null);

  useEffect(() => {
    const candidate = normalizeUsername(username);
    const current = normalizeUsername(currentUsername);
    if (
      !candidate ||
      candidate === current ||
      validateUsernameCandidate(candidate, { allowReserved: allowReservedUsername })
    ) {
      return;
    }

    let active = true;
    const timer = window.setTimeout(() => {
      checkUsernameAvailability(candidate, uid, {
        allowReserved: allowReservedUsername,
      })
        .then((result) => {
          if (!active) return;
          setUsernameStatus({
            state: result.available ? 'available' : 'taken',
            message:
              result.reason ??
              (result.available
                ? `@${result.normalized} is available.`
                : 'Username unavailable.'),
          });
        })
        .catch(() => {
          if (!active) return;
          setUsernameStatus({ state: 'idle' });
        });
    }, 320);

    return () => {
      active = false;
      window.clearTimeout(timer);
    };
  }, [username, currentUsername, uid, allowReservedUsername]);

  const handleUsernameChange = (raw: string) => {
    const lower = raw.toLowerCase();
    setUsername(lower);
    const candidate = normalizeUsername(lower);
    const current = normalizeUsername(currentUsername);

    if (!candidate || candidate === current) {
      setUsernameStatus({ state: 'idle' });
      return;
    }

    const syncErr = validateUsernameCandidate(candidate, {
      allowReserved: allowReservedUsername,
    });
    if (syncErr) {
      setUsernameStatus({ state: 'taken', message: syncErr });
    } else {
      setUsernameStatus({
        state: 'checking',
        message: 'Checking username availability...',
      });
    }
  };

  const handleSubmit = async (event: React.FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (saving || isSuspended) return;

    setErrorMessage(null);
    setStatusMessage(null);

    const sanitizeStoredUrl = (raw: string): string => {
      const trimmed = raw.trim();
      if (!trimmed || /^data:/i.test(trimmed) || /^blob:/i.test(trimmed)) {
        return '';
      }
      return /^https?:\/\//i.test(trimmed)
        ? trimmed.slice(0, BLUEPRINT_LIMITS.urlMax)
        : '';
    };

    const payload: ProfileSettingsFormInput = {
      fullName,
      username,
      bio,
      department,
      faculty,
      level,
      accountCategory,
      publicWhatsapp,
      showWhatsappPublicly: profile?.showWhatsappPublicly ?? true,
      photoUrl: sanitizeStoredUrl(profile?.photoUrl ?? ''),
      coverUrl: sanitizeStoredUrl(profile?.coverUrl ?? ''),
    };

    const validationErrors = validateProfileSettingsForm(payload, {
      currentUsername,
      allowReserved: allowReservedUsername,
    });
    const firstValidationError = Object.values(validationErrors)[0];
    if (firstValidationError) {
      setErrors(validationErrors);
      setErrorMessage(firstValidationError);
      return;
    }

    setErrors({});
    setSaving(true);
    try {
      const result = await updateMemberAccountProfileAndUsername(
        uid,
        currentUsername,
        payload,
        authEmail
      );
      await mediaUploadersRef.current?.flushPendingMedia();
      await onRefreshAccount();
      onSaved(result.updatedUsername);
    } catch (error) {
      setErrorMessage(
        formatFirestoreOrAppError(
          error,
          'Unable to save your profile updates right now.'
        )
      );
    } finally {
      setSaving(false);
    }
  };

  return (
    <div
      className="fixed inset-0 z-50 flex items-end justify-center bg-[#0B1A2E]/60 p-0 backdrop-blur-xs dark:bg-black/75 sm:items-center sm:p-4"
      role="dialog"
      aria-modal="true"
      aria-labelledby="edit-profile-modal-title"
      onClick={onClose}
    >
      <div
        className="max-h-[92vh] w-full max-w-2xl overflow-y-auto rounded-t-3xl bg-white shadow-2xl dark:border dark:border-slate-800 dark:bg-slate-900 sm:rounded-2xl"
        onClick={(e) => e.stopPropagation()}
      >
        <div className="sticky top-0 z-10 flex items-center justify-between border-b border-slate-200 bg-white px-5 py-4 dark:border-slate-800 dark:bg-slate-900">
          <div>
            <h2
              id="edit-profile-modal-title"
              className="font-display text-lg font-bold text-[#0B1A2E] dark:text-slate-100"
            >
              Edit Profile
            </h2>
            <p className="text-xs text-slate-500 dark:text-slate-400">
              Changes appear across your profile right away.
            </p>
          </div>
          <button
            type="button"
            onClick={onClose}
            aria-label="Close edit profile"
            className="flex min-h-[42px] min-w-[42px] items-center justify-center rounded-xl text-slate-500 hover:bg-slate-100 hover:text-[#0B1A2E] dark:text-slate-400 dark:hover:bg-slate-800 dark:hover:text-slate-100"
          >
            <X className="h-5 w-5" aria-hidden="true" />
          </button>
        </div>

        <div className="space-y-5 p-5 sm:p-6">
          {statusMessage && (
            <div
              role="status"
              className="rounded-xl border border-emerald-200 bg-emerald-50 p-3 text-xs font-medium text-emerald-900 dark:border-emerald-800/60 dark:bg-emerald-950/40 dark:text-emerald-200"
            >
              {statusMessage}
            </div>
          )}

          {errorMessage && (
            <div
              role="alert"
              className="rounded-xl border border-red-200 bg-red-50 p-3 text-xs font-medium text-red-800 dark:border-red-800/60 dark:bg-red-950/40 dark:text-red-200"
            >
              {errorMessage}
            </div>
          )}

          <ProfileMediaUploaders
            ref={mediaUploadersRef}
            uid={uid}
            username={currentUsername || undefined}
            fullName={fullName || profile?.fullName || 'LASUED Member'}
            currentPhotoImageId={profile?.photoImageId}
            currentPhotoUrl={profile?.photoUrl}
            currentCoverImageId={profile?.coverImageId}
            currentCoverUrl={profile?.coverUrl}
            isSuspended={isSuspended}
            onUpdated={onRefreshAccount}
            onStatus={(msg) => {
              setErrorMessage(null);
              setStatusMessage(msg);
            }}
            onError={(msg) => {
              setStatusMessage(null);
              setErrorMessage(msg);
            }}
          />

          <form onSubmit={handleSubmit} noValidate className="space-y-4">
            <div className="grid grid-cols-1 gap-4 sm:grid-cols-2">
              <div>
                <label
                  htmlFor="modal-fullname"
                  className="block text-sm font-medium text-[#0B1A2E] dark:text-slate-200"
                >
                  Full name <span className="text-red-600 dark:text-red-400">*</span>
                </label>
                <input
                  id="modal-fullname"
                  type="text"
                  required
                  disabled={isSuspended}
                  value={fullName}
                  onChange={(e) => setFullName(e.target.value)}
                  className="mt-1.5 block min-h-[44px] w-full rounded-lg border border-slate-300 bg-white px-3 py-2 text-sm text-[#0B1A2E] focus:border-[#1E88E5] dark:border-slate-700 dark:bg-slate-800/80 dark:text-slate-100 dark:focus:border-sky-500"
                />
                {errors.fullName && (
                  <p className="mt-1 text-xs text-red-700 dark:text-red-400">{errors.fullName}</p>
                )}
              </div>

              <div>
                <label
                  htmlFor="modal-username"
                  className="block text-sm font-medium text-[#0B1A2E] dark:text-slate-200"
                >
                  Username <span className="text-red-600 dark:text-red-400">*</span>
                </label>
                <input
                  id="modal-username"
                  type="text"
                  required
                  disabled={isSuspended}
                  value={username}
                  onChange={(e) => handleUsernameChange(e.target.value)}
                  className="mt-1.5 block min-h-[44px] w-full rounded-lg border border-slate-300 bg-white px-3 py-2 text-sm text-[#0B1A2E] focus:border-[#1E88E5] dark:border-slate-700 dark:bg-slate-800/80 dark:text-slate-100 dark:focus:border-sky-500"
                />
                {usernameStatus.state !== 'idle' && (
                  <p
                    className={`mt-1 text-xs font-medium ${
                      usernameStatus.state === 'available'
                        ? 'text-emerald-700 dark:text-emerald-400'
                        : usernameStatus.state === 'taken'
                        ? 'text-red-700 dark:text-red-400'
                        : 'text-slate-600 dark:text-slate-400'
                    }`}
                  >
                    {usernameStatus.message}
                  </p>
                )}
                {errors.username && (
                  <p className="mt-1 text-xs text-red-700 dark:text-red-400">{errors.username}</p>
                )}
              </div>
            </div>

            <div>
              <label
                htmlFor="modal-bio"
                className="block text-sm font-medium text-[#0B1A2E] dark:text-slate-200"
              >
                Bio
              </label>
              <textarea
                id="modal-bio"
                rows={3}
                disabled={isSuspended}
                maxLength={BLUEPRINT_LIMITS.bioMax}
                value={bio}
                onChange={(e) => setBio(e.target.value)}
                placeholder="Share your course, role, or interests..."
                className="mt-1.5 block w-full rounded-lg border border-slate-300 bg-white px-3 py-2 text-sm text-[#0B1A2E] placeholder:text-slate-400 focus:border-[#1E88E5] dark:border-slate-700 dark:bg-slate-800/80 dark:text-slate-100 dark:placeholder:text-slate-500 dark:focus:border-sky-500"
              />
              <p className="mt-1 text-xs text-slate-500 tabular-nums dark:text-slate-400">
                {bio.trim().length} / {BLUEPRINT_LIMITS.bioMax} characters
              </p>
              {errors.bio && (
                <p className="mt-1 text-xs text-red-700 dark:text-red-400">{errors.bio}</p>
              )}
            </div>

            <div className="grid grid-cols-1 gap-4 sm:grid-cols-2">
              <div>
                <label
                  htmlFor="modal-department"
                  className="block text-sm font-medium text-[#0B1A2E] dark:text-slate-200"
                >
                  Department (optional)
                </label>
                <input
                  id="modal-department"
                  type="text"
                  disabled={isSuspended}
                  value={department}
                  onChange={(e) => setDepartment(e.target.value)}
                  className="mt-1.5 block min-h-[44px] w-full rounded-lg border border-slate-300 bg-white px-3 py-2 text-sm text-[#0B1A2E] focus:border-[#1E88E5] dark:border-slate-700 dark:bg-slate-800/80 dark:text-slate-100 dark:focus:border-sky-500"
                />
                {errors.department && (
                  <p className="mt-1 text-xs text-red-700 dark:text-red-400">
                    {errors.department}
                  </p>
                )}
              </div>

              <div>
                <label
                  htmlFor="modal-faculty"
                  className="block text-sm font-medium text-[#0B1A2E] dark:text-slate-200"
                >
                  Faculty / College
                </label>
                <input
                  id="modal-faculty"
                  type="text"
                  disabled={isSuspended}
                  value={faculty}
                  onChange={(e) => setFaculty(e.target.value)}
                  placeholder="e.g. Science and Technology Education"
                  className="mt-1.5 block min-h-[44px] w-full rounded-lg border border-slate-300 bg-white px-3 py-2 text-sm text-[#0B1A2E] placeholder:text-slate-400 focus:border-[#1E88E5] dark:border-slate-700 dark:bg-slate-800/80 dark:text-slate-100 dark:placeholder:text-slate-500 dark:focus:border-sky-500"
                />
                {errors.faculty && (
                  <p className="mt-1 text-xs text-red-700 dark:text-red-400">{errors.faculty}</p>
                )}
              </div>
            </div>

            <div className="grid grid-cols-1 gap-4 sm:grid-cols-2">
              <div>
                <label
                  htmlFor="modal-level"
                  className="block text-sm font-medium text-[#0B1A2E] dark:text-slate-200"
                >
                  Level / Campus Status (optional)
                </label>
                <select
                  id="modal-level"
                  disabled={isSuspended}
                  value={level}
                  onChange={(e) => setLevel(e.target.value)}
                  className="mt-1.5 block min-h-[44px] w-full rounded-lg border border-slate-300 bg-white px-3 py-2 text-sm text-[#0B1A2E] focus:border-[#1E88E5] dark:border-slate-700 dark:bg-slate-800/80 dark:text-slate-100 dark:focus:border-sky-500"
                >
                  <option value="">Select level or status</option>
                  {level &&
                    !(CAMPUS_STATUS_OPTIONS as readonly string[]).includes(level) && (
                      <option value={level}>{level}</option>
                    )}
                  {CAMPUS_STATUS_OPTIONS.map((item) => (
                    <option key={item} value={item}>
                      {item}
                    </option>
                  ))}
                </select>
                {errors.level && (
                  <p className="mt-1 text-xs text-red-700 dark:text-red-400">{errors.level}</p>
                )}
              </div>

              <div>
                <label
                  htmlFor="modal-category"
                  className="block text-sm font-medium text-[#0B1A2E] dark:text-slate-200"
                >
                  Account Category
                </label>
                <select
                  id="modal-category"
                  disabled={isSuspended}
                  value={accountCategory}
                  onChange={(e) => setAccountCategory(e.target.value)}
                  className="mt-1.5 block min-h-[44px] w-full rounded-lg border border-slate-300 bg-white px-3 py-2 text-sm text-[#0B1A2E] focus:border-[#1E88E5] dark:border-slate-700 dark:bg-slate-800/80 dark:text-slate-100 dark:focus:border-sky-500"
                >
                  <option value="">Select category (optional)</option>
                  {accountCategory &&
                    !(ACCOUNT_CATEGORY_OPTIONS as readonly string[]).includes(
                      accountCategory
                    ) && <option value={accountCategory}>{accountCategory}</option>}
                  {ACCOUNT_CATEGORY_OPTIONS.map((item) => (
                    <option key={item} value={item}>
                      {item}
                    </option>
                  ))}
                </select>
                {errors.accountCategory && (
                  <p className="mt-1 text-xs text-red-700 dark:text-red-400">
                    {errors.accountCategory}
                  </p>
                )}
              </div>
            </div>

            <div>
              <label
                htmlFor="modal-whatsapp"
                className="block text-sm font-medium text-[#0B1A2E] dark:text-slate-200"
              >
                WhatsApp Number (optional)
              </label>
              <input
                id="modal-whatsapp"
                type="tel"
                disabled={isSuspended}
                value={publicWhatsapp}
                onChange={(e) => setPublicWhatsapp(e.target.value)}
                placeholder="+234 800 000 0000"
                className="mt-1.5 block min-h-[44px] w-full rounded-lg border border-slate-300 bg-white px-3 py-2 text-sm text-[#0B1A2E] placeholder:text-slate-400 focus:border-[#1E88E5] dark:border-slate-700 dark:bg-slate-800/80 dark:text-slate-100 dark:placeholder:text-slate-500 dark:focus:border-sky-500"
              />
              {errors.publicWhatsapp && (
                <p className="mt-1 text-xs text-red-700 dark:text-red-400">
                  {errors.publicWhatsapp}
                </p>
              )}
            </div>

            {errorMessage && (
              <div
                role="alert"
                className="rounded-xl border border-red-200 bg-red-50 p-3 text-xs font-medium text-red-800 dark:border-red-800/60 dark:bg-red-950/40 dark:text-red-200"
              >
                {errorMessage}
              </div>
            )}

            <div className="flex flex-wrap items-center justify-end gap-3 border-t border-slate-100 pt-4 dark:border-slate-800">
              <button
                type="button"
                onClick={onClose}
                className="inline-flex min-h-[44px] items-center justify-center rounded-lg border border-slate-300 bg-white px-4 py-2 text-sm font-semibold text-[#0B1A2E] hover:bg-slate-50 dark:border-slate-700 dark:bg-slate-800 dark:text-slate-200 dark:hover:bg-slate-700"
              >
                Cancel
              </button>
              <button
                type="submit"
                disabled={
                  saving || isSuspended || usernameStatus.state === 'taken'
                }
                className="inline-flex min-h-[44px] items-center justify-center gap-2 rounded-lg bg-[#1E88E5] px-5 py-2 text-sm font-semibold text-white hover:bg-[#1565C0] disabled:opacity-60 dark:bg-sky-600 dark:hover:bg-sky-500"
              >
                {saving && (
                  <Loader2 className="h-4 w-4 animate-spin" aria-hidden="true" />
                )}
                {saving ? 'Saving...' : 'Save Changes'}
              </button>
            </div>
          </form>
        </div>
      </div>
    </div>
  );
};
