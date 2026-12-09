// services/transitSeatHoldService.js
// =============================================================================
// Ride: a real seat hold while the passenger pays.
//
// When a passenger picks seats, the app asks for a hold. The server keeps
// those seats for that passenger until the hold expires (HOLD_MINUTES), and
// nobody else can hold or book them meanwhile, whether in the app or at the
// station counter. A hold is released when the passenger lets it go, when it
// expires, or when the passenger books (the booking uses it up).
//
// How a seat can never go to two people:
//   • One TransitSeatHold row per held seat, UNIQUE (tripId, seatId).
//   • Placing a hold and booking a seat both take the trip row lock first
//     (a hold: SELECT … FOR UPDATE; a booking: its conditional capacity
//     update), so they run one after the other; each then reads the other's
//     committed rows. The unique index is the backstop (a lost race is 409).
//   • A hold is refused for a seat with a seat row (booked, at any status
//     that keeps the row), and a booking is refused for a seat with another
//     passenger's live hold.
//   • An expired row is ignored everywhere and removed by the next hold on
//     that seat, inside the same lock, so no sweeper is needed for safety.
//
// How seats cannot be kept blocked by holding again and again:
//   • A passenger who changes seats while their hold is live keeps the hold's
//     id and its expiry: picking again never adds time.
//   • A fresh hold (none live) is counted per passenger per trip
//     (TransitSeatHoldTally); after MAX_FRESH_HOLDS_PER_TRIP the passenger can
//     still book, but not hold again. Booking clears the count.
//   • The hold route is rate-limited per person (seatHoldLimiter).
//
// The station counter (services/transitCounterSaleService) uses the same
// holds, so a seat held or sold at the counter is held or sold in the app too:
//   • An agent holds seats in their own name while the buyer pays cash. The
//     fresh-hold cap is for passengers and does not apply to staff selling
//     (`counter`); each agent still has one hold per trip at a time.
//   • An agent can hold seats in a passenger's name for the passenger to pay
//     from their own wallet in the app (`soldById` = the agent). The booking
//     that uses that hold is recorded as a counter sale.
// =============================================================================
'use strict';

const { randomUUID } = require('crypto');
const { bookableSeatIds } = require('./transitSeatLayout');

const HOLD_MINUTES = 8;
const MAX_SEATS_PER_HOLD = 10;
const MAX_FRESH_HOLDS_PER_TRIP = 3;
// Holds a counter agent may make in one passenger's name on one trip (wallet
// pay at the counter), counted apart from the passenger's own.
const MAX_COUNTER_HOLDS_PER_PASSENGER_PER_TRIP = 3;
const CLOSED_TRIP_STATUSES = ['CANCELLED', 'DEPARTED', 'COMPLETED', 'ARRIVED'];

const _err = (code, message, httpStatus = 409, extra = {}) =>
    Object.assign(new Error(message), { code, httpStatus, ...extra });

const _live = (now = new Date()) => ({ expiresAt: { gt: now } });

/** Live holds on a trip, as Map(seatId -> { customerId, holdGroup, expiresAt }). */
const liveHolds = async (db, { tripId, now = new Date() }) => {
    const rows = await db.transitSeatHold.findMany({
        where: { tripId, ..._live(now) },
        select: { seatId: true, customerId: true, holdGroup: true, expiresAt: true },
    });
    return new Map(rows.map((r) => [r.seatId, r]));
};

const _othersHolding = async (db, { tripId, seatIds, customerId, now }) => {
    const rows = await db.transitSeatHold.findMany({
        where: { tripId, seatId: { in: seatIds }, ..._live(now), NOT: { customerId } },
        select: { seatId: true },
    });
    return rows.map((r) => r.seatId).sort();
};

/**
 * Pre-check (outside a transaction) for a booking: none of these seats is held
 * by another passenger. Throws SEATS_HELD (409, seats).
 */
const assertSeatsFree = async (db, { tripId, seatIds, customerId, now = new Date() }) => {
    const held = await _othersHolding(db, { tripId, seatIds, customerId, now });
    if (held.length) {
        throw _err('SEATS_HELD', `Seat${held.length > 1 ? 's' : ''} ${held.join(', ')} ${held.length > 1 ? 'are' : 'is'} being held by another passenger. Pick other seats. Nothing was charged.`, 409, { seats: held });
    }
};

/**
 * Inside a booking's transaction, AFTER it holds the trip row: refuse seats
 * another passenger holds; use up this passenger's holds on the trip.
 * Returns { soldById }: the counter agent who held these seats for the
 * passenger (a live hold covering every booked seat), or null.
 */
const consumeForBookingTx = async (tx, { tripId, seatIds, customerId, now = new Date() }) => {
    await assertSeatsFree(tx, { tripId, seatIds, customerId, now });
    const mine = await tx.transitSeatHold.findMany({
        where: { tripId, customerId, ..._live(now) },
        select: { seatId: true, soldById: true },
    });
    const bySeat = new Map(mine.map((h) => [h.seatId, h.soldById]));
    const agents = new Set(seatIds.map((id) => (bySeat.has(id) ? bySeat.get(id) : null)));
    const [only] = [...agents];
    const soldById = agents.size === 1 && only != null ? only : null;
    await tx.transitSeatHold.deleteMany({ where: { tripId, customerId } });
    await tx.transitSeatHoldTally.deleteMany({ where: { tripId, customerId } });
    return { soldById };
};

/**
 * Hold seats for a passenger. Replaces the passenger's earlier hold on this
 * trip (one hold per passenger per trip); while that hold is live the new
 * seats keep its id and its expiry. A fresh hold is refused with HOLD_LIMIT
 * (429) after MAX_FRESH_HOLDS_PER_TRIP on this trip. Returns { id, tripId,
 * seatIds, expiresAt, minutes }.
 */
const holdSeats = async (prisma, { tripId, customerId, seatIds, now = () => new Date(), counter = false, soldById = null }) => {
    if (!customerId) throw _err('BAD_REQUEST', 'A holder is required.', 400);
    if (!tripId) throw _err('BAD_REQUEST', 'tripId is required.', 400);
    if (!Array.isArray(seatIds) || seatIds.length === 0) throw _err('BAD_REQUEST', 'Pick at least one seat.', 400);
    if (seatIds.some((s) => typeof s !== 'string' || !s.trim())) throw _err('BAD_REQUEST', 'Seat ids must be text.', 400);
    if (new Set(seatIds).size !== seatIds.length) throw _err('DUPLICATE_SEATS', 'Each seat can be chosen once.', 400);
    if (seatIds.length > MAX_SEATS_PER_HOLD) {
        throw _err('TOO_MANY_SEATS', `At most ${MAX_SEATS_PER_HOLD} seats can be held at once.`, 400);
    }
    try {
        return await prisma.$transaction(async (tx) => {
            // The trip row lock: holds and bookings on this trip go one at a time.
            const locked = await tx.$queryRaw`SELECT id FROM "TransitTrip" WHERE "id" = ${tripId} FOR UPDATE`;
            if (!locked || locked.length === 0) throw _err('NOT_FOUND', 'Trip not found.', 404);
            const trip = await tx.transitTrip.findUnique({
                where: { id: tripId },
                select: {
                    id: true, status: true, departureAt: true, businessProfileId: true,
                    businessProfile: { select: { userId: true, isSuspended: true } },
                    vehicle: { select: { seatMap: { select: { layout: true } } } },
                },
            });
            const at = now();
            if (CLOSED_TRIP_STATUSES.includes(trip.status)) throw _err('TRIP_CLOSED', 'This trip is no longer taking bookings.');
            if (trip.departureAt && new Date(trip.departureAt).getTime() <= at.getTime()) {
                throw _err('TRIP_DEPARTED', 'This trip has already left.');
            }
            if (trip.businessProfile && trip.businessProfile.isSuspended) throw _err('TRIP_CLOSED', 'This operator is not taking bookings.');
            const valid = bookableSeatIds(trip.vehicle && trip.vehicle.seatMap ? trip.vehicle.seatMap.layout : null);
            const invalid = seatIds.filter((s) => !valid.has(s));
            if (invalid.length) throw _err('BAD_SEATS', `Not seats on this coach: ${invalid.join(', ')}.`, 400, { seats: invalid });

            const booked = await tx.transitBookingSeat.findMany({ where: { tripId, seatId: { in: seatIds } }, select: { seatId: true } });
            if (booked.length) {
                const ids = booked.map((b) => b.seatId).sort();
                throw _err('SEATS_TAKEN', `Seat${ids.length > 1 ? 's' : ''} ${ids.join(', ')} ${ids.length > 1 ? 'are' : 'is'} already taken.`, 409, { seats: ids });
            }
            await assertSeatsFree(tx, { tripId, seatIds, customerId, now: at });

            // A live hold of this passenger's: the new seats take its place
            // with the same id and expiry (picking again never adds time).
            const current = await tx.transitSeatHold.findFirst({
                where: { tripId, customerId, ..._live(at) },
                orderBy: { expiresAt: 'asc' },
                select: { holdGroup: true, expiresAt: true, soldById: true },
            });
            // An agent holding in a passenger's name replaces only an earlier
            // counter hold: the passenger's own hold in the app is theirs.
            if (soldById != null && current && current.soldById == null) {
                throw _err('SEATS_HELD',
                    'This passenger is holding seats on this coach in their app. Ask them to book or let those go first.',
                    409, { seats: [] });
            }
            let holdGroup;
            let expiresAt;
            if (current && soldById == null) {
                holdGroup = current.holdGroup;
                expiresAt = current.expiresAt;
            } else if (counter && soldById != null) {
                // An agent in a passenger's name: capped per passenger per trip.
                const tally = await tx.transitSeatHoldTally.findUnique({
                    where: { tripId_customerId: { tripId, customerId } },
                    select: { counterHolds: true },
                });
                if (tally && tally.counterHolds >= MAX_COUNTER_HOLDS_PER_PASSENGER_PER_TRIP) {
                    throw _err('HOLD_LIMIT',
                        `Seats on this coach have been held for this passenger ${tally.counterHolds} times. They can book in the app, or pay cash.`,
                        429);
                }
                await tx.transitSeatHoldTally.upsert({
                    where: { tripId_customerId: { tripId, customerId } },
                    create: { tripId, customerId, holds: 0, counterHolds: 1, firstHeldAt: at, lastHeldAt: at },
                    update: { counterHolds: { increment: 1 }, lastHeldAt: at },
                });
                holdGroup = randomUUID();
                expiresAt = new Date(at.getTime() + HOLD_MINUTES * 60 * 1000);
            } else if (counter) {
                // Staff at the counter: a fresh hold each time, never counted
                // against a passenger's cap.
                holdGroup = randomUUID();
                expiresAt = new Date(at.getTime() + HOLD_MINUTES * 60 * 1000);
            } else {
                // A fresh hold: counted, and capped per passenger per trip.
                const tally = await tx.transitSeatHoldTally.findUnique({
                    where: { tripId_customerId: { tripId, customerId } },
                    select: { holds: true },
                });
                if (tally && tally.holds >= MAX_FRESH_HOLDS_PER_TRIP) {
                    throw _err('HOLD_LIMIT',
                        `You have held seats on this coach ${tally.holds} times. Book the seats now, or pick another departure.`,
                        429);
                }
                await tx.transitSeatHoldTally.upsert({
                    where: { tripId_customerId: { tripId, customerId } },
                    create: { tripId, customerId, holds: 1, firstHeldAt: at, lastHeldAt: at },
                    update: { holds: { increment: 1 }, lastHeldAt: at },
                });
                holdGroup = randomUUID();
                expiresAt = new Date(at.getTime() + HOLD_MINUTES * 60 * 1000);
            }

            // The passenger's earlier hold on this trip, and dead holds on these seats.
            await tx.transitSeatHold.deleteMany({ where: { tripId, customerId } });
            await tx.transitSeatHold.deleteMany({ where: { tripId, seatId: { in: seatIds }, expiresAt: { lte: at } } });

            await tx.transitSeatHold.createMany({
                data: seatIds.map((seatId) => ({ tripId, seatId, customerId, holdGroup, expiresAt, ...(soldById != null ? { soldById } : {}) })),
            });
            const minutes = Math.max(0, Math.ceil((expiresAt.getTime() - at.getTime()) / 60000));
            return { id: holdGroup, tripId, seatIds: [...seatIds], expiresAt, minutes };
        });
    } catch (err) {
        if (err && err.code === 'P2002') {
            throw _err('SEATS_HELD', 'Someone else just took one of these seats. Pick again.', 409);
        }
        throw err;
    }
};

/** Let a hold go (the passenger backed out). Only the passenger's own hold. */
const releaseHold = async (prisma, { holdId, customerId }) => {
    if (!holdId) throw _err('BAD_REQUEST', 'holdId is required.', 400);
    const out = await prisma.transitSeatHold.deleteMany({ where: { holdGroup: String(holdId), customerId } });
    return { released: out.count };
};

/** Remove expired rows (housekeeping only; expired rows never count). */
const sweepExpiredHolds = async (prisma, { now = new Date() } = {}) => {
    const out = await prisma.transitSeatHold.deleteMany({ where: { expiresAt: { lte: now } } });
    return { removed: out.count };
};

module.exports = {
    HOLD_MINUTES, MAX_SEATS_PER_HOLD, MAX_FRESH_HOLDS_PER_TRIP, MAX_COUNTER_HOLDS_PER_PASSENGER_PER_TRIP, liveHolds, assertSeatsFree, consumeForBookingTx,
    holdSeats, releaseHold, sweepExpiredHolds,
};
