import { useCallback, useEffect, useState } from 'react';
import { useFirebase } from '../context/firebaseContext';
import {
  disableCurrentDevicePushSubscription,
  fetchConfiguredVapidPublicKey,
  readDevicePushOptOut,
  readPendingPushSyncMarker,
  readSyncedPushMarker,
  subscribeDeviceToWebPush,
  verifyStoredPushSubscriptionForUser,
  writeDevicePushOptOut,
} from '../services/webPush';
import {
  detectDeviceEnvironment,
  evaluatePushCapabilities,
  isEmbeddedIframeContext,
  resolveWebPushUiStatus,
  withTimeout,
  type PushCapabilityAssessment,
  type WebPushButtonStatus,
} from '../utils/pwa';

export type { WebPushButtonStatus };
export { resolveWebPushUiStatus };

export interface UseWebPushNotificationsResult {
  capability: PushCapabilityAssessment;
  status: WebPushButtonStatus;
  permission: NotificationPermission | 'unsupported';
  vapidConfigured: boolean | null;
  errorMessage: string | null;
  enableNotifications: () => Promise<boolean>;
  disableNotifications: () => Promise<void>;
  clearError: () => void;
}

export function useWebPushNotifications(): UseWebPushNotificationsResult {
  const { user, isSuspended } = useFirebase();

  const [capability, setCapability] = useState<PushCapabilityAssessment>(() =>
    evaluatePushCapabilities(detectDeviceEnvironment())
  );
  const [permission, setPermission] = useState<
    NotificationPermission | 'unsupported'
  >(() =>
    typeof window !== 'undefined' && 'Notification' in window
      ? Notification.permission
      : 'unsupported'
  );
  const [verifiedForUid, setVerifiedForUid] = useState<string | null>(null);
  const [verifiedCheckDoneForUid, setVerifiedCheckDoneForUid] = useState<
    string | null
  >(null);
  const [optedOutOverride, setOptedOutOverride] = useState<{
    uid: string;
    optedOut: boolean;
  } | null>(null);
  const [enabling, setEnabling] = useState(false);
  const [vapidConfigured, setVapidConfigured] = useState<boolean | null>(null);
  const [errorMessage, setErrorMessage] = useState<string | null>(null);

  useEffect(() => {
    if (typeof window === 'undefined') return;
    const refreshCapability = () => {
      setCapability(evaluatePushCapabilities(detectDeviceEnvironment()));
      if ('Notification' in window) {
        setPermission(Notification.permission);
      }
    };
    const handleVisibilityChange = () => {
      if (document.visibilityState === 'visible') {
        refreshCapability();
      }
    };

    const media = window.matchMedia?.('(display-mode: standalone)');
    media?.addEventListener?.('change', refreshCapability);
    window.addEventListener('focus', refreshCapability);
    document.addEventListener('visibilitychange', handleVisibilityChange);

    let permissionStatus: PermissionStatus | null = null;
    let cancelled = false;
    if (navigator.permissions?.query) {
      void navigator.permissions
        .query({ name: 'notifications' as PermissionName })
        .then((result) => {
          if (cancelled) return;
          permissionStatus = result;
          result.onchange = refreshCapability;
        })
        .catch(() => undefined);
    }

    return () => {
      cancelled = true;
      media?.removeEventListener?.('change', refreshCapability);
      window.removeEventListener('focus', refreshCapability);
      document.removeEventListener('visibilitychange', handleVisibilityChange);
      if (permissionStatus) {
        permissionStatus.onchange = null;
      }
    };
  }, []);

  useEffect(() => {
    let cancelled = false;
    if (!capability.canShowEnableButton || !user || isSuspended) {
      return;
    }

    void fetchConfiguredVapidPublicKey().then((key) => {
      if (!cancelled) {
        setVapidConfigured(Boolean(key));
      }
    });

    const optedOut =
      optedOutOverride?.uid === user.uid
        ? optedOutOverride.optedOut
        : readDevicePushOptOut(user.uid);
    if (optedOut) {
      return () => {
        cancelled = true;
      };
    }

    const syncPushSubscription = () => {
      if (
        typeof window !== 'undefined' &&
        'Notification' in window &&
        Notification.permission === 'granted'
      ) {
        void verifyStoredPushSubscriptionForUser(user.uid).then((verified) => {
          if (!cancelled) {
            setVerifiedCheckDoneForUid(user.uid);
            setVerifiedForUid(verified ? user.uid : null);
          }
        });
      }
    };

    syncPushSubscription();

    const handleVisibleSync = () => {
      if (document.visibilityState === 'visible') {
        syncPushSubscription();
      }
    };
    window.addEventListener('online', syncPushSubscription);
    window.addEventListener('focus', syncPushSubscription);
    document.addEventListener('visibilitychange', handleVisibleSync);

    const hasServiceWorker =
      typeof navigator !== 'undefined' && 'serviceWorker' in navigator;
    if (hasServiceWorker) {
      void navigator.serviceWorker
        .getRegistrations()
        .then((regs) => {
          if (cancelled || regs.length === 0) return;
          return navigator.serviceWorker.ready.then(() => {
            if (!cancelled) syncPushSubscription();
          });
        })
        .catch(() => undefined);
      navigator.serviceWorker.addEventListener(
        'controllerchange',
        syncPushSubscription
      );
    }

    return () => {
      cancelled = true;
      window.removeEventListener('online', syncPushSubscription);
      window.removeEventListener('focus', syncPushSubscription);
      document.removeEventListener('visibilitychange', handleVisibleSync);
      if (hasServiceWorker) {
        navigator.serviceWorker.removeEventListener(
          'controllerchange',
          syncPushSubscription
        );
      }
    };
  }, [capability.canShowEnableButton, user, isSuspended, permission, optedOutOverride]);

  const enableNotifications = useCallback(async (): Promise<boolean> => {
    if (!user || isSuspended || !capability.canShowEnableButton) {
      return false;
    }
    if (enabling) return false;
    setErrorMessage(null);
    writeDevicePushOptOut(user.uid, false);
    setOptedOutOverride({ uid: user.uid, optedOut: false });

    if (typeof window === 'undefined' || !('Notification' in window)) {
      setErrorMessage('Browser notifications are not supported on this device.');
      return false;
    }

    const currentPermission = Notification.permission;
    setPermission(currentPermission);

    // Never repeatedly prompt users who already blocked notifications
    if (currentPermission === 'denied') {
      return false;
    }

    setEnabling(true);
    try {
      let resolvedPermission: NotificationPermission = currentPermission;
      if (currentPermission === 'default') {
        const promptPromise = new Promise<NotificationPermission>(
          (resolve, reject) => {
            try {
              const maybePromise = Notification.requestPermission((cbResult) => {
                resolve(cbResult);
              });
              if (
                maybePromise &&
                typeof (maybePromise as Promise<NotificationPermission>).then ===
                  'function'
              ) {
                void (maybePromise as Promise<NotificationPermission>).then(
                  resolve,
                  reject
                );
              }
            } catch (err) {
              reject(err);
            }
          }
        );

        resolvedPermission = await withTimeout(
          promptPromise,
          12000,
          isEmbeddedIframeContext()
            ? 'Notification prompts cannot appear inside a preview frame. Open this app directly in a full Chrome tab and tap Allow Notifications.'
            : 'Browser did not show the notification prompt in time. Check Chrome site settings and allow notifications.'
        );
        setPermission(resolvedPermission);
      }

      if (resolvedPermission !== 'granted') {
        setVerifiedCheckDoneForUid(user.uid);
        setVerifiedForUid(null);
        if (resolvedPermission === 'default') {
          setErrorMessage(
            isEmbeddedIframeContext()
              ? 'Chrome blocked the notification popup inside this preview window. Open this website directly in its own Chrome tab to allow background notifications.'
              : 'Notification permission prompt was closed before allowing. Tap Allow Notifications again and choose Allow.'
          );
        }
        return false;
      }

      const configuredKey = await fetchConfiguredVapidPublicKey().catch(
        () => null
      );
      setVapidConfigured(Boolean(configuredKey));
      if (!configuredKey) {
        setVerifiedCheckDoneForUid(user.uid);
        setVerifiedForUid(null);
        setErrorMessage(
          'Browser notifications are allowed. Closed-browser background alerts will activate once server Web Push keys are added to your deployment.'
        );
        return false;
      }

      await subscribeDeviceToWebPush(user.uid, configuredKey);
      setVerifiedCheckDoneForUid(user.uid);
      setVerifiedForUid(user.uid);
      setVapidConfigured(true);
      return true;
    } catch (err) {
      setVerifiedCheckDoneForUid(user.uid);
      setVerifiedForUid(null);
      const message =
        err instanceof Error && err.message
          ? err.message
          : 'Unable to activate push notifications on this device right now.';
      setErrorMessage(message);
      return false;
    } finally {
      setEnabling(false);
    }
  }, [user, isSuspended, capability.canShowEnableButton, enabling]);

  const disableNotifications = useCallback(async (): Promise<void> => {
    if (!user) return;
    setErrorMessage(null);
    writeDevicePushOptOut(user.uid, true);
    setOptedOutOverride({ uid: user.uid, optedOut: true });
    await disableCurrentDevicePushSubscription(user.uid, { markOptedOut: true });
    setVerifiedCheckDoneForUid(user.uid);
    setVerifiedForUid(null);
  }, [user]);

  const clearError = useCallback(() => {
    setErrorMessage(null);
  }, []);

  const isOptedOut = Boolean(
    user &&
      (optedOutOverride?.uid === user.uid
        ? optedOutOverride.optedOut
        : readDevicePushOptOut(user.uid))
  );

  const hasLocalDeviceMarker = Boolean(
    user && (readSyncedPushMarker(user.uid) || readPendingPushSyncMarker(user.uid))
  );

  const isSubscribedForUser = Boolean(
    user &&
      !isSuspended &&
      !isOptedOut &&
      capability.canShowEnableButton &&
      permission === 'granted' &&
      (verifiedForUid === user.uid ||
        (verifiedCheckDoneForUid !== user.uid && hasLocalDeviceMarker))
  );

  const status = resolveWebPushUiStatus({
    isSignedIn: Boolean(user),
    isSuspended,
    capability,
    permission,
    vapidConfigured,
    enabling,
    isSubscribedForUser,
    isOptedOut,
  });

  return {
    capability,
    status,
    permission,
    vapidConfigured,
    errorMessage,
    enableNotifications,
    disableNotifications,
    clearError,
  };
}

