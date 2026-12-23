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
// The quote, the pay-later booking, the paid booking and the capacity trigger
// all follow these rules. The front-desk walk-in follows them too, and also
// needs the room ready (AVAILABLE) now, because the guest moves in now.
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

/** Another active booking of the room over [start, end), or null. */
const findOverlappingStay = (db, { businessProfileId, roomId, start, end }) => db.reservation.findFirst({
    where: {
        businessProfileId,
        serviceItemId: roomId,
        status: { in: ACTIVE_RESERVATION_STATUSES },
        startDatetime: { lt: end },
        endDatetime: { gt: start },
    },
    select: { id: true },
});

module.exports = {
    ACTIVE_RESERVATION_STATUSES,
    OUT_OF_SERVICE_STATUSES,
    isOutOfService,
    isHeldTonight,
    findBlock,
    findOverlappingStay,
};
