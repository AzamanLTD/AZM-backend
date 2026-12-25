// services/hotelPricingService.js
// =============================================================================
// AZAMAN — HOTEL STAY PRICING (shared by the stay quote, the reservation and
// the paid stay, so all three price a night the same way).
//
// A night is priced by, in order: a rate override for that date (room >
// room type > hotel-wide; the newest when two are equal), the weekend rate on
// the nights the hotel calls its weekend (BusinessProfile.weekendNights), else
// the base rate. Days are UTC calendar days. The rate calendar uses the same
// function (services/hotelRates.js), so what it shows is what is charged.
//
// A hotel that switched its weekend price off (weekendPriceOn false) has no
// weekend nights here, so its weekend rates count nowhere; they stay on the
// rooms for when it is switched on again. A hotel that never said (null) keeps
// charging the weekend rates it has.
//
// A hotel that never chose its weekend keeps Saturday and Sunday nights, as
// before it could choose. New hotels start with Friday and Saturday nights.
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

/** Saturday and Sunday nights: a hotel from before it could choose. */
const UNCHOSEN_WEEKEND = Object.freeze([6, 0]);

/** The nights this hotel charges its weekend price (0 Sunday to 6 Saturday). */
function weekendNightsOf(business) {
    const chosen = Array.isArray(business?.weekendNights) ? business.weekendNights.filter((d) => Number.isInteger(d) && d >= 0 && d <= 6) : [];
    return chosen.length ? [...new Set(chosen)] : [...UNCHOSEN_WEEKEND];
}

/** The nights whose weekend price counts: none when the hotel switched it off. */
const chargedWeekendNightsOf = (business) => (business?.weekendPriceOn === false ? [] : weekendNightsOf(business));

/** Everything that prices the hotel's nights from checkInDay up to checkOutDay. */
async function loadPricing(prisma, businessProfileId, checkInDay, checkOutDay) {
    const overrides = await prisma.hotelRateOverride.findMany({
        where: { businessProfileId, date: { gte: checkInDay, lt: checkOutDay } },
        orderBy: [{ date: 'asc' }],
    });
    const business = prisma.businessProfile && typeof prisma.businessProfile.findUnique === 'function'
        ? await prisma.businessProfile.findUnique({ where: { id: businessProfileId }, select: { weekendNights: true, weekendPriceOn: true } })
        : null;
    return { overrides, weekendNights: chargedWeekendNightsOf(business) };
}

const changedAt = (override) => new Date(override.updatedAt || override.createdAt || 0).getTime();

/** The price of each night of one room, from what loadPricing read. */
function priceNights({ overrides, weekendNights }, room, checkInDay, checkOutDay) {
    const nights = [];
    for (let cursor = new Date(checkInDay); cursor < checkOutDay; cursor = addUtcDays(cursor, 1)) {
        nights.push(new Date(cursor));
    }

    const overrideMap = new Map();
    for (const override of overrides) {
        const priority = override.roomId ? (override.roomId === room.id ? 3 : 0)
            : override.roomType ? (override.roomType === room.roomType ? 2 : 0)
                : 1;
        if (!priority) continue;
        const dateKey = new Date(override.date).toISOString().slice(0, 10);
        const existing = overrideMap.get(dateKey);
        if (!existing || priority > existing.priority
            || (priority === existing.priority && changedAt(override) > changedAt(existing.override))) {
            overrideMap.set(dateKey, { override, priority });
        }
    }

    return nights.map((date) => {
        const dateKey = date.toISOString().slice(0, 10);
        const override = overrideMap.get(dateKey)?.override;
        const weekend = weekendNights.includes(date.getUTCDay());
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
            source: override ? 'OVERRIDE' : weekend && (room.weekendPriceUsdc != null || room.weekendPriceGhs != null) ? 'WEEKEND' : 'BASE',
            isWeekend: weekend,
            override: override || null,
        };
    });
}

async function findNightlyRates(prisma, room, checkInDay, checkOutDay) {
    return priceNights(await loadPricing(prisma, room.businessProfileId, checkInDay, checkOutDay), room, checkInDay, checkOutDay);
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

module.exports = {
    startOfUtcDay, addUtcDays, weekendNightsOf, chargedWeekendNightsOf, loadPricing, priceNights, findNightlyRates, nightlyGhsTotal, parseGhsRate,
};
