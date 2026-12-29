'use strict';

const { StoryError, storyIdOf } = require('./storyError');
const { utc } = require('./stayEventDates');
const { resolveBusinessActor } = require('./businessActor');
const { BUSINESS_HEADER } = require('./businessSelection');

async function authorised(db, req, businessProfileId) {
    const denied = () => new StoryError(403, 'EVENT_PERMISSION', 'Choose a hotel where you can publish events.');
    if (!businessProfileId || typeof businessProfileId !== 'string' ||
        req.headers[BUSINESS_HEADER] !== businessProfileId || req.adminBusinessScope) throw denied();
    const actor = await resolveBusinessActor(db, req, { anyOf: ['marketing.publish'] });
    if (!actor || actor.businessProfileId !== businessProfileId || actor.isAdmin) throw denied();
    return actor;
}

function upcoming(businessProfileId, now) {
    return {
        businessProfileId, businessProfile: { category: 'HOSPITALITY', isSuspended: false },
        audience: null, hiddenAt: null, eventStartsAt: { gt: now }, eventEndsAt: { gt: now }, expiresAt: { gt: now },
    };
}

async function list(db, req) {
    const { businessProfileId } = req.query;
    await authorised(db, req, businessProfileId);
    const events = await db.story.findMany({
        where: upcoming(businessProfileId, new Date()),
        orderBy: [{ eventStartsAt: 'asc' }, { id: 'asc' }],
        select: {
            id: true, businessProfileId: true, caption: true, eventStartsAt: true, eventEndsAt: true,
            eventLocation: true, eventCapacity: true, _count: { select: { eventRsvps: true } },
        },
    });
    return events.map(({ _count, ...event }) => ({ ...event, attending: _count.eventRsvps }));
}

async function change(db, req) {
    const id = storyIdOf(req.params.id);
    const { businessProfileId, expectedStartsAt, expectedEndsAt, eventStartsAt, eventEndsAt, cancel } = req.body || {};
    const before = utc(expectedStartsAt);
    const end = utc(expectedEndsAt);
    const start = utc(eventStartsAt);
    const finish = utc(eventEndsAt);
    const cancelled = cancel === true;
    if (!before || !end || (cancel !== undefined && typeof cancel !== 'boolean') ||
        (cancelled ? eventStartsAt !== undefined || eventEndsAt !== undefined : !start || !finish || finish <= start)) {
        throw new StoryError(400, 'EVENT_DATES', 'Review the current dates and choose a valid change.');
    }
    return db.$transaction(async tx => {
        const actor = await authorised(tx, req, businessProfileId);
        await tx.$queryRaw`SELECT id FROM "Story" WHERE id = ${id} AND "businessProfileId" = ${businessProfileId} FOR UPDATE`;
        const now = new Date();
        const story = await tx.story.findFirst({
            where: { id, ...upcoming(businessProfileId, now) },
            select: { id: true, userId: true, businessProfileId: true, mediaUrl: true, caption: true,
                eventStartsAt: true, eventEndsAt: true, businessProfile: { select: { businessName: true } } },
        });
        if (!story || +before !== +story.eventStartsAt || +end !== +story.eventEndsAt) {
            throw new StoryError(409, 'EVENT_CHANGED', 'This event changed or started. Refresh the list.');
        }
        if (!cancelled && (start <= now || +finish > +now + 365 * 86400000 || (+start === +before && +finish === +end))) {
            throw new StoryError(400, 'EVENT_DATES', 'Choose new future dates within the next 365 days.');
        }
        const name = (story.caption || '').replace(/#event/gi, '').trim().slice(0, 90) || 'Event';
        const title = cancelled ? 'Event cancelled' : 'Event rescheduled';
        const when = date => date.toISOString().slice(0, 16).replace('T', ' ');
        const detail = cancelled ? 'has been cancelled' : `now runs from ${when(start)} to ${when(finish)} GMT`;
        const body = `${name} at ${story.businessProfile.businessName} ${detail}.`;
        const actionPayload = JSON.stringify({ type: cancelled ? 'EVENT_CANCELLED' : 'EVENT_RESCHEDULED',
            action: 'OPEN_MARKETPLACE', businessProfileId, route: `/storefront/${businessProfileId}` });
        // Insert directly from the locked event's guest list, without loading
        // member identities into the organiser response or application logs.
        const notified = await tx.$executeRaw`
            INSERT INTO "Notification" (id, "userId", title, body, category, "actionPayload", "updatedAt")
            SELECT gen_random_uuid()::text, "userId", ${title}, ${body}, 'STOREFRONT', ${actionPayload}::jsonb, NOW()
            FROM "StayEventRsvp" WHERE "storyId" = ${id}`;
        const result = { storyId: String(id), cancelled, eventStartsAt: cancelled ? before : start, eventEndsAt: cancelled ? end : finish };
        await tx.auditLog.create({ data: {
            actorId: req.user.id, actorName: req.user.username || null, targetType: 'STAY_EVENT', targetId: String(id),
            action: cancelled ? 'STAY_EVENT_CANCELLED' : 'STAY_EVENT_RESCHEDULED',
            metadata: { businessProfileId, role: actor.isOwner ? 'owner' : 'publisher', expectedStartsAt, expectedEndsAt,
                ...(cancelled ? {} : { eventStartsAt, eventEndsAt }), notified },
        } });
        if (cancelled) {
            await tx.storyHighlightItem.deleteMany({ where: { storyId: id } });
            await tx.story.delete({ where: { id } });
        } else {
            await tx.story.update({ where: { id }, data: { eventStartsAt: start, eventEndsAt: finish, expiresAt: finish } });
        }
        return { result, removed: cancelled ? story : null };
    }, { isolationLevel: 'ReadCommitted', timeout: 30000 });
}

module.exports = { list, change, authorised };
