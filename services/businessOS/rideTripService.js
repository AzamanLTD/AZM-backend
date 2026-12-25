// services/businessOS/rideTripService.js
// =============================================================================
// Making a trip, changing one, the regular routes trips are made from, and the
// trips of a day. No trip is made on a vehicle that is off the road or already
// on another trip at that time.
// =============================================================================
'use strict';

const { Prisma } = require('@prisma/client');
const fares = require('../transitFares');
const { bookableSeats } = require('../transitSeatLayout');
const { LIVE_CREW, TRIP_OVER, UNKNOWN_LENGTH_MS, refusal, saidTime, tripCards, tripAtThatTime, takeVehicle } = require('./rideTrips');
const { tellCrewOf } = require('./crewService');
const logger = require('../../src/config/logger');

const DAY_MS = 24 * 60 * 60 * 1000;
// A departure may be typed a little in the past (clock skew, a form opened a
// minute before), never more.
const SKEW_MS = 5 * 60 * 1000;

const metaOf = (trip) => (trip.metadata && typeof trip.metadata === 'object' && !Array.isArray(trip.metadata) ? trip.metadata : {});
const checkArrival = (arrivalAt, departureAt) => {
    if (arrivalAt && !(new Date(arrivalAt).getTime() > new Date(departureAt).getTime())) {
        throw refusal(400, 'ARRIVAL_INVALID', 'The arrival must be after the departure.');
    }
};

/** One new trip. `data` is what the caller has already checked (route, fares). */
async function createTrip(prisma, { businessProfileId, vehicleId, data }) {
    checkArrival(data.arrivalAt, data.departureAt);
    return prisma.$transaction(async (tx) => {
        const vehicle = await takeVehicle(tx, { businessProfileId, vehicleId, departureAt: data.departureAt, arrivalAt: data.arrivalAt });
        const { seatMap } = vehicle;
        return tx.transitTrip.create({
            data: {
                ...data, businessProfileId, vehicleId: vehicle.id,
                availableSeats: seatMap ? bookableSeats(seatMap.layout).length : vehicle.capacity,
            },
        });
    });
}

/**
 * Change a trip's times, names or fares. Everything is decided from the row as
 * it is under its lock, so the same change sent twice moves the trip once and
 * `moved` is answered once. Returns { trip, moved: { from, to } | null }.
 */
async function changeTrip(prisma, { businessProfileId, tripId, data, tierFaresGhs, now = Date.now() }) {
    const { _rescheduleTripBookingsTx } = require('../transitBookingService');
    return prisma.$transaction(async (tx) => {
        await tx.$queryRawUnsafe('SELECT "id" FROM "TransitTrip" WHERE "id" = $1 FOR UPDATE', tripId);
        const live = await tx.transitTrip.findFirst({ where: { id: tripId, businessProfileId } });
        if (!live) throw refusal(404, 'NOT_FOUND', 'Trip not found.');
        const next = { ...data };
        const from = new Date(live.departureAt);
        const to = data.departureAt || from;
        const moves = to.getTime() !== from.getTime();
        let meta = metaOf(live);
        if (tierFaresGhs !== undefined) meta = { ...meta, tierFaresGhs };
        if (moves) {
            if (TRIP_OVER.includes(live.status) || live.status === 'DEPARTED') {
                throw refusal(409, 'TRIP_LEFT', 'This trip has already left or is closed. Its time cannot be changed.');
            }
            if (to.getTime() < now - SKEW_MS) throw refusal(400, 'DEPARTURE_IN_PAST', 'A departure cannot be moved into the past.');
            // Once a passenger is on board the trip may only move later: pulling
            // it earlier would shorten what protects those passengers.
            if (to < from && await tx.transitBooking.count({ where: { tripId, status: { in: ['IN_PROGRESS', 'COMPLETED'] } } }) > 0) {
                throw refusal(409, 'TRIP_UNDERWAY', 'Passengers are already on board. The departure can only move later.');
            }
            // The journey takes as long as before unless a new arrival came too.
            if (data.arrivalAt === undefined && live.arrivalAt) next.arrivalAt = new Date(new Date(live.arrivalAt).getTime() + (to - from));
            // Everybody hears the new time, so an earlier delay is over.
            const { delay, ...rest } = meta;
            void delay;
            meta = rest;
            if (live.status === 'DELAYED') next.status = 'SCHEDULED';
        }
        const arrivalAt = next.arrivalAt === undefined ? live.arrivalAt : next.arrivalAt;
        const retimed = moves || (next.arrivalAt && String(next.arrivalAt) !== String(live.arrivalAt));
        if (retimed) checkArrival(arrivalAt, to);
        if (retimed && !TRIP_OVER.includes(live.status) && live.status !== 'DEPARTED') {
            await tx.$queryRawUnsafe('SELECT "id" FROM "TransitVehicle" WHERE "id" = $1 FOR NO KEY UPDATE', live.vehicleId);
            const other = await tripAtThatTime(tx, { vehicleId: live.vehicleId, departureAt: to, arrivalAt, exceptTripIds: [tripId] });
            if (other) {
                throw refusal(409, 'VEHICLE_BUSY', `The vehicle is on ${other.routeName} at that time (${saidTime(other.departureAt)}). Choose another time, or move one of them to another vehicle.`, { trip: other });
            }
        }
        if (moves || tierFaresGhs !== undefined) next.metadata = Object.keys(meta).length ? meta : Prisma.DbNull;
        const trip = await tx.transitTrip.update({ where: { id: tripId }, data: next });
        // A departure in the request always brings the bookings and paid fares
        // along (idempotent), so a failed attempt is simply sent again.
        if (data.departureAt) await _rescheduleTripBookingsTx(tx, { tripId, departureAt: to });
        if (moves) await tx.driverAssignment.updateMany({ where: { tripId, status: { in: LIVE_CREW } }, data: { assignmentDate: to } });
        return { trip, moved: moves ? { from: from.toISOString(), to: to.toISOString() } : null };
    });
}

/** After the commit, never throws: everybody on the trip hears the old and the new time. */
async function tellMoved(app, { trip, moved, actorUserId = null }) {
    const prisma = app.get('prisma');
    const { notifyTripPassengers } = require('../transitPassengerNotice');
    const passengers = await Promise.resolve().then(() => notifyTripPassengers(prisma, {
        tripId: trip.id,
        title: 'New departure time',
        bodyFor: () => `${trip.origin} to ${trip.destination} now leaves ${saidTime(moved.to)}. It was ${saidTime(moved.from)}.`,
        action: 'TRANSIT_TRIP_MOVED',
        extra: { from: moved.from, to: moved.to },
        notify: app.get('notificationService') || null,
    })).catch((err) => { logger.warn({ err: err.message, tripId: trip.id }, '[trip] passenger notice failed'); return null; });
    const crewTold = await tellCrewOf(app, { businessProfileId: trip.businessProfileId, tripId: trip.id, kind: 'MOVED', from: moved.from, except: actorUserId });
    return {
        ...moved,
        passengersTold: passengers && passengers.told,
        passengersToldBySms: passengers && passengers.bySms,
        passengersNotReached: passengers && passengers.notReached + passengers.failed,
        crewTold,
    };
}

// ── The trips of a day ───────────────────────────────────────────────────────

/** Days are Ghana days (UTC all year). */
function dayStart(date) {
    const day = typeof date === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(date) ? new Date(`${date}T00:00:00.000Z`) : null;
    if (!day || Number.isNaN(day.getTime()) || day.toISOString().slice(0, 10) !== date) throw refusal(400, 'DATE_INVALID', 'Choose a day.');
    return day;
}

const tripsOfDay = (db, { businessProfileId, date }) => {
    const from = dayStart(date);
    return tripCards(db, { businessProfileId, departureAt: { gte: from, lt: new Date(from.getTime() + DAY_MS) } }, { take: 500 });
};

/** The older list, 100 rows: today and after, soonest first, then the latest before today. */
async function tripList(db, { businessProfileId, now = new Date(), take = 100 }) {
    const today = new Date(now.toISOString().slice(0, 10));
    const coming = await db.transitTrip.findMany({ where: { businessProfileId, departureAt: { gte: today } }, orderBy: { departureAt: 'asc' }, take });
    if (coming.length >= take) return coming;
    const before = await db.transitTrip.findMany({
        where: { businessProfileId, departureAt: { lt: today } }, orderBy: { departureAt: 'desc' }, take: take - coming.length,
    });
    return [...coming, ...before];
}

// ── Regular routes ───────────────────────────────────────────────────────────

const has = (body, key) => body[key] !== undefined;
const place = (value, what, limit) => {
    const clean = typeof value === 'string' ? value.trim() : '';
    if (!clean || clean.length > limit) throw refusal(400, 'ROUTE_FIELD_INVALID', `Type ${what}.`);
    return clean;
};

/** What may be saved of a route. A field left out stays, an emptied one is emptied. */
async function cleanRoute(db, { businessProfileId, body, current = null }) {
    const data = {};
    if (!current || has(body, 'origin')) data.origin = place(body.origin, 'where it starts', 255);
    if (!current || has(body, 'destination')) data.destination = place(body.destination, 'where it goes', 255);
    if (has(body, 'name') && body.name) data.name = place(body.name, 'a name for the route', 200);
    else if (!current) data.name = `${data.origin} to ${data.destination}`.slice(0, 200);
    if (has(body, 'typicalFareGhs')) {
        const none = body.typicalFareGhs === null || body.typicalFareGhs === '';
        try {
            data.typicalFareGhs = none ? null : fares.parseFareGhs(body.typicalFareGhs, 'The route fare');
        } catch (err) { throw refusal(400, err.code, err.message); }
    }
    if (has(body, 'typicalDurationMins')) {
        const mins = body.typicalDurationMins === null || body.typicalDurationMins === '' || body.typicalDurationMins === 0 ? null : Number(body.typicalDurationMins);
        if (mins !== null && (!Number.isInteger(mins) || mins < 1 || mins > 7 * 24 * 60)) throw refusal(400, 'DURATION_INVALID', 'Say how many minutes the journey takes.');
        data.typicalDurationMins = mins;
    }
    if (has(body, 'defaultDepartureTimes')) {
        const times = body.defaultDepartureTimes === null ? [] : body.defaultDepartureTimes;
        const read = Array.isArray(times) && times.length <= 48 ? times.map((t) => /^([01]?\d|2[0-3]):([0-5]\d)$/.exec(String(t).trim())) : [null];
        if (read.includes(null)) throw refusal(400, 'TIMES_INVALID', 'Give the departure times like 07:00.');
        const clean = [...new Set(read.map((m) => `${m[1].padStart(2, '0')}:${m[2]}`))].sort();
        data.defaultDepartureTimes = clean.length ? clean : Prisma.DbNull;
    }
    if (has(body, 'vehicleId')) {
        // The vehicle must be this business's own: the answer carries its plate
        // and driver, and the route's trips would run on it.
        if (body.vehicleId && !(await db.transitVehicle.findFirst({ where: { id: String(body.vehicleId), businessProfileId }, select: { id: true } }))) {
            throw refusal(404, 'VEHICLE_NOT_FOUND', 'That vehicle is not in your fleet.');
        }
        data.vehicleId = body.vehicleId ? String(body.vehicleId) : null;
    }
    if (has(body, 'notes')) data.notes = body.notes ? String(body.notes).trim().slice(0, 1000) || null : null;
    if (typeof body.isActive === 'boolean') data.isActive = body.isActive;
    return data;
}

async function createRoute(db, { businessProfileId, body }) {
    const data = await cleanRoute(db, { businessProfileId, body });
    // The legacy figure is stored only when an older page sends it.
    const usdc = Number(body.typicalFareUsdc);
    return db.transitRouteTemplate.create({
        data: { businessProfileId, isActive: true, typicalFareUsdc: Number.isFinite(usdc) && usdc > 0 ? usdc : 0, ...data }, include: { vehicle: true },
    });
}

/** Trips already made from the route stay as they are. */
async function changeRoute(db, { businessProfileId, routeId, body }) {
    const own = { id: String(routeId), businessProfileId };
    const missing = () => refusal(404, 'ROUTE_NOT_FOUND', 'Route not found.');
    const current = await db.transitRouteTemplate.findFirst({ where: own });
    if (!current) throw missing();
    const data = await cleanRoute(db, { businessProfileId, body, current });
    const { count } = await db.transitRouteTemplate.updateMany({ where: own, data });
    if (!count) throw missing();
    const route = await db.transitRouteTemplate.findFirst({ where: own, include: { vehicle: true } });
    if (route && route.vehicle && route.vehicle.businessProfileId !== businessProfileId) return { ...route, vehicle: null, vehicleId: null };
    return route;
}

/**
 * The trips of a regular route for a number of days. A departure that has
 * passed, or that falls on another trip of the vehicle, is left out and
 * answered in `left`; nothing is made for a vehicle that is off the road.
 */
async function generateTrips(prisma, { businessProfileId, templateId, startDate, daysAhead, now = Date.now() }) {
    const route = await prisma.transitRouteTemplate.findFirst({ where: { id: String(templateId), businessProfileId } });
    if (!route) throw refusal(404, 'ROUTE_NOT_FOUND', 'Route template not found');
    const noVehicle = () => refusal(409, 'TEMPLATE_NO_VEHICLE', 'Pick a vehicle for this route first, then make its trips.');
    if (!route.vehicleId) throw noVehicle();
    if (route.typicalFareGhs == null && !(Number(route.typicalFareUsdc) > 0)) {
        throw refusal(409, 'TEMPLATE_NO_FARE', 'Set this route fare in cedis first, then make its trips.');
    }
    const start = /^\d{4}-\d{2}-\d{2}$/.test(String(startDate)) ? dayStart(String(startDate)) : new Date(startDate);
    if (Number.isNaN(start.getTime())) throw refusal(400, 'DATE_INVALID', 'startDate is not a valid day.');
    const days = Math.min(Math.max(parseInt(daysAhead, 10) || 30, 1), 90);
    const times = Array.isArray(route.defaultDepartureTimes) && route.defaultDepartureTimes.length ? route.defaultDepartureTimes : ['07:00'];
    // A route saved before its vehicle was checked may name somebody else's.
    if (!(await prisma.transitVehicle.findFirst({ where: { id: route.vehicleId, businessProfileId } }))) throw noVehicle();

    const lengthMs = route.typicalDurationMins ? route.typicalDurationMins * 60000 : null;
    const end = (from) => from + (lengthMs || UNKNOWN_LENGTH_MS);
    return prisma.$transaction(async (tx) => {
        // Held until every trip is made: no other trip takes the vehicle meanwhile.
        const vehicle = await takeVehicle(tx, { businessProfileId, vehicleId: route.vehicleId });
        const taken = (await tx.transitTrip.findMany({
            where: {
                vehicleId: vehicle.id, status: { notIn: TRIP_OVER },
                departureAt: { gte: new Date(start.getTime() - 8 * DAY_MS), lt: new Date(start.getTime() + (days + 8) * DAY_MS) },
            },
            select: { routeName: true, departureAt: true, arrivalAt: true },
        })).map((t) => ({ name: t.routeName, from: t.departureAt.getTime(), to: t.arrivalAt ? t.arrivalAt.getTime() : t.departureAt.getTime() + UNKNOWN_LENGTH_MS }));
        const rows = [];
        const left = [];
        for (let d = 0; d < days; d += 1) {
            for (const time of times) {
                const m = /^(\d{1,2}):(\d{2})$/.exec(String(time));
                if (!m) { left.push({ departureAt: null, because: 'TIME_INVALID' }); continue; }
                const from = start.getTime() + d * DAY_MS + (Number(m[1]) * 60 + Number(m[2])) * 60000;
                const at = new Date(from).toISOString();
                if (from <= now) { left.push({ departureAt: at, because: 'PASSED' }); continue; }
                const other = taken.find((t) => t.from < end(from) && t.to > from);
                if (other) { left.push({ departureAt: at, because: 'VEHICLE_BUSY', trip: other.name }); continue; }
                taken.push({ name: route.name, from, to: end(from) });
                rows.push({
                    businessProfileId, vehicleId: vehicle.id, routeName: route.name, origin: route.origin, destination: route.destination,
                    departureAt: new Date(from), arrivalAt: lengthMs ? new Date(from + lengthMs) : null,
                    fareUsdc: route.typicalFareUsdc, fareGhs: route.typicalFareGhs,
                    availableSeats: vehicle.seatMap ? bookableSeats(vehicle.seatMap.layout).length : vehicle.capacity,
                    status: 'SCHEDULED',
                });
            }
        }
        const trips = rows.length ? await tx.transitTrip.createManyAndReturn({ data: rows }) : [];
        return { count: trips.length, skipped: left.length, left, trips };
    }, { timeout: 30000 });
}

module.exports = { createTrip, changeTrip, tellMoved, tripsOfDay, tripList, createRoute, changeRoute, generateTrips };
