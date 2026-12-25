// services/orderExpirySettingsService.js
// =============================================================================
// Order, booking and hold expiry windows (17 Dec 2026).
//
// Every window is a setting: platform default, optional per-business override,
// both clamped to platform bounds. The code defaults below are the fallback when
// no row exists, so the sweep works on a fresh database. See
// AZM-Planning/design-notes/2026-12-17_order-expiry-windows.md for the reasoning
// behind each number.
//
// All windows are whole MINUTES internally. The few counts that go with a window
// (COUNTS: how many unpaid seats one person may keep), and one that goes with
// none (how many stories a shop may sell from in a day), are stored in the same
// table and column, are resolved, clamped and written the same way, and are
// described with unit 'count'.
// =============================================================================

const PLATFORM_SCOPE = 'PLATFORM';

/** key -> { default, min, max } in minutes. */
const WINDOWS = Object.freeze({
    'eat.payNowMinutes':            Object.freeze({ default: 15,    min: 5,    max: 60 }),
    'eat.merchantAcceptMinutes':    Object.freeze({ default: 8,     min: 2,    max: 30 }),
    'shop.payNowMinutes':           Object.freeze({ default: 45,    min: 15,   max: 240 }),
    'shop.payAtPickupHoldMinutes':  Object.freeze({ default: 1440,  min: 60,   max: 4320 }),
    // How long nobody else can take an item somebody started to pay for
    // (services/itemHold). One rule everywhere, so no business override.
    'shop.itemHoldMinutes':         Object.freeze({ default: 5,     min: 3,    max: 30, platformOnly: true }),
    'stay.unpaidHoldMinutes':       Object.freeze({ default: 20,    min: 10,   max: 120 }),
    'stay.merchantAcceptMinutes':   Object.freeze({ default: 120,   min: 15,   max: 1440 }),
    'ride.seatHoldMinutes':         Object.freeze({ default: 8,     min: 3,    max: 30 }),
    // Seats reserved without paying in the app: kept for reserveHoldMinutes, but
    // never closer to departure than reserveCutoffMinutes
    // (services/transitReservationService).
    'ride.reserveHoldMinutes':      Object.freeze({ default: 240,   min: 30,   max: 2880 }),
    'ride.reserveCutoffMinutes':    Object.freeze({ default: 120,   min: 30,   max: 1440 }),
    'fuel.pumpRequestMinutes':      Object.freeze({ default: 5,     min: 2,    max: 15 }),
    'request.friendMinutes':        Object.freeze({ default: 10080, min: 1440, max: 43200 }),
    // The MoMo prompt is provider-defined (Paystack documents 180 s). It is a
    // grace period for the sweep, not a hold, so it is bounded tightly.
    'momo.promptMinutes':           Object.freeze({ default: 3,     min: 1,    max: 10 }),
});

const WINDOW_KEYS = Object.freeze(Object.keys(WINDOWS));

/** key -> { default, min, max } as a plain number of things. */
const COUNTS = Object.freeze({
    // Unpaid seats one passenger may keep on one trip.
    'ride.reserveSeatsPerTrip':     Object.freeze({ default: 4, min: 1, max: 10 }),
    // Trips one passenger may keep unpaid seats on at the same time, across all
    // operators: a platform rule, so no business override.
    'ride.reserveOpenTrips':        Object.freeze({ default: 3, min: 1, max: 10, platformOnly: true }),
    // Stories that sell something, one business in one day (storyDailyLimit).
    // Five to start with: morning, midday and evening and two to spare. A
    // follower sees each of them on the whole screen, so more than that and
    // their stories belong to one shop instead of to their friends.
    'story.productsPerDay':         Object.freeze({ default: 5, min: 1, max: 50 }),
});
const SETTINGS = Object.freeze({ ...WINDOWS, ...COUNTS });

class OrderExpirySettingError extends Error {
    constructor(code, message) {
        super(message);
        this.name = 'OrderExpirySettingError';
        this.code = code;
        this.status = 400;
    }
}

const clamp = (key, minutes) => {
    const w = SETTINGS[key];
    const n = Number(minutes);
    if (!Number.isFinite(n)) return w.default;
    return Math.min(w.max, Math.max(w.min, Math.trunc(n)));
};

/** Which pay-now window applies to a business: Eat for food, Fuel for fuel stations, Shop for the rest. */
const payNowKeyForCategory = (category) => {
    const c = String(category || '').toUpperCase();
    if (c === 'FOOD_BEVERAGE') return 'eat.payNowMinutes';
    if (c === 'FUEL') return 'fuel.pumpRequestMinutes';
    return 'shop.payNowMinutes';
};

/**
 * Resolve one window in minutes: business override, else platform row, else the
 * code default; always clamped. A read failure falls back to the code default
 * rather than stopping the sweep, but is never silent.
 */
async function resolveMinutes(prisma, key, businessProfileId = null) {
    if (!SETTINGS[key]) throw new OrderExpirySettingError('UNKNOWN_WINDOW', `Unknown expiry window ${key}.`);
    try {
        const scopes = businessProfileId ? [String(businessProfileId), PLATFORM_SCOPE] : [PLATFORM_SCOPE];
        const rows = await prisma.orderExpirySetting.findMany({
            where: { windowKey: key, scopeKey: { in: scopes } },
        });
        const byScope = new Map(rows.map((r) => [r.scopeKey, r.minutes]));
        for (const scope of scopes) {
            if (byScope.has(scope)) return clamp(key, byScope.get(scope));
        }
    } catch (err) {
        require('../src/config/logger').warn({ err, key }, '[orderExpiry] settings unreadable, using code default');
    }
    return SETTINGS[key].default;
}

/** The same resolution for one of the COUNTS. */
const resolveCount = resolveMinutes;

/** Validate and write one window. scope is 'PLATFORM' or a business profile id. */
async function setWindow(prisma, { key, minutes, businessProfileId = null, updatedById = null }) {
    const w = SETTINGS[key];
    if (!w) throw new OrderExpirySettingError('UNKNOWN_WINDOW', `Unknown expiry window ${key}.`);
    if (w.platformOnly && businessProfileId) {
        throw new OrderExpirySettingError('PLATFORM_ONLY', `${key} is one platform value, not a business setting.`);
    }
    if (!Number.isInteger(minutes)) throw new OrderExpirySettingError('NOT_WHOLE_MINUTES', 'Minutes must be a whole number.');
    if (minutes < w.min || minutes > w.max) {
        throw new OrderExpirySettingError('OUT_OF_BOUNDS', `${key} must be between ${w.min} and ${w.max}${COUNTS[key] ? '' : ' minutes'}.`);
    }
    const scopeKey = businessProfileId ? String(businessProfileId) : PLATFORM_SCOPE;
    return prisma.orderExpirySetting.upsert({
        where: { windowKey_scopeKey: { windowKey: key, scopeKey } },
        create: { windowKey: key, scopeKey, minutes, updatedById },
        update: { minutes, updatedById },
    });
}

/** Every window with bounds and the resolved value, for a settings screen. */
async function describeWindows(prisma, businessProfileId = null) {
    const out = [];
    for (const key of Object.keys(SETTINGS)) {
        out.push({ key, ...SETTINGS[key], unit: COUNTS[key] ? 'count' : 'minutes', minutes: await resolveMinutes(prisma, key, businessProfileId) });
    }
    return out;
}

module.exports = {
    PLATFORM_SCOPE, WINDOWS, WINDOW_KEYS, COUNTS, OrderExpirySettingError,
    clamp, payNowKeyForCategory, resolveMinutes, resolveCount, setWindow, describeWindows,
};
