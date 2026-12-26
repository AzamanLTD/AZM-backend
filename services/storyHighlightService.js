// services/storyHighlightService.js
// Story Highlights — permanent collections of stories on a user's profile.
// Like Instagram highlights: pick expired/active stories, group them, show on profile.

'use strict';

const { isBlockedBetween } = require('./userBlockService');
const { countStoryReplies } = require('./chat/storyReplies');
const { THING, assertName } = require('./names/nameGuard');
const { maySeeStories } = require('./privacyChoices');
const { storyMediaType } = require('./storyMedia');
const { areFriends } = require('./identity/knownPerson');
const { CLOSE_FRIENDS, meantFor } = require('./storyAudience');

/** A refusal in words for the person, told apart from a fault of ours. */
const refusal = (message, status = 400) => Object.assign(new Error(message), { status });

/**
 * Highlights are kept stories, so they are for the people the stories are for:
 * the author's friends, less anyone a block or the author's choice keeps out.
 */
const mayOpen = async (prisma, requesterId, authorId) => requesterId === authorId
  || (await areFriends(prisma, requesterId, authorId)
    && !(await isBlockedBetween(prisma, requesterId, authorId))
    && await maySeeStories(prisma, requesterId, authorId));

/** The person's own story, as a highlight keeps it. */
const copyOf = async (db, { storyId, userId }) => {
  const story = await db.story.findFirst({
    where: { id: Number(storyId), userId, hiddenAt: null }, select: { id: true, mediaUrl: true, caption: true, audience: true },
  });
  if (!story) throw refusal('Story not found', 404);
  return { storyId: story.id, mediaUrl: story.mediaUrl, mediaType: storyMediaType(story.mediaUrl), caption: story.caption, audience: story.audience };
};

/** What somebody who may open the author's highlights sees of them. */
const itemsFor = async (prisma, requesterId, authorId) => (
  (await meantFor(prisma, requesterId, [{ userId: authorId, audience: CLOSE_FRIENDS }])).length ? {} : { audience: null });

const createHighlight = async (prisma, { userId, title, coverUrl, storyIds }) => {
  if (!title?.trim()) throw refusal('Title is required');
  if (title.length > 50) throw refusal('Title must be 50 characters or less');
  await assertName(prisma, { name: title.trim(), kind: THING, userId });

  return prisma.$transaction(async (tx) => {
    const items = await Promise.all([...new Set(storyIds || [])].map((id) => copyOf(tx, { storyId: id, userId })));
    const highlight = await tx.storyHighlight.create({
      data: {
        userId,
        title: title.trim(),
        // A story for close friends must not be the picture everybody sees.
        coverUrl: items.some((i) => i.audience) ? null : coverUrl || null,
        items: items.length ? { create: items } : undefined,
      },
      include: { items: true },
    });
    return highlight;
  });
};

/** Somebody's highlights, newest first, each with its first picture and how many it keeps. */
const listHighlights = async (prisma, { userId, requesterId = userId }) => {
  // Somebody who may not see them is told there are none, as with stories.
  if (!(await mayOpen(prisma, requesterId, userId))) return [];
  const where = await itemsFor(prisma, requesterId, userId);
  const rows = await prisma.storyHighlight.findMany({
    // An empty one is a plan of its owner's, not something to show.
    where: { userId, ...(requesterId === userId ? {} : { items: { some: where } }) },
    include: { items: { where, orderBy: { addedAt: 'asc' }, take: 1 }, _count: { select: { items: { where } } } },
    orderBy: { createdAt: 'desc' },
  });
  return rows.map(({ _count, ...row }) => ({ ...row, itemCount: _count.items }));
};

const getHighlight = async (prisma, { highlightId, requesterId }) => {
  const hl = await prisma.storyHighlight.findUnique({
    where: { id: highlightId },
    include: { items: { orderBy: { addedAt: 'asc' } } },
  });
  if (!hl || !(await mayOpen(prisma, requesterId, hl.userId))) throw refusal('Highlight not found', 404);
  const items = await meantFor(prisma, requesterId, hl.items.map((i) => ({ ...i, userId: hl.userId })));
  // One that keeps nothing for this person reads as one that is not there.
  if (items.length === 0 && hl.items.length > 0) throw refusal('Highlight not found', 404);
  return { ...hl, items: items.map(({ userId: _author, ...item }) => item) };
};

const deleteHighlight = async (prisma, { highlightId, userId }) => {
  const hl = await prisma.storyHighlight.findUnique({ where: { id: highlightId } });
  if (!hl || hl.userId !== userId) throw refusal('Highlight not found', 404);
  return prisma.storyHighlight.delete({ where: { id: highlightId } });
};

const addItemToHighlight = async (prisma, { highlightId, userId, storyId }) => {
  const hl = await prisma.storyHighlight.findUnique({ where: { id: highlightId } });
  if (!hl || hl.userId !== userId) throw refusal('Highlight not found', 404);

  const copy = await copyOf(prisma, { storyId, userId });
  // Keeping the same story twice keeps it once.
  const kept = await prisma.storyHighlightItem.findFirst({ where: { highlightId, storyId: copy.storyId } });
  return kept || prisma.storyHighlightItem.create({ data: { highlightId, ...copy } });
};

const removeItemFromHighlight = async (prisma, { highlightId, itemId, userId }) => {
  const hl = await prisma.storyHighlight.findUnique({ where: { id: highlightId } });
  if (!hl || hl.userId !== userId) throw refusal('Highlight not found', 404);
  const { count } = await prisma.storyHighlightItem.deleteMany({ where: { id: Number(itemId), highlightId } });
  if (count !== 1) throw refusal('Story not found', 404);
  return { id: Number(itemId) };
};

// ── Close Friends ──────────────────────────────────────────────────────────────

const listCloseFriends = async (prisma, { userId }) => {
  const entries = await prisma.storyCloseFriend.findMany({
    // Somebody who is no longer a friend sees no stories, so is not listed.
    where: { userId, friend: { OR: [
      { receivedFriendRequests: { some: { requesterId: userId, status: 'ACCEPTED' } } },
      { sentFriendRequests: { some: { addresseeId: userId, status: 'ACCEPTED' } } },
    ] } },
    include: { friend: { select: { id: true, username: true, displayName: true, profilePictureUrl: true } } },
    orderBy: { addedAt: 'desc' },
  });
  return entries.map(e => e.friend);
};

const addCloseFriend = async (prisma, { userId, friendId }) => {
  if (!Number.isInteger(friendId) || !(await areFriends(prisma, userId, friendId))) {
    throw refusal('You can only add a friend.');
  }
  // Added twice is added once: a lost answer or a second tap is not an error.
  const key = { userId, friendId };
  return prisma.storyCloseFriend.upsert({ where: { userId_friendId: key }, update: {}, create: key });
};

const removeCloseFriend = async (prisma, { userId, friendId }) => {
  return prisma.storyCloseFriend.deleteMany({ where: { userId, friendId } });
};

// ── Story Analytics ────────────────────────────────────────────────────────────

const getStoryAnalytics = async (prisma, { storyId, userId }) => {
  const story = await prisma.story.findUnique({
    where: { id: storyId },
    select: { id: true, userId: true, businessProfileId: true, createdAt: true, expiresAt: true, businessProfile: { select: { userId: true } } },
  });
  if (!story) throw new Error('Story not found');

  // The answer names who watched, so it is for the author and, for a
  // business's story, that business's owner; nobody else.
  if (story.userId !== userId && story.businessProfile?.userId !== userId) {
    throw new Error('Not authorized to view analytics');
  }

  // Counted on every read: figures kept from the first look would never move
  // again. StoryView is one row per person, so views and people are the same.
  const [viewCount, reactionCount, replyCount] = await Promise.all([
    prisma.storyView.count({ where: { storyId } }),
    prisma.storyReaction.count({ where: { storyId } }),
    countStoryReplies(prisma, story),
  ]);
  const counts = { viewCount, uniqueViewerCount: viewCount, reactionCount, replyCount };
  const analytics = await prisma.storyAnalytics.upsert({
    where: { storyId },
    create: { storyId, businessProfileId: story.businessProfileId, ...counts },
    update: counts,
  });

  const viewers = await prisma.storyView.findMany({
    where: { storyId },
    include: { viewer: { select: { id: true, username: true, displayName: true, profilePictureUrl: true } } },
    orderBy: { viewedAt: 'desc' },
    take: 50,
  });

  return { ...analytics, viewers: viewers.map(v => ({ id: v.viewer.id, username: v.viewer.username, displayName: v.viewer.displayName, avatar: v.viewer.profilePictureUrl, viewedAt: v.viewedAt })) };
};

const getBusinessStoryAnalytics = async (prisma, { businessProfileId, userId, dateFrom, dateTo }) => {
  const biz = await prisma.businessProfile.findUnique({ where: { id: businessProfileId }, select: { userId: true } });
  if (!biz || biz.userId !== userId) throw new Error('Not authorized');

  const where = {
    businessProfileId,
    ...(dateFrom || dateTo ? {
      story: {
        createdAt: {
          ...(dateFrom ? { gte: new Date(dateFrom) } : {}),
          ...(dateTo ? { lte: new Date(dateTo) } : {}),
        },
      },
    } : {}),
  };

  const analytics = await prisma.storyAnalytics.findMany({
    where,
    include: { story: { select: { id: true, mediaUrl: true, caption: true, createdAt: true, expiresAt: true } } },
    orderBy: { story: { createdAt: 'desc' } },
    take: 100,
  });

  const totals = analytics.reduce((acc, a) => ({
    totalViews: acc.totalViews + a.viewCount,
    totalUniqueViewers: acc.totalUniqueViewers + a.uniqueViewerCount,
    totalReactions: acc.totalReactions + a.reactionCount,
    totalReplies: acc.totalReplies + a.replyCount,
    totalShares: acc.totalShares + a.shareCount,
    totalProfileClicks: acc.totalProfileClicks + a.profileClickCount,
  }), { totalViews: 0, totalUniqueViewers: 0, totalReactions: 0, totalReplies: 0, totalShares: 0, totalProfileClicks: 0 });

  return { stories: analytics, totals };
};

module.exports = {
  createHighlight, listHighlights, getHighlight, deleteHighlight,
  addItemToHighlight, removeItemFromHighlight,
  listCloseFriends, addCloseFriend, removeCloseFriend,
  getStoryAnalytics, getBusinessStoryAnalytics,
};
