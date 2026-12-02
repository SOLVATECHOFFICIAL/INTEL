import test from 'node:test';
import assert from 'node:assert/strict';
import {
  PRESENCE_HEARTBEAT_INTERVAL_MS,
  PRESENCE_ONLINE_WINDOW_MS,
  PRESENCE_SCAN_INTERVAL_MS,
  buildFirestoreOfflinePresenceCommitRequest,
  calibrateServerClockFromHttpDateHeader,
  formatUserPresenceStatus,
  getCalibratedPresenceNowMs,
  isUserCurrentlyOnline,
  mergeRtdbAndFirestorePresence,
  setPresenceServerClockOffsetMs,
  shouldApplyServerClockCalibration,
} from './presence';

const NOW = Date.UTC(2026, 10, 28, 14, 30, 0);

test('isUserCurrentlyOnline requires showOnlineStatus !== false, isOnline === true, and fresh lastSeenAt', () => {
  assert.equal(
    isUserCurrentlyOnline(
      { isOnline: true, lastSeenAt: NOW - 15_000, showOnlineStatus: true },
      NOW
    ),
    true
  );

  // Undefined showOnlineStatus defaults to visible
  assert.equal(
    isUserCurrentlyOnline({ isOnline: true, lastSeenAt: NOW - 5_000 }, NOW),
    true
  );

  // Privacy opt-out hides online status
  assert.equal(
    isUserCurrentlyOnline(
      { isOnline: true, lastSeenAt: NOW - 5_000, showOnlineStatus: false },
      NOW
    ),
    false
  );

  // Explicit offline overrides fresh timestamp
  assert.equal(
    isUserCurrentlyOnline(
      { isOnline: false, lastSeenAt: NOW - 5_000, showOnlineStatus: true },
      NOW
    ),
    false
  );

  // Stale heartbeat (e.g. crashed tab > 90s ago) automatically falls back to offline
  assert.equal(
    isUserCurrentlyOnline(
      {
        isOnline: true,
        lastSeenAt: NOW - PRESENCE_ONLINE_WINDOW_MS - 1_000,
        showOnlineStatus: true,
      },
      NOW
    ),
    false
  );
});

test('formatUserPresenceStatus supports Firestore-style Timestamp objects and formats relative buckets', () => {
  const firestoreTimestampLike = {
    toMillis: () => NOW - 10_000,
  };
  const onlineRes = formatUserPresenceStatus(
    { isOnline: true, lastSeenAt: firestoreTimestampLike },
    NOW
  );
  assert.equal(onlineRes.state, 'online');
  assert.equal(onlineRes.label, 'Online');
  assert.equal(onlineRes.shortLabel, 'Online');

  const justNowRes = formatUserPresenceStatus(
    { isOnline: false, lastSeenAt: NOW - 30_000 },
    NOW
  );
  assert.equal(justNowRes.state, 'recent');
  assert.match(justNowRes.label, /^Offline · Last seen just now/);

  const minsRes = formatUserPresenceStatus(
    { isOnline: false, lastSeenAt: NOW - 14 * 60_000 },
    NOW
  );
  assert.equal(minsRes.state, 'recent');
  assert.match(minsRes.label, /^Offline · Last seen 14m ago/);

  const hoursRes = formatUserPresenceStatus(
    { isOnline: false, lastSeenAt: NOW - 3 * 60 * 60_000 },
    NOW
  );
  assert.equal(hoursRes.state, 'offline');
  assert.match(hoursRes.label, /^Offline · Last seen today at /);

  const hiddenRes = formatUserPresenceStatus(
    { isOnline: true, lastSeenAt: NOW - 2_000, showOnlineStatus: false },
    NOW
  );
  assert.equal(hiddenRes.state, 'hidden');
  assert.equal(hiddenRes.label, '');

  const noTimestampRes = formatUserPresenceStatus(
    { isOnline: false, showOnlineStatus: true },
    NOW
  );
  assert.equal(noTimestampRes.state, 'offline');
  assert.equal(noTimestampRes.label, 'Offline');
  assert.equal(noTimestampRes.shortLabel, 'Offline');
});

test('presence uses 2-second scan interval and calibrates against client clock skew', () => {
  assert.equal(PRESENCE_SCAN_INTERVAL_MS, 2_000);

  // Reset clock offset cleanly before and after test
  setPresenceServerClockOffsetMs(0);
  const clientNowBefore = Date.now();
  const skewedOffsetMs = -120_000; // Phone clock 2 minutes ahead of server
  setPresenceServerClockOffsetMs(skewedOffsetMs);

  try {
    const calibrated = getCalibratedPresenceNowMs();
    assert.ok(
      calibrated <= Date.now() + skewedOffsetMs + 50 &&
        calibrated >= clientNowBefore + skewedOffsetMs - 50
    );
    const serverLastSeenMs = clientNowBefore + skewedOffsetMs - 10_000;
    assert.equal(
      isUserCurrentlyOnline({
        isOnline: true,
        lastSeenAt: serverLastSeenMs,
        showOnlineStatus: true,
      }),
      true
    );
  } finally {
    setPresenceServerClockOffsetMs(0);
  }
});

test('shouldApplyServerClockCalibration rejects other users profiles, cached reads, pending writes, and stale echoes', () => {
  assert.equal(PRESENCE_ONLINE_WINDOW_MS, 90_000);
  assert.equal(PRESENCE_HEARTBEAT_INTERVAL_MS, 12_000);
  const now = 1_700_000_000_000;

  assert.equal(
    shouldApplyServerClockCalibration({
      isSelfDoc: true,
      hasPendingWrites: false,
      fromCache: false,
      lastSelfWriteLocalMs: now - 1_200,
      serverMs: now - 500,
      localNowMs: now,
    }),
    true
  );

  // Other user's profile (e.g. offline 3 hours ago) must never skew local clock
  assert.equal(
    shouldApplyServerClockCalibration({
      isSelfDoc: false,
      hasPendingWrites: false,
      fromCache: false,
      lastSelfWriteLocalMs: now - 1_200,
      serverMs: now - 3 * 60 * 60_000,
      localNowMs: now,
    }),
    false
  );

  // Local optimistic pending writes and cached snapshots must not calibrate clock
  assert.equal(
    shouldApplyServerClockCalibration({
      isSelfDoc: true,
      hasPendingWrites: true,
      fromCache: false,
      lastSelfWriteLocalMs: now - 500,
      serverMs: now,
      localNowMs: now,
    }),
    false
  );
  assert.equal(
    shouldApplyServerClockCalibration({
      isSelfDoc: true,
      hasPendingWrites: false,
      fromCache: true,
      lastSelfWriteLocalMs: now - 500,
      serverMs: now,
      localNowMs: now,
    }),
    false
  );

  // Echoes long after our write should be ignored
  assert.equal(
    shouldApplyServerClockCalibration({
      isSelfDoc: true,
      hasPendingWrites: false,
      fromCache: false,
      lastSelfWriteLocalMs: now - 25_000,
      serverMs: now - 25_000,
      localNowMs: now,
    }),
    false
  );
});

test('buildFirestoreOfflinePresenceCommitRequest creates keepalive commit with REQUEST_TIME transforms', () => {
  assert.equal(
    buildFirestoreOfflinePresenceCommitRequest({
      projectId: 'lasued-intel',
      uid: '',
      idToken: 'tok',
    }),
    null
  );

  const req = buildFirestoreOfflinePresenceCommitRequest({
    projectId: 'lasued-intel',
    firestoreDatabaseId: '(default)',
    uid: 'user_abc_123',
    idToken: 'header.payload.sig',
  });
  assert.ok(req);
  assert.equal(
    req.url,
    'https://firestore.googleapis.com/v1/projects/lasued-intel/databases/(default)/documents:commit'
  );
  assert.equal(req.init.method, 'POST');
  assert.equal(req.init.keepalive, true);
  assert.deepEqual(req.init.headers, {
    'Content-Type': 'application/json',
    Authorization: 'Bearer header.payload.sig',
  });

  const parsed = JSON.parse(String(req.init.body)) as {
    writes: Array<{
      update: { name: string; fields: { isOnline: { booleanValue: boolean } } };
      updateMask: { fieldPaths: string[] };
      updateTransforms: Array<{ fieldPath: string; setToServerValue: string }>;
    }>;
  };
  assert.equal(parsed.writes.length, 1);
  assert.equal(
    parsed.writes[0].update.name,
    'projects/lasued-intel/databases/(default)/documents/users/user_abc_123'
  );
  assert.equal(parsed.writes[0].update.fields.isOnline.booleanValue, false);
  assert.deepEqual(parsed.writes[0].updateMask.fieldPaths, ['isOnline']);
  assert.deepEqual(parsed.writes[0].updateTransforms, [
    { fieldPath: 'lastSeenAt', setToServerValue: 'REQUEST_TIME' },
    { fieldPath: 'updatedAt', setToServerValue: 'REQUEST_TIME' },
  ]);
});

test('calibrateServerClockFromHttpDateHeader calibrates clock skew from valid HTTP Date header and ignores invalid input', () => {
  setPresenceServerClockOffsetMs(0);
  try {
    const baseMs = Date.now();
    assert.equal(calibrateServerClockFromHttpDateHeader(null, baseMs), false);
    assert.equal(calibrateServerClockFromHttpDateHeader('not-a-date', baseMs), false);

    // Simulate device clock 2 minutes ahead of server UTC
    const serverDateHeader = new Date(baseMs - 120_000).toUTCString();
    assert.equal(calibrateServerClockFromHttpDateHeader(serverDateHeader, baseMs), true);

    const serverWrittenMs = baseMs - 130_000; // 10s ago on server
    assert.equal(
      isUserCurrentlyOnline({
        isOnline: true,
        lastSeenAt: serverWrittenMs,
        showOnlineStatus: true,
      }),
      true
    );
  } finally {
    setPresenceServerClockOffsetMs(0);
  }
});

test('mergeRtdbAndFirestorePresence prioritizes live RTDB socket status and instant onDisconnect offline while respecting privacy', () => {
  const fsStaleOnline = {
    isOnline: true,
    lastSeenAt: NOW - 15_000,
    showOnlineStatus: true,
  };

  // Instant RTDB onDisconnect offline overrides stale Firestore isOnline=true
  const mergedOffline = mergeRtdbAndFirestorePresence(
    { online: false, lastSeen: NOW - 2_000 },
    fsStaleOnline
  );
  assert.equal(isUserCurrentlyOnline(mergedOffline, NOW), false);
  const formattedOffline = formatUserPresenceStatus(mergedOffline, NOW);
  assert.equal(formattedOffline.state, 'recent');
  assert.match(formattedOffline.label, /^Offline · Last seen just now/);

  // Live RTDB socket connection stays Online even if connect timestamp is >90s old
  const mergedLive = mergeRtdbAndFirestorePresence(
    { online: true, lastSeen: NOW - 180_000 },
    { isOnline: false, lastSeenAt: NOW - 200_000, showOnlineStatus: true }
  );
  assert.equal(isUserCurrentlyOnline(mergedLive, NOW), true);
  assert.equal(formatUserPresenceStatus(mergedLive, NOW).state, 'online');

  // Privacy opt-out hides presence regardless of RTDB status
  const mergedHidden = mergeRtdbAndFirestorePresence(
    { online: true, lastSeen: NOW },
    { isOnline: true, lastSeenAt: NOW, showOnlineStatus: false }
  );
  assert.equal(isUserCurrentlyOnline(mergedHidden, NOW), false);
  assert.equal(formatUserPresenceStatus(mergedHidden, NOW).state, 'hidden');

  // Missing RTDB entry gracefully falls back to Firestore profile
  assert.deepEqual(mergeRtdbAndFirestorePresence(null, fsStaleOnline), fsStaleOnline);
});
