'use strict';
// =============================================================================
// Marketplace place-card facts (`cardFacts`), computed from EXISTING data only.
//
// The Flutter place card shows one or two live facts per vertical. Field names
// are the app's (BusinessCardFacts in lib/models/business_models.dart):
//   Eat  (FOOD_BEVERAGE)        prepMins        average preparationMins of the
//                                               menu items that are on sale
//   Shop (RETAIL, TECHNOLOGY)   itemCount       active, available products
//   Stay (HOSPITALITY)          roomsFree       rooms bookable tonight
//                               nightlyFromGhs  lowest cedi nightly rate (cedi-priced rooms)
//   Ride (LOGISTICS)            nextDepartureAt next bookable trip, seatsLeft
//                                               its remaining seats
//
// Rules: a field is OMITTED when it cannot be known (never 0 for unknown); the
// whole `cardFacts` key is omitted when nothing is known. Everything is read
// in a handful of batched queries for the page (no per-business queries), and
// a failure here never fails the search (the card then shows "—").
//
// Not derivable from existing data (so never sent): pricePerLitreGhs and
// pumpsFree (no fuel price or pump tables exist). Rooms priced only in USDC
// send no nightlyFromGhs: cedi is authoritative and no rate is invented.
// =============================================================================

const SHOP_CATEGORIES = ['RETAIL', 'TECHNOLOGY'];
const DEAD_TRIP_STATUSES = ['CANCELLED', 'COMPLETED', 'DEPARTED'];
const ROOM_SCAN_CAP = 5000;
const { ACTIVE_RESERVATION_STATUSES, staysClash } = require('./hotelRoomAvailability');
const { hotelTimes } = require('./reservationView');

function utcDay(now) {
    return new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate()));
}

async function eatFacts(prisma, ids, out) {
    if (!ids.length) return;
    const rows = await prisma.businessProduct.groupBy({
        by: ['businessProfileId'],
        where: {
            businessProfileId: { in: ids },
            isActive: true,
            isAvailable: true,
            preparationMins: { gt: 0 },
        },
        _avg: { preparationMins: true },
    });
    for (const r of rows) {
        const avg = Number(r._avg?.preparationMins);
        if (Number.isFinite(avg) && avg > 0) out.get(r.businessProfileId).prepMins = Math.max(1, Math.round(avg));
    }
}

async function shopFacts(prisma, ids, out) {
    if (!ids.length) return;
    const rows = await prisma.businessProduct.groupBy({
        by: ['businessProfileId'],
        where: { businessProfileId: { in: ids }, isActive: true, isAvailable: true },
        _count: { _all: true },
    });
    for (const r of rows) {
        const n = Number(r._count?._all);
        if (Number.isFinite(n) && n > 0) out.get(r.businessProfileId).itemCount = n;
    }
}

// Rooms free tonight follow the same rules a booking does
// (services/hotelRoomAvailability.js): not MAINTENANCE, no closure over the
// night, no active reservation over the night, and no guest still in the room.
async function stayFacts(prisma, ids, out, now) {
    if (!ids.length) return;
    const today = utcDay(now);
    const tomorrow = new Date(today.getTime() + 24 * 60 * 60 * 1000);
    const rooms = await prisma.hotelRoom.findMany({
        where: { businessProfileId: { in: ids }, retiredAt: null },
        select: {
            id: true,
            businessProfileId: true,
            status: true,
            currentReservationId: true,
            roomBlocks: {
                where: { startDate: { lt: tomorrow }, endDate: { gt: today } },
                select: { id: true },
                take: 1,
            },
        },
        take: ROOM_SCAN_CAP,
    });
    if (rooms.length === 0) return; // no rooms configured: unknown, not 0
    // A day either side of the night: a room let for the day is free that same
    // night when the day guest leaves before the hotel's check-in time.
    const near = await prisma.reservation.findMany({
        where: {
            businessProfileId: { in: ids },
            serviceItemId: { in: rooms.map((r) => r.id) },
            status: { in: ACTIVE_RESERVATION_STATUSES },
            startDatetime: { lt: new Date(tomorrow.getTime() + 24 * 60 * 60 * 1000) },
            endDatetime: { gt: today },
        },
        select: { serviceItemId: true, businessProfileId: true, startDatetime: true, endDatetime: true, dayStay: true },
    });
    const withDays = [...new Set(near.filter((r) => r.dayStay).map((r) => r.businessProfileId))];
    const hotels = withDays.length
        ? await prisma.businessProfile.findMany({ where: { id: { in: withDays } }, select: { id: true, businessMeta: true } })
        : [];
    const times = new Map(hotels.map((h) => [h.id, hotelTimes(h)]));
    const tonight = { startDatetime: today, endDatetime: tomorrow, dayStay: false };
    const booked = new Set(near.filter((r) => staysClash(tonight, r, times.get(r.businessProfileId))).map((r) => r.serviceItemId));
    const free = new Map();
    for (const room of rooms) {
        const sellable = room.status !== 'MAINTENANCE'
            && room.roomBlocks.length === 0
            && !room.currentReservationId
            && !booked.has(room.id);
        free.set(room.businessProfileId, (free.get(room.businessProfileId) || 0) + (sellable ? 1 : 0));
    }
    // Rooms configured and none free is a known 0.
    for (const [id, n] of free) out.get(id).roomsFree = n;
}

// The lowest nightly rate in cedis across the rooms the hotel has priced in
// cedis (basePriceGhs, exact 2dp; NULL is unknown). Rooms with only a USDC
// price are not converted: cedi is authoritative and no rate is invented.
// Kept apart from roomsFree because the column comes from an installer
// (infra/lib/stayCediDdl.js) that may not have run yet: if it is missing only
// this fact is lost.
async function stayPriceFacts(prisma, ids, out) {
    if (!ids.length) return;
    const rows = await prisma.hotelRoom.groupBy({
        by: ['businessProfileId'],
        where: {
            businessProfileId: { in: ids },
            status: { not: 'MAINTENANCE' },
            basePriceGhs: { gt: 0 },
        },
        _min: { basePriceGhs: true },
    });
    for (const r of rows) {
        const v = r._min?.basePriceGhs;
        const n = v == null ? NaN : Number(v.toString());
        if (Number.isFinite(n) && n > 0) out.get(r.businessProfileId).nightlyFromGhs = n;
    }
}

const { OPEN_STATUSES } = require('./transitSearchService');

// A single grouped read covers the page, including operators whose next
// service is tomorrow. Keep the direction and the original terminal names.
async function rideRoutes(prisma, ids, out, now) {
    if (!ids.length) return;
    const pairs = await prisma.transitTrip.groupBy({
        by: ['businessProfileId', 'origin', 'destination'],
        where: { businessProfileId: { in: ids }, status: { in: OPEN_STATUSES }, departureAt: { gt: now } },
        _min: { departureAt: true },
        orderBy: [{ _min: { departureAt: 'asc' } }, { origin: 'asc' }, { destination: 'asc' }],
    });
    for (const { businessProfileId, origin, destination } of pairs) {
        const facts = out.get(businessProfileId);
        if (!facts || !origin.trim() || !destination.trim()) continue;
        const routes = facts.routes ??= [];
        if (routes.length < 6) routes.push({ origin: origin.trim(), destination: destination.trim() });
    }
}

async function rideFacts(prisma, ids, out, now) {
    if (!ids.length) return;
    // One row per business: its earliest bookable trip. Served by the existing
    // TransitTrip (businessProfileId, departureAt) index.
    const rows = await prisma.$queryRaw`
        SELECT DISTINCT ON ("businessProfileId")
               "businessProfileId", "departureAt", "availableSeats"
          FROM "TransitTrip"
         WHERE "businessProfileId" = ANY(${ids}::text[])
           AND "departureAt" > ${now}
           AND "status" <> ALL(${DEAD_TRIP_STATUSES}::text[])
         ORDER BY "businessProfileId", "departureAt" ASC`;
    for (const r of rows) {
        const f = out.get(r.businessProfileId);
        const at = r.departureAt instanceof Date ? r.departureAt : new Date(r.departureAt);
        if (!Number.isNaN(at.getTime())) {
            f.nextDepartureAt = at.toISOString();
            const seats = Number(r.availableSeats);
            if (Number.isFinite(seats) && seats >= 0) f.seatsLeft = seats;
        }
    }
}

/**
 * Attach `cardFacts` to each business row (mutates and returns `rows`).
 * Rows with no known fact get no `cardFacts` key.
 */
async function attachCardFacts(prisma, rows, { now = new Date(), logger = null } = {}) {
    if (!Array.isArray(rows) || rows.length === 0) return rows;
    const byCategory = (cats) => rows.filter((r) => cats.includes(r.category)).map((r) => r.id);
    const out = new Map(rows.map((r) => [r.id, {}]));
    const guard = async (name, fn) => {
        try { await fn(); } catch (err) {
            if (logger) logger.warn({ err }, `[cardFacts] ${name} failed; omitted`);
        }
    };
    await Promise.all([
        guard('eat', () => eatFacts(prisma, byCategory(['FOOD_BEVERAGE']), out)),
        guard('shop', () => shopFacts(prisma, byCategory(SHOP_CATEGORIES), out)),
        guard('stay', () => stayFacts(prisma, byCategory(['HOSPITALITY']), out, now)),
        guard('stayPrice', () => stayPriceFacts(prisma, byCategory(['HOSPITALITY']), out)),
        guard('rideRoutes', () => rideRoutes(prisma, byCategory(['LOGISTICS']), out, now)),
        guard('ride', () => rideFacts(prisma, byCategory(['LOGISTICS']), out, now)),
    ]);
    for (const row of rows) {
        const facts = out.get(row.id);
        if (facts && Object.keys(facts).length > 0) row.cardFacts = facts;
    }
    return rows;
}

module.exports = { attachCardFacts };
