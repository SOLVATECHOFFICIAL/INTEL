import React, { useEffect, useRef, useState } from 'react';
import {
  Check,
  CornerDownRight,
  Heart,
  Loader2,
  MessageCircle,
  Send,
} from 'lucide-react';
import { useFirebase } from '../../context/firebaseContext';
import { togglePostCommentReaction } from '../../services/events';
import {
  getThreadCommentsSnapshot,
  hydrateThreadCommentsSnapshot,
  saveThreadCommentsSnapshot,
} from '../../services/navigationStateCache';
import {
  clearPersistentDraft,
  loadPersistentDraft,
  savePersistentDraft,
} from '../../services/persistentCache';
import {
  addMarketplaceListingComment,
  deleteMarketplaceListingComment,
  editMarketplaceListingComment,
  fetchCommentsForMarketplaceListing,
  fetchViewerLikedPostIds,
  type CommentWithAuthor,
} from '../../services/socialPosts';
import {
  BLUEPRINT_LIMITS,
  canModeratorDeleteByBadge,
  collectCommentTreeIds,
  type MarketplaceListing,
  type PostComment,
  type PublicProfileProjection,
} from '../../types/database';
import {
  formatFirestoreOrAppError,
  toPublicProfileProjection,
} from '../../utils/authValidation';
import { extractTimestampMs } from '../../utils/contextualSearch';
import { reuseSetIfUnchanged } from '../../utils/cacheSync';
import {
  appendOptimisticCommentEntry,
  buildOptimisticCommentEntry,
  computeOptimisticCommentReactionMap,
  createOptimisticTempId,
  isOptimisticTempId,
  reconcileOptimisticCommentEntry,
  removeCommentTreeEntries,
  restoreCommentEntriesOrdered,
} from '../../utils/optimisticInteractions';
import { ProfileBadgesRow } from '../RoleBadge';
import { LinkifiedText } from '../shared/LinkifiedText';

interface MarketplaceListingCommentsProps {
  listingId: string;
  listingStatus: MarketplaceListing['status'];
  commentsCount: number;
  highlightCommentId?: string | null;
  onCommentsCountChange: (nextCount: number) => void;
  onNavigateProfile?: (username: string) => void;
  onRequireGuestAuth: () => void;
}

function formatCommentTime(value: unknown): string {
  const ms = extractTimestampMs(value);
  if (!ms) return 'Just now';
  return new Date(ms).toLocaleString('en-NG', {
    day: 'numeric',
    month: 'short',
    year: 'numeric',
    hour: '2-digit',
    minute: '2-digit',
  });
}

export const MarketplaceListingComments: React.FC<
  MarketplaceListingCommentsProps
> = ({
  listingId,
  listingStatus,
  commentsCount,
  highlightCommentId = null,
  onCommentsCountChange,
  onNavigateProfile,
  onRequireGuestAuth,
}) => {
  const { user, profile, effectiveTier, isSuspended } = useFirebase();
  const viewerUid = user?.uid ?? null;
  const viewerKey = viewerUid ?? 'guest';
  const isAdminOrOwner = effectiveTier === 'supreme_admin';

  const currentThreadKey = `${viewerKey}:marketplaceListings:${listingId}`;
  const initialThreadSnap = getThreadCommentsSnapshot(
    viewerKey,
    'marketplaceListings',
    listingId
  );

  const [comments, setComments] = useState<CommentWithAuthor[]>(
    () => initialThreadSnap?.comments ?? []
  );
  const [loading, setLoading] = useState(() => !initialThreadSnap);
  const [errorMessage, setErrorMessage] = useState<string | null>(null);
  const [hydratedThreadKey, setHydratedThreadKey] = useState<string | null>(
    () => (initialThreadSnap ? currentThreadKey : null)
  );

  const [newCommentBody, setNewCommentBody] = useState('');
  const [replyingToId, setReplyingToId] = useState<string | null>(null);
  const [replyBody, setReplyBody] = useState('');
  const [replyTarget, setReplyTarget] = useState<{
    parentCommentId: string;
    replyToCommentId?: string;
    label?: string;
  } | null>(null);

  const [editingId, setEditingId] = useState<string | null>(null);
  const [editingBody, setEditingBody] = useState('');
  const [actionBusyId, setActionBusyId] = useState<string | null>(null);

  const [likedCommentIds, setLikedCommentIds] = useState<Set<string>>(
    () => initialThreadSnap?.likedCommentIds ?? new Set()
  );
  const [commentLikesCounts, setCommentLikesCounts] = useState<
    Record<string, number>
  >(() => initialThreadSnap?.commentLikesCounts ?? {});

  const submitLockRef = useRef<Set<string>>(new Set());
  const commentLikeInFlightRef = useRef<Set<string>>(new Set());

  const viewerAuthorProjection: PublicProfileProjection | null = profile
    ? toPublicProfileProjection(profile)
    : null;

  useEffect(() => {
    let active = true;
    let networkSettled = false;

    void hydrateThreadCommentsSnapshot(
      viewerKey,
      'marketplaceListings',
      listingId
    )
      .then((cached) => {
        if (!active || networkSettled || !cached) return;
        setComments(cached.comments);
        setLikedCommentIds((prev) =>
          reuseSetIfUnchanged(prev, cached.likedCommentIds)
        );
        setCommentLikesCounts(cached.commentLikesCounts ?? {});
        setHydratedThreadKey(currentThreadKey);
        setLoading(false);
      })
      .catch(() => undefined);

    const likesPromise = viewerUid
      ? fetchViewerLikedPostIds('postComments', viewerUid).catch(
          () => new Set<string>()
        )
      : Promise.resolve(new Set<string>());

    Promise.all([fetchCommentsForMarketplaceListing(listingId), likesPromise])
      .then(([loadedComments, likedIds]) => {
        networkSettled = true;
        if (!active) return;
        setComments(loadedComments);
        setLikedCommentIds((prev) => reuseSetIfUnchanged(prev, likedIds));
        setHydratedThreadKey(currentThreadKey);
        setErrorMessage(null);
      })
      .catch((error) => {
        networkSettled = true;
        if (!active) return;
        setErrorMessage(
          formatFirestoreOrAppError(
            error,
            'Unable to load questions and comments for this listing.'
          )
        );
      })
      .finally(() => {
        if (active) setLoading(false);
      });

    return () => {
      active = false;
    };
  }, [listingId, viewerUid, viewerKey, currentThreadKey]);

  useEffect(() => {
    if (loading || hydratedThreadKey !== currentThreadKey) return;
    saveThreadCommentsSnapshot({
      viewerKey,
      targetCollection: 'marketplaceListings',
      targetId: listingId,
      comments,
      commentsCursor: null,
      hasMoreComments: false,
      likedCommentIds,
      commentLikesCounts,
      cachedAt: Date.now(),
    });
  }, [
    viewerKey,
    listingId,
    currentThreadKey,
    hydratedThreadKey,
    loading,
    comments,
    likedCommentIds,
    commentLikesCounts,
  ]);

  // Persistent draft load & autosave for listing comment & active reply
  useEffect(() => {
    let active = true;
    void loadPersistentDraft<string>(viewerKey, `mkt_comment:${listingId}`)
      .then((draft) => {
        if (!active || !draft) return;
        setNewCommentBody((curr) => (curr.trim() ? curr : draft));
      })
      .catch(() => undefined);
    return () => {
      active = false;
    };
  }, [viewerKey, listingId]);

  useEffect(() => {
    if (!newCommentBody.trim()) return;
    const timer = window.setTimeout(() => {
      void savePersistentDraft(
        viewerKey,
        `mkt_comment:${listingId}`,
        newCommentBody
      );
    }, 250);
    return () => window.clearTimeout(timer);
  }, [viewerKey, listingId, newCommentBody]);

  useEffect(() => {
    if (!replyingToId) return;
    let active = true;
    void loadPersistentDraft<string>(
      viewerKey,
      `mkt_reply:${listingId}:${replyingToId}`
    )
      .then((draft) => {
        if (!active || !draft) return;
        setReplyBody((curr) => (curr.trim() ? curr : draft));
      })
      .catch(() => undefined);
    return () => {
      active = false;
    };
  }, [viewerKey, listingId, replyingToId]);

  useEffect(() => {
    if (!replyingToId || !replyBody.trim()) return;
    const timer = window.setTimeout(() => {
      void savePersistentDraft(
        viewerKey,
        `mkt_reply:${listingId}:${replyingToId}`,
        replyBody
      );
    }, 250);
    return () => window.clearTimeout(timer);
  }, [viewerKey, listingId, replyingToId, replyBody]);

  useEffect(() => {
    if (loading || !highlightCommentId) return;
    const raf = window.requestAnimationFrame(() => {
      const targetEl = document.getElementById(`comment-${highlightCommentId}`);
      targetEl?.scrollIntoView({ behavior: 'smooth', block: 'center' });
    });
    return () => window.cancelAnimationFrame(raf);
  }, [loading, highlightCommentId]);

  const canDeleteCommentEntry = (
    targetComment: PostComment,
    targetAuthor: PublicProfileProjection | null
  ): boolean => {
    if (!viewerUid || isSuspended || isOptimisticTempId(targetComment.id)) {
      return false;
    }
    if (targetComment.ownerUID === viewerUid || isAdminOrOwner) return true;
    if (effectiveTier === 'moderator' && targetAuthor) {
      return canModeratorDeleteByBadge(targetAuthor.badge);
    }
    return false;
  };

  const handleSubmitComment = (
    rawText: string,
    parentCommentId?: string,
    replyToCommentId?: string
  ) => {
    setErrorMessage(null);
    if (!viewerUid) {
      onRequireGuestAuth();
      return;
    }
    if (isSuspended) {
      setErrorMessage('Suspended accounts cannot comment on listings.');
      return;
    }
    if (listingStatus !== 'active') {
      setErrorMessage('Questions and comments are only open on active listings.');
      return;
    }

    const trimmed = rawText.trim();
    if (!trimmed) return;
    if (parentCommentId && isOptimisticTempId(parentCommentId)) {
      return;
    }
    if (typeof navigator !== 'undefined' && navigator.onLine === false) {
      setErrorMessage(
        'You are offline. Your comment draft is saved safely — reconnect to post.'
      );
      return;
    }

    const lockKey = `${parentCommentId ?? 'root'}:${trimmed}`;
    if (submitLockRef.current.has(lockKey)) {
      return;
    }
    submitLockRef.current.add(lockKey);

    const tempId = createOptimisticTempId();
    const optimisticEntry = buildOptimisticCommentEntry({
      tempId,
      targetCollection: 'marketplaceListings',
      postId: listingId,
      actorUid: viewerUid,
      body: trimmed,
      parentCommentId,
      author: viewerAuthorProjection,
    });

    const previousCount = commentsCount;
    setComments((prev) => appendOptimisticCommentEntry(prev, optimisticEntry));
    onCommentsCountChange(previousCount + 1);

    if (parentCommentId) {
      setReplyBody('');
      setReplyingToId(null);
      setReplyTarget(null);
    } else {
      setNewCommentBody('');
    }

    void addMarketplaceListingComment({
      listingId,
      body: trimmed,
      parentCommentId,
      replyToCommentId,
      actorUid: viewerUid,
    })
      .then((res) => {
        setComments((prev) =>
          reconcileOptimisticCommentEntry(
            prev,
            tempId,
            res.comment,
            viewerAuthorProjection
          )
        );
        onCommentsCountChange(res.commentsCount);
        if (parentCommentId) {
          void clearPersistentDraft(
            viewerKey,
            `mkt_reply:${listingId}:${parentCommentId}`
          );
        } else {
          void clearPersistentDraft(viewerKey, `mkt_comment:${listingId}`);
        }
      })
      .catch((error) => {
        setComments((prev) => prev.filter((item) => item.comment.id !== tempId));
        onCommentsCountChange(previousCount);
        if (parentCommentId) {
          setReplyingToId(parentCommentId);
          setReplyBody((curr) => curr || trimmed);
        } else {
          setNewCommentBody((curr) => curr || trimmed);
        }
        setErrorMessage(
          formatFirestoreOrAppError(
            error,
            'Could not post your comment right now.'
          )
        );
      })
      .finally(() => {
        submitLockRef.current.delete(lockKey);
      });
  };

  const handleToggleCommentLike = (comment: PostComment) => {
    setErrorMessage(null);
    if (!viewerUid) {
      onRequireGuestAuth();
      return;
    }
    if (isSuspended) {
      setErrorMessage('Suspended accounts cannot react to comments.');
      return;
    }
    if (
      isOptimisticTempId(comment.id) ||
      commentLikeInFlightRef.current.has(comment.id)
    ) {
      return;
    }

    commentLikeInFlightRef.current.add(comment.id);
    const prevLikedSet = new Set(likedCommentIds);
    const prevCountsMap = { ...commentLikesCounts };
    const baseCount = Number(comment.likesCount ?? 0);

    const optimistic = computeOptimisticCommentReactionMap({
      commentId: comment.id,
      likedSet: prevLikedSet,
      countsMap: prevCountsMap,
      baseCount,
    });

    setLikedCommentIds(optimistic.nextLikedSet);
    setCommentLikesCounts(optimistic.nextCountsMap);
    setComments((prev) =>
      prev.map((entry) =>
        entry.comment.id === comment.id
          ? {
              ...entry,
              comment: {
                ...entry.comment,
                likesCount: optimistic.nextCount,
              },
            }
          : entry
      )
    );

    void togglePostCommentReaction({
      commentId: comment.id,
      actorUid: viewerUid,
    })
      .then((res) => {
        setLikedCommentIds((curr) => {
          const next = new Set(curr);
          if (res.liked) next.add(comment.id);
          else next.delete(comment.id);
          return next;
        });
        setCommentLikesCounts((curr) => ({
          ...curr,
          [comment.id]: res.likesCount,
        }));
        setComments((prev) =>
          prev.map((entry) =>
            entry.comment.id === comment.id
              ? {
                  ...entry,
                  comment: {
                    ...entry.comment,
                    likesCount: res.likesCount,
                  },
                }
              : entry
          )
        );
      })
      .catch((error) => {
        setLikedCommentIds(prevLikedSet);
        setCommentLikesCounts(prevCountsMap);
        setComments((prev) =>
          prev.map((entry) =>
            entry.comment.id === comment.id
              ? {
                  ...entry,
                  comment: {
                    ...entry.comment,
                    likesCount: baseCount,
                  },
                }
              : entry
          )
        );
        setErrorMessage(
          formatFirestoreOrAppError(
            error,
            'Could not update comment like right now.'
          )
        );
      })
      .finally(() => {
        commentLikeInFlightRef.current.delete(comment.id);
      });
  };

  const handleSaveEdit = (commentId: string) => {
    const trimmed = editingBody.trim();
    if (!trimmed || actionBusyId || isOptimisticTempId(commentId)) return;
    if (typeof navigator !== 'undefined' && navigator.onLine === false) {
      setErrorMessage('You are offline. Reconnect to save your comment edit.');
      return;
    }

    const prevComments = comments;
    setComments((prev) =>
      prev.map((entry) =>
        entry.comment.id === commentId
          ? {
              ...entry,
              comment: {
                ...entry.comment,
                body: trimmed,
                updatedAt: Date.now(),
              },
            }
          : entry
      )
    );
    setEditingId(null);
    setEditingBody('');
    setActionBusyId(commentId);
    setErrorMessage(null);

    void editMarketplaceListingComment({ commentId, body: trimmed })
      .catch((error) => {
        setComments(prevComments);
        setErrorMessage(
          formatFirestoreOrAppError(error, 'Could not save comment edit.')
        );
      })
      .finally(() => {
        setActionBusyId(null);
      });
  };

  const handleDeleteComment = (comment: PostComment) => {
    if (!viewerUid || actionBusyId || isOptimisticTempId(comment.id)) return;

    const treeIds = collectCommentTreeIds(
      comments.map((e) => e.comment),
      comment.id
    ).filter((id) => id !== comment.id && !isOptimisticTempId(id));

    const entryById = new Map(comments.map((e) => [e.comment.id, e]));
    const removableReplies = treeIds.filter((replyId) => {
      const target = entryById.get(replyId);
      if (!target) return false;
      if (target.comment.parentCommentId === comment.id) return true;
      return canDeleteCommentEntry(
        target.comment as PostComment,
        target.author
      );
    });

    const deletedSet = new Set([comment.id, ...removableReplies]);
    const { remaining, removed } = removeCommentTreeEntries(comments, deletedSet);
    const previousCount = commentsCount;

    setComments(remaining);
    onCommentsCountChange(Math.max(0, previousCount - deletedSet.size));
    setActionBusyId(comment.id);
    setErrorMessage(null);

    void deleteMarketplaceListingComment({
      listingId,
      commentId: comment.id,
      replyIdsToRemove: removableReplies,
    })
      .then((serverCount) => {
        onCommentsCountChange(serverCount);
      })
      .catch((error) => {
        setComments((curr) => restoreCommentEntriesOrdered(curr, removed));
        onCommentsCountChange(previousCount);
        setErrorMessage(
          formatFirestoreOrAppError(
            error,
            'You do not have permission to delete this comment.'
          )
        );
      })
      .finally(() => {
        setActionBusyId(null);
      });
  };

  const loadedCommentIds = new Set(comments.map((e) => e.comment.id));
  const topLevel = comments.filter(
    (e) =>
      !e.comment.parentCommentId ||
      !loadedCommentIds.has(e.comment.parentCommentId)
  );
  const repliesByParent = new Map<string, CommentWithAuthor[]>();
  for (const entry of comments) {
    if (
      entry.comment.parentCommentId &&
      loadedCommentIds.has(entry.comment.parentCommentId)
    ) {
      const list = repliesByParent.get(entry.comment.parentCommentId) ?? [];
      list.push(entry);
      repliesByParent.set(entry.comment.parentCommentId, list);
    }
  }

  return (
    <div
      id="listing-comments-section"
      className="space-y-3 border-t border-slate-200 pt-4 dark:border-slate-800"
    >
      <h4 className="flex items-center gap-2 font-display text-sm font-bold text-[#0B1A2E] dark:text-white">
        <MessageCircle className="h-4 w-4 text-[#1E88E5] dark:text-sky-400" aria-hidden="true" />
        <span>Buyer Questions</span>
        <span className="text-xs font-semibold text-slate-500 tabular-nums dark:text-slate-400">
          ({commentsCount})
        </span>
      </h4>

      {errorMessage && (
        <div
          role="alert"
          className="flex flex-wrap items-center justify-between gap-2 rounded-xl border border-red-200 bg-red-50 p-2.5 text-xs text-red-800 dark:border-red-900/60 dark:bg-red-950/40 dark:text-red-300"
        >
          <span>{errorMessage}</span>
          {errorMessage.toLowerCase().includes('refresh') && (
            <button
              type="button"
              onClick={() => window.location.reload()}
              className="rounded-lg bg-red-700 px-2.5 py-1 text-[11px] font-semibold text-white hover:bg-red-800 dark:bg-red-600 dark:hover:bg-red-500"
            >
              Refresh page
            </button>
          )}
        </div>
      )}

      {listingStatus === 'active' ? (
        <form
          onSubmit={(e) => {
            e.preventDefault();
            handleSubmitComment(newCommentBody);
          }}
          className="flex items-start gap-2"
        >
          <input
            type="text"
            maxLength={BLUEPRINT_LIMITS.commentBodyMax}
            value={newCommentBody}
            onChange={(e) => setNewCommentBody(e.target.value)}
            placeholder={
              viewerUid
                ? 'Ask the seller about price, condition, or pickup...'
                : 'Sign in to ask a question...'
            }
            className="min-h-[40px] flex-1 rounded-lg border border-slate-300 bg-white px-3 py-2 text-xs text-[#0B1A2E] placeholder:text-slate-400 focus:border-[#1E88E5] dark:border-slate-700 dark:bg-slate-800 dark:text-white dark:placeholder:text-slate-500 dark:focus:border-sky-400"
          />
          <button
            type="submit"
            disabled={!newCommentBody.trim()}
            className="inline-flex min-h-[40px] shrink-0 items-center gap-1.5 rounded-lg bg-[#0B1A2E] px-3.5 py-2 text-xs font-semibold text-white hover:bg-[#132844] disabled:opacity-50 dark:bg-sky-600 dark:hover:bg-sky-500"
          >
            <Send className="h-3.5 w-3.5 text-[#1E88E5] dark:text-white" aria-hidden="true" />
            Ask
          </button>
        </form>
      ) : (
        <p className="text-xs text-slate-500 dark:text-slate-400">
          Questions are closed for this listing.
        </p>
      )}

      {loading ? (
        <div className="flex items-center gap-2 py-2 text-xs text-slate-500 dark:text-slate-400">
          <Loader2
            className="h-3.5 w-3.5 animate-spin text-[#1E88E5] dark:text-sky-400"
            aria-hidden="true"
          />
          Loading questions...
        </div>
      ) : topLevel.length === 0 ? (
        <p className="py-1 text-xs text-slate-500 dark:text-slate-400">
          No questions yet.
        </p>
      ) : (
        <div className="space-y-2.5">
          {topLevel.map(({ comment: rawComment, author }) => {
            const comment = rawComment as PostComment;
            const replies = repliesByParent.get(comment.id) ?? [];
            const isOwner = Boolean(viewerUid && comment.ownerUID === viewerUid);
            const canEdit =
              !isSuspended && isOwner && !isOptimisticTempId(comment.id);
            const canDelete = canDeleteCommentEntry(comment, author);
            const liked = likedCommentIds.has(comment.id);
            const likeCount =
              commentLikesCounts[comment.id] ?? Number(comment.likesCount ?? 0);

            return (
              <div
                key={comment.id}
                id={`comment-${comment.id}`}
                className={`rounded-xl border p-3 transition-colors ${
                  highlightCommentId === comment.id
                    ? 'border-[#1E88E5] bg-[#1E88E5]/5 ring-2 ring-[#1E88E5]/20 dark:border-sky-400 dark:bg-sky-950/30'
                    : 'border-slate-100 bg-slate-50/80 dark:border-slate-800 dark:bg-slate-800/40'
                }`}
              >
                <div className="flex flex-wrap items-start justify-between gap-2">
                  <div className="flex flex-wrap items-center gap-1.5 text-xs">
                    {author ? (
                      <>
                        <span className="inline-flex items-center gap-1">
                          <button
                            type="button"
                            onClick={() => onNavigateProfile?.(author.username)}
                            className="font-bold text-[#0B1A2E] hover:text-[#1E88E5] dark:text-white dark:hover:text-sky-400"
                          >
                            {author.fullName}
                          </button>
                          <ProfileBadgesRow profile={author} size="xs" />
                        </span>
                        <button
                          type="button"
                          onClick={() => onNavigateProfile?.(author.username)}
                          className="font-normal text-slate-500 hover:text-[#1E88E5] dark:text-slate-400 dark:hover:text-sky-400"
                        >
                          @{author.username}
                        </button>
                      </>
                    ) : (
                      <span className="font-bold text-[#0B1A2E] dark:text-white">
                        Campus Member
                      </span>
                    )}
                    <span className="text-slate-400 dark:text-slate-500">·</span>
                    <span className="text-slate-500 dark:text-slate-400">
                      {formatCommentTime(comment.createdAt)}
                    </span>
                  </div>

                  <div className="flex flex-wrap items-center gap-2 text-[11px]">
                    <button
                      type="button"
                      disabled={isOptimisticTempId(comment.id)}
                      onClick={() => handleToggleCommentLike(comment)}
                      aria-pressed={liked}
                      className={`inline-flex items-center gap-1 font-semibold ${
                        liked
                          ? 'text-[#1E88E5] dark:text-sky-400'
                          : 'text-slate-600 hover:text-[#0B1A2E] dark:text-slate-400 dark:hover:text-white'
                      }`}
                    >
                      <Heart
                        className={`h-3 w-3 ${liked ? 'fill-[#1E88E5] dark:fill-sky-400' : ''}`}
                        aria-hidden="true"
                      />
                      <span className="tabular-nums">{likeCount}</span>
                    </button>

                    {listingStatus === 'active' && (
                      <button
                        type="button"
                        disabled={isOptimisticTempId(comment.id)}
                        onClick={() => {
                          if (!viewerUid) {
                            onRequireGuestAuth();
                            return;
                          }
                          setReplyingToId((curr) =>
                            curr === comment.id ? null : comment.id
                          );
                          setReplyTarget(null);
                          setReplyBody('');
                        }}
                        className="font-semibold text-[#1E88E5] hover:underline disabled:opacity-50 dark:text-sky-400"
                      >
                        Reply
                      </button>
                    )}

                    {canEdit && (
                      <button
                        type="button"
                        onClick={() => {
                          setEditingId(comment.id);
                          setEditingBody(comment.body);
                        }}
                        className="font-semibold text-slate-600 hover:text-[#0B1A2E] dark:text-slate-400 dark:hover:text-white"
                      >
                        Edit
                      </button>
                    )}

                    {canDelete && (
                      <button
                        type="button"
                        disabled={actionBusyId === comment.id}
                        onClick={() => handleDeleteComment(comment)}
                        className="font-semibold text-red-700 hover:underline disabled:opacity-50 dark:text-red-400"
                      >
                        Delete
                      </button>
                    )}
                  </div>
                </div>

                {editingId === comment.id ? (
                  <div className="mt-2 flex items-center gap-2">
                    <input
                      type="text"
                      value={editingBody}
                      maxLength={BLUEPRINT_LIMITS.commentBodyMax}
                      onChange={(e) => setEditingBody(e.target.value)}
                      className="min-h-[34px] flex-1 rounded-lg border border-slate-300 bg-white px-2.5 py-1 text-xs text-[#0B1A2E] dark:border-slate-700 dark:bg-slate-800 dark:text-white"
                    />
                    <button
                      type="button"
                      disabled={actionBusyId === comment.id}
                      onClick={() => handleSaveEdit(comment.id)}
                      className="inline-flex min-h-[34px] items-center gap-1 rounded-lg bg-[#1E88E5] px-2.5 text-xs font-semibold text-white"
                    >
                      <Check className="h-3 w-3" aria-hidden="true" />
                      Save
                    </button>
                    <button
                      type="button"
                      onClick={() => setEditingId(null)}
                      className="min-h-[34px] rounded-lg border border-slate-300 bg-white px-2.5 text-xs font-semibold text-slate-700 dark:border-slate-700 dark:bg-slate-800 dark:text-slate-200"
                    >
                      Cancel
                    </button>
                  </div>
                ) : (
                  <LinkifiedText
                    text={comment.body}
                    className="mt-1 whitespace-pre-wrap text-xs leading-relaxed text-slate-700 dark:text-slate-200"
                  />
                )}

                {replyingToId === comment.id && (
                  <div className="mt-2 space-y-1.5 pl-4">
                    {replyTarget?.parentCommentId === comment.id &&
                      replyTarget.label && (
                        <div className="flex items-center justify-between gap-2 text-[11px] text-slate-600 dark:text-slate-400">
                          <span>
                            Replying to{' '}
                            <span className="font-semibold text-[#0B1A2E] dark:text-white">
                              {replyTarget.label}
                            </span>
                          </span>
                          <button
                            type="button"
                            onClick={() => setReplyTarget(null)}
                            className="font-semibold text-slate-500 hover:text-[#0B1A2E] dark:text-slate-400 dark:hover:text-white"
                          >
                            Clear
                          </button>
                        </div>
                      )}
                    <form
                      onSubmit={(e) => {
                        e.preventDefault();
                        handleSubmitComment(
                          replyBody,
                          comment.id,
                          replyTarget?.parentCommentId === comment.id
                            ? replyTarget.replyToCommentId
                            : undefined
                        );
                      }}
                      className="flex items-center gap-2"
                    >
                      <input
                        type="text"
                        value={replyBody}
                        maxLength={BLUEPRINT_LIMITS.commentBodyMax}
                        onChange={(e) => setReplyBody(e.target.value)}
                        placeholder={
                          replyTarget?.parentCommentId === comment.id &&
                          replyTarget.label
                            ? `Reply to ${replyTarget.label}...`
                            : 'Write a reply...'
                        }
                        className="min-h-[34px] flex-1 rounded-lg border border-slate-300 bg-white px-2.5 py-1 text-xs text-[#0B1A2E] placeholder:text-slate-400 dark:border-slate-700 dark:bg-slate-800 dark:text-white dark:placeholder:text-slate-500"
                      />
                      <button
                        type="submit"
                        disabled={!replyBody.trim()}
                        className="min-h-[34px] rounded-lg bg-[#0B1A2E] px-3 text-xs font-semibold text-white disabled:opacity-50 dark:bg-sky-600 dark:hover:bg-sky-500"
                      >
                        Reply
                      </button>
                    </form>
                  </div>
                )}

                {replies.length > 0 && (
                  <div className="mt-2.5 space-y-2 border-l-2 border-slate-200 pl-3 dark:border-slate-700">
                    {replies.map(({ comment: rawReply, author: replyAuthor }) => {
                      const reply = rawReply as PostComment;
                      const isReplyOwner = Boolean(
                        viewerUid && reply.ownerUID === viewerUid
                      );
                      const canEditReply =
                        !isSuspended &&
                        isReplyOwner &&
                        !isOptimisticTempId(reply.id);
                      const canDeleteReply = canDeleteCommentEntry(
                        reply,
                        replyAuthor
                      );
                      const replyLiked = likedCommentIds.has(reply.id);
                      const replyLikeCount =
                        commentLikesCounts[reply.id] ??
                        Number(reply.likesCount ?? 0);

                      return (
                        <div
                          key={reply.id}
                          id={`comment-${reply.id}`}
                          className={`rounded-lg p-2.5 transition-colors ${
                            highlightCommentId === reply.id
                              ? 'border border-[#1E88E5] bg-[#1E88E5]/5 ring-2 ring-[#1E88E5]/20 dark:border-sky-400 dark:bg-sky-950/30'
                              : 'bg-white dark:bg-slate-900'
                          }`}
                        >
                          <div className="flex flex-wrap items-center justify-between gap-2 text-[11px]">
                            <div className="flex flex-wrap items-center gap-1.5">
                              <CornerDownRight
                                className="h-3 w-3 text-slate-400 dark:text-slate-500"
                                aria-hidden="true"
                              />
                              {replyAuthor ? (
                                <>
                                  <button
                                    type="button"
                                    onClick={() =>
                                      onNavigateProfile?.(replyAuthor.username)
                                    }
                                    className="font-bold text-[#0B1A2E] hover:text-[#1E88E5] dark:text-white dark:hover:text-sky-400"
                                  >
                                    {replyAuthor.fullName}
                                  </button>
                                  <ProfileBadgesRow
                                    profile={replyAuthor}
                                    size="xs"
                                  />
                                </>
                              ) : (
                                <span className="font-bold text-[#0B1A2E] dark:text-white">
                                  Campus Member
                                </span>
                              )}
                              <span className="text-slate-400 dark:text-slate-500">·</span>
                              <span className="text-slate-500 dark:text-slate-400">
                                {formatCommentTime(reply.createdAt)}
                              </span>
                            </div>

                            <div className="flex flex-wrap items-center gap-2">
                              <button
                                type="button"
                                disabled={isOptimisticTempId(reply.id)}
                                onClick={() => handleToggleCommentLike(reply)}
                                aria-pressed={replyLiked}
                                className={`inline-flex items-center gap-1 font-semibold ${
                                  replyLiked
                                    ? 'text-[#1E88E5] dark:text-sky-400'
                                    : 'text-slate-600 hover:text-[#0B1A2E] dark:text-slate-400 dark:hover:text-white'
                                }`}
                              >
                                <Heart
                                  className={`h-3 w-3 ${
                                    replyLiked ? 'fill-[#1E88E5] dark:fill-sky-400' : ''
                                  }`}
                                  aria-hidden="true"
                                />
                                <span className="tabular-nums">
                                  {replyLikeCount}
                                </span>
                              </button>

                              {listingStatus === 'active' && (
                                <button
                                  type="button"
                                  disabled={isOptimisticTempId(reply.id)}
                                  onClick={() => {
                                    if (!viewerUid) {
                                      onRequireGuestAuth();
                                      return;
                                    }
                                    const mentionPrefix = replyAuthor
                                      ? `@${replyAuthor.username} `
                                      : '';
                                    setReplyingToId(comment.id);
                                    setReplyTarget({
                                      parentCommentId: comment.id,
                                      replyToCommentId: reply.id,
                                      label: replyAuthor
                                        ? `@${replyAuthor.username}`
                                        : 'this reply',
                                    });
                                    if (mentionPrefix) {
                                      setReplyBody((curr) =>
                                        curr.trim() ? curr : mentionPrefix
                                      );
                                    }
                                  }}
                                  className="font-semibold text-[#1E88E5] hover:underline disabled:opacity-50 dark:text-sky-400"
                                >
                                  Reply
                                </button>
                              )}

                              {canEditReply && (
                                <button
                                  type="button"
                                  onClick={() => {
                                    setEditingId(reply.id);
                                    setEditingBody(reply.body);
                                  }}
                                  className="font-semibold text-slate-600 hover:text-[#0B1A2E] dark:text-slate-400 dark:hover:text-white"
                                >
                                  Edit
                                </button>
                              )}

                              {canDeleteReply && (
                                <button
                                  type="button"
                                  disabled={actionBusyId === reply.id}
                                  onClick={() => handleDeleteComment(reply)}
                                  className="font-semibold text-red-700 hover:underline disabled:opacity-50 dark:text-red-400"
                                >
                                  Delete
                                </button>
                              )}
                            </div>
                          </div>

                          {editingId === reply.id ? (
                            <div className="mt-1.5 flex items-center gap-2">
                              <input
                                type="text"
                                value={editingBody}
                                maxLength={BLUEPRINT_LIMITS.commentBodyMax}
                                onChange={(e) => setEditingBody(e.target.value)}
                                className="min-h-[32px] flex-1 rounded-lg border border-slate-300 bg-white px-2 py-1 text-xs text-[#0B1A2E] dark:border-slate-700 dark:bg-slate-800 dark:text-white"
                              />
                              <button
                                type="button"
                                disabled={actionBusyId === reply.id}
                                onClick={() => handleSaveEdit(reply.id)}
                                className="min-h-[32px] rounded-lg bg-[#1E88E5] px-2.5 text-xs font-semibold text-white"
                              >
                                Save
                              </button>
                              <button
                                type="button"
                                onClick={() => setEditingId(null)}
                                className="min-h-[32px] rounded-lg border border-slate-300 bg-white px-2.5 text-xs font-semibold text-slate-700 dark:border-slate-700 dark:bg-slate-800 dark:text-slate-200"
                              >
                                Cancel
                              </button>
                            </div>
                          ) : (
                            <LinkifiedText
                              text={reply.body}
                              className="mt-1 whitespace-pre-wrap text-xs text-slate-700 dark:text-slate-200"
                            />
                          )}
                        </div>
                      );
                    })}
                  </div>
                )}
              </div>
            );
          })}
        </div>
      )}
    </div>
  );
};
