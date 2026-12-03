import assert from 'node:assert/strict';
import test from 'node:test';
import type { NotificationItem } from '../types/database';
import {
  computePreloadBatchConcurrency,
  dedupePreloadUsernames,
  extractNotificationPreloadTargets,
  normalizePreloadUsername,
  shouldRunBackgroundPreload,
} from './backgroundPreloadHelpers';

test('normalizePreloadUsername strips @, trims, lowercases, and rejects invalid chars', () => {
  assert.equal(normalizePreloadUsername('  @LASUED_Admin '), 'lasued_admin');
  assert.equal(normalizePreloadUsername('john.doe'), null);
  assert.equal(normalizePreloadUsername('   '), null);
  assert.equal(normalizePreloadUsername(null), null);
});

test('dedupePreloadUsernames deduplicates and caps at 40 friend profiles', () => {
  const input: string[] = [];
  for (let i = 0; i < 65; i += 1) {
    input.push(`@Friend_${i}`);
    input.push(`friend_${i}`);
  }
  const result = dedupePreloadUsernames(input, 40);
  assert.equal(result.length, 40);
  assert.equal(result[0], 'friend_0');
  assert.equal(result[39], 'friend_39');
});

test('extractNotificationPreloadTargets prioritizes unread items and extracts actors and targets', () => {
  const notifications: NotificationItem[] = [
    {
      id: 'n1',
      recipientUid: 'u1',
      eventType: 'reaction',
      title: 'Liked your post',
      body: '@adeola liked your post',
      isRead: true,
      actorUsername: 'adeola',
      targetPath: '/?view=profile&username=adeola&postId=post_old',
      createdAt: Date.now() - 10_000,
    },
    {
      id: 'n2',
      recipientUid: 'u1',
      eventType: 'comment',
      title: 'New comment',
      body: '@bola commented on your post',
      isRead: false,
      actorUsername: 'Bola',
      targetPath: '/?view=for-you&postId=post_unread',
      createdAt: Date.now() - 5_000,
    },
    {
      id: 'n3',
      recipientUid: 'u1',
      eventType: 'marketplace_approved',
      title: 'Listing live',
      body: 'Approved',
      isRead: false,
      targetPath: '/?view=marketplace&listingId=lst_1',
      createdAt: Date.now() - 4_000,
    },
    {
      id: 'n4',
      recipientUid: 'u1',
      eventType: 'anonymous_reply',
      title: 'Anonymous reply',
      body: 'Someone replied',
      isRead: false,
      targetPath: '/?view=anonymous&postId=anon_1',
      createdAt: Date.now() - 3_000,
    },
    {
      id: 'n5',
      recipientUid: 'u1',
      eventType: 'new_event',
      title: 'New event',
      body: 'Join us',
      isRead: false,
      targetPath: '/?view=upcoming-events&eventId=evt_1',
      createdAt: Date.now() - 2_000,
    },
    {
      id: 'n6',
      recipientUid: 'u1',
      eventType: 'new_opportunity',
      title: 'Grant',
      body: 'Apply',
      isRead: false,
      targetPath: '/?view=opportunities&opportunityId=opp_1',
      createdAt: Date.now() - 1_000,
    },
  ];

  const targets = extractNotificationPreloadTargets(notifications, 15);
  assert.equal(targets.usernames[0], 'bola');
  assert.ok(targets.usernames.includes('adeola'));
  assert.ok(targets.postIds.includes('post_unread'));
  assert.ok(targets.postIds.includes('post_old'));
  assert.ok(targets.anonPostIds.includes('anon_1'));
  assert.ok(targets.listingIds.includes('lst_1'));
  assert.ok(targets.eventIds.includes('evt_1'));
  assert.ok(targets.opportunityIds.includes('opp_1'));
  assert.ok(targets.routes.has('marketplace'));
  assert.ok(targets.routes.has('anonymous'));
});

test('shouldRunBackgroundPreload pauses when offline or hidden', () => {
  assert.equal(shouldRunBackgroundPreload({ isOnline: true, isVisible: true }), true);
  assert.equal(shouldRunBackgroundPreload({ isOnline: false, isVisible: true }), false);
  assert.equal(shouldRunBackgroundPreload({ isOnline: true, isVisible: false }), false);
});

test('computePreloadBatchConcurrency reduces concurrency on constrained or data-saver connections', () => {
  assert.equal(computePreloadBatchConcurrency({ isConstrained: false, isDataSaver: false }), 3);
  assert.equal(computePreloadBatchConcurrency({ isConstrained: true, isDataSaver: false }), 2);
  assert.equal(computePreloadBatchConcurrency({ isConstrained: false, isDataSaver: true }), 2);
});
