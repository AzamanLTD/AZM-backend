'use strict';

const { StoryError, storyIdOf } = require('./storyError');
const { utc } = require('./stayEventDates');

// A response is a free intention to attend, never a sale or admission token.
async function respond(db, rawId, userId, body) {
    const storyId = storyIdOf(rawId);
    const writing = body !== undefined;
    if (writing && typeof body?.going !== 'boolean') {
        throw new StoryError(400, 'RSVP_INVALID', 'Choose whether you are going.');
    }
    return db.$transaction(async tx => {
        // Every writer queues on the event before counting. ReadCommitted gives
        // the waiter a fresh snapshot of the previous writer's committed place.
        if (writing) {
            await tx.$queryRaw`SELECT id FROM "Story" WHERE id = ${storyId} FOR UPDATE`;
        }
        const now = new Date();
        const event = await tx.story.findFirst({
            where: {
                id: storyId, hiddenAt: null, audience: null,
                eventStartsAt: { not: null }, eventEndsAt: { gt: now }, expiresAt: { gt: now },
                businessProfile: { category: 'HOSPITALITY', isSuspended: false },
            },
            select: {
                eventStartsAt: true, eventEndsAt: true, eventCapacity: true,
                businessProfile: { select: { isPausedByOwner: true } },
                eventRsvps: { where: { userId }, select: { userId: true } },
                _count: { select: { eventRsvps: true } },
            },
        });
        if (!event) throw new StoryError(404, 'EVENT_UNAVAILABLE', 'This event is no longer available.');
        // An organiser can move just the closing time. Compare both ends
        // after the lock, while accepting older clients that sent only a start.
        if (writing && (
            (body.expectedStartsAt !== undefined && utc(body.expectedStartsAt)?.getTime() !== +event.eventStartsAt) ||
            (body.expectedEndsAt !== undefined && utc(body.expectedEndsAt)?.getTime() !== +event.eventEndsAt)
        )) {
            throw new StoryError(409, 'EVENT_CHANGED', 'Check the new event time before responding.');
        }
        const capacity = event.eventCapacity;
        let going = event.eventRsvps.length > 0;
        let attending = event._count.eventRsvps;
        if (writing && body.going !== going) {
            if (event.eventStartsAt <= now || (body.going && event.businessProfile.isPausedByOwner)) {
                throw new StoryError(409, 'RSVP_CLOSED', 'Responses are closed for this event.');
            }
            if (body.going) {
                if (capacity !== null && attending >= capacity) {
                    throw new StoryError(409, 'EVENT_FULL', 'This event is full.');
                }
                await tx.stayEventRsvp.create({ data: { storyId, userId } });
                attending++;
            } else {
                await tx.stayEventRsvp.delete({ where: { storyId_userId: { storyId, userId } } });
                attending--;
            }
            going = body.going;
        }
        return { storyId: String(storyId), going, capacity, attending };
    }, { isolationLevel: writing ? 'ReadCommitted' : 'RepeatableRead' });
}

module.exports = { respond };
