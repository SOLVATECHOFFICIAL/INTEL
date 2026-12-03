import {
  doc,
  getDoc,
  getDocFromServer,
} from 'firebase/firestore';
import { db } from '../lib/firebase';
import {
  COLLECTION_NAMES,
  isValidFirestoreId,
  type AdminUpdate,
  type AnonymousPost,
  type CampusEvent,
  type CommunityPost,
  type MarketplaceListing,
  type Opportunity,
  type PublicProfileProjection,
  type PublicUserProfile,
  type TrustedContact,
} from '../types/database';
import type { SearchScopeId } from '../types/platform';
import {
  isFirebaseErrorCode,
  toPublicProfileProjection,
} from '../utils/authValidation';
import {
  deduplicateByKey,
  extractTimestampMs,
  filterAdminUpdates,
  filterAnonymousPosts,
  filterCampusEvents,
  filterCommunityPosts,
  filterMarketplaceListings,
  filterMemberMatches,
  filterOpportunities,
  filterTrustedContacts,
  normalizeSearchInput,
  sanitizePublicProfileProjection,
  tokenizeSearchQuery,
  type SearchableCommunityPostItem,
} from '../utils/contextualSearch';
import { isCampusEventPublished } from '../utils/events';
import {
  BoundedLruMap,
  deserializeRecordMap,
  perfMetrics,
  sanitizeAnonymousPostsForCache,
  serializeRecordMap,
  SingleFlightRegistry,
  stripFirestoreCursor,
  withOperationTimeout,
} from '../utils/cacheSync';
import {
  fetchPublishedCollectionCached,
  fetchSingleFieldCollectionCached,
} from './firestoreNoIndex';
import {
  sliceWithOffsetCursor,
  sortEventsChronologicalClient,
  sortTimestampedDesc,
} from '../utils/noIndexSortFilter';
import { registerSearchCacheInvalidator } from './cacheInvalidation';
import {
  fetchPublicProfileProjectionsByUids,
  filterCommunityPostsByAccessibleAuthors,
  isAuthorUidPubliclySuspendedOrUnavailable,
} from './firestoreFoundation';
import { fetchMarketplaceSellersMap } from './governance';
import {
  purgePersistentContentByPrefix,
  readPersistentContent,
  writePersistentContent,
} from './persistentCache';
import { fetchViewerInteractionSnapshot } from './socialPosts';

export type SearchCollectionKey =
  | 'posts'
  | 'updates'
  | 'people'
  | 'anonymous'
  | 'marketplace'
  | 'events'
  | 'opportunities'
  | 'trustedCircle';

export interface SearchSliceCursor {
  mode: 'offset';
  offset: number;
}

export interface SearchSliceState<T> {
  items: T[];
  cursor: SearchSliceCursor | null;
  hasMore: boolean;
  loaded: boolean;
  error: boolean;
}

export interface SearchViewerInteractions {
  viewerUid: string | null;
  likedPostIds: Set<string>;
  savedPostIds: Set<string>;
  likedUpdateIds: Set<string>;
  savedUpdateIds: Set<string>;
  likedAnonIds: Set<string>;
  savedAnonIds: Set<string>;
  ownedAnonPostIds: Set<string>;
  ownedAnonCommentIds: Set<string>;
  likedEventIds: Set<string>;
  savedEventIds: Set<string>;
  savedOpportunityIds: Set<string>;
  loadedForUid: string | null;
}

export interface SearchDiscoveryBundle {
  normalizedQuery: string;
  posts: SearchSliceState<SearchableCommunityPostItem>;
  updates: SearchSliceState<AdminUpdate>;
  updateAuthors: Map<string, PublicProfileProjection>;
  people: SearchSliceState<PublicProfileProjection>;
  anonymous: SearchSliceState<AnonymousPost>;
  marketplace: SearchSliceState<MarketplaceListing>;
  marketplaceSellers: Map<string, PublicProfileProjection>;
  events: SearchSliceState<CampusEvent>;
  opportunities: SearchSliceState<Opportunity>;
  trustedCircle: SearchSliceState<TrustedContact>;
  updatedAt: number;
}

const SEARCH_BATCH_SIZE = 30;
const MAX_CACHE_ENTRIES = 24;

function createEmptySlice<T>(): SearchSliceState<T> {
  return {
    items: [],
    cursor: null,
    hasMore: false,
    loaded: false,
    error: false,
  };
}

export function createEmptySearchBundle(
  normalizedQuery: string
): SearchDiscoveryBundle {
  return {
    normalizedQuery,
    posts: createEmptySlice(),
    updates: createEmptySlice(),
    updateAuthors: new Map(),
    people: createEmptySlice(),
    anonymous: createEmptySlice(),
    marketplace: createEmptySlice(),
    marketplaceSellers: new Map(),
    events: createEmptySlice(),
    opportunities: createEmptySlice(),
    trustedCircle: createEmptySlice(),
    updatedAt: Date.now(),
  };
}

const bundleCache = new Map<string, SearchDiscoveryBundle>();
const authorProjectionCache = new BoundedLruMap<
  string,
  PublicProfileProjection | null
>(250);
const usernameToUidCache = new BoundedLruMap<string, string>(500);
const searchSingleFlight = new SingleFlightRegistry();
const SEARCH_SEED_IDB_KEY = 'search:seed:v1';
const makeSearchBundleIdbKey = (normalizedQuery: string) =>
  `search:bundle:v1:${normalizedQuery.trim().toLowerCase()}`;
const USERNAME_HANDLE_REGEX = /^[a-z0-9_]{3,32}$/;

function getBundleCacheKey(rawQuery: string): string {
  return normalizeSearchInput(rawQuery).toLowerCase();
}

function serializeSearchSlice<T>(
  slice: SearchSliceState<T>
): SearchSliceState<T> {
  const slicedItems = slice.items.slice(0, 30);
  const preservedCursor =
    slice.items.length > 30
      ? ({ mode: 'offset', offset: 30 } as SearchSliceCursor)
      : stripFirestoreCursor(slice.cursor);
  return {
    items: slicedItems,
    cursor: preservedCursor,
    hasMore:
      slice.items.length > 30
        ? true
        : Boolean(slice.hasMore && preservedCursor !== null),
    loaded: slice.loaded,
    error: slice.error,
  };
}

export function getCachedSearchBundle(
  rawQuery: string
): SearchDiscoveryBundle | null {
  const key = getBundleCacheKey(rawQuery);
  if (!key) return null;
  const hit = bundleCache.get(key) ?? null;
  if (hit) {
    bundleCache.delete(key);
    bundleCache.set(key, hit);
    perfMetrics.recordHit('search_ram');
  }
  return hit;
}

export function setCachedSearchBundle(bundle: SearchDiscoveryBundle): void {
  const key = getBundleCacheKey(bundle.normalizedQuery);
  if (!key) return;
  if (bundleCache.has(key)) {
    bundleCache.delete(key);
  }
  const stamped = { ...bundle, updatedAt: Date.now() };
  bundleCache.set(key, stamped);
  while (bundleCache.size > MAX_CACHE_ENTRIES) {
    const oldestKey = bundleCache.keys().next().value;
    if (oldestKey) {
      bundleCache.delete(oldestKey);
    } else {
      break;
    }
  }

  const serializable = {
    normalizedQuery: stamped.normalizedQuery,
    posts: serializeSearchSlice(stamped.posts),
    updates: serializeSearchSlice(stamped.updates),
    updateAuthors: serializeRecordMap(stamped.updateAuthors),
    people: serializeSearchSlice(stamped.people),
    anonymous: serializeSearchSlice({
      ...stamped.anonymous,
      items: sanitizeAnonymousPostsForCache(stamped.anonymous.items),
    }),
    marketplace: serializeSearchSlice(stamped.marketplace),
    marketplaceSellers: serializeRecordMap(stamped.marketplaceSellers),
    events: serializeSearchSlice(stamped.events),
    opportunities: serializeSearchSlice(stamped.opportunities),
    trustedCircle: serializeSearchSlice(stamped.trustedCircle),
    updatedAt: stamped.updatedAt,
  };

  void writePersistentContent(makeSearchBundleIdbKey(key), serializable, {
    viewerKey: 'public',
    scope: 'public',
  });
}

export async function hydrateCachedSearchBundle(
  rawQuery: string
): Promise<SearchDiscoveryBundle | null> {
  const key = getBundleCacheKey(rawQuery);
  if (!key) return null;
  const ramHit = getCachedSearchBundle(key);
  if (ramHit) return ramHit;

  const stored = await readPersistentContent<{
    normalizedQuery: string;
    posts: SearchSliceState<SearchableCommunityPostItem>;
    updates?: SearchSliceState<AdminUpdate>;
    updateAuthors?: Array<[string, PublicProfileProjection]>;
    people: SearchSliceState<PublicProfileProjection>;
    anonymous: SearchSliceState<AnonymousPost>;
    marketplace: SearchSliceState<MarketplaceListing>;
    marketplaceSellers: Array<[string, PublicProfileProjection]>;
    events: SearchSliceState<CampusEvent>;
    opportunities: SearchSliceState<Opportunity>;
    trustedCircle: SearchSliceState<TrustedContact>;
    updatedAt: number;
  }>(makeSearchBundleIdbKey(key), { maxAgeMs: 30 * 60 * 1000 });

  if (!stored) return null;

  const normalizeStoredSlice = <T,>(
    slice?: SearchSliceState<T>,
    sanitizeItems?: (items: T[]) => T[]
  ): SearchSliceState<T> => {
    if (!slice) return createEmptySlice<T>();
    const cursor = stripFirestoreCursor(
      slice.cursor as unknown as { mode: string } | null
    );
    return {
      ...slice,
      items: sanitizeItems ? sanitizeItems(slice.items ?? []) : slice.items ?? [],
      cursor,
      hasMore: Boolean(slice.hasMore && cursor !== null),
    };
  };

  const hydrated: SearchDiscoveryBundle = {
    normalizedQuery: stored.normalizedQuery,
    posts: normalizeStoredSlice(stored.posts),
    updates: normalizeStoredSlice(stored.updates),
    updateAuthors: deserializeRecordMap(stored.updateAuthors),
    people: normalizeStoredSlice(stored.people),
    anonymous: normalizeStoredSlice(stored.anonymous, sanitizeAnonymousPostsForCache),
    marketplace: normalizeStoredSlice(stored.marketplace),
    marketplaceSellers: deserializeRecordMap(stored.marketplaceSellers),
    events: normalizeStoredSlice(stored.events),
    opportunities: normalizeStoredSlice(stored.opportunities),
    trustedCircle: normalizeStoredSlice(stored.trustedCircle),
    updatedAt: stored.updatedAt,
  };
  bundleCache.set(key, hydrated);
  return hydrated;
}

export function clearSearchBundleCache(): void {
  bundleCache.clear();
}

export function clearSearchAuthorCache(): void {
  authorProjectionCache.clear();
}

export function patchSearchAuthorCache(
  uid: string,
  profile: PublicProfileProjection
): void {
  authorProjectionCache.set(uid, profile);
}

export function getRequiredCollectionsForScope(
  scope: SearchScopeId
): SearchCollectionKey[] {
  switch (scope) {
    case 'all':
      return [
        'updates',
        'posts',
        'people',
        'anonymous',
        'marketplace',
        'events',
        'opportunities',
        'trustedCircle',
      ];
    case 'home':
      return ['updates', 'people', 'posts'];
    case 'updates':
      return ['updates'];
    case 'posts':
      return ['posts'];
    case 'people':
      return ['people'];
    case 'anonymous':
      return ['anonymous'];
    case 'marketplace':
      return ['marketplace'];
    case 'upcoming-events':
      return ['events'];
    case 'opportunities':
      return ['opportunities'];
    case 'trusted-circle':
      return ['trustedCircle'];
  }
}

async function hydrateAuthorsByUids(
  uids: string[]
): Promise<Map<string, PublicProfileProjection>> {
  const result = new Map<string, PublicProfileProjection>();
  const missing: string[] = [];

  for (const uid of uids) {
    if (!isValidFirestoreId(uid)) continue;
    if (authorProjectionCache.has(uid)) {
      const cached = authorProjectionCache.get(uid);
      if (cached) result.set(uid, cached);
    } else {
      missing.push(uid);
    }
  }

  if (missing.length > 0) {
    const uniqueMissing = Array.from(new Set(missing)).slice(0, 120);
    const fetched = await fetchPublicProfileProjectionsByUids(uniqueMissing);
    for (const uid of missing) {
      const projection = fetched.get(uid) ?? null;
      authorProjectionCache.set(uid, projection);
      if (projection) {
        result.set(uid, projection);
      }
    }
  }

  return result;
}

function cacheDiscoveredUserProfile(profile: PublicUserProfile): PublicProfileProjection | null {
  if (profile.isHiddenFromDirectory || profile.accountStatus !== 'active') {
    return null;
  }
  const projection = toPublicProfileProjection(profile);
  authorProjectionCache.set(profile.uid, projection);
  if (profile.username) {
    usernameToUidCache.set(profile.username.toLowerCase(), profile.uid);
  }
  return projection;
}

async function resolveUidForSearchUsername(
  rawUsername: string
): Promise<string | null> {
  const clean = rawUsername.trim().toLowerCase().replace(/^@+/, '');
  if (!USERNAME_HANDLE_REGEX.test(clean)) return null;

  const cachedUid = usernameToUidCache.get(clean);
  if (cachedUid && isValidFirestoreId(cachedUid)) {
    return cachedUid;
  }

  let current = clean;
  const visited = new Set<string>();
  for (let hop = 0; hop < 3; hop += 1) {
    if (visited.has(current) || !USERNAME_HANDLE_REGEX.test(current)) break;
    visited.add(current);
    try {
      const snap = await withOperationTimeout(
        getDoc(doc(db, COLLECTION_NAMES.usernames, current)),
        4_000,
        'Timed out resolving username.'
      );
      if (!snap.exists()) return null;
      const data = snap.data() as {
        ownerUID?: string;
        redirectToUsername?: string;
      };
      if (
        data.redirectToUsername &&
        USERNAME_HANDLE_REGEX.test(data.redirectToUsername) &&
        data.redirectToUsername !== current
      ) {
        current = data.redirectToUsername;
        continue;
      }
      if (data.ownerUID && isValidFirestoreId(data.ownerUID)) {
        usernameToUidCache.set(clean, data.ownerUID);
        usernameToUidCache.set(current, data.ownerUID);
        return data.ownerUID;
      }
      return null;
    } catch {
      return null;
    }
  }
  return null;
}

async function resolveDirectMemberMatches(
  rawQuery: string
): Promise<PublicUserProfile[]> {
  const tokens = tokenizeSearchQuery(rawQuery)
    .filter((t) => USERNAME_HANDLE_REGEX.test(t))
    .slice(0, 3);
  if (tokens.length === 0) return [];

  const uids = await Promise.all(
    tokens.map((token) => resolveUidForSearchUsername(token))
  );
  const uniqueUids = Array.from(
    new Set(uids.filter((uid): uid is string => Boolean(uid)))
  );
  if (uniqueUids.length === 0) return [];

  const snaps = await Promise.allSettled(
    uniqueUids.map((uid) => getDoc(doc(db, COLLECTION_NAMES.users, uid)))
  );

  const profiles: PublicUserProfile[] = [];
  for (const res of snaps) {
    if (res.status !== 'fulfilled' || !res.value.exists()) continue;
    const profile = res.value.data() as PublicUserProfile;
    if (!profile.isHiddenFromDirectory && profile.accountStatus === 'active') {
      cacheDiscoveredUserProfile(profile);
      profiles.push(profile);
    }
  }
  return profiles;
}

/**
 * Fetches live follower/following counts, avatar/cover media, and active status
 * directly from `/users/{uid}` for cached member results or autocomplete previews
 * so search results never display stale or 0 counts without opening a profile.
 */
export async function refreshPeopleProjections(
  members: readonly PublicProfileProjection[]
): Promise<{
  items: PublicProfileProjection[];
  removedUsernames: Set<string>;
  updatedAny: boolean;
}> {
  if (
    members.length === 0 ||
    (typeof navigator !== 'undefined' && navigator.onLine === false)
  ) {
    return {
      items: [...members],
      removedUsernames: new Set(),
      updatedAny: false,
    };
  }

  const targets = members.slice(0, 40);
  const removedUsernames = new Set<string>();
  const resolvedByLower = new Map<string, PublicProfileProjection>();

  const CONCURRENCY = 8;
  for (let i = 0; i < targets.length; i += CONCURRENCY) {
    const chunk = targets.slice(i, i + CONCURRENCY);
    await Promise.all(
      chunk.map(async (member) => {
        const lower = member.username.trim().toLowerCase();
        if (!lower) return;
        const uid = await resolveUidForSearchUsername(lower);
        if (!uid) {
          return;
        }
        try {
          const userRef = doc(db, COLLECTION_NAMES.users, uid);
          let snap;
          try {
            snap = await withOperationTimeout(
              getDocFromServer(userRef),
              4_000,
              'Timed out fetching member profile.'
            );
          } catch {
            snap = await withOperationTimeout(
              getDoc(userRef),
              4_000,
              'Timed out fetching member profile.'
            );
          }
          if (!snap.exists()) {
            removedUsernames.add(lower);
            return;
          }
          const profile = snap.data() as PublicUserProfile;
          if (profile.isHiddenFromDirectory || profile.accountStatus !== 'active') {
            removedUsernames.add(lower);
            return;
          }
          const fresh = sanitizePublicProfileProjection(profile);
          cacheDiscoveredUserProfile(profile);
          resolvedByLower.set(lower, fresh);
        } catch (err) {
          if (isFirebaseErrorCode(err, 'permission-denied')) {
            removedUsernames.add(lower);
          }
        }
      })
    );
  }

  let updatedAny = removedUsernames.size > 0;
  const items: PublicProfileProjection[] = [];
  for (const member of members) {
    const lower = member.username.trim().toLowerCase();
    if (removedUsernames.has(lower)) {
      continue;
    }
    const fresh = resolvedByLower.get(lower);
    if (fresh) {
      if (
        fresh.followersCount !== member.followersCount ||
        fresh.followingCount !== member.followingCount ||
        fresh.photoImageId !== member.photoImageId ||
        fresh.photoUrl !== member.photoUrl ||
        fresh.fullName !== member.fullName ||
        fresh.badge !== member.badge ||
        fresh.isOnline !== member.isOnline ||
        fresh.showOnlineStatus !== member.showOnlineStatus ||
        extractTimestampMs(fresh.lastSeenAt) !==
          extractTimestampMs(member.lastSeenAt)
      ) {
        updatedAny = true;
      }
      items.push(fresh);
    } else {
      items.push(member);
    }
  }

  return { items, removedUsernames, updatedAny };
}

function toSliceOffset(cursor: SearchSliceCursor | null): number {
  return cursor?.mode === 'offset' ? Math.max(0, cursor.offset) : 0;
}

function toSliceCursor(nextOffset: number | null): SearchSliceCursor | null {
  return nextOffset !== null ? { mode: 'offset', offset: nextOffset } : null;
}

async function fetchPeopleBatch(
  rawQuery: string,
  cursor: SearchSliceCursor | null
): Promise<SearchSliceState<PublicProfileProjection>> {
  const offset = toSliceOffset(cursor);
  const collectedByUid = new Map<string, PublicUserProfile>();

  const [directProfiles, pool] = await Promise.all([
    offset === 0
      ? resolveDirectMemberMatches(rawQuery)
      : Promise.resolve([] as PublicUserProfile[]),
    fetchSingleFieldCollectionCached<PublicUserProfile>({
      collectionName: COLLECTION_NAMES.users,
      filter: { field: 'isHiddenFromDirectory', op: '==', value: false },
      batchSize: 400,
      maxDocs: 2400,
    }),
  ]);

  for (const p of pool.items) {
    if (!p.isHiddenFromDirectory && p.accountStatus === 'active') {
      cacheDiscoveredUserProfile(p);
      collectedByUid.set(p.uid, p);
    }
  }

  for (const dp of directProfiles) {
    if (!collectedByUid.has(dp.uid)) {
      collectedByUid.set(dp.uid, dp);
    }
  }

  const matchedProfiles = filterMemberMatches(
    Array.from(collectedByUid.values()),
    rawQuery
  );
  const page = sliceWithOffsetCursor(matchedProfiles, SEARCH_BATCH_SIZE, offset);

  return {
    items: page.items,
    cursor: toSliceCursor(page.nextOffset),
    hasMore: page.hasMore,
    loaded: true,
    error: false,
  };
}

async function fetchPostsBatch(
  rawQuery: string,
  cursor: SearchSliceCursor | null
): Promise<SearchSliceState<SearchableCommunityPostItem>> {
  const offset = toSliceOffset(cursor);
  const pool = await fetchPublishedCollectionCached<CommunityPost>(
    COLLECTION_NAMES.posts,
    2400
  );
  const rawPosts = sortTimestampedDesc(pool.items);
  const authorMap = await hydrateAuthorsByUids(rawPosts.map((p) => p.ownerUID));

  const searchable: SearchableCommunityPostItem[] =
    filterCommunityPostsByAccessibleAuthors(
      rawPosts.map((post) => ({
        post,
        author: authorMap.get(post.ownerUID) ?? null,
      }))
    );

  const matched = filterCommunityPosts(searchable, rawQuery);
  const page = sliceWithOffsetCursor(matched, SEARCH_BATCH_SIZE, offset);

  return {
    items: page.items,
    cursor: toSliceCursor(page.nextOffset),
    hasMore: page.hasMore,
    loaded: true,
    error: false,
  };
}

async function fetchUpdatesBatch(
  rawQuery: string,
  cursor: SearchSliceCursor | null
): Promise<{
  slice: SearchSliceState<AdminUpdate>;
  authors: Map<string, PublicProfileProjection>;
}> {
  const offset = toSliceOffset(cursor);
  const pool = await fetchPublishedCollectionCached<AdminUpdate>(
    COLLECTION_NAMES.updates,
    1200
  );
  const rawUpdates = sortTimestampedDesc(pool.items);
  const matched = filterAdminUpdates(rawUpdates, rawQuery);
  const page = sliceWithOffsetCursor(matched, SEARCH_BATCH_SIZE, offset);

  const publicUids = Array.from(
    new Set(
      page.items
        .filter((u) => u.authorMode === 'public_admin' && u.ownerUID)
        .map((u) => u.ownerUID!)
    )
  );
  const authors =
    publicUids.length > 0
      ? await hydrateAuthorsByUids(publicUids)
      : new Map<string, PublicProfileProjection>();

  return {
    slice: {
      items: page.items,
      cursor: toSliceCursor(page.nextOffset),
      hasMore: page.hasMore,
      loaded: true,
      error: false,
    },
    authors,
  };
}

async function fetchAnonymousBatch(
  rawQuery: string,
  cursor: SearchSliceCursor | null
): Promise<SearchSliceState<AnonymousPost>> {
  const offset = toSliceOffset(cursor);
  const pool = await fetchPublishedCollectionCached<Record<string, unknown>>(
    COLLECTION_NAMES.anonymousPosts,
    2400
  );
  const rawDocs = sortTimestampedDesc(
    pool.items as Array<Record<string, unknown> & { createdAt?: unknown; id?: string }>
  );
  const matched = filterAnonymousPosts(rawDocs, rawQuery);
  const page = sliceWithOffsetCursor(matched, SEARCH_BATCH_SIZE, offset);

  return {
    items: page.items,
    cursor: toSliceCursor(page.nextOffset),
    hasMore: page.hasMore,
    loaded: true,
    error: false,
  };
}

async function fetchMarketplaceBatch(
  rawQuery: string,
  cursor: SearchSliceCursor | null
): Promise<{
  slice: SearchSliceState<MarketplaceListing>;
  sellers: Map<string, PublicProfileProjection>;
}> {
  const offset = toSliceOffset(cursor);
  const pool = await fetchSingleFieldCollectionCached<MarketplaceListing>({
    collectionName: COLLECTION_NAMES.marketplaceListings,
    filter: { field: 'status', op: '==', value: 'active' },
    batchSize: 400,
    maxDocs: 2400,
  });
  const listings = sortTimestampedDesc(pool.items);
  const matchedRaw = filterMarketplaceListings(listings, rawQuery);
  const sellers =
    matchedRaw.length > 0
      ? await fetchMarketplaceSellersMap(matchedRaw).catch(
          () => new Map<string, PublicProfileProjection>()
        )
      : new Map<string, PublicProfileProjection>();
  const matched = matchedRaw.filter((item) => {
    const seller = sellers.get(item.ownerUID);
    return Boolean(seller && seller.accountStatus !== 'suspended');
  });
  const page = sliceWithOffsetCursor(matched, SEARCH_BATCH_SIZE, offset);

  return {
    slice: {
      items: page.items,
      cursor: toSliceCursor(page.nextOffset),
      hasMore: page.hasMore,
      loaded: true,
      error: false,
    },
    sellers,
  };
}

async function fetchEventsBatch(
  rawQuery: string,
  cursor: SearchSliceCursor | null
): Promise<SearchSliceState<CampusEvent>> {
  const offset = toSliceOffset(cursor);
  const pool = await fetchSingleFieldCollectionCached<CampusEvent>({
    collectionName: COLLECTION_NAMES.events,
    filter: { field: 'published', op: '==', value: true },
    batchSize: 300,
    maxDocs: 1200,
  });
  const events = sortEventsChronologicalClient(
    pool.items.filter((evt) => isCampusEventPublished(evt))
  );
  const matched = filterCampusEvents(events, rawQuery);
  const page = sliceWithOffsetCursor(matched, SEARCH_BATCH_SIZE, offset);

  return {
    items: page.items,
    cursor: toSliceCursor(page.nextOffset),
    hasMore: page.hasMore,
    loaded: true,
    error: false,
  };
}

async function fetchOpportunitiesBatch(
  rawQuery: string,
  cursor: SearchSliceCursor | null
): Promise<SearchSliceState<Opportunity>> {
  const offset = toSliceOffset(cursor);
  const pool = await fetchSingleFieldCollectionCached<Opportunity>({
    collectionName: COLLECTION_NAMES.opportunities,
    filter: { field: 'status', op: '==', value: 'active' },
    batchSize: 300,
    maxDocs: 1200,
  });
  const opps = [...pool.items].sort((a, b) => {
    const aMs = extractTimestampMs(a.expiresAt) ?? Number.MAX_SAFE_INTEGER;
    const bMs = extractTimestampMs(b.expiresAt) ?? Number.MAX_SAFE_INTEGER;
    if (aMs !== bMs) return aMs - bMs;
    return (extractTimestampMs(b.createdAt) ?? 0) - (extractTimestampMs(a.createdAt) ?? 0);
  });
  const matched = filterOpportunities(opps, rawQuery);
  const page = sliceWithOffsetCursor(matched, SEARCH_BATCH_SIZE, offset);

  return {
    items: page.items,
    cursor: toSliceCursor(page.nextOffset),
    hasMore: page.hasMore,
    loaded: true,
    error: false,
  };
}

async function fetchTrustedCircleBatch(
  rawQuery: string,
  cursor: SearchSliceCursor | null
): Promise<SearchSliceState<TrustedContact>> {
  const offset = toSliceOffset(cursor);
  const pool = await fetchSingleFieldCollectionCached<TrustedContact>({
    collectionName: COLLECTION_NAMES.trustedContacts,
    batchSize: 300,
    maxDocs: 1200,
  });
  const matched = filterTrustedContacts(pool.items, rawQuery);
  const page = sliceWithOffsetCursor(matched, SEARCH_BATCH_SIZE, offset);

  return {
    items: page.items,
    cursor: toSliceCursor(page.nextOffset),
    hasMore: page.hasMore,
    loaded: true,
    error: false,
  };
}

/**
 * Searches only the required slices that are not yet loaded in the cached bundle,
 * preserving previously loaded results across category tab switches or return navigation.
 */
export async function executeScopedSearchDiscovery(input: {
  rawQuery: string;
  scope: SearchScopeId;
  forceRefresh?: boolean;
}): Promise<SearchDiscoveryBundle> {
  const normalized = normalizeSearchInput(input.rawQuery);
  const flightKey = `search:${getBundleCacheKey(normalized)}:${input.scope}:${
    input.forceRefresh ? 'refresh' : 'swr'
  }`;

  return searchSingleFlight.run(flightKey, async () => {
    const bundle =
      (!input.forceRefresh && getCachedSearchBundle(normalized)) ||
      createEmptySearchBundle(normalized);

    const requiredCollections = getRequiredCollectionsForScope(input.scope);
    const missingCollections = requiredCollections.filter((key) => {
      if (input.forceRefresh) return true;
      return !bundle[key].loaded || bundle[key].error;
    });

    if (missingCollections.length === 0) {
      return bundle;
    }

    const nextBundle: SearchDiscoveryBundle = {
      ...bundle,
      updateAuthors: new Map(bundle.updateAuthors),
      marketplaceSellers: new Map(bundle.marketplaceSellers),
    };

    await Promise.all(
      missingCollections.map(async (key) => {
        try {
          if (key === 'people') {
            nextBundle.people = await fetchPeopleBatch(normalized, null);
          } else if (key === 'posts') {
            nextBundle.posts = await fetchPostsBatch(normalized, null);
          } else if (key === 'updates') {
            const { slice, authors } = await fetchUpdatesBatch(normalized, null);
            nextBundle.updates = slice;
            authors.forEach((v, k) => nextBundle.updateAuthors.set(k, v));
          } else if (key === 'anonymous') {
            nextBundle.anonymous = await fetchAnonymousBatch(normalized, null);
          } else if (key === 'marketplace') {
            const { slice, sellers } = await fetchMarketplaceBatch(
              normalized,
              null
            );
            nextBundle.marketplace = slice;
            sellers.forEach((v, k) => nextBundle.marketplaceSellers.set(k, v));
          } else if (key === 'events') {
            nextBundle.events = await fetchEventsBatch(normalized, null);
          } else if (key === 'opportunities') {
            nextBundle.opportunities = await fetchOpportunitiesBatch(
              normalized,
              null
            );
          } else if (key === 'trustedCircle') {
            nextBundle.trustedCircle = await fetchTrustedCircleBatch(
              normalized,
              null
            );
          }
        } catch {
          nextBundle[key] = {
            ...nextBundle[key],
            loaded: true,
            error: true,
          } as never;
        }
      })
    );

    setCachedSearchBundle(nextBundle);
    return nextBundle;
  });
}

/**
 * Progressive cursor-based pagination for a specific search slice.
 */
export async function loadMoreSearchSlice(input: {
  bundle: SearchDiscoveryBundle;
  sliceKey: SearchCollectionKey;
}): Promise<SearchDiscoveryBundle> {
  const { bundle, sliceKey } = input;
  const currentSlice = bundle[sliceKey];
  if (!currentSlice.hasMore || !currentSlice.cursor) {
    return bundle;
  }

  const nextBundle: SearchDiscoveryBundle = {
    ...bundle,
    updateAuthors: new Map(bundle.updateAuthors),
    marketplaceSellers: new Map(bundle.marketplaceSellers),
  };

  if (sliceKey === 'people') {
    const extra = await fetchPeopleBatch(
      bundle.normalizedQuery,
      currentSlice.cursor
    );
    nextBundle.people = {
      items: deduplicateByKey(
        [...bundle.people.items, ...extra.items],
        (m) => m.username.toLowerCase()
      ),
      cursor: extra.cursor,
      hasMore: extra.hasMore,
      loaded: true,
      error: false,
    };
  } else if (sliceKey === 'posts') {
    const extra = await fetchPostsBatch(
      bundle.normalizedQuery,
      currentSlice.cursor
    );
    nextBundle.posts = {
      items: deduplicateByKey(
        [...bundle.posts.items, ...extra.items],
        (item) => item.post.id
      ),
      cursor: extra.cursor,
      hasMore: extra.hasMore,
      loaded: true,
      error: false,
    };
  } else if (sliceKey === 'updates') {
    const { slice, authors } = await fetchUpdatesBatch(
      bundle.normalizedQuery,
      currentSlice.cursor
    );
    authors.forEach((v, k) => nextBundle.updateAuthors.set(k, v));
    nextBundle.updates = {
      items: deduplicateByKey(
        [...bundle.updates.items, ...slice.items],
        (u) => u.id
      ),
      cursor: slice.cursor,
      hasMore: slice.hasMore,
      loaded: true,
      error: false,
    };
  } else if (sliceKey === 'anonymous') {
    const extra = await fetchAnonymousBatch(
      bundle.normalizedQuery,
      currentSlice.cursor
    );
    nextBundle.anonymous = {
      items: deduplicateByKey(
        [...bundle.anonymous.items, ...extra.items],
        (p) => p.id
      ),
      cursor: extra.cursor,
      hasMore: extra.hasMore,
      loaded: true,
      error: false,
    };
  } else if (sliceKey === 'marketplace') {
    const { slice, sellers } = await fetchMarketplaceBatch(
      bundle.normalizedQuery,
      currentSlice.cursor
    );
    sellers.forEach((v, k) => nextBundle.marketplaceSellers.set(k, v));
    nextBundle.marketplace = {
      items: deduplicateByKey(
        [...bundle.marketplace.items, ...slice.items],
        (l) => l.id
      ),
      cursor: slice.cursor,
      hasMore: slice.hasMore,
      loaded: true,
      error: false,
    };
  } else if (sliceKey === 'events') {
    const extra = await fetchEventsBatch(
      bundle.normalizedQuery,
      currentSlice.cursor
    );
    nextBundle.events = {
      items: deduplicateByKey(
        [...bundle.events.items, ...extra.items],
        (e) => e.id
      ),
      cursor: extra.cursor,
      hasMore: extra.hasMore,
      loaded: true,
      error: false,
    };
  } else if (sliceKey === 'opportunities') {
    const extra = await fetchOpportunitiesBatch(
      bundle.normalizedQuery,
      currentSlice.cursor
    );
    nextBundle.opportunities = {
      items: deduplicateByKey(
        [...bundle.opportunities.items, ...extra.items],
        (o) => o.id
      ),
      cursor: extra.cursor,
      hasMore: extra.hasMore,
      loaded: true,
      error: false,
    };
  } else if (sliceKey === 'trustedCircle') {
    const extra = await fetchTrustedCircleBatch(
      bundle.normalizedQuery,
      currentSlice.cursor
    );
    nextBundle.trustedCircle = {
      items: deduplicateByKey(
        [...bundle.trustedCircle.items, ...extra.items],
        (c) => c.id
      ),
      cursor: extra.cursor,
      hasMore: extra.hasMore,
      loaded: true,
      error: false,
    };
  }

  setCachedSearchBundle(nextBundle);
  return nextBundle;
}

export async function fetchSearchViewerInteractions(
  viewerUid: string | null
): Promise<SearchViewerInteractions> {
  if (!viewerUid) {
    return {
      viewerUid: null,
      likedPostIds: new Set(),
      savedPostIds: new Set(),
      likedUpdateIds: new Set(),
      savedUpdateIds: new Set(),
      likedAnonIds: new Set(),
      savedAnonIds: new Set(),
      ownedAnonPostIds: new Set(),
      ownedAnonCommentIds: new Set(),
      likedEventIds: new Set(),
      savedEventIds: new Set(),
      savedOpportunityIds: new Set(),
      loadedForUid: null,
    };
  }

  const snap = await fetchViewerInteractionSnapshot(viewerUid);

  return {
    viewerUid,
    likedPostIds: new Set(snap.likedByCollection.posts),
    savedPostIds: new Set(snap.savedByCollection.posts),
    likedUpdateIds: new Set(snap.likedByCollection.updates),
    savedUpdateIds: new Set(snap.savedByCollection.updates),
    likedAnonIds: new Set(snap.likedByCollection.anonymousPosts),
    savedAnonIds: new Set(snap.savedByCollection.anonymousPosts),
    ownedAnonPostIds: new Set(snap.ownedAnonymous.postIds),
    ownedAnonCommentIds: new Set(snap.ownedAnonymous.commentIds),
    likedEventIds: new Set(snap.likedByCollection.events),
    savedEventIds: new Set(snap.savedByCollection.events),
    savedOpportunityIds: new Set(snap.savedByCollection.opportunities),
    loadedForUid: viewerUid,
  };
}

// ---------------------------------------------------------------------------
// Lightweight Cached Suggestion Seed (prevents hammering DB while typing)
// ---------------------------------------------------------------------------

export interface SearchSuggestionSeed {
  members: PublicProfileProjection[];
  dynamicTerms: Array<{
    term: string;
    subtitle?: string;
    targetScope?: SearchScopeId;
  }>;
  fetchedAt: number;
}

let cachedSuggestionSeed: SearchSuggestionSeed | null = null;
const SUGGESTION_SEED_TTL_MS = 5 * 60 * 1000;

export async function hydrateSearchSuggestionSeed(): Promise<SearchSuggestionSeed | null> {
  if (
    cachedSuggestionSeed &&
    Date.now() - cachedSuggestionSeed.fetchedAt < SUGGESTION_SEED_TTL_MS
  ) {
    return cachedSuggestionSeed;
  }
  const stored = await readPersistentContent<SearchSuggestionSeed>(
    SEARCH_SEED_IDB_KEY,
    { maxAgeMs: 60 * 60 * 1000 }
  );
  if (stored) {
    cachedSuggestionSeed = stored;
  }
  return stored;
}

export async function fetchSearchSuggestionSeed(): Promise<SearchSuggestionSeed> {
  if (
    cachedSuggestionSeed &&
    Date.now() - cachedSuggestionSeed.fetchedAt < SUGGESTION_SEED_TTL_MS
  ) {
    return cachedSuggestionSeed;
  }

  return searchSingleFlight.run('search:seed', async () => {
    const [usersResult, postsResult, eventsResult, oppsResult, mktResult] =
      await Promise.allSettled([
        fetchSingleFieldCollectionCached<PublicUserProfile>({
          collectionName: COLLECTION_NAMES.users,
          filter: { field: 'isHiddenFromDirectory', op: '==', value: false },
          batchSize: 400,
          maxDocs: 2400,
        }),
        fetchPublishedCollectionCached<CommunityPost>(COLLECTION_NAMES.posts, 2400),
        fetchSingleFieldCollectionCached<CampusEvent>({
          collectionName: COLLECTION_NAMES.events,
          filter: { field: 'published', op: '==', value: true },
          batchSize: 300,
          maxDocs: 1200,
        }),
        fetchSingleFieldCollectionCached<Opportunity>({
          collectionName: COLLECTION_NAMES.opportunities,
          filter: { field: 'status', op: '==', value: 'active' },
          batchSize: 300,
          maxDocs: 1200,
        }),
        fetchSingleFieldCollectionCached<MarketplaceListing>({
          collectionName: COLLECTION_NAMES.marketplaceListings,
          filter: { field: 'status', op: '==', value: 'active' },
          batchSize: 400,
          maxDocs: 2400,
        }),
      ]);

    const suspendedUserUids = new Set<string>();
    const activeUserUids = new Set<string>();
    const members: PublicProfileProjection[] = [];
    if (usersResult.status === 'fulfilled') {
      for (const profile of usersResult.value.items) {
        if (profile.accountStatus === 'suspended') {
          suspendedUserUids.add(profile.uid);
          continue;
        }
        activeUserUids.add(profile.uid);
        const proj = cacheDiscoveredUserProfile(profile);
        if (proj && members.length < 80) {
          members.push(proj);
        }
      }
    }

    const dynamicTerms: SearchSuggestionSeed['dynamicTerms'] = [];
    const seenTerms = new Set<string>();
    const addTerm = (
      term: string | undefined,
      subtitle: string,
      targetScope: SearchScopeId
    ) => {
      const clean = term?.trim();
      if (!clean || clean.length < 3 || clean.length > 64) return;
      const lower = clean.toLowerCase();
      if (seenTerms.has(lower)) return;
      seenTerms.add(lower);
      dynamicTerms.push({ term: clean, subtitle, targetScope });
    };

    if (postsResult.status === 'fulfilled') {
      for (const p of sortTimestampedDesc(postsResult.value.items)) {
        if (
          suspendedUserUids.has(p.ownerUID) ||
          isAuthorUidPubliclySuspendedOrUnavailable(p.ownerUID) ||
          (!activeUserUids.has(p.ownerUID) && p.authorRole !== 'supreme_admin')
        ) {
          continue;
        }
        addTerm(p.title, `Post · ${p.category}`, 'posts');
        if (dynamicTerms.length >= 15) break;
      }
    }
    if (eventsResult.status === 'fulfilled') {
      for (const ev of sortEventsChronologicalClient(eventsResult.value.items).slice(0, 12)) {
        if (isCampusEventPublished(ev) && ev.status !== 'cancelled') {
          addTerm(ev.title, `Event · ${ev.venue}`, 'upcoming-events');
        }
      }
    }
    if (oppsResult.status === 'fulfilled') {
      for (const opp of sortTimestampedDesc(oppsResult.value.items).slice(0, 12)) {
        addTerm(
          opp.title,
          `Opportunity · ${opp.organisation}`,
          'opportunities'
        );
      }
    }
    if (mktResult.status === 'fulfilled') {
      let mktAdded = 0;
      for (const m of sortTimestampedDesc(mktResult.value.items)) {
        if (
          m.approvalStatus === 'approved' &&
          activeUserUids.has(m.ownerUID) &&
          !suspendedUserUids.has(m.ownerUID) &&
          !isAuthorUidPubliclySuspendedOrUnavailable(m.ownerUID)
        ) {
          addTerm(m.title, `Marketplace · ${m.category}`, 'marketplace');
          mktAdded += 1;
          if (mktAdded >= 12) break;
        }
      }
    }

    cachedSuggestionSeed = {
      members,
      dynamicTerms,
      fetchedAt: Date.now(),
    };
    void writePersistentContent(SEARCH_SEED_IDB_KEY, cachedSuggestionSeed, {
      viewerKey: 'public',
      scope: 'public',
    });
    return cachedSuggestionSeed;
  });
}

export function getCachedSuggestionSeedSnapshot(): SearchSuggestionSeed | null {
  return cachedSuggestionSeed;
}

export function mergeMembersIntoSuggestionSeed(
  incomingMembers: readonly PublicProfileProjection[]
): void {
  if (!cachedSuggestionSeed || incomingMembers.length === 0) return;
  const byLower = new Map<string, PublicProfileProjection>();
  for (const m of cachedSuggestionSeed.members) {
    byLower.set(m.username.toLowerCase(), m);
  }
  for (const m of incomingMembers) {
    if (m.accountStatus !== 'active') continue;
    byLower.set(m.username.toLowerCase(), m);
  }
  cachedSuggestionSeed = {
    ...cachedSuggestionSeed,
    members: Array.from(byLower.values()).slice(0, 80),
  };
}

function patchSearchBundleAndSeedFollowCount(
  targetUsernameLower: string,
  following: boolean
): void {
  const delta = following ? 1 : -1;

  for (const [key, bundle] of Array.from(bundleCache.entries())) {
    let changed = false;
    const nextPeople = bundle.people.items.map((member) => {
      if (member.username.toLowerCase() !== targetUsernameLower) return member;
      changed = true;
      return {
        ...member,
        followersCount: Math.max(0, (member.followersCount ?? 0) + delta),
      };
    });
    const nextPosts = bundle.posts.items.map((entry) => {
      if (
        !entry.author ||
        entry.author.username.toLowerCase() !== targetUsernameLower
      ) {
        return entry;
      }
      changed = true;
      return {
        ...entry,
        author: {
          ...entry.author,
          followersCount: Math.max(
            0,
            (entry.author.followersCount ?? 0) + delta
          ),
        },
      };
    });
    const nextSellers = new Map(bundle.marketplaceSellers);
    nextSellers.forEach((seller, sellerUid) => {
      if (seller.username.toLowerCase() === targetUsernameLower) {
        changed = true;
        nextSellers.set(sellerUid, {
          ...seller,
          followersCount: Math.max(0, (seller.followersCount ?? 0) + delta),
        });
      }
    });
    if (changed) {
      const updatedBundle: SearchDiscoveryBundle = {
        ...bundle,
        people: { ...bundle.people, items: nextPeople },
        posts: { ...bundle.posts, items: nextPosts },
        marketplaceSellers: nextSellers,
      };
      bundleCache.set(key, updatedBundle);
      setCachedSearchBundle(updatedBundle);
    }
  }

  if (cachedSuggestionSeed) {
    let seedChanged = false;
    const nextMembers = cachedSuggestionSeed.members.map((member) => {
      if (member.username.toLowerCase() !== targetUsernameLower) return member;
      seedChanged = true;
      return {
        ...member,
        followersCount: Math.max(0, (member.followersCount ?? 0) + delta),
      };
    });
    if (seedChanged) {
      cachedSuggestionSeed = {
        ...cachedSuggestionSeed,
        members: nextMembers,
      };
      void writePersistentContent(SEARCH_SEED_IDB_KEY, cachedSuggestionSeed, {
        viewerKey: 'public',
        scope: 'public',
      });
    }
  }

  const cachedUid = usernameToUidCache.get(targetUsernameLower);
  if (cachedUid) {
    const cachedAuthor = authorProjectionCache.get(cachedUid);
    if (cachedAuthor) {
      authorProjectionCache.set(cachedUid, {
        ...cachedAuthor,
        followersCount: Math.max(0, (cachedAuthor.followersCount ?? 0) + delta),
      });
    }
  }
}

function patchSearchBundleAndSeedProfile(
  uid: string,
  patchOrProfile: Partial<PublicProfileProjection>
): void {
  const lower = patchOrProfile.username?.trim().toLowerCase();
  for (const [key, bundle] of Array.from(bundleCache.entries())) {
    let changed = false;
    const nextPeople = bundle.people.items.map((member) => {
      const uidMatched = usernameToUidCache.get(member.username.toLowerCase()) === uid;
      const unameMatched = lower && member.username.toLowerCase() === lower;
      if (!uidMatched && !unameMatched) return member;
      changed = true;
      return { ...member, ...patchOrProfile };
    });
    const nextPosts = bundle.posts.items.map((entry) => {
      if (entry.post.ownerUID !== uid || !entry.author) return entry;
      changed = true;
      return { ...entry, author: { ...entry.author, ...patchOrProfile } };
    });
    const nextSellers = new Map(bundle.marketplaceSellers);
    const existingSeller = nextSellers.get(uid);
    if (existingSeller) {
      changed = true;
      nextSellers.set(uid, { ...existingSeller, ...patchOrProfile });
    }
    if (changed) {
      const updatedBundle: SearchDiscoveryBundle = {
        ...bundle,
        people: { ...bundle.people, items: nextPeople },
        posts: { ...bundle.posts, items: nextPosts },
        marketplaceSellers: nextSellers,
      };
      bundleCache.set(key, updatedBundle);
      setCachedSearchBundle(updatedBundle);
    }
  }

  if (cachedSuggestionSeed) {
    let seedChanged = false;
    const nextMembers = cachedSuggestionSeed.members.map((member) => {
      const uidMatched = usernameToUidCache.get(member.username.toLowerCase()) === uid;
      const unameMatched = lower && member.username.toLowerCase() === lower;
      if (!uidMatched && !unameMatched) return member;
      seedChanged = true;
      return { ...member, ...patchOrProfile };
    });
    if (seedChanged) {
      cachedSuggestionSeed = {
        ...cachedSuggestionSeed,
        members: nextMembers,
      };
      void writePersistentContent(SEARCH_SEED_IDB_KEY, cachedSuggestionSeed, {
        viewerKey: 'public',
        scope: 'public',
      });
    }
  }
}

registerSearchCacheInvalidator({
  invalidate: () => {
    bundleCache.clear();
    cachedSuggestionSeed = null;
    void purgePersistentContentByPrefix('search:');
  },
  clearAuthorCache: () => {
    authorProjectionCache.clear();
  },
  patchAuthor: (uid, profile) => {
    authorProjectionCache.set(uid, profile);
    if (profile.username) {
      usernameToUidCache.set(profile.username.toLowerCase(), uid);
    }
    patchSearchBundleAndSeedProfile(uid, profile);
  },
  patchAuthorPartial: (uid, patch) => {
    const existing = authorProjectionCache.get(uid);
    if (existing) {
      authorProjectionCache.set(uid, { ...existing, ...patch });
    }
    patchSearchBundleAndSeedProfile(uid, patch);
  },
  patchFollowCount: (targetUsername, following) => {
    patchSearchBundleAndSeedFollowCount(targetUsername.trim().toLowerCase(), following);
  },
});
