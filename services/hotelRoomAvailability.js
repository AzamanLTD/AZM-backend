'use strict';

// =============================================================================
// WHETHER A HOTEL ROOM CAN BE SOLD FOR A STAY.
//
// A room is booked for its dates, not for what it is doing today. Its status
// (HotelRoom.status) is today's housekeeping and occupancy: a room with a
// guest in it tonight or being cleaned this morning is free next week. What
// decides a stay:
//   - MAINTENANCE: the room is out of service until staff put it back, so it
//     is refused for every date (the database refuses MAINTENANCE while the
//     room has bookings ahead; infra/install-reservation-capacity-overlay.js);
//   - a closure (HotelRoomBlock) over any of the nights;
//   - another active reservation (PENDING, CONFIRMED, CHECKED_IN) it clashes
//     with (staysClash);
//   - a guest still in the room (HotelRoom.currentReservationId): the room is
//     theirs until they check out, so it is not sold for tonight. Their own
//     reservation covers the nights they booked; this covers the guest who has
//     not left. A guest who is there for the day holds it only for their own
//     hours, so the night after them can be sold while they are still in it;
//     once those hours have passed and they have not left, it is held.
// One rule, whyNotBookable, answers for the public page, the quote, the
// pay-later booking, the paid booking, other dates offered to a guest, the
// staff's room list and a move before arrival; the capacity trigger follows
// the same rules. The front-desk walk-in follows them too, and also needs the
// room ready (AVAILABLE) now, because the guest moves in now.
//
// One room can be let for the day and again for that same night. staysClash
// says when two stays clash: two of a kind when their times overlap, and a day
// and a night by the clock, the night running from the hotel's check-in time
// to its check-out time. azm_stays_clash in the capacity installer is the same
// rule in the database, which decides under a race.
// =============================================================================

const { startOfUtcDay, addUtcDays } = require('./hotelPricingService');
const { hotelTimes } = require('./reservationView');

const ACTIVE_RESERVATION_STATUSES = ['PENDING', 'CONFIRMED', 'CHECKED_IN'];
const OUT_OF_SERVICE_STATUSES = ['MAINTENANCE'];

/** True when the room cannot be sold for any dates. */
const isOutOfService = (room) => OUT_OF_SERVICE_STATUSES.includes(room.status);

/**
 * True when a guest is in the room now and the stay asked for starts today:
 * the room is not free until they check out. `dayGuests` (dayGuestsIn): stays
 * whose own hours say when the room is free, so they do not hold it.
 */
const isHeldTonight = (room, checkInDay, now = Date.now(), dayGuests = new Set()) => Boolean(room.currentReservationId)
    && !dayGuests.has(room.currentReservationId)
    && startOfUtcDay(checkInDay).getTime() <= startOfUtcDay(now).getTime();

/** The ids of the guests in these rooms for the day, whose last hour has not passed. */
async function dayGuestsIn(db, { businessProfileId, roomIds, now = Date.now() }) {
    const rows = await db.reservation.findMany({
        where: { businessProfileId, serviceItemId: { in: roomIds }, status: 'CHECKED_IN', dayStay: true, endDatetime: { gt: new Date(now) } },
        select: { id: true },
    });
    return new Set(rows.map((r) => r.id));
}

/** Closures are whole days, kept without a time: those that touch any day of [start, end), a day stay's one day too. */
const closedOver = (start, end) => ({
    startDate: { lt: addUtcDays(startOfUtcDay(new Date(end).getTime() - 1), 1) }, endDate: { gt: startOfUtcDay(start) },
});

/** The closure over [start, end) for a room, or null. */
const findBlock = (db, roomId, start, end) => db.hotelRoomBlock.findFirst({
    where: { roomId, ...closedOver(start, end) },
    select: { id: true, reason: true },
});

/** "14:00" as milliseconds from midnight; a time the hotel never gave is midnight. */
const clockMs = (time) => (time ? (Number(time.slice(0, 2)) * 60 + Number(time.slice(3))) * 60000 : 0);

/**
 * THE RULE for two stays in one room, each { startDatetime, endDatetime,
 * dayStay }. `times` are the hotel's { checkInTime, checkOutTime }; they count
 * only between a day stay and a night stay.
 */
function staysClash(a, b, times = {}) {
    const mixed = Boolean(a.dayStay) !== Boolean(b.dayStay);
    const span = (stay) => (mixed && !stay.dayStay
        ? [startOfUtcDay(stay.startDatetime).getTime() + clockMs(times.checkInTime), startOfUtcDay(stay.endDatetime).getTime() + clockMs(times.checkOutTime)]
        : [new Date(stay.startDatetime).getTime(), new Date(stay.endDatetime).getTime()]);
    const [aStart, aEnd] = span(a);
    const [bStart, bEnd] = span(b);
    return aStart < bEnd && aEnd > bStart;
}

/** The active bookings of these rooms that clash with a stay over [start, end). `except` is the booking being moved. */
async function clashingStays(db, { businessProfileId, roomIds, start, end, dayStay = false, except = null }) {
    const near = await db.reservation.findMany({
        where: {
            businessProfileId,
            serviceItemId: { in: roomIds },
            ...(except ? { id: { not: except } } : {}),
            status: { in: ACTIVE_RESERVATION_STATUSES },
            // A day either side: a night is stored to midnight and may run on
            // to check-out time. staysClash decides.
            startDatetime: { lt: addUtcDays(end, 1) },
            endDatetime: { gt: addUtcDays(start, -1) },
        },
        select: { id: true, serviceItemId: true, startDatetime: true, endDatetime: true, dayStay: true },
    });
    const times = near.some((stay) => Boolean(stay.dayStay) !== Boolean(dayStay))
        ? hotelTimes(await db.businessProfile.findUnique({ where: { id: businessProfileId }, select: { businessMeta: true } }))
        : {};
    const wanted = { startDatetime: start, endDatetime: end, dayStay };
    return near.filter((stay) => staysClash(wanted, stay, times));
}

/** Another active booking of the room that clashes with a stay over [start, end), or null. */
const findOverlappingStay = async (db, { roomId, ...stay }) => (await clashingStays(db, { ...stay, roomIds: [roomId] }))[0] || null;

/**
 * A day stay of this room that still has hours to run today, or null. Whoever
 * goes into the room NOW needs those hours too, even when their own night only
 * begins after them.
 */
const dayStayToCome = (db, { businessProfileId, roomId, except, now }) => db.reservation.findFirst({
    where: {
        businessProfileId, serviceItemId: roomId, id: { not: except }, dayStay: true,
        status: { in: ACTIVE_RESERVATION_STATUSES },
        startDatetime: { lt: addUtcDays(startOfUtcDay(now), 1) }, endDatetime: { gt: new Date(now) },
    },
    select: { id: true, endDatetime: true },
});

/** Why a room cannot be booked, in words the guest and the desk both read. */
const REASON_WORDS = Object.freeze({
    ROOM_UNAVAILABLE: 'This room is out of service.',
    TOO_SMALL: 'This room is too small for that many guests.',
    BLOCKED: 'This room is closed on some of those nights.',
    BOOKED: 'This room is booked on some of those nights.',
    OCCUPIED: 'A guest is still in this room tonight.',
    NO_PRICE: 'This room has no price for those nights.',
});
const DAY_REASON_WORDS = Object.freeze({
    ...REASON_WORDS,
    BLOCKED: 'This room is closed that day.',
    BOOKED: 'This room is taken during those hours.',
    OCCUPIED: 'A guest is still in this room.',
    NO_PRICE: 'This room is not sold for the day.',
});
/** The reason in words, or null when there is none. */
const reasonText = (reason, { dayStay = false } = {}) => (reason ? (dayStay ? DAY_REASON_WORDS : REASON_WORDS)[reason] : null);

/**
 * THE RULE: null when the room can be booked, or why not. With no dates it
 * says whether the room can be booked at all. `blocked` and `booked` are
 * about the nights asked for; `priced` false means a night has no price.
 */
function whyNotBookable(room, { checkInDay = null, guests = null, blocked = false, booked = false, priced = true, now = Date.now(), dayGuests } = {}) {
    if (isOutOfService(room)) return 'ROOM_UNAVAILABLE';
    if (guests != null && guests > room.capacity) return 'TOO_SMALL';
    if (blocked) return 'BLOCKED';
    if (booked) return 'BOOKED';
    if (checkInDay && isHeldTonight(room, checkInDay, now, dayGuests)) return 'OCCUPIED';
    if (!priced) return 'NO_PRICE';
    return null;
}

/** What closes or takes these rooms for a stay over [start, end): { blocked, booked } as maps by room id, and `dayGuests` (dayGuestsIn). */
async function takenOver(db, { businessProfileId, roomIds, start, end, dayStay = false, except = null, now = Date.now() }) {
    if (!roomIds.length) return { blocked: new Map(), booked: new Map(), dayGuests: new Set() };
    const today = startOfUtcDay(start).getTime() <= startOfUtcDay(now).getTime();
    const [blocks, stays, dayGuests] = await Promise.all([
        db.hotelRoomBlock.findMany({
            where: { roomId: { in: roomIds }, ...closedOver(start, end) },
            select: { roomId: true, reason: true },
        }),
        clashingStays(db, { businessProfileId, roomIds, start, end, dayStay, except }),
        // Who is in a room now only matters for a stay that begins today.
        today ? dayGuestsIn(db, { businessProfileId, roomIds, now }) : new Set(),
    ]);
    return {
        blocked: new Map(blocks.map((b) => [b.roomId, b])),
        booked: new Map(stays.map((s) => [s.serviceItemId, s])),
        dayGuests,
    };
}

/** The rule for one room and one stay, read from `db`. */
async function whyNotFree(db, { room, businessProfileId, start, end, dayStay = false, guests = null, except = null, now = Date.now() }) {
    const { blocked, booked, dayGuests } = await takenOver(db, { businessProfileId, roomIds: [room.id], start, end, dayStay, except, now });
    // The booking being moved may be the one in the room.
    const seen = except && room.currentReservationId === except ? { ...room, currentReservationId: null } : room;
    return whyNotBookable(seen, { checkInDay: start, guests, blocked: blocked.has(room.id), booked: booked.has(room.id), now, dayGuests });
}

// Take the same hotel lock as the reservation capacity trigger and paid
// stays. Under READ COMMITTED the next query sees the previous holder's
// commit, even if both channels passed their earlier availability checks.
async function lockStayCalendar(tx, businessProfileId) {
    await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtextextended(${businessProfileId}::text, 91731))`;
}

module.exports = {
    lockStayCalendar,
    REASON_WORDS,
    reasonText,
    staysClash,
    clashingStays,
    dayStayToCome,
    whyNotBookable,
    whyNotFree,
    takenOver,
    ACTIVE_RESERVATION_STATUSES,
    OUT_OF_SERVICE_STATUSES,
    isOutOfService,
    isHeldTonight,
    dayGuestsIn,
    findBlock,
    findOverlappingStay,
};
