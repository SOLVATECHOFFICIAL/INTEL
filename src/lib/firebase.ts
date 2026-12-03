import { getApp, getApps, initializeApp } from 'firebase/app';
import { getAuth, type User } from 'firebase/auth';
import { getDatabase, type Database } from 'firebase/database';
import {
  doc,
  enableNetwork,
  getDocFromServer,
  getFirestore,
  initializeFirestore,
  memoryLocalCache,
  persistentLocalCache,
  persistentMultipleTabManager,
  persistentSingleTabManager,
} from 'firebase/firestore';
import firebaseConfig from '../../firebase-applet-config.json';
import { COLLECTION_NAMES } from '../types/database';
import {
  hasValidFirebaseConfig,
  isTransientFirestoreConnectionError,
  runWithFirestoreConnectionRetry,
} from '../utils/firestoreRetry';

export enum OperationType {
  CREATE = 'create',
  UPDATE = 'update',
  DELETE = 'delete',
  LIST = 'list',
  GET = 'get',
  WRITE = 'write',
}

export interface FirestoreErrorInfo {
  error: string;
  operationType: OperationType;
  path: string | null;
  authInfo: {
    userId?: string | null;
    email?: string | null;
    emailVerified?: boolean | null;
    isAnonymous?: boolean | null;
    tenantId?: string | null;
    providerInfo?: {
      providerId?: string | null;
      email?: string | null;
    }[];
  };
}

function readOptionalClientEnv(name: string): string | undefined {
  try {
    const env = (
      import.meta as unknown as { env?: Record<string, string | undefined> }
    ).env;
    const raw = env?.[name];
    return typeof raw === 'string' && raw.trim() ? raw.trim() : undefined;
  } catch {
    return undefined;
  }
}

const resolvedFirebaseConfig = {
  ...firebaseConfig,
  projectId:
    readOptionalClientEnv('VITE_FIREBASE_PROJECT_ID') ?? firebaseConfig.projectId,
  appId: readOptionalClientEnv('VITE_FIREBASE_APP_ID') ?? firebaseConfig.appId,
  apiKey: readOptionalClientEnv('VITE_FIREBASE_API_KEY') ?? firebaseConfig.apiKey,
  authDomain:
    readOptionalClientEnv('VITE_FIREBASE_AUTH_DOMAIN') ?? firebaseConfig.authDomain,
  firestoreDatabaseId:
    readOptionalClientEnv('VITE_FIREBASE_FIRESTORE_DATABASE_ID') ??
    firebaseConfig.firestoreDatabaseId,
  storageBucket:
    readOptionalClientEnv('VITE_FIREBASE_STORAGE_BUCKET') ??
    firebaseConfig.storageBucket,
  messagingSenderId:
    readOptionalClientEnv('VITE_FIREBASE_MESSAGING_SENDER_ID') ??
    firebaseConfig.messagingSenderId,
  databaseURL:
    readOptionalClientEnv('VITE_FIREBASE_DATABASE_URL') ??
    (firebaseConfig as { databaseURL?: string }).databaseURL,
};

const app = getApps().length ? getApp() : initializeApp(resolvedFirebaseConfig);

const configuredFirestoreDbId =
  resolvedFirebaseConfig.firestoreDatabaseId &&
  resolvedFirebaseConfig.firestoreDatabaseId !== '(default)'
    ? resolvedFirebaseConfig.firestoreDatabaseId
    : undefined;

const configuredDatabaseUrl =
  typeof resolvedFirebaseConfig.databaseURL === 'string' &&
  resolvedFirebaseConfig.databaseURL.trim()
    ? resolvedFirebaseConfig.databaseURL.trim()
    : undefined;

function createFirestoreClient() {
  try {
    return initializeFirestore(
      app,
      {
        experimentalAutoDetectLongPolling: true,
        localCache: persistentLocalCache({
          tabManager: persistentMultipleTabManager(),
        }),
      },
      configuredFirestoreDbId
    );
  } catch {
    try {
      return initializeFirestore(
        app,
        {
          experimentalAutoDetectLongPolling: true,
          localCache: persistentLocalCache({
            tabManager: persistentSingleTabManager({ forceOwnership: false }),
          }),
        },
        configuredFirestoreDbId
      );
    } catch {
      try {
        return initializeFirestore(
          app,
          {
            experimentalAutoDetectLongPolling: true,
            localCache: memoryLocalCache(),
          },
          configuredFirestoreDbId
        );
      } catch {
        return configuredFirestoreDbId
          ? getFirestore(app, configuredFirestoreDbId)
          : getFirestore(app);
      }
    }
  }
}

function createRealtimeDatabaseClient(): Database | null {
  if (!configuredDatabaseUrl) {
    return null;
  }
  try {
    return getDatabase(app, configuredDatabaseUrl);
  } catch {
    return null;
  }
}

export const db = createFirestoreClient();
export const auth = getAuth(app);
export const rtdb = createRealtimeDatabaseClient();

export async function refreshAuthSessionToken(
  expectedUid?: string
): Promise<boolean> {
  const activeUser = auth.currentUser;
  if (!activeUser) {
    return false;
  }
  if (expectedUid && activeUser.uid !== expectedUid) {
    return false;
  }
  try {
    await activeUser.reload();
    await activeUser.getIdToken(true);
    return true;
  } catch {
    return false;
  }
}

export async function ensureVerifiedEmailTokenClaim(
  user: User | null
): Promise<void> {
  if (!user || !user.emailVerified) {
    return;
  }
  try {
    const tokenResult = await user.getIdTokenResult();
    if (tokenResult.claims?.email_verified !== true) {
      await user.getIdToken(true);
    }
  } catch {
    // Best-effort token freshness check
  }
}

export const FIREBASE_RUNTIME_INFO = {
  projectId: resolvedFirebaseConfig.projectId,
  firestoreDatabaseId: resolvedFirebaseConfig.firestoreDatabaseId,
  authDomain: resolvedFirebaseConfig.authDomain,
  databaseURL: resolvedFirebaseConfig.databaseURL ?? '',
} as const;

export function handleFirestoreError(
  error: unknown,
  operationType: OperationType,
  path: string | null
): never {
  const errInfo: FirestoreErrorInfo = {
    error: error instanceof Error ? error.message : String(error),
    authInfo: {
      userId: auth.currentUser?.uid,
      email: auth.currentUser?.email,
      emailVerified: auth.currentUser?.emailVerified,
      isAnonymous: auth.currentUser?.isAnonymous,
      tenantId: auth.currentUser?.tenantId,
      providerInfo:
        auth.currentUser?.providerData?.map((provider) => ({
          providerId: provider.providerId,
          email: provider.email,
        })) || [],
    },
    operationType,
    path,
  };

  console.error('Firestore Error: ', JSON.stringify(errInfo));
  throw new Error(JSON.stringify(errInfo));
}

export interface ConnectionCheckResult {
  connected: boolean;
  offlineError?: string;
}

export async function testConnection(): Promise<ConnectionCheckResult> {
  if (!hasValidFirebaseConfig(resolvedFirebaseConfig)) {
    console.error('Please check your Firebase configuration.');
    return {
      connected: false,
      offlineError: 'Please check your Firebase configuration.',
    };
  }

  if (typeof navigator !== 'undefined' && navigator.onLine === false) {
    return {
      connected: false,
      offlineError: 'Your device appears to be offline right now.',
    };
  }

  let attempt = 0;
  try {
    await runWithFirestoreConnectionRetry(
      async () => {
        attempt += 1;
        if (attempt > 1) {
          await enableNetwork(db).catch(() => undefined);
        }
        return getDocFromServer(
          doc(db, COLLECTION_NAMES.platformSettings, 'global')
        );
      },
      { maxAttempts: 3, baseDelayMs: 600 }
    );
    return { connected: true };
  } catch (error) {
    if (isTransientFirestoreConnectionError(error)) {
      return {
        connected: false,
        offlineError: 'Unable to reach Firestore right now.',
      };
    }
    return { connected: true };
  }
}

export async function reconnectFirestoreNetwork(): Promise<ConnectionCheckResult> {
  if (typeof navigator !== 'undefined' && navigator.onLine === false) {
    return {
      connected: false,
      offlineError: 'Your device appears to be offline right now.',
    };
  }
  await enableNetwork(db).catch(() => undefined);
  return testConnection();
}
