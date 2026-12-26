// services/businessOS/rideTrips.js
// =============================================================================
// What the people running coaches see of a trip, in one shape everywhere: the
// vehicle's page, the trips of a day, and the coming trips of a vehicle that
// goes off the road. And whether a vehicle is free for a trip.
// =============================================================================
'use strict';

const { bookableSeats } = require('../transitSeatLayout');

const LIVE_CREW = ['ASSIGNED', 'CHECKED_IN', 'ON_DUTY'];
const TRIP_OVER = ['CANCELLED', 'ARRIVED', 'COMPLETED'];
// Not left yet: these can still be moved, sold and cancelled.
const NOT_LEFT = ['SCHEDULED', 'BOARDING', 'DELAYED'];
// A trip without an arrival time keeps its vehicle this long after departure:
// nobody can say more than that it cannot leave twice at once.
const UNKNOWN_LENGTH_MS = 30 * 60 * 1000;
// A trip nobody tapped as departed is still "coming" this long after its time.
const LATE_MS = 6 * 60 * 60 * 1000;

/** A refusal the person can read. `detail` is answered beside the code. */
const refusal = (status, code, message, detail) => Object.assign(new Error(message), {
    statusCode: status, httpStatus: status, code, ...(detail ? { detail } : {}),
});

const vehicleName = (vehicle) => {
    if (!vehicle) return 'The vehicle';
    const name = [vehicle.make, vehicle.model].filter(Boolean).join(' ');
    if (name && vehicle.licensePlate) return `${name} (${vehicle.licensePlate})`;
    return name || vehicle.licensePlate || 'The vehicle';
};

// "Sat 27 Dec, 07:30". Ghana keeps UTC all year.
const DAYS = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];
const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
const saidTime = (when) => {
    const d = new Date(when);
    const two = (n) => String(n).padStart(2, '0');
    return `${DAYS[d.getUTCDay()]} ${d.getUTCDate()} ${MONTHS[d.getUTCMonth()]}, ${two(d.getUTCHours())}:${two(d.getUTCMinutes())}`;
};

const TRIP_SELECT = {
    id: true, vehicleId: true, routeName: true, origin: true, destination: true, departureAt: true, arrivalAt: true,
    status: true, fareGhs: true, availableSeats: true, metadata: true,
    vehicle: { select: {
        id: true, type: true, make: true, model: true, licensePlate: true, isActive: true, capacity: true,
        seatMap: { select: { layout: true } },
    } },
    driverAssignments: {
        where: { status: { in: LIVE_CREW } },
        select: {
            id: true, role: true, status: true, checkedInAt: true, employeeId: true, userId: true,
            user: { select: { username: true, displayName: true } },
        },
        orderBy: { createdAt: 'asc' },
    },
};

/** Seats taken on each trip: { sold, reserved, people } (reserved: asked for, not kept or paid yet). */
async function seatsTaken(db, tripIds) {
    const out = new Map(tripIds.map((id) => [id, { sold: 0, reserved: 0, people: new Set() }]));
    if (!tripIds.length) return out;
    const rows = await db.transitBookingSeat.findMany({
        where: { tripId: { in: tripIds }, booking: { status: { in: ['PENDING', 'CONFIRMED', 'IN_PROGRESS'] } } },
        select: { tripId: true, bookingId: true, booking: { select: { status: true } } },
    });
    for (const row of rows) {
        const trip = out.get(row.tripId);
        trip[row.booking.status === 'PENDING' ? 'reserved' : 'sold'] += 1;
        trip.people.add(row.bookingId);
    }
    return out;
}

const crewMember = (row) => ({
    assignmentId: row.id,
    name: (row.user && (row.user.displayName || row.user.username)) || null,
    role: row.role,
    status: row.status,
    checkedInAt: row.checkedInAt || null,
    owner: row.employeeId === null,
});

const tripCard = (trip, seats) => {
    const meta = trip.metadata && typeof trip.metadata === 'object' && !Array.isArray(trip.metadata) ? trip.metadata : {};
    const map = trip.vehicle && trip.vehicle.seatMap;
    return {
        id: trip.id,
        routeName: trip.routeName,
        origin: trip.origin,
        destination: trip.destination,
        departureAt: trip.departureAt,
        arrivalAt: trip.arrivalAt || null,
        status: trip.status,
        delayReason: (meta.delay && meta.delay.reason) || null,
        fareGhs: trip.fareGhs === null || trip.fareGhs === undefined ? null : trip.fareGhs.toFixed(2),
        seatsTotal: map ? bookableSeats(map.layout).length : (trip.vehicle ? trip.vehicle.capacity : null),
        seatsSold: seats.sold,
        seatsReserved: seats.reserved,
        seatsLeft: trip.availableSeats,
        // How many passengers (bookings) hear of it when the trip changes.
        peopleToTell: seats.people.size,
        vehicle: trip.vehicle ? {
            id: trip.vehicle.id, type: trip.vehicle.type, make: trip.vehicle.make, model: trip.vehicle.model,
            licensePlate: trip.vehicle.licensePlate, isActive: trip.vehicle.isActive,
        } : null,
        crew: (trip.driverAssignments || []).map(crewMember),
    };
};

/** Trips as cards, soonest first. */
async function tripCards(db, where, { take = 100 } = {}) {
    const trips = await db.transitTrip.findMany({
        where, select: TRIP_SELECT, orderBy: [{ departureAt: 'asc' }, { id: 'asc' }], take,
    });
    const seats = await seatsTaken(db, trips.map((t) => t.id));
    return trips.map((trip) => tripCard(trip, seats.get(trip.id)));
}

/** A vehicle's trips that have not left, soonest first. */
const comingTrips = (db, { businessProfileId, vehicleId, now = new Date(), take = 100 }) => tripCards(db, {
    businessProfileId, vehicleId, status: { in: NOT_LEFT }, departureAt: { gte: new Date(now.getTime() - LATE_MS) },
}, { take });

/** The trip that already has this vehicle at that time, or null. */
async function tripAtThatTime(db, { vehicleId, departureAt, arrivalAt = null, exceptTripIds = [] }) {
    const from = new Date(departureAt);
    const to = arrivalAt ? new Date(arrivalAt) : new Date(from.getTime() + UNKNOWN_LENGTH_MS);
    return db.transitTrip.findFirst({
        where: {
            vehicleId,
            ...(exceptTripIds.length ? { id: { notIn: exceptTripIds } } : {}),
            status: { notIn: TRIP_OVER },
            departureAt: { lt: to },
            OR: [
                { arrivalAt: { gt: from } },
                { arrivalAt: null, departureAt: { gt: new Date(from.getTime() - UNKNOWN_LENGTH_MS) } },
            ],
        },
        orderBy: { departureAt: 'asc' },
        select: { id: true, routeName: true, departureAt: true, arrivalAt: true },
    });
}

/**
 * Hold the vehicle row and check that it is on the road and, when a time is
 * given, that it has no other trip then. Two
 * trips for one vehicle are made one after the other, and a vehicle taken off
 * the road at the same moment is seen. Returns the vehicle.
 */
async function takeVehicle(tx, { businessProfileId, vehicleId, departureAt = null, arrivalAt = null, exceptTripIds = [] }) {
    await tx.$queryRawUnsafe(
        'SELECT "id" FROM "TransitVehicle" WHERE "id" = $1 AND "businessProfileId" = $2 FOR NO KEY UPDATE', String(vehicleId), businessProfileId,
    );
    const vehicle = await tx.transitVehicle.findFirst({
        where: { id: String(vehicleId), businessProfileId }, include: { seatMap: { select: { layout: true } } },
    });
    if (!vehicle) throw refusal(404, 'VEHICLE_NOT_FOUND', 'Vehicle not found.');
    if (!vehicle.isActive) {
        throw refusal(409, 'VEHICLE_OFF_ROAD', `${vehicleName(vehicle)} is off the road. Put it back on the road or choose another vehicle.`);
    }
    const other = departureAt && await tripAtThatTime(tx, { vehicleId: vehicle.id, departureAt, arrivalAt, exceptTripIds });
    if (other) {
        throw refusal(409, 'VEHICLE_BUSY', `${vehicleName(vehicle)} is already on ${other.routeName}, ${saidTime(other.departureAt)}. Choose another time or vehicle.`, { trip: other });
    }
    return vehicle;
}

module.exports = {
    LIVE_CREW, NOT_LEFT, TRIP_OVER, UNKNOWN_LENGTH_MS, refusal, vehicleName, saidTime, seatsTaken, tripCards, comingTrips, tripAtThatTime, takeVehicle,
};
