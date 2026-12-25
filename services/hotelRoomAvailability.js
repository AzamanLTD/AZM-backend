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
//   - another active reservation (PENDING, CONFIRMED, CHECKED_IN) over any of
//     the nights;
//   - a guest still in the room (HotelRoom.currentReservationId) whose stay
//     has run past its check-out day: the room is theirs until they check
//     out, so it is not sold for tonight. Their own reservation covers the
//     nights they booked; this covers the guest who has not left.
// One rule, whyNotBookable, answers for the public page, the quote, the
// pay-later booking, the paid booking, other dates offered to a guest, the
// staff's room list and a move before arrival; the capacity trigger follows
// the same rules. The front-desk walk-in follows them too, and also needs the
// room ready (AVAILABLE) now, because the guest moves in now.
// =============================================================================

const { startOfUtcDay } = require('./hotelPricingService');

const ACTIVE_RESERVATION_STATUSES = ['PENDING', 'CONFIRMED', 'CHECKED_IN'];
const OUT_OF_SERVICE_STATUSES = ['MAINTENANCE'];

/** True when the room cannot be sold for any dates. */
const isOutOfService = (room) => OUT_OF_SERVICE_STATUSES.includes(room.status);

/**
 * True when a guest is in the room now and the stay asked for starts today:
 * the room is not free until they check out.
 */
const isHeldTonight = (room, checkInDay, now = Date.now()) => Boolean(room.currentReservationId)
    && startOfUtcDay(checkInDay).getTime() <= startOfUtcDay(now).getTime();

/** The closure over [start, end) for a room, or null. */
const findBlock = (db, roomId, start, end) => db.hotelRoomBlock.findFirst({
    where: { roomId, startDate: { lt: end }, endDate: { gt: start } },
    select: { id: true, reason: true },
});

/** Another active booking of the room over [start, end), or null. `except` is the booking being moved. */
const findOverlappingStay = (db, { businessProfileId, roomId, start, end, except = null }) => db.reservation.findFirst({
    where: {
        businessProfileId,
        serviceItemId: roomId,
        ...(except ? { id: { not: except } } : {}),
        status: { in: ACTIVE_RESERVATION_STATUSES },
        startDatetime: { lt: end },
        endDatetime: { gt: start },
    },
    select: { id: true },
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

/**
 * THE RULE: null when the room can be booked, or why not. With no dates it
 * says whether the room can be booked at all. `blocked` and `booked` are
 * about the nights asked for; `priced` false means a night has no price.
 */
function whyNotBookable(room, { checkInDay = null, guests = null, blocked = false, booked = false, priced = true, now = Date.now() } = {}) {
    if (isOutOfService(room)) return 'ROOM_UNAVAILABLE';
    if (guests != null && guests > room.capacity) return 'TOO_SMALL';
    if (blocked) return 'BLOCKED';
    if (booked) return 'BOOKED';
    if (checkInDay && isHeldTonight(room, checkInDay, now)) return 'OCCUPIED';
    if (!priced) return 'NO_PRICE';
    return null;
}

/** What closes or takes these rooms over [start, end): { blocked, booked } as maps by room id. */
async function takenOver(db, { businessProfileId, roomIds, start, end, except = null }) {
    if (!roomIds.length) return { blocked: new Map(), booked: new Map() };
    const [blocks, stays] = await Promise.all([
        db.hotelRoomBlock.findMany({
            where: { roomId: { in: roomIds }, startDate: { lt: end }, endDate: { gt: start } },
            select: { roomId: true, reason: true },
        }),
        db.reservation.findMany({
            where: {
                businessProfileId,
                serviceItemId: { in: roomIds },
                status: { in: ACTIVE_RESERVATION_STATUSES },
                startDatetime: { lt: end },
                endDatetime: { gt: start },
                ...(except ? { id: { not: except } } : {}),
            },
            select: { id: true, serviceItemId: true },
        }),
    ]);
    return {
        blocked: new Map(blocks.map((b) => [b.roomId, b])),
        booked: new Map(stays.map((s) => [s.serviceItemId, s])),
    };
}

/** The rule for one room and one set of dates, read from `db`. */
async function whyNotFree(db, { room, businessProfileId, start, end, guests = null, except = null, now = Date.now() }) {
    const { blocked, booked } = await takenOver(db, { businessProfileId, roomIds: [room.id], start, end, except });
    // The booking being moved may be the one in the room.
    const seen = except && room.currentReservationId === except ? { ...room, currentReservationId: null } : room;
    return whyNotBookable(seen, { checkInDay: start, guests, blocked: blocked.has(room.id), booked: booked.has(room.id), now });
}

module.exports = {
    REASON_WORDS,
    whyNotBookable,
    whyNotFree,
    takenOver,
    ACTIVE_RESERVATION_STATUSES,
    OUT_OF_SERVICE_STATUSES,
    isOutOfService,
    isHeldTonight,
    findBlock,
    findOverlappingStay,
};
