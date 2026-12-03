import {
  collection,
  getDocs,
  limit,
  query,
  startAfter,
  where,
  type DocumentData,
  type QueryConstraint,
  type QueryDocumentSnapshot,
  type WhereFilterOp,
} from 'firebase/firestore';
import { db } from '../lib/firebase';
import { COLLECTION_NAMES } from '../types/database';
import {
  SingleFlightRegistry,
  withOperationTimeout,
} from '../utils/cacheSync';
import { subscribeCacheMutations } from './cacheInvalidation';

export interface SingleFieldFilter {
  field: string;
  op: WhereFilterOp;
  value: unknown;
}

export interface PaginatedNoIndexFetchOptions {
  collectionName: string;
  filter?: SingleFieldFilter | null;
  batchSize?: number;
  maxDocs?: number;
}

export interface PaginatedNoIndexResult<T> {
  docs: QueryDocumentSnapshot<DocumentData>[];
  items: T[];
  truncated: boolean;
}

/**
 * Executes paginated collection reads using AT MOST ONE single-field `where()`
 * clause and ZERO `orderBy()` clauses so Firestore never demands a composite index.
 * Sorting and secondary filtering happen cleanly in TypeScript on the client.
 */
export async function fetchCollectionDocsPaginated<T = Record<string, unknown>>(
  options: PaginatedNoIndexFetchOptions
): Promise<PaginatedNoIndexResult<T>> {
  const batchSize = Math.max(25, Math.min(500, options.batchSize ?? 400));
  const maxDocs = Math.max(batchSize, options.maxDocs ?? 2400);

  const collectedDocs: QueryDocumentSnapshot<DocumentData>[] = [];
  let cursor: QueryDocumentSnapshot<DocumentData> | null = null;
  let truncated = false;

  while (collectedDocs.length < maxDocs) {
    const remaining = maxDocs - collectedDocs.length;
    const fetchCount = Math.min(batchSize, remaining);
    const constraints: QueryConstraint[] = [];
    if (options.filter) {
      constraints.push(
        where(options.filter.field, options.filter.op, options.filter.value)
      );
    }
    if (cursor) {
      constraints.push(startAfter(cursor));
    }
    constraints.push(limit(fetchCount));

    const snap = await withOperationTimeout(
      getDocs(query(collection(db, options.collectionName), ...constraints)),
      10_000,
      'Loading took longer than expected. Please check your connection and try again.'
    ).catch((err) => {
      if (collectedDocs.length > 0) {
        truncated = true;
        return null;
      }
      throw err;
    });
    if (!snap || snap.empty) {
      break;
    }

    collectedDocs.push(...snap.docs);
    if (snap.size < fetchCount) {
      break;
    }
    if (collectedDocs.length >= maxDocs) {
      truncated = true;
      break;
    }
    cursor = snap.docs[snap.docs.length - 1];
  }

  return {
    docs: collectedDocs,
    items: collectedDocs.map((d) => d.data() as T),
    truncated,
  };
}

interface ShortCollectionCacheEntry {
  fetchedAt: number;
  docs: QueryDocumentSnapshot<DocumentData>[];
  items: unknown[];
  maxDocs: number;
  truncated: boolean;
}

const SHORT_CACHE_TTL_MS = 20_000;
const shortCollectionCache = new Map<string, ShortCollectionCacheEntry>();
const noIndexSingleFlight = new SingleFlightRegistry();

export function invalidateNoIndexCollectionCache(collectionName?: string): void {
  if (!collectionName) {
    shortCollectionCache.clear();
    return;
  }
  const prefix = `${collectionName}:`;
  for (const key of Array.from(shortCollectionCache.keys())) {
    if (key.startsWith(prefix)) {
      shortCollectionCache.delete(key);
    }
  }
}

subscribeCacheMutations((event) => {
  switch (event.type) {
    case 'community_post_created':
    case 'community_post_updated':
    case 'community_post_deleted':
    case 'community_post_reaction':
      invalidateNoIndexCollectionCache(COLLECTION_NAMES.posts);
      if (event.type === 'community_post_deleted') {
        invalidateNoIndexCollectionCache(COLLECTION_NAMES.postComments);
      }
      break;
    case 'anonymous_post_created':
    case 'anonymous_post_updated':
    case 'anonymous_post_deleted':
    case 'anonymous_post_reaction':
      invalidateNoIndexCollectionCache(COLLECTION_NAMES.anonymousPosts);
      if (event.type === 'anonymous_post_deleted') {
        invalidateNoIndexCollectionCache(COLLECTION_NAMES.anonymousComments);
      }
      break;
    case 'admin_update_created':
    case 'admin_update_updated':
    case 'admin_update_deleted':
    case 'admin_update_reaction':
      invalidateNoIndexCollectionCache(COLLECTION_NAMES.updates);
      if (event.type === 'admin_update_deleted') {
        invalidateNoIndexCollectionCache(COLLECTION_NAMES.postComments);
      }
      break;
    case 'admin_update_comment_mutated':
      invalidateNoIndexCollectionCache(COLLECTION_NAMES.updates);
      invalidateNoIndexCollectionCache(COLLECTION_NAMES.postComments);
      break;
    case 'marketplace_mutated':
      invalidateNoIndexCollectionCache(COLLECTION_NAMES.marketplaceListings);
      invalidateNoIndexCollectionCache(COLLECTION_NAMES.postComments);
      break;
    case 'event_mutated':
      invalidateNoIndexCollectionCache(COLLECTION_NAMES.events);
      invalidateNoIndexCollectionCache(COLLECTION_NAMES.postComments);
      break;
    case 'opportunity_mutated':
      invalidateNoIndexCollectionCache(COLLECTION_NAMES.opportunities);
      break;
    case 'trusted_circle_mutated':
      invalidateNoIndexCollectionCache(COLLECTION_NAMES.users);
      invalidateNoIndexCollectionCache(COLLECTION_NAMES.trustedContacts);
      break;
    case 'profile_updated':
      invalidateNoIndexCollectionCache(COLLECTION_NAMES.users);
      break;
    case 'viewer_reset':
      invalidateNoIndexCollectionCache();
      break;
    default:
      break;
  }
});

export async function fetchSingleFieldCollectionCached<
  T = Record<string, unknown>,
>(
  options: PaginatedNoIndexFetchOptions & { cacheTtlMs?: number }
): Promise<PaginatedNoIndexResult<T>> {
  const ttl = options.cacheTtlMs ?? SHORT_CACHE_TTL_MS;
  const reqMaxDocs = Math.max(25, options.maxDocs ?? 2400);
  const filterKey = options.filter
    ? `${options.filter.field}:${options.filter.op}:${JSON.stringify(options.filter.value)}`
    : 'all';
  const baseKey = `${options.collectionName}:${filterKey}`;
  const cacheKey = `${baseKey}:${reqMaxDocs}`;
  const now = Date.now();

  const exactCached = shortCollectionCache.get(cacheKey);
  if (exactCached && now - exactCached.fetchedAt < ttl) {
    return {
      docs: exactCached.docs,
      items: exactCached.items as T[],
      truncated: exactCached.truncated,
    };
  }

  for (const [existingKey, entry] of shortCollectionCache.entries()) {
    if (!existingKey.startsWith(`${baseKey}:`)) continue;
    if (now - entry.fetchedAt >= ttl) continue;
    if (!entry.truncated || entry.maxDocs >= reqMaxDocs) {
      const slicedDocs = entry.docs.slice(0, reqMaxDocs);
      const slicedItems = entry.items.slice(0, reqMaxDocs) as T[];
      return {
        docs: slicedDocs,
        items: slicedItems,
        truncated: entry.items.length > reqMaxDocs ? true : entry.truncated,
      };
    }
  }

  return noIndexSingleFlight.run(cacheKey, async () => {
    const fresh = await fetchCollectionDocsPaginated<T>(options);
    shortCollectionCache.set(cacheKey, {
      fetchedAt: Date.now(),
      docs: fresh.docs,
      items: fresh.items,
      maxDocs: reqMaxDocs,
      truncated: fresh.truncated,
    });
    return fresh;
  });
}

export async function fetchPublishedCollectionCached<
  T = Record<string, unknown>,
>(collectionName: string, maxDocs = 2400): Promise<PaginatedNoIndexResult<T>> {
  return fetchSingleFieldCollectionCached<T>({
    collectionName,
    filter: { field: 'status', op: '==', value: 'published' },
    batchSize: 400,
    maxDocs,
  });
}

export async function fetchPublishedCommentsPool(
  commentCollection:
    | typeof COLLECTION_NAMES.postComments
    | typeof COLLECTION_NAMES.anonymousComments
): Promise<PaginatedNoIndexResult<Record<string, unknown>>> {
  return fetchPublishedCollectionCached<Record<string, unknown>>(
    commentCollection,
    2400
  );
}
