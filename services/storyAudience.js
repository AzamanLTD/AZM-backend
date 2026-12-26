// services/storyAudience.js
// =============================================================================
// Who one personal story is for, and whose stories a person has muted.
//
// The author's own choice for all their stories (services/privacyChoices.js:
// friends, close friends or nobody) always holds. On top of it one story may be
// kept for close friends: Story.audience = 'CLOSE_FRIENDS'. Null is everybody
// the author's choice lets in. A highlight keeps the audience with its copy, so
// a story does not become open to all by being kept.
//
// A story posted for a business is public and has no audience.
//
// Muting is the viewer's own: it moves the author to the end of their row and
// is never told to the author. It lives on the viewer's ChatPreference for that
// friendship, so it ends with the friendship.
// =============================================================================
'use strict';

const privacy = require('./privacyChoices');
const { StoryError } = require('./storyError');

const CLOSE_FRIENDS = 'CLOSE_FRIENDS';

/** What the app asked for: 'CLOSE_FRIENDS', or null for all friends. */
function readAudience(value) {
    if (value === undefined || value === null || value === '' || value === 'FRIENDS') return null;
    if (value !== CLOSE_FRIENDS) throw new StoryError(400, 'INVALID_AUDIENCE', 'Choose friends or close friends.');
    return CLOSE_FRIENDS;
}

/** Refuses a story for close friends that would reach nobody, before anything is uploaded. */
async function requireAudience(prisma, { authorId, audience, businessProfileId }) {
    if (!audience) return;
    if (businessProfileId) throw new StoryError(400, 'BUSINESS_STORY_IS_PUBLIC', 'A business story is for everyone.');
    if ((await privacy.closeFriendIds(prisma, authorId)).size === 0) {
        throw new StoryError(409, 'NO_CLOSE_FRIENDS', 'Add somebody to your close friends first.');
    }
}

/** Which of these authors have `viewerId` on their close friends list. */
async function authorsClosestTo(prisma, viewerId, authorIds) {
    if (authorIds.length === 0) return new Set();
    const rows = await prisma.storyCloseFriend.findMany({
        where: { userId: { in: [...new Set(authorIds)] }, friendId: viewerId }, select: { userId: true },
    });
    return new Set(rows.map((r) => r.userId));
}

/**
 * Those of `stories` ({ userId, businessProfileId, audience }) that are for this
 * viewer. Asks only about each story's own audience.
 */
async function meantFor(prisma, viewerId, stories) {
    const kept = (s) => s.audience === CLOSE_FRIENDS && !s.businessProfileId && s.userId !== viewerId;
    const close = await authorsClosestTo(prisma, viewerId, stories.filter(kept).map((s) => s.userId));
    return stories.filter((s) => !kept(s) || close.has(s.userId));
}

/** May this person see this personal story: the author's choice, then the story's own. */
async function maySeeStory(prisma, viewerId, story) {
    if (story.userId === viewerId) return true;
    return await privacy.maySeeStories(prisma, viewerId, story.userId)
        && (await meantFor(prisma, viewerId, [story])).length === 1;
}

/** Whose stories this person has muted, as user ids. */
async function mutedAuthors(prisma, viewerId) {
    const rows = await prisma.chatPreference.findMany({
        where: { userId: viewerId, storiesMutedAt: { not: null } },
        select: { friendship: { select: { requesterId: true, addresseeId: true } } },
    });
    return new Set(rows.filter((r) => r.friendship)
        .map(({ friendship: f }) => (f.requesterId === viewerId ? f.addresseeId : f.requesterId)));
}

async function setMuted(prisma, { viewerId, authorId, muted }) {
    if (typeof muted !== 'boolean') throw new StoryError(400, 'INVALID_MUTE', 'Send muted as true or false.');
    const friendship = Number.isInteger(authorId) && await prisma.friendship.findFirst({
        where: {
            status: 'ACCEPTED',
            OR: [{ requesterId: viewerId, addresseeId: authorId }, { requesterId: authorId, addresseeId: viewerId }],
        },
        select: { id: true },
    });
    if (!friendship) throw new StoryError(404, 'NOT_FRIENDS', 'You can only do this for a friend.');
    const storiesMutedAt = muted ? new Date() : null;
    const key = { userId: viewerId, friendshipId: friendship.id };
    await prisma.chatPreference.upsert({
        where: { userId_friendshipId: key }, update: { storiesMutedAt }, create: { ...key, storiesMutedAt }, select: { id: true },
    });
    return { muted };
}

module.exports = { CLOSE_FRIENDS, readAudience, requireAudience, meantFor, maySeeStory, mutedAuthors, setMuted };
