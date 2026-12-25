// services/hotelRates.js
// =============================================================================
// A hotel's prices by night, and the two choices they rest on.
//
//   rateCalendar     what each night costs, by the rule the quote and the
//                    booking use (hotelPricingService.priceNights): what the
//                    calendar shows is what a guest is asked for.
//   setNightPrices   one price for a run of nights or a set of nights, for one
//                    room, one type or every room; all of them or none.
//   setRoomPrice     the usual price of a night, of a weekend night, or of a
//                    day (services/hotelDayStay.js), for one room, one type or
//                    every room.
//   settings         the hotel's own choices: whether it has a weekend price
//                    and which nights that is for, whether it sells rooms for
//                    the day and from when until when, and its check-in and
//                    check-out times (BusinessProfile.businessMeta).
//
// A price for a date beats the weekend price. A price for one room beats its
// type's, and that beats one for every room. Setting a price for a wider choice
// replaces the narrower ones of those nights: "every room, 500" means every room.
// Bookings already made keep the
// price they were made at.
// =============================================================================
'use strict';

const { startOfUtcDay, addUtcDays, parseGhsRate, loadPricing, priceNights, weekendNightsOf } = require('./hotelPricingService');
const { hotelTimes, dayText, HHMM } = require('./reservationView');
const { DAY_STAY_SETTINGS } = require('./hotelDayStay');

const MAX_NIGHTS = 366;
const DAY = /^\d{4}-\d{2}-\d{2}$/;
const fail = (statusCode, code, message) => Object.assign(new Error(message), { statusCode, httpStatus: statusCode, code });
const _obj = (v) => (v && typeof v === 'object' && !Array.isArray(v) ? v : {});

const ROOM_PRICING = Object.freeze({
    id: true, roomNumber: true, roomType: true, basePriceUsdc: true, weekendPriceUsdc: true, basePriceGhs: true, weekendPriceGhs: true,
});

/**
 * GET /hotel/rate-calendar?from&days&roomId — { roomTypes, weekendNights,
 * calendar: [{ date, isWeekend, cells: { TYPE: { priceGhs, samePrice, rooms, ... } } }] }.
 * priceGhs is the price of every room of the type; when they differ it is the
 * lowest, samePrice is false and `rooms` has each one's.
 */
async function rateCalendar(prisma, businessProfileId, { from = null, days = 14, roomId = null, now = new Date() } = {}) {
    const count = Math.min(Math.max(Number.parseInt(days, 10) || 14, 1), MAX_NIGHTS);
    const first = startOfUtcDay(from || now);
    if (!first) throw fail(400, 'DATES_INVALID', 'Send the first night as a date.');
    const end = addUtcDays(first, count);
    const rooms = await prisma.hotelRoom.findMany({
        where: { businessProfileId, retiredAt: null, ...(roomId ? { id: String(roomId) } : {}) },
        select: ROOM_PRICING,
        orderBy: { roomNumber: 'asc' },
    });
    if (roomId && !rooms.length) throw fail(404, 'ROOM_NOT_FOUND', 'Room not found.');
    const pricing = await loadPricing(prisma, businessProfileId, first, end);
    const roomTypes = [...new Set(rooms.map((r) => r.roomType).filter(Boolean))];
    const byType = Object.fromEntries(roomTypes.map((type) => [type, rooms.filter((r) => r.roomType === type).map((room) => {
        // The type's own price for the night, for "remove this price": not one room's.
        const forType = roomId ? null : priceNights(pricing, { ...room, id: '' }, first, end);
        return { room, forType, nights: priceNights(pricing, room, first, end) };
    })]));

    const calendar = Array.from({ length: count }, (_, i) => {
        const cells = {};
        for (const type of roomTypes) {
            const priced = byType[type].map(({ room, nights }) => ({ roomId: room.id, roomNumber: room.roomNumber, priceGhs: nights[i].priceGhs }));
            const figures = [...new Set(priced.map((p) => p.priceGhs))];
            const known = figures.filter((p) => p != null).sort((a, b) => Number(a) - Number(b));
            const one = byType[type][0];
            const { override } = (one.forType || one.nights)[i];
            cells[type] = {
                priceGhs: known[0] ?? null,
                samePrice: figures.length === 1,
                ...(figures.length === 1 ? {} : { rooms: priced }),
                price: one.nights[i].priceUsdc,
                hasOverride: Boolean(override),
                // Whose own price it is: one room's, the type's, or every room's.
                overrideFor: override ? scopeOf(override) : byType[type].some(({ nights }) => nights[i].override) ? 'ROOM' : null,
                overrideNote: override?.note || null,
                overrideId: override?.id || null,
            };
        }
        const date = addUtcDays(first, i);
        return { date: dayText(date), isWeekend: pricing.weekendNights.includes(date.getUTCDay()), cells };
    });
    return { roomTypes, weekendNights: pricing.weekendNights, calendar };
}

const scopeOf = (override) => (override.roomId ? 'ROOM' : override.roomType ? 'TYPE' : 'ALL');

function readNights({ from, to, nights }, now) {
    const day = (v) => {
        const d = typeof v === 'string' && DAY.test(v) ? startOfUtcDay(v) : null;
        // "2027-02-30" would roll over into March.
        if (!d || dayText(d) !== v) throw fail(400, 'DATES_INVALID', 'Send each night as a date, for example 2027-01-31.');
        return d;
    };
    let list;
    if (nights !== undefined) {
        if (!Array.isArray(nights) || !nights.length) throw fail(400, 'DATES_INVALID', 'Choose the nights.');
        if (nights.length > MAX_NIGHTS) throw fail(400, 'TOO_MANY_NIGHTS', 'Change at most a year of nights at a time.');
        list = [...new Set(nights)].map(day).sort((a, b) => a - b);
    } else {
        const first = day(from);
        const last = day(to ?? from);
        if (last < first) throw fail(400, 'DATES_INVALID', 'The last night cannot be before the first.');
        const count = Math.round((last - first) / 86400000) + 1;
        if (count > MAX_NIGHTS) throw fail(400, 'TOO_MANY_NIGHTS', 'Change at most a year of nights at a time.');
        list = Array.from({ length: count }, (_, i) => addUtcDays(first, i));
    }
    if (list[0] < startOfUtcDay(now)) throw fail(400, 'DATES_PAST', 'A night that has passed keeps its price.');
    return list;
}

/** Which rooms are meant: { roomId } | { roomType } | { allRooms: true }; as { roomId, roomType }, both null for all. */
async function readScope(prisma, businessProfileId, body) {
    const said = [body.roomId, body.roomType, body.allRooms === true].filter(Boolean).length;
    if (said !== 1) throw fail(400, 'ROOMS_REQUIRED', 'Say which rooms: one room, one type, or all of them.');
    if (body.roomId) {
        const room = await prisma.hotelRoom.findFirst({ where: { id: String(body.roomId), businessProfileId }, select: { id: true } });
        if (!room) throw fail(404, 'ROOM_NOT_FOUND', 'Room not found.');
        return { roomId: room.id, roomType: null };
    }
    if (body.roomType) {
        const one = await prisma.hotelRoom.findFirst({ where: { roomType: String(body.roomType), businessProfileId }, select: { roomType: true } });
        if (!one) throw fail(404, 'ROOM_TYPE_NOT_FOUND', 'You have no rooms of that type.');
        return { roomId: null, roomType: one.roomType };
    }
    return { roomId: null, roomType: null };
}

/**
 * PUT /hotel/rates { from, to } | { nights: [] }, with { roomId } | { roomType }
 * | { allRooms: true }, and { priceGhs, note } or { clear: true }. The last
 * night is counted in. For a type or for all, the prices single rooms (or
 * types) had for those nights go too, and { clear: true } gives every one of
 * them its usual price back. Returns the nights as they now stand.
 */
async function setNightPrices(prisma, businessProfileId, body, now = new Date()) {
    if (!businessProfileId) throw new Error('Business profile context is required.');
    const nights = readNights(body, now);
    const scope = await readScope(prisma, businessProfileId, body);
    const clear = body.clear === true;
    const priceGhs = clear ? null : parseGhsRate(body.priceGhs, 'priceGhs');
    if (!clear && !priceGhs) throw fail(400, 'PRICE_REQUIRED', 'Set the price for those nights in cedis.');
    const note = body.note == null ? null : String(body.note).replace(/\s+/g, ' ').trim().slice(0, 255) || null;

    await prisma.$transaction(async (tx) => {
        const ofType = scope.roomType
            ? (await tx.hotelRoom.findMany({ where: { businessProfileId, roomType: scope.roomType }, select: { id: true } })).map((r) => r.id) : [];
        await tx.hotelRateOverride.deleteMany({
            where: {
                businessProfileId, date: { in: nights },
                // A room's own price is found by the room, whatever type it had then.
                ...(scope.roomId ? { roomId: scope.roomId } : {}),
                ...(scope.roomType ? { OR: [{ roomId: null, roomType: scope.roomType }, { roomId: { in: ofType } }] } : {}),
            },
        });
        if (!clear) await tx.hotelRateOverride.createMany({ data: nights.map((date) => ({ businessProfileId, ...scope, date, priceGhs, note })) });
    });
    return { nights: nights.map(dayText), count: nights.length, priceGhs, cleared: clear, roomId: scope.roomId, roomType: scope.roomType };
}

// The usual prices of a room. A night always has one, so it is changed, never taken away.
const ROOM_PRICES = Object.freeze({
    NIGHT: { words: 'a night', data: (priceGhs) => ({ basePriceGhs: priceGhs }), clears: false },
    // Without a weekend price a weekend night costs what other nights do, also in the older USDC column.
    WEEKEND: { words: 'a weekend night', data: (priceGhs) => ({ weekendPriceGhs: priceGhs, ...(priceGhs === null ? { weekendPriceUsdc: null } : {}) }), clears: true },
    DAY: { words: 'the day', data: (priceGhs) => ({ dayPriceGhs: priceGhs }), clears: true },
});

/**
 * PUT /hotel/room-price { kind: NIGHT | WEEKEND | DAY }, with { roomId } |
 * { roomType } | { allRooms: true }, and { priceGhs } or { clear: true }: what
 * those rooms cost. Rooms the hotel no longer lets are left out. A weekend or a
 * day price can be set before the hotel switches it on.
 */
async function setRoomPrice(prisma, businessProfileId, body) {
    if (!businessProfileId) throw new Error('Business profile context is required.');
    const kind = Object.hasOwn(ROOM_PRICES, body.kind) ? ROOM_PRICES[body.kind] : null;
    if (!kind) throw fail(400, 'INVALID_KIND', 'Say which price: NIGHT, WEEKEND or DAY.');
    const scope = await readScope(prisma, businessProfileId, body);
    const clear = body.clear === true;
    if (clear && !kind.clears) throw fail(400, 'PRICE_REQUIRED', 'A room always has a price for a night. Change it instead.');
    const priceGhs = clear ? null : parseGhsRate(body.priceGhs, 'priceGhs');
    if (!clear && !priceGhs) throw fail(400, 'PRICE_REQUIRED', `Set the price for ${kind.words} in cedis.`);
    const { count } = await prisma.hotelRoom.updateMany({
        where: {
            businessProfileId, retiredAt: null,
            ...(scope.roomId ? { id: scope.roomId } : {}),
            ...(scope.roomType ? { roomType: scope.roomType } : {}),
        },
        data: kind.data(priceGhs),
    });
    return { kind: body.kind, count, priceGhs, cleared: clear, ...scope };
}

// ═══ The hotel's own choices ════════════════════════════════════════════════

const SETTINGS = Object.freeze({ weekendNights: true, weekendPriceOn: true, businessMeta: true, ...DAY_STAY_SETTINGS });

/** The choices as they stand. A hotel that never said has a weekend price when one of its rooms does. */
async function settingsView(prisma, businessProfileId, business) {
    const weekendPriceOn = business.weekendPriceOn ?? Boolean(await prisma.hotelRoom.findFirst({
        where: { businessProfileId, retiredAt: null, OR: [{ weekendPriceGhs: { gt: 0 } }, { weekendPriceUsdc: { gt: 0 } }] },
        select: { id: true },
    }));
    return {
        weekendPriceOn,
        weekendNights: weekendNightsOf(business).sort((a, b) => a - b),
        ...hotelTimes(business),
        dayStayOn: business.dayStayOn === true,
        dayStayFrom: business.dayStayFrom || null,
        dayStayUntil: business.dayStayUntil || null,
    };
}

/**
 * GET /hotel/settings — { weekendPriceOn, weekendNights: 0 Sunday to 6 Saturday,
 * checkInTime, checkOutTime, dayStayOn, dayStayFrom, dayStayUntil }.
 */
async function getSettings(prisma, businessProfileId) {
    const business = await prisma.businessProfile.findUnique({ where: { id: businessProfileId }, select: SETTINGS });
    if (!business) throw fail(404, 'BUSINESS_NOT_FOUND', 'Business not found.');
    return settingsView(prisma, businessProfileId, business);
}

/**
 * A hotel that sells rooms for the day has said from when until when, and when
 * its night guests come and leave: one room is let for both on one date.
 */
function assertDayStayReady({ dayStayOn, dayStayFrom, dayStayUntil, businessMeta }) {
    if (dayStayFrom && dayStayUntil && dayStayFrom >= dayStayUntil) {
        throw fail(400, 'DAY_HOURS_INVALID', 'A day stay must end later than it begins.');
    }
    if (dayStayOn !== true) return;
    const { checkInTime, checkOutTime } = hotelTimes({ businessMeta });
    const missing = [
        [dayStayFrom, 'when a day stay begins'], [dayStayUntil, 'when a day stay ends'],
        [checkInTime, 'your check-in time'], [checkOutTime, 'your check-out time'],
    ].filter(([said]) => !said).map(([, words]) => words);
    if (!missing.length) return;
    const list = missing.length === 1 ? missing[0] : `${missing.slice(0, -1).join(', ')} and ${missing[missing.length - 1]}`;
    throw fail(400, 'DAY_STAY_NOT_READY', `To sell rooms for the day, first say ${list}.`);
}

/** PUT /hotel/settings — any of them; what is not sent stays as it is. Stays already booked keep their hours and price. */
async function setSettings(prisma, businessProfileId, { weekendNights, checkInTime, checkOutTime, ...body }) {
    const data = {};
    for (const [key, words] of [['weekendPriceOn', 'a weekend price'], ['dayStayOn', 'day stays']]) {
        if (body[key] === undefined) continue;
        if (typeof body[key] !== 'boolean') throw fail(400, 'INVALID_SWITCH', `Say true or false for ${words}.`);
        data[key] = body[key];
    }
    if (weekendNights !== undefined) {
        const nights = Array.isArray(weekendNights) ? [...new Set(weekendNights)] : [];
        if (!nights.length || nights.some((d) => !Number.isInteger(d) || d < 0 || d > 6)) {
            throw fail(400, 'INVALID_WEEKEND', 'Choose at least one night of the week.');
        }
        data.weekendNights = nights.sort((a, b) => a - b);
    }
    const readTime = (value, words) => {
        const time = value === null || value === '' ? null : String(value).trim();
        if (time !== null && !HHMM.test(time)) throw fail(400, 'INVALID_TIME', `Send the ${words} time as 14:00.`);
        return time;
    };
    const times = {};
    if (checkInTime !== undefined) times.checkInTime = readTime(checkInTime, 'check-in');
    if (checkOutTime !== undefined) times.checkOutTime = readTime(checkOutTime, 'check-out');
    if (body.dayStayFrom !== undefined) data.dayStayFrom = readTime(body.dayStayFrom, 'day stay\'s first');
    if (body.dayStayUntil !== undefined) data.dayStayUntil = readTime(body.dayStayUntil, 'day stay\'s last');
    return prisma.$transaction(async (tx) => {
        await tx.$executeRaw`SELECT id FROM "BusinessProfile" WHERE "id" = ${businessProfileId} FOR UPDATE`;
        const business = await tx.businessProfile.findUnique({ where: { id: businessProfileId }, select: SETTINGS });
        if (!business) throw fail(404, 'BUSINESS_NOT_FOUND', 'Business not found.');
        if (Object.keys(times).length) data.businessMeta = { ..._obj(business.businessMeta), ...times };
        assertDayStayReady({ ...business, ...data });
        return settingsView(tx, businessProfileId, await tx.businessProfile.update({ where: { id: businessProfileId }, data, select: SETTINGS }));
    });
}

module.exports = { rateCalendar, setNightPrices, setRoomPrice, getSettings, setSettings };
