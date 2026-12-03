import {
  isMarketplaceListingExpired,
  type AdminUpdate,
  type AnonymousComment,
  type CampusEvent,
  type CommunityPost,
  type MarketplaceListing,
  type NotificationEventType,
  type NotificationItem,
  type PostComment,
  type PublicProfileProjection,
  type PublicUserProfile,
} from '../types/database';
import { toPublicProfileProjection } from './authValidation';
import { extractTimestampMs } from './contextualSearch';

export type CommentTargetScope =
  | 'posts'
  | 'anonymousPosts'
  | 'events'
  | 'updates'
  | 'marketplaceListings';

export interface OffsetPaginationResult<T> {
  items: T[];
  nextOffset: number | null;
  hasMore: boolean;
}

export function sortTimestampedDesc<
  T extends { createdAt?: unknown; id?: string },
>(items: readonly T[]): T[] {
  return [...items].sort((a, b) => {
    const aMs = extractTimestampMs(a.createdAt) ?? 0;
    const bMs = extractTimestampMs(b.createdAt) ?? 0;
    if (bMs !== aMs) return bMs - aMs;
    return (b.id ?? '').localeCompare(a.id ?? '');
  });
}

export function sortTimestampedAsc<
  T extends { createdAt?: unknown; id?: string },
>(items: readonly T[]): T[] {
  return [...items].sort((a, b) => {
    const aMs = extractTimestampMs(a.createdAt) ?? 0;
    const bMs = extractTimestampMs(b.createdAt) ?? 0;
    if (aMs !== bMs) return aMs - bMs;
    return (a.id ?? '').localeCompare(b.id ?? '');
  });
}

export function sortEventsChronologicalClient<
  T extends { eventDate?: unknown; createdAt?: unknown; id?: string },
>(items: readonly T[]): T[] {
  return [...items].sort((a, b) => {
    const aMs =
      extractTimestampMs(a.eventDate) ?? extractTimestampMs(a.createdAt) ?? 0;
    const bMs =
      extractTimestampMs(b.eventDate) ?? extractTimestampMs(b.createdAt) ?? 0;
    if (aMs !== bMs) return aMs - bMs;
    return (a.id ?? '').localeCompare(b.id ?? '');
  });
}

export function sortCommunityPostsClient(
  items: readonly CommunityPost[]
): CommunityPost[] {
  return [...items].sort((a, b) => {
    if (Boolean(a.isPinned) !== Boolean(b.isPinned)) {
      return a.isPinned ? -1 : 1;
    }
    const aMs = extractTimestampMs(a.createdAt) ?? 0;
    const bMs = extractTimestampMs(b.createdAt) ?? 0;
    if (bMs !== aMs) return bMs - aMs;
    return a.id.localeCompare(b.id);
  });
}

export function sortAdminUpdatesClient(
  items: readonly AdminUpdate[]
): AdminUpdate[] {
  return [...items].sort((a, b) => {
    if (Boolean(a.isPinned) !== Boolean(b.isPinned)) {
      return a.isPinned ? -1 : 1;
    }
    const aMs = extractTimestampMs(a.createdAt) ?? 0;
    const bMs = extractTimestampMs(b.createdAt) ?? 0;
    if (bMs !== aMs) return bMs - aMs;
    return a.id.localeCompare(b.id);
  });
}

export function filterAndSortCommentsForTarget<
  T extends PostComment | AnonymousComment,
>(options: {
  comments: readonly T[];
  postId: string;
  targetCollection: CommentTargetScope;
}): T[] {
  const { comments, postId, targetCollection } = options;
  const matched = comments.filter((item) => {
    if (item.postId !== postId) return false;
    if (item.status && item.status !== 'published') return false;
    if (targetCollection === 'anonymousPosts') {
      return true;
    }
    const postComment = item as PostComment;
    if (targetCollection === 'posts') {
      return (
        !postComment.targetCollection ||
        postComment.targetCollection === 'posts'
      );
    }
    if (targetCollection === 'events') {
      return (
        !postComment.targetCollection ||
        postComment.targetCollection === 'events'
      );
    }
    return postComment.targetCollection === targetCollection;
  });

  return sortTimestampedAsc(matched);
}

export function filterAndSortActiveMarketplaceListings(
  listings: readonly MarketplaceListing[],
  nowMs: number = Date.now(),
  ownerUid?: string
): MarketplaceListing[] {
  return sortTimestampedDesc(
    listings.filter((listing) => {
      if (listing.status !== 'active') return false;
      if (listing.approvalStatus !== 'approved') return false;
      if (ownerUid && listing.ownerUID !== ownerUid) return false;
      const exp = extractTimestampMs(listing.expiresAt);
      return exp === null || !isMarketplaceListingExpired(exp, nowMs);
    })
  );
}

export function partitionTrustedCircleMembers(
  profiles: readonly PublicUserProfile[]
): {
  supremeAdmins: PublicProfileProjection[];
  verifiedMembers: PublicProfileProjection[];
} {
  const adminMap = new Map<string, PublicUserProfile>();
  const verifiedMap = new Map<string, PublicUserProfile>();

  for (const profile of profiles) {
    if (!profile || profile.isHiddenFromDirectory) continue;
    if (profile.accountStatus !== 'active') continue;

    if (profile.badge === 'supreme_admin') {
      adminMap.set(profile.uid, profile);
    } else if (
      profile.badge === 'verified' ||
      (profile.badge === 'moderator' && profile.isVerified === true)
    ) {
      verifiedMap.set(profile.uid, profile);
    }
  }

  const supremeAdmins = Array.from(adminMap.values())
    .sort((a, b) => a.fullName.localeCompare(b.fullName))
    .map(toPublicProfileProjection);

  const verifiedMembers = Array.from(verifiedMap.values())
    .sort((a, b) => a.fullName.localeCompare(b.fullName))
    .map(toPublicProfileProjection);

  return { supremeAdmins, verifiedMembers };
}

export function filterUnreadNotificationsSummaryClient(
  items: readonly Partial<NotificationItem & { id: string }>[]
): Array<{ id: string; eventType: NotificationEventType }> {
  const summary: Array<{ id: string; eventType: NotificationEventType }> = [];
  for (const item of items) {
    if (!item.id || item.isRead !== false) continue;
    summary.push({
      id: item.id,
      eventType: (item.eventType ?? 'announcement') as NotificationEventType,
    });
  }
  return summary;
}

export function sliceWithOffsetCursor<T>(
  items: readonly T[],
  pageSize: number,
  offset = 0
): OffsetPaginationResult<T> {
  const safeSize = Math.max(1, Math.floor(pageSize));
  const safeOffset = Math.max(0, Math.floor(offset));
  const slice = items.slice(safeOffset, safeOffset + safeSize);
  const nextPos = safeOffset + slice.length;
  const hasMore = nextPos < items.length;
  return {
    items: slice,
    nextOffset: hasMore ? nextPos : null,
    hasMore,
  };
}

export type SortableCampusEvent = CampusEvent;
