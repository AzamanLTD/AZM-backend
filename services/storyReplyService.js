// services/storyReplyService.js
// =============================================================================
// Replying to a person's story, in words or with one quick reaction.
//
// A reply is a message in the one-to-one chat of two friends, stored and
// protected exactly as the messages they type there, and delivered by the same
// code. Nothing here opens a new way to write to someone: the two must already
// be accepted friends with no block between them, as for any chat message.
//
// A story posted for a business takes no reply: it belongs to the business, not
// to the person who posted it.
//
// The app names every reply with a localId and sends the same one again when an
// answer was lost, so one reply is one message (services/chat/sendOnce.js).
// =============================================================================
'use strict';

const logger = require('../src/config/logger');
const { friendModeFields, plainWritesPaused } = require('./chat/friendWriteMode');
const userBlocks = require('./userBlockService');
const privacy = require('./privacyChoices');
const { StoryError, storyIdOf } = require('./storyError');
const { maySeeStory } = require('./storyAudience');
const { addTeamBadges } = require('./teamBadgeService');
const { LOCAL_ID_REFUSAL, readLocalId, findSent, createOnce } = require('./chat/sendOnce');
const { WITH_SENDER, friendMessagePayload, deliverFriendMessage } = require('./chat/friendMessageDelivery');
const { withPicture, withStoryPictures } = require('./chat/storyReplies');
const { expiryOf } = require('./chat/disappearing');

const MAX_REPLY_LENGTH = 1000;
const REACTIONS = Object.freeze(['❤️', '🔥', '😂', '👏', '😮', '😢']);

/** The words or the reaction to send: { content, reaction }. */
function readReply({ text, reaction }) {
    const given = (v) => v !== undefined && v !== null;
    if (given(text) === given(reaction)) throw new StoryError(400, 'INVALID_REPLY', 'Write a reply or choose a reaction.');
    if (given(reaction)) {
        if (!REACTIONS.includes(reaction)) throw new StoryError(400, 'INVALID_REACTION', 'Choose one of the reactions shown.');
        return { content: reaction, reaction: true };
    }
    if (typeof text !== 'string' || !text.trim()) throw new StoryError(400, 'INVALID_REPLY', 'Write a reply or choose a reaction.');
    const content = text.trim();
    if ([...content].length > MAX_REPLY_LENGTH) {
        throw new StoryError(400, 'REPLY_TOO_LONG', `Keep a reply to ${MAX_REPLY_LENGTH} characters.`);
    }
    return { content, reaction: false };
}

/** The story, when this person may answer it, and the chat the answer goes to. */
async function verifyStory(prisma, id, senderId) {
    const story = await prisma.story.findUnique({
        where: { id },
        select: { id: true, userId: true, businessProfileId: true, mediaUrl: true, expiresAt: true, hiddenAt: true, audience: true },
    });
    if (!story || story.hiddenAt || new Date(story.expiresAt) <= new Date()) {
        throw new StoryError(410, 'STORY_GONE', 'This story is no longer available.');
    }
    if (story.businessProfileId) throw new StoryError(409, 'BUSINESS_STORY', 'This story does not take replies.');
    if (story.userId === senderId) throw new StoryError(400, 'OWN_STORY', 'This is your own story.');

    // A soft-deleted account may still have a live story and relationship.
    // Preserve the exclusion formerly enforced by the client profile read.
    const author = await prisma.user.findUnique({ where: { id: story.userId }, select: { isDeleted: true } });
    if (!author || author.isDeleted !== false) {
        throw new StoryError(410, 'STORY_GONE', 'This story is no longer available.');
    }

    const friendship = await prisma.friendship.findFirst({
        where: {
            status: 'ACCEPTED',
            OR: [
                { requesterId: senderId, addresseeId: story.userId },
                { requesterId: story.userId, addresseeId: senderId },
            ],
        },
        select: { ...friendModeFields, id: true, disappearAfterSeconds: true },
    });
    if (!friendship) throw new StoryError(403, 'NOT_FRIENDS', 'You can only chat with accepted friends.');
    await userBlocks.assertCanContact(prisma, senderId, story.userId);
    // An author may keep their stories from a friend, who is told no more than
    // that it is not there.
    if (!(await maySeeStory(prisma, senderId, story))) {
        throw new StoryError(410, 'STORY_GONE', 'This story is no longer available.');
    }
    return { story, friendship };
}

// A story reply should not depend on loading a profile, message history,
// delivery receipts or avatars. Return only the authenticated pair and
// whether this sender must continue in private chat. Never reveal who
// approved encryption. Sending still repeats the full policy check.
async function replyContext(prisma, { storyId, senderId }) {
    const id = storyIdOf(storyId);
    const { story, friendship } = await verifyStory(prisma, id, senderId);
    let privateOnly = plainWritesPaused(friendship, senderId);
    if (!privateOnly) {
        // Keep the existing client's defensive check on the latest envelope.
        const last = await prisma.directMessage.findFirst({
            where: { friendshipId: friendship.id },
            orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
            select: { metadata: true },
        });
        privateOnly = Object.prototype.hasOwnProperty.call(last?.metadata ?? {}, 'e2ee');
    }
    return {
        storyId: id, senderId, authorId: story.userId, friendshipId: friendship.id,
        mode: privateOnly ? 'PRIVATE' : 'ORDINARY',
    };
}

async function openStory(prisma, id, senderId) {
    const { story, friendship } = await verifyStory(prisma, id, senderId);
    if (plainWritesPaused(friendship, senderId)) throw new StoryError(409, 'E2EE_REQUIRED', 'Open your private conversation to reply.');
    return { story, friendshipId: friendship.id, expiry: expiryOf(friendship) };
}

// Also true of a reply its author has since deleted: sending it again must not
// bring it back.
const answers = (message, storyId) => message.metadata?.storyReply?.storyId === storyId;

/** A repeated send is answered with the first message, and nobody is told again. */
async function repeatAnswer(prisma, senderId, stored) {
    await addTeamBadges(prisma, [stored.sender]);
    if (stored.deletedAt) return friendMessagePayload({ ...stored, content: '', metadata: null });
    const [message] = await withStoryPictures(
        prisma, senderId, await privacy.withReadMarks(prisma, senderId, stored.receiverId, [stored]),
    );
    return friendMessagePayload(message);
}

/** Stores and delivers one reply. Returns the chat message. */
async function replyToStory(prisma, io, { storyId, senderId, text, reaction, localId }) {
    const id = storyIdOf(storyId);
    const key = readLocalId(localId);
    if (!key.ok || !key.localId) throw new StoryError(400, LOCAL_ID_REFUSAL.code, LOCAL_ID_REFUSAL.message);
    const reply = readReply({ text, reaction });

    // Before the story is checked: it may have expired since the first send.
    const sent = await findSent(prisma.directMessage, { scope: { senderId }, localId: key.localId, include: WITH_SENDER });
    if (sent && answers(sent, id)) return repeatAnswer(prisma, senderId, sent);

    const { story, friendshipId, expiry } = await openStory(prisma, id, senderId);
    const { message, repeated } = await createOnce(prisma.directMessage, {
        scope: { friendshipId, senderId },
        localId: key.localId,
        include: WITH_SENDER,
        data: {
            receiverId: story.userId,
            content: reply.content,
            messageType: 'TEXT',
            metadata: { storyReply: { storyId: id, ownerId: story.userId, reaction: reply.reaction } },
            ...expiry,
        },
    });
    if (repeated) {
        if (!answers(message, id)) throw new StoryError(409, 'LOCAL_ID_USED', 'This reply was not sent. Try again.');
        return repeatAnswer(prisma, senderId, message);
    }

    await addTeamBadges(prisma, [message.sender]);
    const shown = withPicture(message, story);
    // The reply is stored: a failure below must not answer "not sent".
    try {
        if (reply.reaction) {
            await prisma.storyReaction.upsert({
                where: { storyId_userId: { storyId: id, userId: senderId } },
                update: { emoji: reply.content },
                create: { storyId: id, userId: senderId, emoji: reply.content },
            });
        }
    } catch (err) {
        logger.warn({ err }, '[storyReply] the reaction was not counted');
    }
    try {
        await deliverFriendMessage({
            prisma, io, message: shown,
            line: reply.reaction
                ? `Reacted ${reply.content} to your story`
                : `Replied to your story: ${[...reply.content].slice(0, 100).join('')}`,
        });
    } catch (err) {
        logger.error({ err }, '[storyReply] stored, but the live update failed');
    }
    return friendMessagePayload(shown);
}

module.exports = { MAX_REPLY_LENGTH, REACTIONS, replyContext, replyToStory };
