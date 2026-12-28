'use strict';

const { StoryError } = require('./storyError');

function utc(value) {
    if (typeof value !== 'string' || !/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d{3})?Z$/.test(value)) return null;
    const date = new Date(value);
    return Number.isFinite(+date) && date.toISOString() === value.replace(/:([0-9]{2})Z$/, ':$1.000Z') ? date : null;
}

async function forPost(db, body, { linkedBizId, file, offers, audience }) {
    if (body.eventStartsAt === undefined && body.eventEndsAt === undefined) return null;
    const eventStartsAt = utc(body.eventStartsAt);
    const eventEndsAt = utc(body.eventEndsAt);
    const now = Date.now();
    if (!eventStartsAt || !eventEndsAt || +eventStartsAt <= now || eventEndsAt <= eventStartsAt ||
        +eventEndsAt > now + 365 * 86400000) {
        throw new StoryError(400, 'EVENT_DATES', 'Choose a future start and a later end within the next 365 days.');
    }
    if (!linkedBizId || !file || offers || audience || typeof body.caption !== 'string' ||
        !/(^|\s)#event(?=\s|$)/i.test(body.caption) || body.caption.length > 500) {
        throw new StoryError(400, 'EVENT_FORMAT', 'Use a hotel photo or video with #event and no product offers.');
    }
    const business = await db.businessProfile.findUnique({ where: { id: linkedBizId }, select: { category: true } });
    if (business?.category !== 'HOSPITALITY') {
        throw new StoryError(400, 'EVENT_HOTEL', 'Only Stay venues can schedule events.');
    }
    return { eventStartsAt, eventEndsAt };
}

module.exports = { forPost };
