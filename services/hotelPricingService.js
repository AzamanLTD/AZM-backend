// services/hotelPricingService.js
// =============================================================================
// AZAMAN — HOTEL STAY PRICING (shared by the stay quote, the reservation and
// the paid stay, so all three price a night the same way).
//
// A night is priced by, in order: a rate override for that date (room >
// room type > hotel-wide), the weekend rate on nights dated Saturday or
// Sunday (UTC), else the base rate. Days are UTC calendar days.
//
// Cedis (2026-12-08): each night also carries priceGhs, by the same rule on
// the cedi columns (an override's priceGhs, else the weekend cedi rate on a
// weekend night, else the base cedi rate). An override without a cedi price
// makes that night's cedi price unknown (null): it never falls back to the
// base rate the override replaced, and is never converted from USDC.
// nightlyGhsTotal is the exact total, or null when any night is unknown.
// =============================================================================

const { Prisma } = require('@prisma/client');

function startOfUtcDay(value) {
    const d = new Date(value);
    if (Number.isNaN(d.getTime())) return null;
    return new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate()));
}

function addUtcDays(value, days) {
    const d = new Date(value);
    d.setUTCDate(d.getUTCDate() + days);
    return d;
}

async function findNightlyRates(prisma, room, checkInDay, checkOutDay) {
    const nights = [];
    for (let cursor = new Date(checkInDay); cursor < checkOutDay; cursor = addUtcDays(cursor, 1)) {
        nights.push(new Date(cursor));
    }

    const overrides = await prisma.hotelRateOverride.findMany({
        where: {
            businessProfileId: room.businessProfileId,
            date: { gte: checkInDay, lt: checkOutDay },
            OR: [
                { roomId: room.id },
                { roomId: null, roomType: room.roomType },
                { roomId: null, roomType: null },
            ],
        },
        orderBy: [{ date: 'asc' }],
    });

    const overrideMap = new Map();
    for (const override of overrides) {
        const dateKey = new Date(override.date).toISOString().slice(0, 10);
        const priority = override.roomId === room.id ? 3 : override.roomType === room.roomType ? 2 : 1;
        const existing = overrideMap.get(dateKey);
        if (!existing || priority > existing.priority) {
            overrideMap.set(dateKey, { override, priority });
        }
    }

    return nights.map((date) => {
        const dateKey = date.toISOString().slice(0, 10);
        const override = overrideMap.get(dateKey)?.override;
        const day = date.getUTCDay();
        const weekend = day === 0 || day === 6;
        const base = weekend && room.weekendPriceUsdc != null
            ? room.weekendPriceUsdc
            : room.basePriceUsdc;
        const baseGhs = weekend && room.weekendPriceGhs != null
            ? room.weekendPriceGhs
            : (room.basePriceGhs ?? null);
        const ghs = override ? (override.priceGhs ?? null) : baseGhs;
        return {
            date: dateKey,
            // An override set in cedis only has no USDC price: 0 here means
            // "no USDC price", which every USDC caller already refuses.
            priceUsdc: override ? (override.priceUsdc ?? new Prisma.Decimal(0)) : base,
            priceGhs: ghs != null && new Prisma.Decimal(String(ghs)).gt(0)
                ? new Prisma.Decimal(String(ghs)).toFixed(2)
                : null,
            source: override ? 'OVERRIDE' : weekend && room.weekendPriceUsdc != null ? 'WEEKEND' : 'BASE',
        };
    });
}

/** The exact cedi total of priced nights (Decimal), or null when any night has no cedi price. */
function nightlyGhsTotal(nightly) {
    if (!Array.isArray(nightly) || !nightly.length) return null;
    let total = new Prisma.Decimal(0);
    for (const n of nightly) {
        if (n.priceGhs == null) return null;
        total = total.add(new Prisma.Decimal(n.priceGhs));
    }
    return total.gt(0) ? total : null;
}

/**
 * A cedi rate from a form or API body: undefined (not sent), null (cleared,
 * '' or null), or an exact positive amount with at most 2 decimals as a
 * string. Anything else is refused with code INVALID_GHS_RATE.
 */
function parseGhsRate(value, field = 'price') {
    if (value === undefined) return undefined;
    if (value === null || value === '') return null;
    const text = typeof value === 'number' && Number.isFinite(value) ? String(value) : value;
    if (typeof text !== 'string' || !/^\d{1,16}(\.\d{1,2})?$/.test(text.trim())) {
        throw Object.assign(new Error(`${field} must be a cedi amount with at most two decimals (for example 450.00).`),
            { code: 'INVALID_GHS_RATE', httpStatus: 400, statusCode: 400 });
    }
    const d = new Prisma.Decimal(text.trim());
    if (!d.gt(0)) {
        throw Object.assign(new Error(`${field} must be more than zero. Leave it empty if there is no cedi price.`),
            { code: 'INVALID_GHS_RATE', httpStatus: 400, statusCode: 400 });
    }
    return d.toFixed(2);
}

module.exports = { startOfUtcDay, addUtcDays, findNightlyRates, nightlyGhsTotal, parseGhsRate };
