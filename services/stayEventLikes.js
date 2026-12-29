'use strict';

const { StoryError, storyIdOf } = require('./storyError');
const { utc } = require('./stayEventDates');

function visible(now) {
    return {
        hiddenAt: null, audience: null, eventStartsAt: { not: null },
        eventEndsAt: { gt: now }, expiresAt: { gt: now },
        businessProfile: {
            category: 'HOSPITALITY', isSuspended: false, isPausedByOwner: false,
            isPubliclyDiscoverable: true, isTesting: false,
        },
    };
}

function countFor(userId) {
    return {
        eventLikes: { where: { userId }, select: { storyId: true }, take: 1 },
        _count: { select: { eventLikes: true } },
    };
}

const validEvent = row => row && row.eventStartsAt < row.eventEndsAt &&
    /(^|\s)#event(?=\s|$)/i.test(row.caption);
const summary = row => ({ liked: row.eventLikes.length === 1, likeCount: row._count.eventLikes });

// Old clients and ordinary stories have no vote controls. Never include the
// list of voters, the server's author ID or the private attendance record.
async function attachLikes(db, stories, userId) {
    const ids = stories.filter(s => s.eventStartsAt).map(s => s.id);
    if (!userId || !ids.length) return stories;
    let rows;
    try {
        rows = await db.story.findMany({
            where: { ...visible(new Date()), id: { in: ids } },
            select: { id: true, ...countFor(userId) },
        });
    } catch (error) {
        // Keep hotel posters readable during the additive migration.
        if (error.code === 'P2021') return stories;
        throw error;
    }
    const counts = new Map(rows.map(row => [row.id, summary(row)]));
    return stories.map(s => counts.has(s.id) ? { ...s, ...counts.get(s.id) } : s);
}

async function like(db, rawId, userId, body) {
    const storyId = storyIdOf(rawId);
    const expected = utc(body?.expectedStartsAt);
    if (!expected || typeof body.liked !== 'boolean') {
        throw new StoryError(400, 'LIKE_INVALID', 'Choose an event and whether to like it.');
    }
    return db.$transaction(async tx => {
        // Serialize against rescheduling and other voters. A retried request
        // sets the same state instead of toggling twice.
        await tx.$queryRaw`SELECT id FROM "Story" WHERE id = ${storyId} FOR UPDATE`;
        const event = await tx.story.findFirst({
            where: { id: storyId, ...visible(new Date()) },
            select: { caption: true, eventStartsAt: true, eventEndsAt: true },
        });
        if (!validEvent(event)) throw new StoryError(404, 'EVENT_UNAVAILABLE', 'This event is no longer available.');
        if (+expected !== +event.eventStartsAt) {
            throw new StoryError(409, 'EVENT_CHANGED', 'Check the new event time before liking it.');
        }
        const key = { storyId, userId };
        if (body.liked) {
            await tx.stayEventLike.createMany({ data: [key], skipDuplicates: true });
        } else {
            await tx.stayEventLike.deleteMany({ where: key });
        }
        const likeCount = await tx.stayEventLike.count({ where: { storyId } });
        return { storyId: String(storyId), liked: body.liked, likeCount };
    }, { isolationLevel: 'ReadCommitted' });
}

// Keep this organic rail separate from ads and RSVPs. Bound the candidate
// window and feature at most one poster per venue so others get a turn.
async function discover(db, userId) {
    const now = new Date();
    const events = [];
    const seen = new Set();
    for (const eventStartsAt of [{ lte: now }, { gt: now }]) {
        const rows = await db.story.findMany({
            where: { ...visible(now), eventStartsAt },
            select: {
                id: true, caption: true, mediaUrl: true, createdAt: true, expiresAt: true,
                eventStartsAt: true, eventEndsAt: true, eventLocation: true, businessProfileId: true,
                businessProfile: { select: { id: true, bizId: true, businessName: true, category: true, address: true } },
                ...countFor(userId),
            },
            orderBy: [{ eventLikes: { _count: 'desc' } }, { eventStartsAt: 'asc' }, { id: 'asc' }],
            take: 20,
        });
        for (const row of rows) {
            if (!validEvent(row) || seen.has(row.businessProfileId)) continue;
            seen.add(row.businessProfileId);
            const { businessProfile, eventLikes, _count, ...story } = row;
            events.push({ hotel: businessProfile, story: { ...story, ...summary({ eventLikes, _count }) } });
            if (events.length === 4) return events;
        }
    }
    return events;
}

module.exports = { attachLikes, discover, like };
