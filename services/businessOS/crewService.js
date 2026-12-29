// services/businessOS/crewService.js
// =============================================================================
// The people on a trip: taking somebody off, checking in for one's own
// journey, and telling them when a journey is new, moved, changed or gone.
// Putting somebody on is transitOpsService.assignDriver.
//
// An owner who drives has no staff record: the row's employeeId is empty and
// userId says who it is.
// =============================================================================
'use strict';

const logger = require('../../src/config/logger');
const { tellWorker, tellPerson } = require('../tellBusiness');
const { LIVE_CREW, refusal, saidTime, vehicleName } = require('./rideTrips');

const HOUR_MS = 60 * 60 * 1000;
// "I am here" from this long before the departure until this long after it.
const CHECK_IN_EARLY_MS = 12 * HOUR_MS;
const CHECK_IN_LATE_MS = 6 * HOUR_MS;
const LEFT = ['DEPARTED', 'ARRIVED', 'COMPLETED'];

const NOTICE_SELECT = {
    id: true, businessProfileId: true, userId: true, employeeId: true, role: true, status: true, assignmentDate: true, tripId: true, checkedInAt: true,
    trip: { select: { id: true, origin: true, destination: true, departureAt: true, status: true } },
    vehicle: { select: { make: true, model: true, licensePlate: true } },
};

/** The people on a trip now. */
const crewOf = (db, { businessProfileId, tripId }) => db.driverAssignment.findMany({
    where: { businessProfileId, tripId, status: { in: LIVE_CREW } }, select: NOTICE_SELECT, orderBy: { createdAt: 'asc' },
});

/** Tell the crew of a trip as it now is. After the commit; never throws: null when it could not. */
async function tellCrewOf(app, { businessProfileId, tripId, ...notice }) {
    try {
        return await tellCrew(app, { rows: await crewOf(app.get('prisma'), { businessProfileId, tripId }), ...notice });
    } catch (err) {
        logger.warn({ err: err.message, tripId }, '[crew] notice failed');
        return null;
    }
}

const WORDS = {
    NEW: (j, row) => ['New journey', `${j}. You are the ${String(row.role).toLowerCase()}. Vehicle: ${vehicleName(row.vehicle)}.`],
    MOVED: (j, row, { from }) => ['Your journey has a new time', `${j}. It was ${saidTime(from)}.`],
    VEHICLE: (j, row) => ['Your journey has another vehicle', `${j}. You now take ${vehicleName(row.vehicle)}.`],
    REMOVED: (j) => ['You are off a journey', `${j}. You are no longer on it.`],
    CANCELLED: (j) => ['A journey was cancelled', `${j}. It will not run.`],
};

/**
 * After the commit: tell each of `rows` (crewOf) what happened to their
 * journey. Never throws; whoever did it is not told. Returns how many were.
 */
async function tellCrew(app, { rows, kind, from = null, except = null }) {
    let told = 0;
    for (const row of rows) {
        if (row.userId === except) continue;
        const journey = row.trip
            ? `${row.trip.origin} to ${row.trip.destination}, ${saidTime(row.trip.departureAt)}`
            : `${vehicleName(row.vehicle)}, ${saidTime(row.assignmentDate).split(',')[0]}`;
        const [title, body] = WORDS[kind](journey, row, { from });
        const ids = { ...(row.tripId ? { tripId: row.tripId } : {}), assignmentId: row.id };
        const sent = row.employeeId
            ? await tellWorker(app, { userId: row.userId, businessProfileId: row.businessProfileId, title, body, opens: 'TRIP', ids })
            : await tellPerson(app, {
                userId: row.userId, title, body,
                payload: { ...ids, route: '/business/notifications', action: 'VIEW_BUSINESS_ORDER', type: 'BUSINESS_UPDATE', side: 'BUSINESS', businessId: row.businessProfileId, opens: 'TRIP' },
            });
        if (sent) told += 1;
    }
    return told;
}

/** Take somebody off a trip that has not left. A repeat changes nothing. Returns { row, removed }. */
async function takeOff(db, { businessProfileId, assignmentId }) {
    const where = { id: String(assignmentId), businessProfileId };
    const row = await db.driverAssignment.findFirst({ where, select: NOTICE_SELECT });
    if (!row) throw refusal(404, 'ASSIGNMENT_NOT_FOUND', 'This person is not on that trip.');
    if (row.status === 'CANCELLED') return { row, removed: false };
    const gone = () => refusal(409, 'TRIP_LEFT', 'This trip has already left, so its crew stays as it was.');
    if (row.status === 'COMPLETED' || (row.trip && LEFT.includes(row.trip.status))) throw gone();
    const { count } = await db.driverAssignment.updateMany({
        where: { ...where, status: { in: LIVE_CREW }, OR: [{ tripId: null }, { trip: { is: { status: { notIn: LEFT } } } }] },
        data: { status: 'CANCELLED' },
    });
    if (!count) throw gone();
    return { row, removed: true };
}

const DUTY = new Map([
    ['CHECKED_IN', { from: 'ASSIGNED', stamp: 'checkedInAt' }],
    ['ON_DUTY', { from: 'CHECKED_IN', stamp: 'startedAt' }],
    ['COMPLETED', { from: 'ON_DUTY', stamp: 'completedAt' }],
]);
const missing = () => refusal(404, 'ASSIGNMENT_NOT_FOUND', 'This journey is not on your list any more.');
const closed = () => refusal(409, 'JOURNEY_CLOSED', 'This journey is over or was cancelled.');

function checkTime(row, trip, status, now) {
    if (status === 'COMPLETED') {
        // Dated shifts without a trip have no arrival. Trip crew stay on the live roster until arrival.
        if (trip && !['ARRIVED', 'COMPLETED'].includes(trip.status)) {
            throw refusal(409, 'TRIP_NOT_ARRIVED', 'Finish this duty after the trip arrives.');
        }
        return;
    }
    if (trip && !['SCHEDULED', 'BOARDING', 'DELAYED', 'ACTIVE', 'DEPARTED'].includes(trip.status)) throw closed();
    const start = new Date(trip ? trip.departureAt : row.assignmentDate).getTime();
    if (now.getTime() < start - CHECK_IN_EARLY_MS) throw refusal(409, 'TOO_EARLY', `You can check in from ${saidTime(start - CHECK_IN_EARLY_MS)}.`);
    if (trip && now.getTime() > start + CHECK_IN_LATE_MS && trip.status !== 'DEPARTED') {
        throw refusal(409, 'JOURNEY_CLOSED', 'The time of this journey has passed.');
    }
}

/** The dispatcher and the crew member use the same clock and the same lock order as assignDriver.
 * The initial read identifies the locks. Check the assignment again once those rows are held, as
 * a vehicle swap can move it to a new trip and a dismissal can remove the worker's access. */
async function advanceDuty(db, initial, status, { self = false, now } = {}) {
    const step = DUTY.get(status);
    if (!step || (self && status !== 'CHECKED_IN')) throw refusal(400, 'STATUS_INVALID', 'Choose a valid step.');
    const { id, businessProfileId, employeeId, userId, tripId } = initial;
    return db.$transaction(async (tx) => {
        let trip;
        if (tripId !== null) {
            [trip] = await tx.$queryRaw`
                SELECT "status", "departureAt" FROM "TransitTrip"
                WHERE "id" = ${tripId} AND "businessProfileId" = ${businessProfileId} FOR SHARE`;
            if (!trip || trip.status === 'CANCELLED') throw closed();
        }
        const people = employeeId !== null
            ? await tx.$queryRaw`
                SELECT "id" FROM "BusinessEmployee" WHERE "id" = ${employeeId}
                AND "businessProfileId" = ${businessProfileId} AND "userId" = ${userId} AND "status" = 'ACTIVE' FOR SHARE`
            : await tx.$queryRaw`
                SELECT "id" FROM "BusinessProfile" WHERE "id" = ${businessProfileId} AND "userId" = ${userId} FOR SHARE`;
        if (!people.length) throw missing();
        await tx.$queryRaw`SELECT "id" FROM "DriverAssignment" WHERE "id" = ${id}
            AND "businessProfileId" = ${businessProfileId} FOR UPDATE`;
        const row = await tx.driverAssignment.findFirst({
            where: { id, businessProfileId, employeeId, userId, tripId },
        });
        if (!row) throw missing();
        if (row.status === 'CANCELLED') throw closed();
        if (row.status === status || (self && row.status === 'ON_DUTY')) return row;
        if (row.status === 'COMPLETED') throw closed();
        if (row.status !== step.from || initial.status !== step.from) {
            throw refusal(409, 'DUTY_CHANGED', 'Check the current duty before choosing the next step.');
        }
        const at = now ?? new Date();
        checkTime(row, trip, status, at);
        return tx.driverAssignment.update({
            where: { id }, data: { status, [step.stamp]: at },
        });
    });
}

/** "I am here", for one's own journey only. A repeat changes nothing. */
async function checkIn(db, { userId, assignmentId, now }) {
    if (userId == null) throw missing();
    const row = await db.driverAssignment.findFirst({ where: { id: String(assignmentId), userId } });
    if (!row) throw missing();
    const { id, status, checkedInAt, tripId } = await advanceDuty(db, row, 'CHECKED_IN', { self: true, now });
    return { id, status, checkedInAt, tripId };
}

module.exports = { crewOf, tellCrew, tellCrewOf, takeOff, advanceDuty, checkIn, NOTICE_SELECT };
