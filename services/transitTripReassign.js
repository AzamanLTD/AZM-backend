// services/transitTripReassign.js
// =============================================================================
// Moving a trip's passengers to a replacement vehicle (IROPS: a breakdown).
//
// One transaction does all of it, so a failure changes nothing:
//
//   1. The source trip is cancelled with a conditional write (only a trip that
//      is not already CANCELLED or COMPLETED). That write holds the trip row,
//      so a booking racing the swap either committed before it (and is moved
//      below) or is refused by bookSeats, which only decrements the counter of
//      a trip that is still open.
//   2. The live bookings are read after that lock: PENDING, CONFIRMED and
//      IN_PROGRESS (boarded). All of them move. A PENDING booking is an
//      unpaid seat hold the passenger may still pay; left behind it would sit
//      on a cancelled trip. Moved, it keeps the passenger's place, and the
//      unpaid-hold expiry releases it from the replacement like any other
//      hold. (Boarded passengers move with everyone else: they ride the
//      replacement.)
//   3. Every seat row of those bookings moves to the replacement trip. The
//      replacement uses the target vehicle's seat map, so each passenger
//      keeps the same seat when that seat exists there, is bookable and is
//      the same tier; otherwise they get another free seat of the same tier
//      (paid passengers are placed first, then by booking time). If any
//      passenger cannot be seated in their tier, or the target vehicle has no
//      seat map while there are seats to move, the whole reassignment is
//      refused and nothing changes: no passenger is ever silently left
//      without a seat, put on a seat that does not exist, or moved to a
//      cheaper tier than they paid for.
//      A seat with no tier on the map counts as STANDARD (it is priced at the
//      flat fare, like an untagged STANDARD seat).
//   4. Each moved booking's vehicleId becomes the target vehicle; departures
//      and paid escrows follow the replacement (transitBookingService
//      _rescheduleTripBookingsTx). Cargo still waiting moves too, and so does
//      the crew; the journey takes as long as it did (arrival time). The
//      target must be on the road and free at that time.
//   5. Seat counters: the replacement starts at the target map's bookable
//      seats less the seats moved onto it (as transitSeatLayout counts every
//      open trip); the cancelled source gets back every seat that left it.
//      A target vehicle without a seat map (only possible when no seats are
//      moved) starts at its capacity, as before.
// =============================================================================

const { bookableSeats } = require('./transitSeatLayout');
const { _rescheduleTripBookingsTx } = require('./transitBookingService');
const { LIVE_CREW, takeVehicle } = require('./businessOS/rideTrips');
const { noteSwap } = require('./businessOS/cargoService');

const MOVABLE_BOOKING_STATUSES = ['IN_PROGRESS', 'CONFIRMED', 'PENDING'];
// A trip that has left (DEPARTED, ARRIVED) or ended cannot be reassigned: its
// passengers are on the road, and moving them to a new trip would reopen
// boarding windows and payout holds for a journey already under way.
const NOT_REASSIGNABLE_TRIP_STATUSES = ['CANCELLED', 'COMPLETED', 'DEPARTED', 'ARRIVED'];
const MOVABLE_CARGO_STATUSES = ['PENDING', 'LOADED'];
// The statuses a replacement takes over from the trip it replaces: a coach
// already boarding or running late stays so on its replacement, and its
// passengers keep the delay they were told about. Any other source status
// (a reassignable trip has not left) opens the replacement as SCHEDULED.
const CARRIED_TRIP_STATUSES = ['SCHEDULED', 'ACTIVE', 'BOARDING', 'DELAYED'];
const CARRIED_TRIP_META = ['delay', 'boardingAt'];

const _err = (code, message, httpStatus = 409, detail) =>
    Object.assign(new Error(message), { code, httpStatus, ...(detail ? { detail } : {}) });

const tierOf = (cell) => (cell && cell.tier) || 'STANDARD';

const _layoutOf = (seatMap) => (seatMap && Array.isArray(seatMap.layout) ? seatMap.layout : null);

/**
 * Where each seat row goes on the target vehicle. Pure.
 *
 * seatRows: [{ id, bookingId, seatId, bookingStatus, bookingCreatedAt, createdAt }]
 * Returns [{ rowId, bookingId, from, to, tier }] in placement order, or throws
 * SEAT_TIER_UNAVAILABLE / TARGET_NO_SEAT_MAP (409) with detail.
 */
const planSeatMoves = ({ seatRows, sourceLayout, targetLayout }) => {
    if (!seatRows.length) return [];
    if (!targetLayout) {
        throw _err('TARGET_NO_SEAT_MAP',
            'The replacement vehicle has no seat map. Set up its seats first, then reassign. Nothing was changed.');
    }
    const sourceById = new Map((sourceLayout || []).filter((c) => c && c.seatId != null).map((c) => [c.seatId, c]));
    const free = new Map(bookableSeats(targetLayout).map((c) => [c.seatId, c]));

    const rank = (s) => MOVABLE_BOOKING_STATUSES.indexOf(s);
    const time = (d) => (d ? new Date(d).getTime() : 0);
    const ordered = [...seatRows].sort((a, b) => (rank(a.bookingStatus) - rank(b.bookingStatus))
        || (time(a.bookingCreatedAt) - time(b.bookingCreatedAt))
        || (time(a.createdAt) - time(b.createdAt))
        || String(a.id).localeCompare(String(b.id)));

    const placed = new Map();
    // Pass 1: everyone whose own seat exists on the target in the same tier keeps it.
    for (const row of ordered) {
        const tier = tierOf(sourceById.get(row.seatId));
        const same = free.get(row.seatId);
        if (same && tierOf(same) === tier) {
            placed.set(row.id, { rowId: row.id, bookingId: row.bookingId, from: row.seatId, to: row.seatId, tier });
            free.delete(row.seatId);
        }
    }
    // Pass 2: the rest take another free seat of their tier, in map order.
    const unseated = [];
    for (const row of ordered) {
        if (placed.has(row.id)) continue;
        const tier = tierOf(sourceById.get(row.seatId));
        const alt = [...free.values()].find((c) => tierOf(c) === tier);
        if (!alt) { unseated.push({ bookingId: row.bookingId, seatId: row.seatId, tier }); continue; }
        placed.set(row.id, { rowId: row.id, bookingId: row.bookingId, from: row.seatId, to: alt.seatId, tier });
        free.delete(alt.seatId);
    }
    if (unseated.length) {
        const tiers = [...new Set(unseated.map((u) => u.tier))].join(', ');
        throw _err('SEAT_TIER_UNAVAILABLE',
            `The replacement vehicle does not have enough free ${tiers} seats for ${unseated.length} passenger seat(s). Nothing was changed.`,
            409, { unseated });
    }
    return ordered.map((r) => placed.get(r.id));
};

/**
 * The whole reassignment, inside the caller's transaction `tx`.
 * The moved booking IDs scope notices to the people on the original coach,
 * even if someone books the replacement immediately after commit.
 */
const reassignTripTx = async (tx, { businessProfileId, sourceTripId, targetVehicle, departureAt = null, reason = null }) => {
    // 1. Close the source trip; this holds its row against new bookings.
    // Its live status is read under the same row lock first, so the
    // replacement carries what passengers were last told (a status tap
    // committing meanwhile waits for this transaction).
    await tx.$executeRaw`SELECT id FROM "TransitTrip" WHERE id = ${sourceTripId} FOR UPDATE`;
    const live = await tx.transitTrip.findUnique({ where: { id: sourceTripId }, select: { status: true } });
    const liveStatus = live && CARRIED_TRIP_STATUSES.includes(live.status) ? live.status : 'SCHEDULED';
    const closed = await tx.transitTrip.updateMany({
        where: { id: sourceTripId, businessProfileId, status: { notIn: NOT_REASSIGNABLE_TRIP_STATUSES } },
        data: { status: 'CANCELLED' },
    });
    if (closed.count !== 1) {
        throw _err('TRIP_NOT_REASSIGNABLE', 'This trip has already left, or is cancelled or completed. Nothing was changed.');
    }
    // Passengers already marked on the road (a boarded trip whose departure
    // has passed) mean the coach has left, whatever its status says.
    const underway = await tx.transitTrip.findUnique({ where: { id: sourceTripId }, select: { departureAt: true } });
    if (underway && new Date(underway.departureAt).getTime() < Date.now() - 15 * 60 * 1000) {
        const onBoard = await tx.transitBooking.count({ where: { tripId: sourceTripId, status: 'IN_PROGRESS' } });
        if (onBoard > 0) {
            throw _err('TRIP_NOT_REASSIGNABLE', 'This trip has already left with passengers on board. Nothing was changed.');
        }
    }
    const sourceTrip = await tx.transitTrip.findUnique({
        where: { id: sourceTripId },
        include: { vehicle: { include: { seatMap: true } } },
    });

    // Hold the target's seat map so a concurrent seat-map save cannot change it under the plan.
    await tx.$executeRaw`SELECT id FROM "TransitSeatMap" WHERE "vehicleId" = ${targetVehicle.id} FOR UPDATE`;
    const targetMap = await tx.transitSeatMap.findUnique({ where: { vehicleId: targetVehicle.id } });
    const targetLayout = _layoutOf(targetMap);

    const newDepartureAt = departureAt ? new Date(departureAt) : sourceTrip.departureAt;
    // The journey takes as long as it did.
    const newArrivalAt = sourceTrip.arrivalAt
        ? new Date(new Date(sourceTrip.arrivalAt).getTime() + (newDepartureAt - new Date(sourceTrip.departureAt))) : null;
    // On the road, and free at that time (the trip it takes over is closed above).
    await takeVehicle(tx, { businessProfileId, vehicleId: targetVehicle.id, departureAt: newDepartureAt, arrivalAt: newArrivalAt });

    // 2. The live bookings, read after the lock.
    const bookings = await tx.transitBooking.findMany({
        where: { tripId: sourceTripId, status: { in: MOVABLE_BOOKING_STATUSES } },
        select: { id: true, status: true, createdAt: true, seats: { select: { id: true, seatId: true, createdAt: true } } },
    });
    const seatRows = bookings.flatMap((b) => (b.seats || []).map((s) => ({
        id: s.id, bookingId: b.id, seatId: s.seatId, createdAt: s.createdAt,
        bookingStatus: b.status, bookingCreatedAt: b.createdAt,
    })));

    // 3. Where every seat goes (or refuse the whole thing).
    const moves = planSeatMoves({ seatRows, sourceLayout: _layoutOf(sourceTrip.vehicle && sourceTrip.vehicle.seatMap), targetLayout });

    const bookable = targetLayout ? bookableSeats(targetLayout).length : (targetVehicle.capacity ?? 0);
    const sourceMeta = sourceTrip.metadata && typeof sourceTrip.metadata === 'object' && !Array.isArray(sourceTrip.metadata)
        ? sourceTrip.metadata : {};
    const newTrip = await tx.transitTrip.create({
        data: {
            businessProfileId, vehicleId: targetVehicle.id,
            // Passengers see the same route; metadata.replacementFor marks it.
            routeName: sourceTrip.routeName,
            origin: sourceTrip.origin, destination: sourceTrip.destination,
            // The replacement leaves when the passengers expect to leave: the
            // source trip's departure unless the operator sets a new one.
            departureAt: newDepartureAt,
            arrivalAt: newArrivalAt,
            fareUsdc: sourceTrip.fareUsdc,
            fareGhs: sourceTrip.fareGhs ?? null,
            availableSeats: Math.max(0, bookable - moves.length),
            // The source's live status (boarding, delayed or scheduled): the
            // passengers' trip goes on as they were told.
            status: liveStatus,
            // Tier prices travel with the trip, so later bookings on the
            // replacement pay what the original trip charged.
            metadata: {
                ...(sourceMeta.tierFares ? { tierFares: sourceMeta.tierFares } : {}),
                ...(sourceMeta.tierFaresGhs ? { tierFaresGhs: sourceMeta.tierFaresGhs } : {}),
                ...Object.fromEntries(CARRIED_TRIP_META.filter((k) => sourceMeta[k] != null).map((k) => [k, sourceMeta[k]])),
                replacementFor: sourceTripId,
                ...(reason ? { reassignReason: String(reason).slice(0, 500) } : {}),
            },
        },
    });

    // 4. Seats, then bookings. Seat ids on the new trip are unique by
    // construction of the plan; the (tripId, seatId) constraint still guards.
    for (const m of moves) {
        await tx.transitBookingSeat.update({
            where: { id: m.rowId },
            data: { tripId: newTrip.id, seatId: m.to },
        });
    }
    const bookingIds = bookings.map((b) => b.id);
    let passengerCount = 0;
    if (bookings.length) {
        const moved = await tx.transitBooking.updateMany({
            where: { id: { in: bookingIds }, tripId: sourceTripId, status: { in: MOVABLE_BOOKING_STATUSES } },
            data: { tripId: newTrip.id, vehicleId: targetVehicle.id },
        });
        if (moved.count !== bookings.length) {
            throw _err('BOOKINGS_CHANGED', 'Bookings on this trip changed during the reassignment. Try again. Nothing was changed.');
        }
        passengerCount = moved.count;
        // Each moved booking remembers the change: its passenger may cancel
        // with everything back, fee included, until departure
        // (transitBookingService.cancelTransitBooking), whatever the
        // operator's cancellation rules say.
        const reassigned = { fromTripId: sourceTripId, at: new Date().toISOString(), ...(reason ? { reason: String(reason).slice(0, 500) } : {}) };
        const metas = await tx.transitBooking.findMany({ where: { id: { in: bookingIds } }, select: { id: true, metadata: true } });
        for (const m of metas) {
            const meta = m.metadata && typeof m.metadata === 'object' && !Array.isArray(m.metadata) ? m.metadata : {};
            await tx.transitBooking.update({ where: { id: m.id }, data: { metadata: { ...meta, reassigned } } });
        }
        await _rescheduleTripBookingsTx(tx, { tripId: newTrip.id, departureAt: newTrip.departureAt });
    }

    // 5. The source gets back every seat that left it.
    if (moves.length) {
        await tx.transitTrip.update({
            where: { id: sourceTripId },
            data: { availableSeats: { increment: moves.length } },
        });
    }

    const parcels = await tx.cargoParcel.findMany({
        where: { transitTripId: sourceTripId, status: { in: MOVABLE_CARGO_STATUSES } }, select: { id: true, status: true },
    });
    const movedCargo = await tx.cargoParcel.updateMany({
        where: { transitTripId: sourceTripId, status: { in: MOVABLE_CARGO_STATUSES } },
        data: { transitTripId: newTrip.id },
    });
    await noteSwap(tx, { parcels, tripId: newTrip.id });

    // The crew goes along: the same people, on the trip and vehicle that run.
    const crew = await tx.driverAssignment.updateMany({
        where: { tripId: sourceTripId, businessProfileId, status: { in: LIVE_CREW } },
        data: { tripId: newTrip.id, vehicleId: targetVehicle.id, assignmentDate: newDepartureAt },
    });

    return {
        newTrip,
        bookingIds,
        crewCount: crew.count,
        passengerCount,
        cargoCount: movedCargo.count,
        seatChanges: moves.filter((m) => m.from !== m.to).map(({ bookingId, from, to, tier }) => ({ bookingId, from, to, tier })),
    };
};

module.exports = { planSeatMoves, reassignTripTx, MOVABLE_BOOKING_STATUSES, tierOf };
