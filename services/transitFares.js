// services/transitFares.js
// =============================================================================
// Ride fares in cedis.
//
// A trip is priced in cedis when it has a fareGhs (TransitTrip.fareGhs, 2dp).
// Its tier fares in cedis live in metadata.tierFaresGhs ({ VIP: "180.00" }).
// A trip without fareGhs is a USDC trip from before cedi fares: fareUsdc and
// metadata.tierFares stay its prices and it is booked and paid as before.
//
// Every cedi amount here is an exact Prisma.Decimal at 2 decimals. Amounts go
// on the wire as strings ("120.00"), never floats.
// =============================================================================
'use strict';

const { Prisma } = require('@prisma/client');
const { bookableSeats, SEAT_TIERS } = require('./transitSeatLayout');

// A coach fare above this is a typing slip (an extra zero), not a fare.
const MAX_FARE_GHS = new Prisma.Decimal('100000');

const _err = (code, message, httpStatus = 400) => Object.assign(new Error(message), { code, httpStatus });

/**
 * A cedi amount typed by an operator: a plain decimal (string or number) with
 * at most 2 decimals, more than 0 and at most MAX_FARE_GHS. Returns an exact
 * Decimal, or throws FARE_INVALID naming `label`.
 */
const parseFareGhs = (value, label = 'The fare') => {
    const text = typeof value === 'number' && Number.isFinite(value)
        ? String(value)
        : (typeof value === 'string' ? value.trim() : null);
    if (!text || !/^\d+(\.\d{1,2})?$/.test(text)) {
        throw _err('FARE_INVALID', `${label} must be an amount in cedis with at most 2 decimals, e.g. 120 or 120.50.`);
    }
    const d = new Prisma.Decimal(text);
    if (d.lte(0) || d.gt(MAX_FARE_GHS)) {
        throw _err('FARE_INVALID', `${label} must be more than GH₵0 and at most GH₵${MAX_FARE_GHS.toFixed(0)}.`);
    }
    return d.toDecimalPlaces(2);
};

/** Tier fares in cedis from an operator ({ VIP: "180" }) → { VIP: "180.00" }, or throws FARE_INVALID. */
const parseTierFaresGhs = (value) => {
    if (value == null) return null;
    if (typeof value !== 'object' || Array.isArray(value)) throw _err('FARE_INVALID', 'tierFaresGhs must be an object of tier fares.');
    const out = {};
    for (const [tier, fare] of Object.entries(value)) {
        if (!SEAT_TIERS.includes(tier)) {
            throw _err('FARE_INVALID', `Unknown seat tier "${tier}". Use one of ${SEAT_TIERS.join(', ')}.`);
        }
        if (fare === null || fare === '') continue; // cleared: the tier pays the trip fare
        out[tier] = parseFareGhs(fare, `The ${tier} fare`).toFixed(2);
    }
    return out;
};

const _meta = (trip) => (trip && trip.metadata && typeof trip.metadata === 'object' && !Array.isArray(trip.metadata)
    ? trip.metadata : {});

const ghsOrNull = (v) => {
    if (v == null) return null;
    try {
        const d = new Prisma.Decimal(String(v));
        return d.isFinite() ? d.toDecimalPlaces(2) : null;
    } catch (_) { return null; }
};

/** True when the trip is priced in cedis (it has a cedi fare). */
const isCediTrip = (trip) => ghsOrNull(trip && trip.fareGhs) != null;

/** The trip's cedi tier fares as Decimals ({ VIP: Decimal }), ignoring anything unreadable. */
const tierFaresGhsOf = (trip) => {
    const raw = _meta(trip).tierFaresGhs;
    const out = {};
    if (raw && typeof raw === 'object' && !Array.isArray(raw)) {
        for (const [tier, v] of Object.entries(raw)) {
            const d = ghsOrNull(v);
            if (SEAT_TIERS.includes(tier) && d && d.gt(0)) out[tier] = d;
        }
    }
    return out;
};

/** One seat's cedi fare on a cedi trip: its tier's fare, else the trip fare. */
const seatFareGhs = (trip, seat) => {
    const tiers = tierFaresGhsOf(trip);
    const tier = seat && seat.tier;
    return (tier && tiers[tier]) || ghsOrNull(trip.fareGhs);
};

/** The cedi fare of these seats on a cedi trip (exact Decimal). */
const priceSeatsGhs = (trip, seatIds) => {
    const layout = (trip.vehicle && trip.vehicle.seatMap && trip.vehicle.seatMap.layout) || [];
    const byId = new Map(layout.map((s) => [s.seatId, s]));
    return seatIds.reduce((sum, id) => sum.plus(seatFareGhs(trip, byId.get(id))), new Prisma.Decimal(0));
};

/**
 * What a departure costs, for search and the trip card:
 *   { currency: 'GHS', fromGhs: "120.00", tiers: [{ tier, fareGhs }] }
 *   { currency: 'USDC', fromUsdc: 9.5, tiers: [{ tier, fareUsdc }] }  (a trip from before cedi fares)
 * "from" is the lowest fare among the tiers present on the seat map (the
 * trip fare when the map has no tiers or there is no map).
 */
const fareSummary = (trip) => {
    const layout = (trip.vehicle && trip.vehicle.seatMap && trip.vehicle.seatMap.layout) || null;
    const presentTiers = layout
        ? [...new Set(bookableSeats(layout).map((s) => s.tier || 'STANDARD'))]
        : [];
    if (isCediTrip(trip)) {
        const base = ghsOrNull(trip.fareGhs);
        const tiers = tierFaresGhsOf(trip);
        const rows = (presentTiers.length ? presentTiers : ['STANDARD'])
            .map((tier) => ({ tier, fare: tiers[tier] || base }));
        const from = rows.reduce((m, r) => (m == null || r.fare.lt(m) ? r.fare : m), null) || base;
        return {
            currency: 'GHS',
            fromGhs: from.toFixed(2),
            tiers: rows.map((r) => ({ tier: r.tier, fareGhs: r.fare.toFixed(2) })),
        };
    }
    const base = Number(trip.fareUsdc);
    const tiers = _meta(trip).tierFares || {};
    const rows = (presentTiers.length ? presentTiers : ['STANDARD'])
        .map((tier) => ({ tier, fare: tiers[tier] != null ? Number(tiers[tier]) : base }));
    const from = rows.reduce((m, r) => (m == null || r.fare < m ? r.fare : m), null);
    return {
        currency: 'USDC',
        fromUsdc: from == null ? base : from,
        tiers: rows.map((r) => ({ tier: r.tier, fareUsdc: r.fare })),
    };
};

module.exports = {
    MAX_FARE_GHS, parseFareGhs, parseTierFaresGhs, ghsOrNull, isCediTrip,
    tierFaresGhsOf, seatFareGhs, priceSeatsGhs, fareSummary,
};
