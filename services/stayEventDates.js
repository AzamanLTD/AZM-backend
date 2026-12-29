'use strict';

const { StoryError } = require('./storyError');

function utc(value) {
    if (typeof value !== 'string' || !/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d{3})?Z$/.test(value)) return null;
    const date = new Date(value);
    return Number.isFinite(+date) && date.toISOString() === value.replace(/:([0-9]{2})Z$/, ':$1.000Z') ? date : null;
}

async function forPost(db, body, { linkedBizId, file, offers, audience }) {
    if (body.eventStartsAt === undefined && body.eventEndsAt === undefined) {
        if (body.eventLocation !== undefined || body.eventCapacity !== undefined) {
            throw new StoryError(400, 'EVENT_FORMAT', 'Only a scheduled Stay event can have a location.');
        }
        return null;
    }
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
    let eventCapacity;
    if (body.eventCapacity !== undefined) {
        const raw = body.eventCapacity;
        if (!['number', 'string'].includes(typeof raw) || !/^[1-9][0-9]{0,5}$/.test(String(raw)) || Number(raw) > 100000) {
            throw new StoryError(400, 'EVENT_CAPACITY', 'Choose a whole number between 1 and 100,000.');
        }
        eventCapacity = Number(raw);
    }
    let eventLocation;
    if (body.eventLocation !== undefined) {
        const value = body.eventLocation;
        if (typeof value !== 'string' || !value.trim() || value.trim().length > 120 ||
            /[\x00-\x1f\x7f-\x9f\u2028\u2029]/.test(value)) {
            throw new StoryError(400, 'EVENT_LOCATION', 'Enter the event location on one line, up to 120 characters.');
        }
        eventLocation = value.trim();
    }
    const business = await db.businessProfile.findUnique({ where: { id: linkedBizId }, select: { category: true } });
    if (business?.category !== 'HOSPITALITY') {
        throw new StoryError(400, 'EVENT_HOTEL', 'Only Stay venues can schedule events.');
    }
    return { eventStartsAt, eventEndsAt, ...(eventCapacity && { eventCapacity }), ...(eventLocation && { eventLocation }) };
}

module.exports = { forPost, utc };
