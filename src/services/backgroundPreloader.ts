import type {
  NotificationItem,
  PublicProfileProjection,
} from '../types/database';
import type { ActiveRoute, FeedTabId } from '../types/platform';
import {
  subscribeCacheMutations,
  type CacheMutationEvent,
} from './cacheInvalidation';
import {
  getHomeFeedSessionSnapshot,
  hydrateHomeFeedSnapshot,
  saveHomeFeedSessionSnapshot,
  getAnonymousFeedSessionSnapshot,
  hydrateAnonymousFeedSnapshot,
  saveAnonymousFeedSessionSnapshot,
} from './feedSessionCache';
import {
  fetchCommunityFeedPage,
  fetchMemberProfileBundleByUsername,
  fetchPrivateUserData,
  fetchPublicAnonymousFeedPage,
} from './firestoreFoundation';
import {
  fetchMarketplaceListingById,
  fetchMarketplaceSellersMap,
  fetchMyMarketplaceListings,
  fetchPublicMarketplaceListings,
  fetchTrustedCircleDirectory,
} from './governance';
import { fetchCampusEventById, fetchPublishedCampusEvents } from './events';
import {
  fetchOpportunityById,
  fetchPublishedOpportunities,
} from './adminDashboard';
import {
  fetchOfficialUpdatesPage,
  fetchSingleOfficialUpdate,
} from './adminUpdates';
import {
  getAdminUpdatesSnapshot,
  getEventsSessionSnapshot,
  getMarketplaceSessionSnapshot,
  getOpportunitiesSessionSnapshot,
  getProfileSessionSnapshot,
  getTrustedCircleSnapshot,
  hydrateEventsSnapshot,
  hydrateMarketplaceSnapshot,
  hydrateOpportunitiesSnapshot,
  hydrateProfileSnapshot,
  hydrateTrustedCircleSnapshot,
  saveAdminUpdatesSnapshot,
  saveEventsSessionSnapshot,
  saveMarketplaceSessionSnapshot,
  saveOpportunitiesSessionSnapshot,
  saveProfileSessionSnapshot,
  saveTrustedCircleSnapshot,
  type ProfileSessionSnapshot,
} from './navigationStateCache';
import {
  fetchSinglePublishedAnonymousPost,
  fetchSinglePublishedPostWithAuthor,
  fetchViewerInteractionSnapshot,
} from './socialPosts';
import {
  fetchSearchSuggestionSeed,
  getCachedSuggestionSeedSnapshot,
  hydrateSearchSuggestionSeed,
} from './searchDiscovery';
import { prefetchMediaImagesPriority } from './mediaStorage';
import { isConstrainedDeviceOrNetwork } from '../utils/cacheSync';
import { isDataSaverConnection } from '../utils/mediaCache';
import {
  computePreloadBatchConcurrency,
  dedupePreloadUsernames,
  extractNotificationPreloadTargets,
  normalizePreloadUsername,
  shouldRunBackgroundPreload,
} from '../utils/backgroundPreloadHelpers';
import {
  isLazyPreloadableRoute,
  preloadAdjacentRouteModules,
  type LazyPreloadableRoute,
} from '../utils/routePreload';

type PreloadPriority = 'high' | 'normal' | 'low';

interface QueuedTask {
  key: string;
  priority: PreloadPriority;
  run: () => Promise<void>;
}

const PRELOAD_FRESH_TTL_MS = 60_000;
const PROFILE_PRELOAD_TTL_MS = 75_000;

const highQueue: QueuedTask[] = [];
const normalQueue: QueuedTask[] = [];
const lowQueue: QueuedTask[] = [];
const queuedKeys = new Set<string>();
const inFlightKeys = new Set<string>();
const completedAtByKey = new Map<string, number>();

let activeWorkers = 0;
let queueDrainScheduled = false;
let lastKnownViewerKey = 'guest';

function getViewerKey(viewerUid: string | null | undefined): string {
  return viewerUid && viewerUid.trim() ? viewerUid.trim() : 'guest';
}

function canExecuteNetworkPreload(): boolean {
  const isOnline =
    typeof navigator === 'undefined' ? true : navigator.onLine !== false;
  const isVisible =
    typeof document === 'undefined'
      ? true
      : document.visibilityState !== 'hidden';
  return shouldRunBackgroundPreload({ isOnline, isVisible });
}

function isKeyFresh(key: string, ttlMs = PRELOAD_FRESH_TTL_MS): boolean {
  const ts = completedAtByKey.get(key);
  if (!ts) return false;
  if (Date.now() - ts > ttlMs) {
    completedAtByKey.delete(key);
    return false;
  }
  return true;
}

function markKeyFresh(key: string): void {
  completedAtByKey.set(key, Date.now());
  if (completedAtByKey.size > 400) {
    const oldest = completedAtByKey.keys().next().value;
    if (oldest) completedAtByKey.delete(oldest);
  }
}

function invalidatePreloadKeysByPrefix(prefix: string): void {
  for (const key of Array.from(completedAtByKey.keys())) {
    if (key.startsWith(prefix)) {
      completedAtByKey.delete(key);
    }
  }
}

function popNextTask(): QueuedTask | null {
  return highQueue.shift() ?? normalQueue.shift() ?? lowQueue.shift() ?? null;
}

function scheduleQueueDrain(): void {
  if (queueDrainScheduled) return;
  queueDrainScheduled = true;
  const kick = () => {
    queueDrainScheduled = false;
    void drainQueue();
  };
  if (typeof window !== 'undefined') {
    window.setTimeout(kick, 0);
  } else {
    void Promise.resolve().then(kick);
  }
}

async function drainQueue(): Promise<void> {
  if (!canExecuteNetworkPreload()) return;

  const maxConcurrency = computePreloadBatchConcurrency({
    isConstrained: isConstrainedDeviceOrNetwork(),
    isDataSaver: isDataSaverConnection(),
  });

  while (activeWorkers < maxConcurrency) {
    if (!canExecuteNetworkPreload()) break;
    const task = popNextTask();
    if (!task) break;
    queuedKeys.delete(task.key);

    if (inFlightKeys.has(task.key)) {
      continue;
    }

    inFlightKeys.add(task.key);
    activeWorkers += 1;

    void (async () => {
      try {
        await task.run();
        markKeyFresh(task.key);
      } catch {
        // Background preloading is best-effort and must never surface errors
      } finally {
        inFlightKeys.delete(task.key);
        activeWorkers = Math.max(0, activeWorkers - 1);
        if (
          canExecuteNetworkPreload() &&
          (highQueue.length > 0 || normalQueue.length > 0 || lowQueue.length > 0)
        ) {
          scheduleQueueDrain();
        }
      }
    })();
  }
}

function enqueuePreloadTask(input: {
  key: string;
  priority: PreloadPriority;
  ttlMs?: number;
  run: () => Promise<void>;
}): void {
  if (!canExecuteNetworkPreload()) return;
  const ttl = input.ttlMs ?? PRELOAD_FRESH_TTL_MS;
  if (
    isKeyFresh(input.key, ttl) ||
    inFlightKeys.has(input.key) ||
    queuedKeys.has(input.key)
  ) {
    return;
  }

  const task: QueuedTask = {
    key: input.key,
    priority: input.priority,
    run: input.run,
  };
  queuedKeys.add(input.key);

  if (input.priority === 'high') {
    highQueue.push(task);
  } else if (input.priority === 'normal') {
    normalQueue.push(task);
  } else {
    lowQueue.push(task);
  }
  scheduleQueueDrain();
}

export function resetBackgroundPreloaderState(): void {
  highQueue.length = 0;
  normalQueue.length = 0;
  lowQueue.length = 0;
  queuedKeys.clear();
  completedAtByKey.clear();
}

// Keep freshness state synchronized with cache mutations & session switches
subscribeCacheMutations((event: CacheMutationEvent) => {
  switch (event.type) {
    case 'viewer_reset':
      resetBackgroundPreloaderState();
      break;
    case 'community_post_created':
    case 'community_post_updated':
    case 'community_post_deleted':
      invalidatePreloadKeysByPrefix('home:');
      break;
    case 'anonymous_post_created':
    case 'anonymous_post_updated':
    case 'anonymous_post_deleted':
      invalidatePreloadKeysByPrefix('anon:');
      break;
    case 'marketplace_mutated':
    case 'marketplace_updates_mutated':
      invalidatePreloadKeysByPrefix('marketplace:');
      break;
    case 'event_mutated':
      invalidatePreloadKeysByPrefix('events:');
      break;
    case 'opportunity_mutated':
      invalidatePreloadKeysByPrefix('opportunities:');
      break;
    case 'trusted_circle_mutated':
      invalidatePreloadKeysByPrefix('trusted:');
      break;
    case 'admin_update_created':
    case 'admin_update_updated':
    case 'admin_update_deleted':
      invalidatePreloadKeysByPrefix('updates:');
      invalidatePreloadKeysByPrefix('home:');
      break;
    case 'profile_updated':
      if (event.username) {
        invalidatePreloadKeysByPrefix(
          `profile:${lastKnownViewerKey}:${event.username.toLowerCase()}`
        );
      } else {
        invalidatePreloadKeysByPrefix('profile:');
      }
      break;
    case 'follow_toggled':
      invalidatePreloadKeysByPrefix(
        `profile:${lastKnownViewerKey}:${event.targetUsername.toLowerCase()}`
      );
      invalidatePreloadKeysByPrefix('home:following');
      break;
    default:
      break;
  }
});

if (typeof window !== 'undefined') {
  window.addEventListener('online', () => {
    invalidatePreloadKeysByPrefix('home:');
    invalidatePreloadKeysByPrefix('marketplace:');
    invalidatePreloadKeysByPrefix('anon:');
    invalidatePreloadKeysByPrefix('updates:');
    scheduleQueueDrain();
  });
}

if (typeof document !== 'undefined') {
  document.addEventListener('visibilitychange', () => {
    if (
      document.visibilityState === 'visible' &&
      (highQueue.length > 0 || normalQueue.length > 0 || lowQueue.length > 0)
    ) {
      scheduleQueueDrain();
    }
  });
}

function prefetchLeadMediaIfAllowed(
  highPriority: readonly (string | null | undefined)[],
  normalPriority: readonly (string | null | undefined)[] = [],
  maxTotal = 8
): void {
  if (isDataSaverConnection()) return;
  if (highPriority.some(Boolean) || normalPriority.some(Boolean)) {
    void prefetchMediaImagesPriority({
      highPriority,
      normalPriority,
      predecode: false,
      maxTotal,
    });
  }
}

function preloadPrivatePreferences(
  viewerUid: string | null | undefined,
  priority: PreloadPriority = 'high'
): void {
  if (!viewerUid) return;
  enqueuePreloadTask({
    key: `prefs:${viewerUid}`,
    priority,
    run: async () => {
      await fetchPrivateUserData(viewerUid);
    },
  });
}

function preloadSingleProfileTask(input: {
  username: string;
  viewerUid: string | null;
  priority: PreloadPriority;
  prefetchImages: boolean;
}): void {
  const cleanUsername = normalizePreloadUsername(input.username);
  if (!cleanUsername) return;
  const viewerKey = getViewerKey(input.viewerUid);
  const taskKey = `profile:${viewerKey}:${cleanUsername}`;

  enqueuePreloadTask({
    key: taskKey,
    priority: input.priority,
    ttlMs: PROFILE_PRELOAD_TTL_MS,
    run: async () => {
      const existingRam = getProfileSessionSnapshot(viewerKey, cleanUsername);
      if (
        existingRam &&
        Date.now() - existingRam.cachedAt < PROFILE_PRELOAD_TTL_MS
      ) {
        return;
      }

      const hydrated = existingRam
        ? null
        : await hydrateProfileSnapshot(viewerKey, cleanUsername).catch(
            () => null
          );
      if (
        hydrated &&
        Date.now() - hydrated.cachedAt < PROFILE_PRELOAD_TTL_MS
      ) {
        return;
      }

      const [bundle, interactions] = await Promise.all([
        fetchMemberProfileBundleByUsername(cleanUsername, input.viewerUid, {
          preferCache: true,
        }),
        input.viewerUid
          ? fetchViewerInteractionSnapshot(input.viewerUid).catch(() => null)
          : Promise.resolve(null),
      ]);

      if (!bundle) return;

      const isGuest = !input.viewerUid || viewerKey === 'guest';
      const isOwnProfile = !isGuest && bundle.targetUid === input.viewerUid;
      const existingSnap = existingRam ?? hydrated;

      const safeSnapshot: ProfileSessionSnapshot = {
        viewerKey,
        username: bundle.resolvedUsername,
        bundle: {
          ...bundle,
          isOwnProfile,
          isFollowing: isGuest || isOwnProfile ? false : bundle.isFollowing,
        },
        activeTab: existingSnap?.activeTab ?? 'posts',
        likedPostIds:
          !isGuest && interactions
            ? new Set(interactions.likedByCollection.posts)
            : existingSnap?.likedPostIds ?? new Set(),
        savedPostIds:
          !isGuest && interactions
            ? new Set(interactions.savedByCollection.posts)
            : existingSnap?.savedPostIds ?? new Set(),
        likedAnonIds:
          !isGuest && interactions
            ? new Set(interactions.likedByCollection.anonymousPosts)
            : existingSnap?.likedAnonIds ?? new Set(),
        savedAnonIds:
          !isGuest && interactions
            ? new Set(interactions.savedByCollection.anonymousPosts)
            : existingSnap?.savedAnonIds ?? new Set(),
        ownedAnonCommentIds:
          !isGuest && interactions
            ? new Set(interactions.ownedAnonymous.commentIds)
            : existingSnap?.ownedAnonCommentIds ?? new Set(),
        savedBundle: isOwnProfile ? existingSnap?.savedBundle ?? null : null,
        anonHistory: isOwnProfile ? existingSnap?.anonHistory ?? null : null,
        detailTarget: existingSnap?.detailTarget ?? null,
        followModalKind: existingSnap?.followModalKind ?? null,
        followList: existingSnap?.followList ?? [],
        followCursor: existingSnap?.followCursor ?? null,
        followHasMore: existingSnap?.followHasMore ?? false,
        cachedAt: Date.now(),
      };

      saveProfileSessionSnapshot(safeSnapshot);

      if (input.prefetchImages) {
        const highImages: Array<string | null | undefined> = [
          bundle.profile.photoImageId,
          bundle.profile.coverImageId,
          bundle.posts[0]?.mediaItems?.[0]?.imageId,
          bundle.listings[0]?.mediaItems?.[0]?.imageId,
        ];
        const normalImages: Array<string | null | undefined> = [
          bundle.posts[1]?.mediaItems?.[0]?.imageId,
          bundle.listings[1]?.mediaItems?.[0]?.imageId,
        ];
        prefetchLeadMediaIfAllowed(highImages, normalImages, 5);
      }
    },
  });
}

function preloadMarketplaceTask(
  viewerUid: string | null,
  priority: PreloadPriority
): void {
  const viewerKey = getViewerKey(viewerUid);
  enqueuePreloadTask({
    key: `marketplace:${viewerKey}`,
    priority,
    run: async () => {
      const existing =
        getMarketplaceSessionSnapshot(viewerKey) ??
        (await hydrateMarketplaceSnapshot(viewerKey).catch(() => null));
      if (existing && Date.now() - existing.cachedAt < PRELOAD_FRESH_TTL_MS) {
        prefetchLeadMediaIfAllowed(
          existing.publicListings
            .slice(0, 4)
            .map((item) => item.mediaItems?.[0]?.imageId),
          [],
          4
        );
        return;
      }

      const [pubItems, myItems] = await Promise.all([
        fetchPublicMarketplaceListings(),
        viewerUid
          ? fetchMyMarketplaceListings(viewerUid).catch(() => [])
          : Promise.resolve([]),
      ]);
      const sellers = await fetchMarketplaceSellersMap(pubItems).catch(
        () => new Map<string, PublicProfileProjection>()
      );

      saveMarketplaceSessionSnapshot({
        viewerKey,
        activeTab: existing?.activeTab ?? 'browse',
        selectedCategory: existing?.selectedCategory ?? 'All Categories',
        searchQuery: existing?.searchQuery ?? '',
        publicListings: pubItems,
        sellerMap: sellers,
        myListings: viewerUid ? myItems : [],
        pendingListings: existing?.pendingListings ?? [],
        activeGalleryIndexByListingId:
          existing?.activeGalleryIndexByListingId ?? {},
        detailLightbox: existing?.detailLightbox ?? null,
        showCreateForm: existing?.showCreateForm ?? false,
        directLookupListing: existing?.directLookupListing ?? null,
        cachedAt: Date.now(),
      });

      prefetchLeadMediaIfAllowed(
        pubItems.slice(0, 4).map((item) => item.mediaItems?.[0]?.imageId),
        [],
        4
      );
    },
  });
}

function preloadAnonymousTask(
  viewerUid: string | null,
  priority: PreloadPriority
): void {
  const viewerKey = getViewerKey(viewerUid);
  enqueuePreloadTask({
    key: `anon:${viewerKey}`,
    priority,
    run: async () => {
      const existing =
        getAnonymousFeedSessionSnapshot(viewerKey) ??
        (await hydrateAnonymousFeedSnapshot(viewerKey).catch(() => null));
      if (existing && Date.now() - existing.cachedAt < PRELOAD_FRESH_TTL_MS) {
        return;
      }

      const [anonPage, interactions] = await Promise.all([
        fetchPublicAnonymousFeedPage({ pageSize: 12 }),
        viewerUid
          ? fetchViewerInteractionSnapshot(viewerUid).catch(() => null)
          : Promise.resolve(null),
      ]);

      saveAnonymousFeedSessionSnapshot({
        viewerKey,
        anonymousPosts: anonPage.items,
        anonCursor: anonPage.nextCursor,
        hasMoreAnon: anonPage.hasMore,
        likedAnonIds: interactions
          ? new Set(interactions.likedByCollection.anonymousPosts)
          : existing?.likedAnonIds ?? new Set(),
        savedAnonIds: interactions
          ? new Set(interactions.savedByCollection.anonymousPosts)
          : existing?.savedAnonIds ?? new Set(),
        ownedAnonPostIds: interactions
          ? new Set(interactions.ownedAnonymous.postIds)
          : existing?.ownedAnonPostIds ?? new Set(),
        ownedAnonCommentIds: interactions
          ? new Set(interactions.ownedAnonymous.commentIds)
          : existing?.ownedAnonCommentIds ?? new Set(),
        cachedAt: Date.now(),
      });

      prefetchLeadMediaIfAllowed(
        anonPage.items.slice(0, 3).map((post) => post.mediaItems?.[0]?.imageId),
        [],
        3
      );
    },
  });
}

function preloadHomeTabTask(input: {
  tab: FeedTabId;
  viewerUid: string | null;
  priority: PreloadPriority;
}): void {
  if (input.tab === 'following' && !input.viewerUid) return;
  const viewerKey = getViewerKey(input.viewerUid);
  enqueuePreloadTask({
    key: `home:${viewerKey}:${input.tab}`,
    priority: input.priority,
    run: async () => {
      const existing =
        getHomeFeedSessionSnapshot(viewerKey, input.tab) ??
        (await hydrateHomeFeedSnapshot(viewerKey, input.tab).catch(() => null));
      if (existing && Date.now() - existing.cachedAt < PRELOAD_FRESH_TTL_MS) {
        return;
      }

      const [feedPage, interactions] = await Promise.all([
        fetchCommunityFeedPage({
          tab: input.tab,
          viewerUid: input.viewerUid,
          pageSize: 10,
        }),
        input.viewerUid
          ? fetchViewerInteractionSnapshot(input.viewerUid).catch(() => null)
          : Promise.resolve(null),
      ]);

      saveHomeFeedSessionSnapshot({
        viewerKey,
        tab: input.tab,
        postItems: feedPage.items,
        updateItems: existing?.updateItems,
        anonymousItems: existing?.anonymousItems,
        likedPostIds: interactions
          ? new Set(interactions.likedByCollection.posts)
          : existing?.likedPostIds ?? new Set(),
        savedPostIds: interactions
          ? new Set(interactions.savedByCollection.posts)
          : existing?.savedPostIds ?? new Set(),
        likedUpdateIds: interactions
          ? new Set(interactions.likedByCollection.updates)
          : existing?.likedUpdateIds,
        savedUpdateIds: interactions
          ? new Set(interactions.savedByCollection.updates)
          : existing?.savedUpdateIds,
        likedAnonIds: interactions
          ? new Set(interactions.likedByCollection.anonymousPosts)
          : existing?.likedAnonIds,
        savedAnonIds: interactions
          ? new Set(interactions.savedByCollection.anonymousPosts)
          : existing?.savedAnonIds,
        ownedAnonPostIds: interactions
          ? new Set(interactions.ownedAnonymous.postIds)
          : existing?.ownedAnonPostIds,
        ownedAnonCommentIds: interactions
          ? new Set(interactions.ownedAnonymous.commentIds)
          : existing?.ownedAnonCommentIds,
        followingCount: feedPage.followingCount,
        followedUids: feedPage.followedUids,
        feedCursor: feedPage.nextCursor,
        hasMorePosts: feedPage.hasMore,
        rankingOptions: existing?.rankingOptions,
        discovery: existing?.discovery,
        interestSignature: existing?.interestSignature ?? '',
        cachedAt: Date.now(),
      });
    },
  });
}

function preloadUpdatesTask(
  viewerUid: string | null,
  priority: PreloadPriority
): void {
  const viewerKey = getViewerKey(viewerUid);
  enqueuePreloadTask({
    key: `updates:${viewerKey}`,
    priority,
    run: async () => {
      const existing = getAdminUpdatesSnapshot(viewerKey);
      if (existing && Date.now() - existing.cachedAt < PRELOAD_FRESH_TTL_MS) {
        return;
      }

      const [page, interactions] = await Promise.all([
        fetchOfficialUpdatesPage({ pageSize: 18 }),
        viewerUid
          ? fetchViewerInteractionSnapshot(viewerUid).catch(() => null)
          : Promise.resolve(null),
      ]);

      saveAdminUpdatesSnapshot({
        viewerKey,
        updates: page.items,
        authorMap: page.authorMap,
        likedIds: interactions
          ? new Set(interactions.likedByCollection.updates)
          : existing?.likedIds ?? new Set(),
        savedIds: interactions
          ? new Set(interactions.savedByCollection.updates)
          : existing?.savedIds ?? new Set(),
        hasMore: page.hasMore,
        cachedAt: Date.now(),
      });
    },
  });
}

function preloadEventsTask(
  viewerUid: string | null,
  priority: PreloadPriority
): void {
  const viewerKey = getViewerKey(viewerUid);
  enqueuePreloadTask({
    key: `events:${viewerKey}`,
    priority,
    run: async () => {
      const existing =
        getEventsSessionSnapshot(viewerKey) ??
        (await hydrateEventsSnapshot(viewerKey).catch(() => null));
      if (existing && Date.now() - existing.cachedAt < PRELOAD_FRESH_TTL_MS) {
        return;
      }

      const [events, interactions] = await Promise.all([
        fetchPublishedCampusEvents(),
        viewerUid
          ? fetchViewerInteractionSnapshot(viewerUid).catch(() => null)
          : Promise.resolve(null),
      ]);

      saveEventsSessionSnapshot({
        viewerKey,
        events,
        likedIds: interactions
          ? new Set(interactions.likedByCollection.events)
          : existing?.likedIds ?? new Set(),
        savedIds: interactions
          ? new Set(interactions.savedByCollection.events)
          : existing?.savedIds ?? new Set(),
        activeTab: existing?.activeTab ?? 'all',
        searchQuery: existing?.searchQuery ?? '',
        categoryFilter: existing?.categoryFilter ?? 'all',
        statusFilter: existing?.statusFilter ?? 'all',
        dateWindowFilter: existing?.dateWindowFilter ?? 'all',
        venueFilter: existing?.venueFilter ?? 'all',
        directLookupResult: existing?.directLookupResult ?? null,
        lightboxByEventId: existing?.lightboxByEventId ?? {},
        cachedAt: Date.now(),
      });
    },
  });
}

function preloadOpportunitiesTask(
  viewerUid: string | null,
  priority: PreloadPriority
): void {
  const viewerKey = getViewerKey(viewerUid);
  enqueuePreloadTask({
    key: `opportunities:${viewerKey}`,
    priority,
    run: async () => {
      const existing =
        getOpportunitiesSessionSnapshot(viewerKey) ??
        (await hydrateOpportunitiesSnapshot(viewerKey).catch(() => null));
      if (existing && Date.now() - existing.cachedAt < PRELOAD_FRESH_TTL_MS) {
        return;
      }

      const [opportunities, interactions] = await Promise.all([
        fetchPublishedOpportunities(),
        viewerUid
          ? fetchViewerInteractionSnapshot(viewerUid).catch(() => null)
          : Promise.resolve(null),
      ]);

      saveOpportunitiesSessionSnapshot({
        viewerKey,
        opportunities,
        savedIds: interactions
          ? new Set(interactions.savedByCollection.opportunities)
          : existing?.savedIds ?? new Set(),
        activeTab: existing?.activeTab ?? 'all',
        searchQuery: existing?.searchQuery ?? '',
        categoryFilter: existing?.categoryFilter ?? 'all',
        statusFilter: existing?.statusFilter ?? 'all',
        deadlineFilter: existing?.deadlineFilter ?? 'all',
        organisationFilter: existing?.organisationFilter ?? 'all',
        directLookupResult: existing?.directLookupResult ?? null,
        cachedAt: Date.now(),
      });
    },
  });
}

function preloadTrustedCircleTask(
  viewerUid: string | null,
  priority: PreloadPriority
): void {
  const viewerKey = getViewerKey(viewerUid);
  enqueuePreloadTask({
    key: `trusted:${viewerKey}`,
    priority,
    run: async () => {
      const existing =
        getTrustedCircleSnapshot(viewerKey) ??
        (await hydrateTrustedCircleSnapshot(viewerKey).catch(() => null));
      if (existing && Date.now() - existing.cachedAt < PRELOAD_FRESH_TTL_MS) {
        return;
      }

      const directory = await fetchTrustedCircleDirectory();
      saveTrustedCircleSnapshot({
        viewerKey,
        supremeAdmins: directory.supremeAdmins,
        verifiedMembers: directory.verifiedMembers,
        officialContacts: directory.officialContacts,
        activeFilter: existing?.activeFilter ?? 'all',
        cachedAt: Date.now(),
      });
    },
  });
}

function preloadSearchSeedTask(priority: PreloadPriority): void {
  enqueuePreloadTask({
    key: 'search:seed',
    priority,
    ttlMs: 120_000,
    run: async () => {
      const ram = getCachedSuggestionSeedSnapshot();
      if (ram && Date.now() - ram.fetchedAt < 120_000) return;
      const hydrated = await hydrateSearchSuggestionSeed().catch(() => null);
      if (hydrated && Date.now() - hydrated.fetchedAt < 120_000) return;
      await fetchSearchSuggestionSeed();
    },
  });
}

/**
 * Always 2 Steps Ahead — Home Feed Trigger:
 * Warms Marketplace, Anonymous, sibling Home tabs, Own Profile, Notification Preferences,
 * Updates, Events, Opportunities, Trusted Circle, Search Seed, and lead post authors.
 */
export function preloadHomeAdjacentEcosystem(input: {
  viewerUid: string | null | undefined;
  username?: string | null;
  activeFeedTab: FeedTabId;
  leadAuthorUsernames?: readonly (string | null | undefined)[];
}): void {
  const viewerUid = input.viewerUid ?? null;
  lastKnownViewerKey = getViewerKey(viewerUid);

  preloadAdjacentRouteModules([
    'search',
    'notifications',
    'profile',
    'account',
  ]);

  if (!canExecuteNetworkPreload()) return;

  // Step 1: High priority adjacent tabs & viewer state
  if (viewerUid) {
    preloadPrivatePreferences(viewerUid, 'high');
    if (input.username) {
      preloadSingleProfileTask({
        username: input.username,
        viewerUid,
        priority: 'high',
        prefetchImages: true,
      });
    }
  }

  preloadMarketplaceTask(viewerUid, 'high');
  preloadAnonymousTask(viewerUid, 'high');
  preloadSearchSeedTask('high');

  const siblingTabs: FeedTabId[] = ['for-you', 'latest', 'following'];
  for (const tab of siblingTabs) {
    if (tab !== input.activeFeedTab) {
      preloadHomeTabTask({
        tab,
        viewerUid,
        priority: tab === 'latest' || tab === 'for-you' ? 'high' : 'normal',
      });
    }
  }

  // Step 2: Other sections & lead authors so switching anywhere is instant
  preloadUpdatesTask(viewerUid, 'normal');
  preloadEventsTask(viewerUid, 'normal');
  preloadOpportunitiesTask(viewerUid, 'normal');
  preloadTrustedCircleTask(viewerUid, 'low');

  const leadAuthors = dedupePreloadUsernames(input.leadAuthorUsernames ?? [], 8);
  leadAuthors.forEach((uname, index) => {
    preloadSingleProfileTask({
      username: uname,
      viewerUid,
      priority: index < 3 ? 'normal' : 'low',
      prefetchImages: !isDataSaverConnection() && index < 4,
    });
  });
}

/**
 * Always 2 Steps Ahead — Search Results Trigger (up to 40 people):
 * Preloads complete profile bundles and lead avatars/media for matched friends
 * in background so tapping any friend opens instantly.
 */
export function preloadFriendProfilesFromSearch(input: {
  members?: readonly Pick<PublicProfileProjection, 'username' | 'photoImageId'>[];
  usernames?: readonly (string | null | undefined)[];
  viewerUid: string | null | undefined;
  maxProfiles?: number;
}): void {
  const viewerUid = input.viewerUid ?? null;
  lastKnownViewerKey = getViewerKey(viewerUid);

  preloadAdjacentRouteModules(['profile']);
  if (!canExecuteNetworkPreload()) return;

  const cap = Math.max(1, Math.min(40, input.maxProfiles ?? 40));
  const combinedUsernames = dedupePreloadUsernames(
    [
      ...(input.members ?? []).map((m) => m.username),
      ...(input.usernames ?? []),
    ],
    cap
  );

  if (combinedUsernames.length === 0) return;

  if (!isDataSaverConnection() && input.members && input.members.length > 0) {
    const avatarIds = input.members
      .slice(0, 16)
      .map((m) => m.photoImageId)
      .filter((id): id is string => Boolean(id));
    prefetchLeadMediaIfAllowed(avatarIds.slice(0, 6), avatarIds.slice(6), 16);
  }

  const allowFullMediaCount = isDataSaverConnection() ? 0 : 12;

  combinedUsernames.forEach((uname, index) => {
    preloadSingleProfileTask({
      username: uname,
      viewerUid,
      priority: index < 6 ? 'high' : index < 18 ? 'normal' : 'low',
      prefetchImages: index < allowFullMediaCount,
    });
  });
}

/**
 * Always 2 Steps Ahead — Notifications Context Trigger:
 * Preloads Own Profile, Notification Preferences, Search, Marketplace, Anonymous,
 * plus actors and specific content items referenced by visible/unread notifications.
 */
export function preloadNotificationContext(input: {
  viewerUid: string | null | undefined;
  username?: string | null;
  notifications: readonly NotificationItem[];
}): void {
  const viewerUid = input.viewerUid ?? null;
  lastKnownViewerKey = getViewerKey(viewerUid);

  const targets = extractNotificationPreloadTargets(input.notifications, 15);
  const lazyTargets: LazyPreloadableRoute[] = ['profile', 'account', 'search'];
  for (const r of targets.routes) {
    if (isLazyPreloadableRoute(r) && !lazyTargets.includes(r)) {
      lazyTargets.push(r);
    }
  }
  preloadAdjacentRouteModules(lazyTargets);

  if (!canExecuteNetworkPreload()) return;

  if (viewerUid) {
    preloadPrivatePreferences(viewerUid, 'high');
    if (input.username) {
      preloadSingleProfileTask({
        username: input.username,
        viewerUid,
        priority: 'high',
        prefetchImages: true,
      });
    }
  }

  for (const uname of targets.usernames.slice(0, 8)) {
    preloadSingleProfileTask({
      username: uname,
      viewerUid,
      priority: 'high',
      prefetchImages: !isDataSaverConnection(),
    });
  }

  for (const postId of targets.postIds.slice(0, 6)) {
    enqueuePreloadTask({
      key: `doc:post:${postId}`,
      priority: 'high',
      run: async () => {
        await fetchSinglePublishedPostWithAuthor(postId);
      },
    });
  }

  for (const anonPostId of targets.anonPostIds.slice(0, 4)) {
    enqueuePreloadTask({
      key: `doc:anon:${anonPostId}`,
      priority: 'high',
      run: async () => {
        await fetchSinglePublishedAnonymousPost(anonPostId);
      },
    });
  }

  for (const updateId of targets.updateIds.slice(0, 4)) {
    enqueuePreloadTask({
      key: `doc:update:${updateId}`,
      priority: 'high',
      run: async () => {
        await fetchSingleOfficialUpdate(updateId);
      },
    });
  }

  for (const listingId of targets.listingIds.slice(0, 6)) {
    enqueuePreloadTask({
      key: `doc:listing:${listingId}`,
      priority: 'high',
      run: async () => {
        await fetchMarketplaceListingById(listingId);
      },
    });
  }

  for (const eventId of targets.eventIds.slice(0, 4)) {
    enqueuePreloadTask({
      key: `doc:event:${eventId}`,
      priority: 'normal',
      run: async () => {
        await fetchCampusEventById(eventId);
      },
    });
  }

  for (const oppId of targets.opportunityIds.slice(0, 4)) {
    enqueuePreloadTask({
      key: `doc:opp:${oppId}`,
      priority: 'normal',
      run: async () => {
        await fetchOpportunityById(oppId);
      },
    });
  }

  if (targets.routes.has('anonymous')) {
    preloadAnonymousTask(viewerUid, 'high');
  }
  if (targets.routes.has('marketplace')) {
    preloadMarketplaceTask(viewerUid, 'high');
  }

  // Keep core tabs warm for return navigation
  preloadHomeTabTask({ tab: 'for-you', viewerUid, priority: 'normal' });
  preloadMarketplaceTask(viewerUid, 'low');
  preloadAnonymousTask(viewerUid, 'low');
  preloadUpdatesTask(viewerUid, 'low');
}

/**
 * Always 2 Steps Ahead — Any Section / Page Trigger:
 * Keeps Home, Marketplace, Anonymous, Own Profile, Notification Preferences,
 * Updates, Events, Opportunities, Search Seed, and visible seller/author profiles ready.
 */
export function preloadSectionNeighbors(input: {
  route: ActiveRoute;
  viewerUid: string | null | undefined;
  username?: string | null;
  authorUsernames?: readonly (string | null | undefined)[];
}): void {
  const viewerUid = input.viewerUid ?? null;
  lastKnownViewerKey = getViewerKey(viewerUid);

  preloadAdjacentRouteModules([
    'search',
    'notifications',
    'profile',
    'account',
  ]);

  if (!canExecuteNetworkPreload()) return;

  if (viewerUid) {
    preloadPrivatePreferences(viewerUid, 'normal');
    if (input.username && input.route !== 'profile') {
      preloadSingleProfileTask({
        username: input.username,
        viewerUid,
        priority: 'normal',
        prefetchImages: true,
      });
    }
  }

  if (
    input.route !== 'for-you' &&
    input.route !== 'latest' &&
    input.route !== 'following'
  ) {
    preloadHomeTabTask({ tab: 'for-you', viewerUid, priority: 'high' });
    preloadHomeTabTask({ tab: 'latest', viewerUid, priority: 'normal' });
  }

  if (input.route !== 'marketplace') {
    preloadMarketplaceTask(viewerUid, 'normal');
  }
  if (input.route !== 'anonymous') {
    preloadAnonymousTask(viewerUid, 'normal');
  }
  if (input.route !== 'updates') {
    preloadUpdatesTask(viewerUid, 'low');
  }
  if (input.route !== 'upcoming-events') {
    preloadEventsTask(viewerUid, 'low');
  }
  if (input.route !== 'opportunities') {
    preloadOpportunitiesTask(viewerUid, 'low');
  }
  if (input.route !== 'trusted-circle') {
    preloadTrustedCircleTask(viewerUid, 'low');
  }
  if (input.route !== 'search') {
    preloadSearchSeedTask('low');
  }

  const authors = dedupePreloadUsernames(input.authorUsernames ?? [], 12);
  authors.forEach((uname, index) => {
    preloadSingleProfileTask({
      username: uname,
      viewerUid,
      priority: index < 4 ? 'normal' : 'low',
      prefetchImages: !isDataSaverConnection() && index < 4,
    });
  });
}
