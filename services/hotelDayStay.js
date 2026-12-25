// services/hotelDayStay.js
// =============================================================================
// ROOMS FOR THE DAY: the guest comes and leaves the same day.
//
// Each hotel decides (BusinessProfile.dayStayOn) and names its hours
// (dayStayFrom, dayStayUntil, Ghana time, which is UTC). A room is sold for the
// day when it has a day price (HotelRoom.dayPriceGhs, cedis only): that price
// once, whatever the night costs. A day stay is stored by its hours; when it
// clashes with another stay is decided in hotelRoomAvailability.staysClash.
// The hours are written on the booking, so changing them later moves nobody.
// =============================================================================
'use strict';

const { Prisma } = require('@prisma/client');
const { startOfUtcDay } = require('./hotelPricingService');
const { HHMM, dayText } = require('./reservationView');

/** A guest can still book today until an hour before the end. */
const GUEST_LAST_CALL_MS = 60 * 60 * 1000;
const DAY = /^\d{4}-\d{2}-\d{2}$/;
const DAY_STAY_SETTINGS = Object.freeze({ dayStayOn: true, dayStayFrom: true, dayStayUntil: true });

const fail = (statusCode, code, message) => Object.assign(new Error(message), { statusCode, httpStatus: statusCode, status: statusCode, code });
const isTime = (v) => typeof v === 'string' && HHMM.test(v);

/** The hotel's hours for the day, { from, until }, or null when it does not sell rooms by the day. */
function dayStayOf(business) {
    if (business?.dayStayOn !== true) return null;
    const { dayStayFrom: from, dayStayUntil: until } = business;
    return isTime(from) && isTime(until) && from < until ? { from, until } : null;
}

const at = (day, time) => new Date(`${dayText(day)}T${time}:00.000Z`);

/**
 * The hours of one day at this hotel: { start, end, from, until }, or a refusal
 * in words. `lastCallMs` is how long before the end today closes.
 */
function readDayStay(business, day, { now = new Date(), lastCallMs = 0 } = {}) {
    const hours = dayStayOf(business);
    if (!hours) throw fail(409, 'DAY_STAY_OFF', 'This hotel does not sell rooms for the day.');
    const today = startOfUtcDay(now);
    const wanted = typeof day === 'string' && DAY.test(day) ? startOfUtcDay(day) : null;
    // "2027-02-30" would roll over into March.
    if (!wanted || dayText(wanted) !== day) throw fail(400, 'DATES_INVALID', 'Send the day as a date, for example 2027-01-31.');
    if (wanted < today) throw fail(400, 'DATES_PAST', 'That day has passed.');
    const end = at(wanted, hours.until);
    if (new Date(now).getTime() > end.getTime() - lastCallMs) {
        throw fail(409, 'DAY_STAY_TOO_LATE', 'It is too late for a day stay today. Choose another day.');
    }
    return { start: at(wanted, hours.from), end, ...hours };
}

/** What the room costs for one day, exact cedis (Decimal), or null: it is not sold for the day. */
function dayPriceOf(room) {
    const price = room?.dayPriceGhs == null ? null : new Prisma.Decimal(String(room.dayPriceGhs));
    return price && price.gt(0) ? price : null;
}

/** Does the request ask for a day stay? `stay` is DAY, NIGHT or not sent. */
function asksForDay(stay) {
    if (stay == null || stay === '' || stay === 'NIGHT') return false;
    if (stay === 'DAY') return true;
    throw fail(400, 'INVALID_STAY', 'Say DAY for a day stay, or NIGHT.');
}

module.exports = { GUEST_LAST_CALL_MS, DAY_STAY_SETTINGS, dayStayOf, readDayStay, dayPriceOf, asksForDay };
