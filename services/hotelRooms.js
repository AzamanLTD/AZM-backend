// services/hotelRooms.js
// =============================================================================
// A hotel's rooms: the list, adding and editing them, their pictures, letting
// a room go and bringing it back, and the days a room is closed.
//
// Days a room is closed ("blocks"): people say the first and the last day, and
// the last day is counted in. The row keeps the day after it (HotelRoomBlock
// .endDate is the first day the room is open again), as every reader and the
// database rule expect.
//
// A room the hotel no longer lets is retired, never deleted: its past stays
// keep their room. It is MAINTENANCE underneath, so everything that refuses a
// room out of service refuses it, and the database refuses it while bookings
// stand.
// =============================================================================
'use strict';

const { startOfUtcDay, addUtcDays, parseGhsRate, loadPricing, priceNights, nightlyGhsTotal } = require('./hotelPricingService');
const { takenOver, whyNotBookable, reasonText, ACTIVE_RESERVATION_STATUSES } = require('./hotelRoomAvailability');
const { DAY_STAY_SETTINGS, readDayStay, dayPriceOf } = require('./hotelDayStay');
const { dayText, dayWords } = require('./reservationView');
const { readPhoto } = require('./hotelStaffService');

const MAX_PICTURES = 10;
const MAX_BLOCK_DAYS = 730;
const fail = (statusCode, code, message, extra = {}) => Object.assign(new Error(message), { statusCode, httpStatus: statusCode, code, ...extra });
const noRoom = () => fail(404, 'ROOM_NOT_FOUND', 'Room not found.');
const mustHaveBusiness = (id) => { if (!id) throw new Error('Business profile context is required.'); };

/** The database refused because a booking stands in the way. */
const isBookingRefusal = (err) => /room_(status|block)_booking_conflict/.test(`${err?.message} ${JSON.stringify(err?.meta || {})}`)
    || (err?.code === 'P2002' && !JSON.stringify(err?.meta || {}).includes('roomNumber'));

// ═══ What a room is ═════════════════════════════════════════════════════════

const text = (value, max, field) => {
    if (value === undefined) return undefined;
    if (value === null) return null;
    if (typeof value !== 'string' && typeof value !== 'number') throw fail(400, 'INVALID_ROOM', `${field} must be text.`);
    const words = String(value).replace(/\s+/g, ' ').trim();
    if (words.length > max) throw fail(400, 'INVALID_ROOM', `${field} can be at most ${max} characters.`);
    return words || null;
};
const whole = (value, { min, max }, words) => {
    if (value === undefined) return undefined;
    if (value === null || value === '') return null;
    const n = Number(value);
    if (!Number.isInteger(n) || n < min || n > max) throw fail(400, 'INVALID_ROOM', words);
    return n;
};

/**
 * Up to ten pictures, in the order given, from our own uploads only. A picture
 * the room has already may stay, wherever it was kept.
 */
function readPictures(value, current = []) {
    if (value === undefined) return undefined;
    if (value === null) return [];
    if (!Array.isArray(value)) throw fail(400, 'INVALID_PICTURES', 'Send the pictures as a list.');
    const kept = new Set(current);
    const pictures = [...new Set(value.map((u) => (kept.has(u) ? u : readPhoto(u))).filter(Boolean))];
    if (pictures.length > MAX_PICTURES) throw fail(400, 'TOO_MANY_PICTURES', `A room can have at most ${MAX_PICTURES} pictures.`);
    return pictures;
}

/** The parts of a room that were sent, checked. Nothing sent: nothing in the answer. */
function readDetails(body, current = null) {
    const data = {
        roomType: text(body.roomType, 50, 'The type'),
        floor: whole(body.floor, { min: -10, max: 200 }, 'The floor must be a number.'),
        capacity: whole(body.capacity, { min: 1, max: 50 }, 'Say how many people the room sleeps, from 1 to 50.'),
        bedConfig: text(body.bedConfig, 50, 'The beds'),
        notes: text(body.notes, 500, 'The note'),
        imageUrls: readPictures(body.imageUrls, current?.imageUrls),
        basePriceGhs: parseGhsRate(body.basePriceGhs, 'basePriceGhs'),
        weekendPriceGhs: parseGhsRate(body.weekendPriceGhs, 'weekendPriceGhs'),
        // The room for one day, the guest gone the same day; null: not sold so.
        dayPriceGhs: parseGhsRate(body.dayPriceGhs, 'dayPriceGhs'),
    };
    if (data.capacity === null) throw fail(400, 'INVALID_ROOM', 'Say how many people the room sleeps, from 1 to 50.');
    if (data.roomType === null) throw fail(400, 'INVALID_ROOM', 'Say what type of room it is.');
    if (body.amenities !== undefined) {
        if (body.amenities !== null && !Array.isArray(body.amenities)) throw fail(400, 'INVALID_ROOM', 'Send what the room has as a list.');
        data.amenities = [...new Set((body.amenities || []).map((a) => text(a, 60, 'Each thing the room has')).filter(Boolean))].slice(0, 60);
    }
    return Object.fromEntries(Object.entries(data).filter(([, v]) => v !== undefined));
}

/** The older USDC rate, optional: unknown is stored as 0 and never read as free. */
const usdcRate = (value) => { const n = Number.parseFloat(value); return Number.isFinite(n) && n > 0 ? n : 0; };

async function assertLocation(prisma, businessProfileId, locationId) {
    if (!locationId) return null;
    const location = await prisma.businessLocation.findFirst({ where: { id: String(locationId), businessProfileId }, select: { id: true } });
    if (!location) throw new Error('Location not found for this business.');
    return location.id;
}

function readNumber(value) {
    const roomNumber = text(value, 20, 'The room number');
    if (!roomNumber) throw fail(400, 'ROOM_NUMBER_REQUIRED', 'Give the room a number or a name.');
    return roomNumber;
}

/** One room for one number. A retired room keeps its number: bring it back instead. */
async function assertNumberFree(prisma, { businessProfileId, roomNumber, except = null }) {
    const same = await prisma.hotelRoom.findFirst({
        where: { businessProfileId, roomNumber, ...(except ? { id: { not: except } } : {}) },
        select: { id: true, retiredAt: true },
    });
    if (!same) return;
    if (same.retiredAt) throw fail(409, 'ROOM_RETIRED', `Room ${roomNumber} was taken out of your list. Bring it back instead.`, { roomId: same.id });
    throw fail(409, 'ROOM_NUMBER_TAKEN', `You already have a room ${roomNumber}.`);
}
const numberTaken = (err, roomNumber) => (err?.code === 'P2002' ? fail(409, 'ROOM_NUMBER_TAKEN', `You already have a room ${roomNumber}.`) : err);

// ═══ The list ═══════════════════════════════════════════════════════════════

/** A closure as people say it: the first and the last closed day. */
const blockView = (b) => ({ id: b.id, firstDay: dayText(b.startDate), lastDay: dayText(addUtcDays(b.endDate, -1)), reason: b.reason || null });

/** Closures not over yet, soonest first; for a room's `roomBlocks`. */
const blocksFrom = (day) => ({ where: { endDate: { gt: day } }, orderBy: { startDate: 'asc' } });

/** The stay asked about: `day` for a day stay, or `from` and `to`; or null. */
async function readStay(prisma, businessProfileId, { from, to, day, guests }, now) {
    if (!from && !to && !day) return null;
    const people = guests == null || guests === '' ? null : Number(guests);
    if (people !== null && !Number.isInteger(people)) throw fail(400, 'INVALID_GUESTS', 'Say how many guests.');
    if (day) {
        const business = await prisma.businessProfile.findUnique({ where: { id: businessProfileId }, select: DAY_STAY_SETTINGS });
        const { start, end } = readDayStay(business, day, { now });
        return { start, end, dayStay: true, guests: people };
    }
    const start = startOfUtcDay(from);
    const end = startOfUtcDay(to);
    if (!from || !to || !start || !end || end <= start) throw fail(400, 'DATES_INVALID', 'Send a check-in and a later check-out day.');
    return { start, end, dayStay: false, guests: people };
}

/**
 * GET /hotel/rooms — the rooms, with `bookable` by the one rule
 * (hotelRoomAvailability.whyNotBookable): at all, or for from..to (nights) or
 * day (a day stay) when given, where stayPriceGhs is then the whole stay's price. `ready` is about now: a guest
 * can move in. Rooms no longer let are left out unless retired is asked for.
 */
async function listRooms(prisma, businessProfileId, query = {}, now = new Date()) {
    const { status, roomType, floor, locationId, retired } = query;
    const stay = await readStay(prisma, businessProfileId, query, now);
    const where = { businessProfileId };
    if (status) where.status = status;
    if (roomType) where.roomType = roomType;
    if (floor !== undefined && floor !== '') where.floor = whole(floor, { min: -10, max: 200 }, 'The floor must be a number.');
    if (locationId) where.locationId = locationId;
    if (String(retired) === 'only') where.retiredAt = { not: null };
    else if (!['true', '1', 'all'].includes(String(retired))) where.retiredAt = null;

    const rooms = await prisma.hotelRoom.findMany({
        where,
        include: { roomBlocks: blocksFrom(startOfUtcDay(now)) },
        orderBy: [{ floor: 'asc' }, { roomNumber: 'asc' }],
    });
    const [taken, pricing] = stay
        ? await Promise.all([
            takenOver(prisma, { businessProfileId, roomIds: rooms.map((r) => r.id), start: stay.start, end: stay.end, dayStay: stay.dayStay, now }),
            stay.dayStay ? null : loadPricing(prisma, businessProfileId, stay.start, stay.end),
        ])
        : [null, null];
    return rooms.map((room) => {
        const total = pricing ? nightlyGhsTotal(priceNights(pricing, room, stay.start, stay.end)) : stay && dayPriceOf(room);
        const reason = whyNotBookable(room, stay
            ? {
                checkInDay: stay.start, guests: stay.guests, blocked: taken.blocked.has(room.id), booked: taken.booked.has(room.id),
                priced: !stay.dayStay || total !== null, now, dayGuests: taken.dayGuests,
            }
            : { now });
        return {
            ...withBlocks(room),
            retired: Boolean(room.retiredAt),
            ready: room.status === 'AVAILABLE' && !room.currentReservationId,
            bookable: reason === null,
            notBookableReason: reason,
            notBookableText: reasonText(reason, { dayStay: Boolean(stay?.dayStay) }),
            ...(stay ? { stayPriceGhs: total ? total.toFixed(2) : null } : {}),
        };
    });
}

/** A room row with its closures as people say them. */
function withBlocks({ roomBlocks, ...room }) {
    return { ...room, blocks: (roomBlocks || []).map(blockView) };
}

// ═══ Adding and editing ═════════════════════════════════════════════════════

async function createRoom(prisma, { businessProfileId, locationId, description, basePrice, weekendPrice, ...body }) {
    mustHaveBusiness(businessProfileId);
    const details = readDetails({ ...body, notes: body.notes ?? description });
    const roomNumber = readNumber(body.roomNumber);
    const location = await assertLocation(prisma, businessProfileId, locationId);
    await assertNumberFree(prisma, { businessProfileId, roomNumber });
    const weekendUsdc = usdcRate(weekendPrice ?? body.weekendPriceUsdc);
    try {
        return await prisma.hotelRoom.create({
            data: {
                roomType: 'STANDARD',
                ...details,
                businessProfileId,
                locationId: location,
                roomNumber,
                basePriceUsdc: usdcRate(basePrice ?? body.basePriceUsdc),
                ...(weekendUsdc ? { weekendPriceUsdc: weekendUsdc } : {}),
                status: 'AVAILABLE',
            },
        });
    } catch (err) {
        throw numberTaken(err, roomNumber);
    }
}

async function updateRoom(prisma, roomId, data, businessProfileId) {
    mustHaveBusiness(businessProfileId);
    // Its state has its own route: check-in, checkout and housekeeping move it.
    if (data.status !== undefined) throw new Error('Room status cannot be set through generic room updates; use the room status authority.');
    const room = await prisma.hotelRoom.findFirst({ where: { id: String(roomId), businessProfileId }, select: { id: true, imageUrls: true } });
    if (!room) throw noRoom();

    const update = readDetails(data, room);
    if (data.roomNumber !== undefined) {
        update.roomNumber = readNumber(data.roomNumber);
        await assertNumberFree(prisma, { businessProfileId, roomNumber: update.roomNumber, except: room.id });
    }
    const usdc = data.basePrice || data.basePriceUsdc;
    if (usdc) update.basePriceUsdc = usdcRate(usdc);
    if (data.weekendPriceUsdc === null) update.weekendPriceUsdc = null;
    else if (data.weekendPrice || data.weekendPriceUsdc) update.weekendPriceUsdc = usdcRate(data.weekendPrice || data.weekendPriceUsdc);

    // The write itself names the business: another business's room is never touched.
    try {
        const written = await prisma.hotelRoom.updateMany({ where: { id: room.id, businessProfileId }, data: update });
        if (written.count === 0) throw noRoom();
    } catch (err) {
        throw update.roomNumber ? numberTaken(err, update.roomNumber) : err;
    }
    return prisma.hotelRoom.findFirst({ where: { id: room.id, businessProfileId } });
}

/** Rooms startNumber to endNumber, alike. Numbers the hotel has already are left as they are and named in `skipped`. */
async function bulkCreateRooms(prisma, businessProfileId, { startNumber, endNumber, locationId, basePrice, weekendPrice, ...body }) {
    mustHaveBusiness(businessProfileId);
    const start = Number.parseInt(startNumber, 10);
    const end = Number.parseInt(endNumber, 10);
    if (!Number.isInteger(start) || !Number.isInteger(end) || start < 1 || end < start) throw new Error('A valid room number range is required.');
    if (end - start + 1 > 500) throw new Error('Bulk room creation is limited to 500 rooms at a time.');
    const details = readDetails(body);
    const location = await assertLocation(prisma, businessProfileId, locationId);
    const numbers = Array.from({ length: end - start + 1 }, (_, i) => String(start + i));
    const had = await prisma.hotelRoom.findMany({ where: { businessProfileId, roomNumber: { in: numbers } }, select: { roomNumber: true } });
    const skipped = had.map((r) => r.roomNumber);
    const weekendUsdc = usdcRate(weekendPrice);
    const made = await prisma.hotelRoom.createMany({
        data: numbers.filter((n) => !skipped.includes(n)).map((roomNumber) => ({
            roomType: 'STANDARD',
            ...details,
            businessProfileId,
            locationId: location,
            roomNumber,
            basePriceUsdc: usdcRate(basePrice),
            weekendPriceUsdc: weekendUsdc || null,
            status: 'AVAILABLE',
        })),
        skipDuplicates: true,
    });
    return { count: made.count, skipped };
}

// ═══ Letting a room go, and bringing it back ════════════════════════════════

async function bookingsAhead(prisma, { businessProfileId, roomId, now }) {
    return prisma.reservation.count({
        where: {
            businessProfileId, serviceItemId: roomId,
            // A guest who should have left is still in the room.
            OR: [{ status: 'CHECKED_IN' }, { status: { in: ACTIVE_RESERVATION_STATUSES }, endDatetime: { gt: now } }],
        },
    });
}

async function retireRoom(prisma, roomId, businessProfileId, now = new Date()) {
    mustHaveBusiness(businessProfileId);
    const room = await prisma.hotelRoom.findFirst({ where: { id: String(roomId), businessProfileId } });
    if (!room) throw noRoom();
    if (room.retiredAt) return room;
    const ahead = await bookingsAhead(prisma, { businessProfileId, roomId: room.id, now });
    const refuse = (n) => fail(409, 'ROOM_HAS_BOOKINGS', n === 1
        ? `Room ${room.roomNumber} has a booking. Give the guest another room or cancel it first.`
        : `Room ${room.roomNumber} has ${n || 'some'} bookings. Give the guests another room or cancel them first.`, { bookings: n || null });
    if (ahead || room.currentReservationId) throw refuse(ahead || 1);
    try {
        const done = await prisma.hotelRoom.updateMany({
            where: { id: room.id, businessProfileId, retiredAt: null, currentReservationId: null },
            data: { status: 'MAINTENANCE', retiredAt: now },
        });
        if (done.count === 0) throw refuse(0);
    } catch (err) {
        if (isBookingRefusal(err)) throw refuse(0);
        throw err;
    }
    return prisma.hotelRoom.findFirst({ where: { id: room.id, businessProfileId } });
}

async function bringBackRoom(prisma, roomId, businessProfileId) {
    mustHaveBusiness(businessProfileId);
    const where = { id: String(roomId), businessProfileId };
    await prisma.hotelRoom.updateMany({ where: { ...where, retiredAt: { not: null } }, data: { status: 'AVAILABLE', retiredAt: null } });
    const room = await prisma.hotelRoom.findFirst({ where });
    if (!room) throw noRoom();
    return room;
}

// ═══ Days a room is closed ══════════════════════════════════════════════════

/** Body: { startDate, endDate, reason } (or firstDay, lastDay): the last day is counted in. */
async function blockRoom(prisma, roomId, body, businessProfileId, now = new Date()) {
    mustHaveBusiness(businessProfileId);
    const room = await prisma.hotelRoom.findFirst({ where: { id: String(roomId), businessProfileId }, select: { id: true, roomNumber: true } });
    if (!room) throw noRoom();
    const from = body.firstDay ?? body.startDate;
    const until = body.lastDay ?? body.endDate ?? from;
    const first = from ? startOfUtcDay(from) : null;
    const last = until ? startOfUtcDay(until) : null;
    if (!first || !last) throw fail(400, 'DATES_INVALID', 'Choose the first and the last day.');
    if (last < first) throw fail(400, 'DATES_INVALID', 'The last day cannot be before the first.');
    if (last < startOfUtcDay(now)) throw fail(400, 'DATES_PAST', 'Those days have passed.');
    if ((last - first) / 86400000 >= MAX_BLOCK_DAYS) throw fail(400, 'BLOCK_TOO_LONG', 'Close a room for at most two years at a time.');
    const reason = text(body.reason, 255, 'The reason');
    const open = addUtcDays(last, 1);
    const booked = () => fail(409, 'ROOM_HAS_BOOKINGS', `Room ${room.roomNumber} is booked on some of those days. Give the guest another room first.`);
    const standing = await prisma.reservation.findFirst({
        where: { businessProfileId, serviceItemId: room.id, status: { in: ACTIVE_RESERVATION_STATUSES }, startDatetime: { lt: open }, endDatetime: { gt: first } },
        select: { startDatetime: true, endDatetime: true, dayStay: true },
        orderBy: { startDatetime: 'asc' },
    });
    if (standing) {
        const when = standing.dayStay ? `for the day on ${dayWords(standing.startDatetime)}` : `${dayWords(standing.startDatetime)} to ${dayWords(standing.endDatetime)}`;
        throw fail(409, 'ROOM_HAS_BOOKINGS', `Room ${room.roomNumber} is booked ${when}. Give the guest another room first.`);
    }
    try {
        const block = await prisma.hotelRoomBlock.create({ data: { roomId: room.id, startDate: first, endDate: open, reason } });
        return { ...block, ...blockView(block) };
    } catch (err) {
        if (isBookingRefusal(err)) throw booked();
        throw err;
    }
}

async function deleteRoomBlock(prisma, blockId, businessProfileId) {
    mustHaveBusiness(businessProfileId);
    const block = await prisma.hotelRoomBlock.findFirst({ where: { id: String(blockId), room: { businessProfileId } }, select: { id: true } });
    if (!block) throw fail(404, 'BLOCK_NOT_FOUND', 'Room block not found.');
    return prisma.hotelRoomBlock.delete({ where: { id: block.id } });
}

module.exports = {
    listRooms, createRoom, updateRoom, bulkCreateRooms, retireRoom, bringBackRoom,
    blockRoom, deleteRoomBlock, blocksFrom, withBlocks, MAX_PICTURES,
};
