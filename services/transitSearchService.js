// services/transitSearchService.js
// =============================================================================
// Ride: finding the right departure.
//
// search(from, to, date[, businessProfileId])  the departures of one day between two places, across
//                         every operator, soonest first. Departures that have
//                         left are never listed; a trip that is nearly full or
//                         sold out says so.
// days(from, to, start)   one line per day for the date strip: how many
//                         departures are still to leave that day and the
//                         lowest cedi fare among them.
// places(q)               the towns departures leave from and go to, for the
//                         from/to pickers.
//
// Days are Ghana days. Ghana keeps UTC all year (Africa/Accra, no daylight
// saving), so a day is [00:00Z, 24:00Z).
// =============================================================================
'use strict';

const { bookableSeats } = require('./transitSeatLayout');
const fares = require('./transitFares');
const { isTesting, testingTag } = require('./testingBusiness');

const DAY_MS = 24 * 60 * 60 * 1000;
const MAX_STRIP_DAYS = 21;
const MAX_RESULTS = 100;
// Trips that can still be booked or boarded. A DELAYED trip is still to leave.
const OPEN_STATUSES = ['SCHEDULED', 'BOARDING', 'DELAYED', 'ACTIVE'];

const _err = (code, message, httpStatus = 400) => Object.assign(new Error(message), { code, httpStatus });

/** "2026-12-24" → the Ghana day's start (Date), or throws DATE_INVALID. */
const dayStart = (text) => {
    if (typeof text !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(text)) {
        throw _err('DATE_INVALID', 'date must be a day like 2026-12-24.');
    }
    const d = new Date(`${text}T00:00:00.000Z`);
    if (Number.isNaN(d.getTime()) || d.toISOString().slice(0, 10) !== text) throw _err('DATE_INVALID', 'date is not a real day.');
    return d;
};
const dayKey = (d) => new Date(d).toISOString().slice(0, 10);
const todayKey = (now) => dayKey(now);

const _place = (v, name) => {
    if (v == null || v === '') return null;
    const t = String(v).trim();
    if (t.length < 2 || t.length > 80) throw _err('PLACE_INVALID', `${name} must be 2 to 80 characters.`);
    return t;
};

/**
 * Seats left and how full the trip is. "Nearly full": 5 seats or fewer, or
 * 15% or less of the coach, still free.
 */
const seatState = (trip) => {
    const layout = trip.vehicle && trip.vehicle.seatMap ? trip.vehicle.seatMap.layout : null;
    const total = layout ? bookableSeats(layout).length : (trip.vehicle ? trip.vehicle.capacity : null);
    const left = Math.max(0, Number(trip.availableSeats) || 0);
    const soldOut = left === 0;
    const nearlyFull = !soldOut && total != null && total > 0 && (left <= 5 || left / total <= 0.15);
    return { total: total == null ? null : total, left, soldOut, nearlyFull };
};

const _where = ({ from, to, gte, lt, businessProfileId = null }) => ({
    AND: [
        ...(businessProfileId ? [{ businessProfileId: String(businessProfileId) }] : []),
        { status: { in: OPEN_STATUSES } },
        { departureAt: { gte, lt } },
        { businessProfile: { isSuspended: false } },
        // A vehicle off the road sells no new trip. One that already has
        // passengers stays listed: the operator kept it, or is moving it.
        { OR: [
            { vehicle: { is: { isActive: true } } },
            { seats: { some: { booking: { status: { in: ['PENDING', 'CONFIRMED', 'IN_PROGRESS'] } } } } },
        ] },
        ...(from ? [{ origin: { contains: from, mode: 'insensitive' } }] : []),
        ...(to ? [{ destination: { contains: to, mode: 'insensitive' } }] : []),
    ],
});

/**
 * The short name printed on a generic vehicle, read from the operator's
 * businessMeta.rideLivery.name. Unset (or not a non-empty string) reads as
 * null; the app then falls back to the operator's businessName.
 */
const operatorLiveryName = (businessProfile) => {
    const meta = businessProfile && businessProfile.businessMeta;
    const name = meta && typeof meta === 'object' && !Array.isArray(meta)
        ? meta.rideLivery && meta.rideLivery.name
        : null;
    return typeof name === 'string' && name.length ? name : null;
};

const operatorSelect = { id: true, businessName: true, isTesting: true, logoUrl: true, brandAccentColor: true, adAccentColor: true, businessMeta: true };

const tripBranding = (trip) => ({
    operator: trip.businessProfile ? {
        id: trip.businessProfile.id,
        name: trip.businessProfile.businessName,
        ...testingTag(trip.businessProfile),
        logoUrl: trip.businessProfile.logoUrl || null,
        // The livery colour painted on a generic vehicle (brand accent, else
        // the ad tint); null when the operator has chosen neither.
        accentColor: trip.businessProfile.brandAccentColor || trip.businessProfile.adAccentColor || null,
        // The short name printed on a generic vehicle; null when unset — the
        // app then prints `name`. Stored at businessMeta.rideLivery.name.
        liveryName: operatorLiveryName(trip.businessProfile),
    } : null,
    vehicle: trip.vehicle ? {
        type: trip.vehicle.type || null,
        make: trip.vehicle.make || null,
        model: trip.vehicle.model || null,
        imageUrl: trip.vehicle.imageUrl || null,
        // The operator's declared body colour (free text, may be null).
        color: trip.vehicle.color || null,
        // true when the operator supplied no vehicle photo: the app paints a
        // generic silhouette in the operator's livery colour and name.
        generic: !trip.vehicle.imageUrl,
    } : null,
});

// Parcel intake is independent of passenger seats. Recheck before writing.
const canRequestParcel = (trip, now = new Date()) => Boolean(
    trip && new Date(trip.departureAt) > now && OPEN_STATUSES.includes(trip.status) &&
    trip.vehicle?.isActive && trip.businessProfile?.category === 'LOGISTICS' &&
    trip.businessProfile.isVerified && !trip.businessProfile.isSuspended && !trip.businessProfile.isPausedByOwner
);

/** One departure as the app shows it. */
const departureView = (trip, now) => {
    const seats = seatState(trip);
    const dep = new Date(trip.departureAt);
    const arr = trip.arrivalAt ? new Date(trip.arrivalAt) : null;
    const hasMap = !!(trip.vehicle && trip.vehicle.seatMap);
    const meta = trip.metadata && typeof trip.metadata === 'object' && !Array.isArray(trip.metadata) ? trip.metadata : {};
    let bookable = true;
    let notBookableReason = null;
    if (seats.soldOut) { bookable = false; notBookableReason = 'SOLD_OUT'; } else if (!hasMap) { bookable = false; notBookableReason = 'NO_SEAT_MAP'; }
    return {
        id: trip.id,
        businessProfileId: trip.businessProfileId,
        ...tripBranding(trip),
        parcelLimits: require('./businessOS/parcelLimits').read(trip.businessProfile?.businessMeta),
        routeName: trip.routeName,
        origin: trip.origin,
        destination: trip.destination,
        departureAt: dep.toISOString(),
        arrivalAt: arr ? arr.toISOString() : null,
        // Unknown when the operator gave no arrival time: null, never a guess.
        durationMins: arr ? Math.max(0, Math.round((arr - dep) / 60000)) : null,
        status: trip.status,
        delayReason: meta.delay && meta.delay.reason ? String(meta.delay.reason) : null,
        departsInMins: Math.round((dep.getTime() - now.getTime()) / 60000),
        seats,
        fare: fares.fareSummary(trip),
        parcelRequestsOpen: canRequestParcel(trip, now),
        bookable,
        notBookableReason,
    };
};

const _include = {
    businessProfile: { select: { ...operatorSelect, category: true, isVerified: true, isSuspended: true, isPausedByOwner: true } },
    vehicle: { select: { isActive: true, type: true, make: true, model: true, imageUrl: true, color: true, capacity: true, seatMap: { select: { layout: true } } } },
};

/**
 * Departures on one day. Past departures are hidden: on today, only trips
 * leaving from now on. Soonest first; a testing operator's come after every
 * real one's.
 */
const search = async (prisma, { from, to, date, businessProfileId = null, now = new Date() }) => {
    const f = _place(from, 'from');
    const t = _place(to, 'to');
    const start = date ? dayStart(String(date)) : dayStart(todayKey(now));
    if (start.getTime() + DAY_MS <= now.getTime()) {
        return { date: dayKey(start), from: f, to: t, departures: [], past: true };
    }
    const gte = new Date(Math.max(start.getTime(), now.getTime()));
    const trips = await prisma.transitTrip.findMany({
        where: _where({ from: f, to: t, gte, lt: new Date(start.getTime() + DAY_MS), businessProfileId }),
        include: _include,
        orderBy: [{ businessProfile: { isTesting: 'asc' } }, { departureAt: 'asc' }, { id: 'asc' }],
        take: MAX_RESULTS,
    });
    return {
        date: dayKey(start), from: f, to: t, past: false,
        departures: trips.map((trip) => departureView(trip, now)),
    };
};

/**
 * The date strip: `days` days from `start` (default today), each with the
 * count of departures still to leave and the lowest cedi fare among those
 * with seats (null when none is priced in cedis or none has seats). A testing
 * operator's fare is given only for a day no real one has priced.
 */
const days = async (prisma, { from, to, start, days: n = 14, businessProfileId = null, now = new Date() }) => {
    const f = _place(from, 'from');
    const t = _place(to, 'to');
    const count = Math.min(Math.max(parseInt(n, 10) || 14, 1), MAX_STRIP_DAYS);
    const today = dayStart(todayKey(now));
    let first = start ? dayStart(String(start)) : today;
    if (first < today) first = today;
    const end = new Date(first.getTime() + count * DAY_MS);
    const trips = await prisma.transitTrip.findMany({
        where: _where({ from: f, to: t, gte: new Date(Math.max(first.getTime(), now.getTime())), lt: end, businessProfileId }),
        select: {
            departureAt: true, availableSeats: true, fareGhs: true, fareUsdc: true, metadata: true,
            businessProfile: { select: { isTesting: true } },
            vehicle: { select: { capacity: true, seatMap: { select: { layout: true } } } },
        },
        take: 2000,
    });
    const byDay = new Map();
    for (let i = 0; i < count; i++) {
        const k = dayKey(new Date(first.getTime() + i * DAY_MS));
        byDay.set(k, { date: k, departures: 0, withSeats: 0, fromGhs: null });
    }
    const realFirst = [...trips].sort((a, b) => Number(isTesting(a.businessProfile)) - Number(isTesting(b.businessProfile)));
    const pricedByReal = new Set();
    for (const trip of realFirst) {
        const row = byDay.get(dayKey(trip.departureAt));
        if (!row) continue;
        row.departures += 1;
        if (Number(trip.availableSeats) > 0) {
            row.withSeats += 1;
            const summary = fares.fareSummary(trip);
            const testing = isTesting(trip.businessProfile);
            if (summary.currency === 'GHS' && !(testing && pricedByReal.has(row.date)) && (row.fromGhs == null || Number(summary.fromGhs) < Number(row.fromGhs))) {
                row.fromGhs = summary.fromGhs;
                if (!testing) pricedByReal.add(row.date);
            }
        }
    }
    return { from: f, to: t, days: [...byDay.values()] };
};

/** Towns with departures still to leave, matching q (for the pickers). */
const places = async (prisma, { q, now = new Date() }) => {
    const query = q == null || q === '' ? null : _place(q, 'q');
    const where = {
        status: { in: OPEN_STATUSES },
        departureAt: { gte: now },
        businessProfile: { isSuspended: false },
    };
    const [origins, destinations] = await Promise.all([
        prisma.transitTrip.groupBy({ by: ['origin'], where: { ...where, ...(query ? { origin: { contains: query, mode: 'insensitive' } } : {}) }, _count: { _all: true } }),
        prisma.transitTrip.groupBy({ by: ['destination'], where: { ...where, ...(query ? { destination: { contains: query, mode: 'insensitive' } } : {}) }, _count: { _all: true } }),
    ]);
    const merged = new Map();
    const add = (name, n, side) => {
        const key = String(name).trim().toLowerCase();
        const cur = merged.get(key) || { name: String(name).trim(), departures: 0, from: 0, to: 0 };
        cur.departures += n; cur[side] += n;
        merged.set(key, cur);
    };
    origins.forEach((r) => add(r.origin, r._count._all, 'from'));
    destinations.forEach((r) => add(r.destination, r._count._all, 'to'));
    const list = [...merged.values()].sort((a, b) => b.departures - a.departures || a.name.localeCompare(b.name)).slice(0, 40);
    return { places: list };
};

module.exports = { canRequestParcel, tripBranding, operatorSelect, search, days, places, seatState, departureView, dayStart, OPEN_STATUSES, MAX_STRIP_DAYS };
