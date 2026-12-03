import type { NotificationItem } from '../types/database';
import type { ActiveRoute } from '../types/platform';
import { extractActorUsernameFromNotification } from './followRelations';
import { resolveNotificationDestination } from './notifications';

export interface NotificationPreloadTargets {
  usernames: string[];
  postIds: string[];
  anonPostIds: string[];
  updateIds: string[];
  listingIds: string[];
  eventIds: string[];
  opportunityIds: string[];
  routes: Set<ActiveRoute>;
}

export function normalizePreloadUsername(
  raw: string | null | undefined
): string | null {
  if (typeof raw !== 'string') return null;
  const cleaned = raw.trim().replace(/^@+/, '').toLowerCase();
  if (!cleaned || !/^[a-z0-9_]+$/.test(cleaned)) {
    return null;
  }
  return cleaned;
}

export function dedupePreloadUsernames(
  usernames: readonly (string | null | undefined)[],
  maxCount = 40
): string[] {
  const cap = Math.max(0, Math.floor(maxCount));
  if (cap === 0) return [];
  const seen = new Set<string>();
  const out: string[] = [];
  for (const raw of usernames) {
    if (out.length >= cap) break;
    const normalized = normalizePreloadUsername(raw);
    if (!normalized || seen.has(normalized)) continue;
    seen.add(normalized);
    out.push(normalized);
  }
  return out;
}

export function dedupePreloadIds(
  ids: readonly (string | null | undefined)[],
  maxCount = 20
): string[] {
  const cap = Math.max(0, Math.floor(maxCount));
  if (cap === 0) return [];
  const seen = new Set<string>();
  const out: string[] = [];
  for (const raw of ids) {
    if (out.length >= cap) break;
    if (typeof raw !== 'string') continue;
    const clean = raw.trim();
    if (!clean || seen.has(clean)) continue;
    seen.add(clean);
    out.push(clean);
  }
  return out;
}

export function extractNotificationPreloadTargets(
  notifications: readonly NotificationItem[],
  maxNotifications = 15
): NotificationPreloadTargets {
  const sorted = [...notifications].sort((a, b) => {
    if (a.isRead !== b.isRead) return a.isRead ? 1 : -1;
    return 0;
  });

  const rawUsernames: string[] = [];
  const rawPostIds: string[] = [];
  const rawAnonPostIds: string[] = [];
  const rawUpdateIds: string[] = [];
  const rawListingIds: string[] = [];
  const rawEventIds: string[] = [];
  const rawOpportunityIds: string[] = [];
  const routes = new Set<ActiveRoute>();

  for (const item of sorted.slice(0, Math.max(0, maxNotifications))) {
    const actor = extractActorUsernameFromNotification(item);
    if (actor) {
      rawUsernames.push(actor);
    }
    const dest = resolveNotificationDestination(item);
    if (!dest) continue;
    routes.add(dest.route);

    if (dest.options.username) {
      rawUsernames.push(dest.options.username);
    }
    if (dest.options.postId) {
      if (dest.route === 'updates') {
        rawUpdateIds.push(dest.options.postId);
      } else if (dest.route === 'anonymous') {
        rawAnonPostIds.push(dest.options.postId);
      } else {
        rawPostIds.push(dest.options.postId);
      }
    }
    if (dest.options.listingId) {
      rawListingIds.push(dest.options.listingId);
    }
    if (dest.options.eventId) {
      rawEventIds.push(dest.options.eventId);
    }
    if (dest.options.opportunityId) {
      rawOpportunityIds.push(dest.options.opportunityId);
    }
  }

  return {
    usernames: dedupePreloadUsernames(rawUsernames, 20),
    postIds: dedupePreloadIds(rawPostIds, 10),
    anonPostIds: dedupePreloadIds(rawAnonPostIds, 8),
    updateIds: dedupePreloadIds(rawUpdateIds, 8),
    listingIds: dedupePreloadIds(rawListingIds, 10),
    eventIds: dedupePreloadIds(rawEventIds, 10),
    opportunityIds: dedupePreloadIds(rawOpportunityIds, 10),
    routes,
  };
}

export function shouldRunBackgroundPreload(input: {
  isOnline?: boolean;
  isVisible?: boolean;
}): boolean {
  if (input.isOnline === false) return false;
  if (input.isVisible === false) return false;
  return true;
}

export function computePreloadBatchConcurrency(input: {
  isConstrained: boolean;
  isDataSaver: boolean;
}): number {
  if (input.isDataSaver || input.isConstrained) return 2;
  return 3;
}
