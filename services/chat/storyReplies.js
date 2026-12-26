// services/chat/storyReplies.js
// =============================================================================
// How a reply to a story is kept in a one-to-one chat, and how it is read back.
//
// The message is an ordinary TEXT message, so an app that knows nothing about
// stories still shows its words. What makes it a story reply is written by the
// server only, under metadata.storyReply: { storyId, ownerId, reaction }. Client
// metadata is never stored on an ordinary message (ordinaryChatMessage.js), so
// a person cannot make a message claim to answer a story it does not.
//
// The story's picture is never copied into the message. It is looked up on
// every read, so it goes when the story expires or is deleted, and the words
// stay.
// =============================================================================
'use strict';

const logger = require('../../src/config/logger');
const userBlocks = require('../userBlockService');
const privacy = require('../privacyChoices');
const { storyMediaType } = require('../storyMedia');
const { meantFor } = require('../storyAudience');

/** What a message answers, or null: { storyId, ownerId, reaction }. */
function storyReplyOf(message) {
    const reply = message && !message.deletedAt && message.metadata && message.metadata.storyReply;
    return reply && Number.isInteger(reply.storyId) ? reply : null;
}

const withPicture = (message, story) => ({
    ...message,
    metadata: {
        ...message.metadata,
        storyReply: {
            ...message.metadata.storyReply,
            // The app hides it at expiresAt by itself while the chat stays open.
            picture: story
                ? { mediaUrl: story.mediaUrl, mediaType: storyMediaType(story.mediaUrl), expiresAt: story.expiresAt }
                : null,
        },
    },
});

/**
 * The same messages, each story reply with the story's picture while the
 * viewer may still see that story. A failed lookup shows no picture and never
 * keeps the chat from opening.
 */
async function withStoryPictures(prisma, viewerId, messages, now = new Date()) {
    const ids = [...new Set(messages.map(storyReplyOf).filter(Boolean).map((r) => r.storyId))];
    if (ids.length === 0) return messages;
    let live = new Map();
    try {
        const [stories, hidden] = await Promise.all([
            prisma.story.findMany({
                where: { id: { in: ids }, expiresAt: { gt: now }, hiddenAt: null },
                select: { id: true, userId: true, businessProfileId: true, audience: true, mediaUrl: true, expiresAt: true },
            }),
            userBlocks.hiddenUserIds(prisma, viewerId),
        ]);
        const authors = [...new Set(stories.map((s) => s.userId))];
        for (const id of await privacy.authorsHidingStories(prisma, viewerId, authors)) hidden.add(id);
        live = new Map((await meantFor(prisma, viewerId, stories.filter((s) => !hidden.has(s.userId)))).map((s) => [s.id, s]));
    } catch (err) {
        logger.error({ err }, '[storyReplies] story lookup failed; no picture is shown');
    }
    return messages.map((m) => {
        const reply = storyReplyOf(m);
        return reply ? withPicture(m, live.get(reply.storyId)) : m;
    });
}

/** How many replies a story has had. Reads only messages its author received. */
function countStoryReplies(prisma, story) {
    return prisma.directMessage.count({
        where: {
            receiverId: story.userId,
            createdAt: { gte: story.createdAt },
            metadata: { path: ['storyReply', 'storyId'], equals: story.id },
        },
    });
}

module.exports = { storyReplyOf, withPicture, withStoryPictures, countStoryReplies };
