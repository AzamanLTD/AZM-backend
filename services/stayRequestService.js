// services/stayRequestService.js
// =============================================================================
// What a hotel guest asks for during a stay, from the app.
//
//   Requests (towels, a clean, something to fix, something for the room)
//     become housekeeping tasks for the room (HotelHousekeepingTask, with the
//     stay's reservationId), so they land on the housekeeping board and the
//     housekeepers' phones as any other task does. The guest sees each one
//     move: asked, being done, done.
//   One more night (or more)
//     priced by the hotel's own cedi rates for those nights (rate overrides,
//     weekend and base prices, as a booking is). The guest sees the price
//     first and confirms it; a changed price is refused, never charged. The
//     nights go on the room bill and the stay's check-out day moves.
//   Late checkout and early check-in
//     offered by the hotel at its own cedi price and time
//     (businessMeta.stayExtras, set in the business portal). Late checkout
//     goes on the room bill at once; early check-in is asked before arrival
//     and goes on the room bill when it opens at check-in.
//
// Who may ask: the guest who booked, or a companion on the room bill, for
// requests; only the guest who booked for anything that costs money. Money
// goes through the room bill (services/stayFolioService), so it follows its
// switch (GlobalSettings.stayFolioEnabled): with the switch off, requests
// still work and nothing is charged.
//
// Messaging the front desk is the business's one support conversation with
// the guest (services/businessOS/businessDirectMessageService): a guest with
// a stay may open it; staff holding customers.messages answer it in the
// portal's Messages, as any other customer thread.
// =============================================================================
'use strict';

const { Prisma } = require('@prisma/client');
const folio = require('./stayFolioService');
const sharedBills = require('./sharedBillService');
const { startOfUtcDay, addUtcDays, findNightlyRates, nightlyGhsTotal } = require('./hotelPricingService');
const { isOutOfService, findBlock, findOverlappingStay } = require('./hotelRoomAvailability');
const { ghsLineData } = require('./dineInTabMutationService');
const notices = require('./reservationNotices');

const fail = (httpStatus, code, message, extra = {}) =>
    Object.assign(new Error(message), { statusCode: httpStatus, httpStatus, code, ...extra });
const _obj = (v) => (v && typeof v === 'object' && !Array.isArray(v) ? v : {});
const D = (v) => new Prisma.Decimal(String(v));
const money = (v) => D(v).toDecimalPlaces(2, Prisma.Decimal.ROUND_HALF_UP).toFixed(2);

/** What a guest can ask for, and the task each becomes. */
const REQUEST_KINDS = Object.freeze({
    TOWELS: { taskType: 'GUEST_TOWELS', label: 'Fresh towels', priority: 3 },
    HOUSEKEEPING: { taskType: 'GUEST_HOUSEKEEPING', label: 'Clean the room', priority: 4 },
    AMENITY: { taskType: 'GUEST_AMENITY', label: 'Something for the room', priority: 4 },
    MAINTENANCE: { taskType: 'MAINTENANCE', label: 'Something needs fixing', priority: 2 },
});
const KIND_OF_TASK = Object.freeze(Object.fromEntries(Object.entries(REQUEST_KINDS).map(([k, v]) => [v.taskType, k])));
const GUEST_TASK_TYPES = Object.freeze(Object.keys(KIND_OF_TASK));
const OPEN_TASK = Object.freeze(['PENDING', 'IN_PROGRESS']);
const MAX_OPEN_REQUESTS = 10;
const MAX_NOTE = 300;
const MAX_EXTRA_NIGHTS = 14;
const STATUS_WORDS = Object.freeze({
    PENDING: 'Asked', IN_PROGRESS: 'On the way', COMPLETED: 'Done', INSPECTED: 'Done', FAILED: 'Done',
});

const HHMM = /^([01]\d|2[0-3]):([0-5]\d)$/;
const GHS = /^\d{1,7}(\.\d{1,2})?$/;

// ── The hotel's extras ──────────────────────────────────────────────────────

/**
 * The hotel's late-checkout and early check-in offers, as stored
 * (businessMeta.stayExtras). A price is an exact cedi string; a missing price
 * or time means the hotel does not offer it. Never 0: a price of 0 is "not
 * offered", because a free extra is not something to confirm and pay.
 */
function hotelExtras(businessProfile) {
    const x = _obj(_obj(businessProfile && businessProfile.businessMeta).stayExtras);
    const price = (v) => (typeof v === 'string' && GHS.test(v) && D(v).gt(0) ? money(v) : null);
    const time = (v) => (typeof v === 'string' && HHMM.test(v) ? v : null);
    const late = { priceGhs: price(x.lateCheckoutGhs), until: time(x.lateCheckoutUntil) };
    const early = { priceGhs: price(x.earlyCheckInGhs), from: time(x.earlyCheckInFrom) };
    return {
        lateCheckout: late.priceGhs && late.until ? late : null,
        earlyCheckIn: early.priceGhs && early.from ? early : null,
    };
}

/**
 * The hotel sets its offers. Each is a price and a time together, or null to
 * stop offering it. Locks the row: other settings share the JSON.
 */
async function setHotelExtras(prisma, { businessProfileId, lateCheckout, earlyCheckIn, now = new Date() }) {
    const read = (offer, timeKey, what) => {
        if (offer == null) return { priceGhs: null, time: null };
        const p = typeof offer.priceGhs === 'string' ? offer.priceGhs.trim() : null;
        const t = typeof offer[timeKey] === 'string' ? offer[timeKey].trim() : null;
        if (!p || !GHS.test(p) || !D(p).gt(0)) {
            throw fail(400, 'INVALID_PRICE', `The ${what} price is an exact cedi amount above 0, like 150 or 150.50, sent as a string.`);
        }
        if (!t || !HHMM.test(t)) throw fail(400, 'INVALID_TIME', `The ${what} time is a time of day, like 14:00.`);
        return { priceGhs: money(p), time: t };
    };
    const late = read(lateCheckout, 'until', 'late checkout');
    const early = read(earlyCheckIn, 'from', 'early check-in');
    const stored = {
        lateCheckoutGhs: late.priceGhs, lateCheckoutUntil: late.time,
        earlyCheckInGhs: early.priceGhs, earlyCheckInFrom: early.time,
        updatedAt: new Date(now).toISOString(),
    };
    await prisma.$transaction(async (tx) => {
        await tx.$executeRaw`SELECT id FROM "BusinessProfile" WHERE "id" = ${businessProfileId} FOR UPDATE`;
        const business = await tx.businessProfile.findUnique({ where: { id: businessProfileId }, select: { businessMeta: true } });
        if (!business) throw fail(404, 'NOT_FOUND', 'Business not found.');
        await tx.businessProfile.update({
            where: { id: businessProfileId },
            data: { businessMeta: { ..._obj(business.businessMeta), stayExtras: stored } },
        });
    });
    return hotelExtras({ businessMeta: { stayExtras: stored } });
}

async function getHotelExtras(prisma, businessProfileId) {
    const business = await prisma.businessProfile.findUnique({ where: { id: businessProfileId }, select: { businessMeta: true } });
    if (!business) throw fail(404, 'NOT_FOUND', 'Business not found.');
    return hotelExtras(business);
}

// ── Whose stay ──────────────────────────────────────────────────────────────

/** The stay, if this person is its guest (who booked, or on its room bill). */
async function guestStay(client, { reservationId, userId, hostOnly = false }) {
    const stay = await folio.loadStay(client, reservationId);
    if (!stay) throw fail(404, 'RESERVATION_NOT_FOUND', 'Stay not found.');
    const { reservation } = stay;
    let role = reservation.customerId === userId ? 'HOST' : null;
    if (!role) {
        const tab = await client.dineInTab.findUnique({ where: { reservationId: reservation.id }, select: { id: true } });
        if (tab && (await sharedBills.isActiveGuest(client, tab.id, userId))) role = 'GUEST';
    }
    if (!role) throw fail(404, 'RESERVATION_NOT_FOUND', 'Stay not found.');
    if (hostOnly && role !== 'HOST') {
        throw fail(403, 'HOST_ONLY', 'Only the guest who booked can change the stay or what it costs.');
    }
    const business = await client.businessProfile.findUnique({
        where: { id: reservation.businessProfileId },
        select: { id: true, userId: true, businessMeta: true },
    });
    return { ...stay, role, business };
}

const lockStay = (tx, id) => tx.$executeRaw`SELECT id FROM "Reservation" WHERE "id" = ${id} FOR UPDATE`;

/**
 * Before a stay takes more of its room's time (more nights, a later
 * checkout): the stay's row, then the business's booking lock (the key a new
 * booking, a walk-in and the reservation capacity trigger take:
 * services/stayPaymentService, infra/install-reservation-capacity-overlay),
 * then the room's row. A new booking takes the business lock before the
 * room, as here, so it waits behind us and cannot sell the same night in
 * between. The stay comes first because a room move or check-in locks the
 * stay's row and only then (in the capacity trigger) the business lock; the
 * same order here means the two cannot deadlock.
 */
async function lockForMoreTime(tx, { businessProfileId, reservationId, roomId }) {
    const { BOOKING_LOCK_NAMESPACE } = require('./stayPaymentService');
    await lockStay(tx, reservationId);
    await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtextextended(${businessProfileId}::text, ${BOOKING_LOCK_NAMESPACE}::bigint))`;
    if (roomId) await tx.$executeRaw`SELECT id FROM "HotelRoom" WHERE "id" = ${roomId} FOR UPDATE`;
}

function tell(io, businessProfileId, event, payload) {
    try {
        if (io) io.to(`business:${businessProfileId}`).emit(event, payload);
    } catch (_) { /* a missed push is caught up by the board's own refresh */ }
}

// ── Requests ────────────────────────────────────────────────────────────────

function requestView(task) {
    const kind = KIND_OF_TASK[task.taskType] || 'AMENITY';
    return {
        id: task.id,
        kind,
        label: REQUEST_KINDS[kind].label,
        // The guest's own words, kept apart from what staff add later.
        note: task.guestNote || null,
        status: task.status,
        statusLabel: STATUS_WORDS[task.status] || task.status,
        done: !OPEN_TASK.includes(task.status),
        createdAt: task.createdAt,
        startedAt: task.startedAt || null,
        completedAt: task.completedAt || null,
    };
}

/** A finished task's name when a guest asked for it (a repair staff reported is not one), or null. */
function guestAskedFor(task) {
    const kind = task.reservationId ? KIND_OF_TASK[task.taskType] : null;
    if (!kind) return null;
    if (kind === 'MAINTENANCE') return task.guestNote == null ? null : REQUEST_KINDS[kind].label;
    const { label } = REQUEST_KINDS[kind];
    return task.guestNote || String(task.description || '').startsWith(label) ? label : null;
}

// The board shows the task's description (label, the guest's words, who
// asked); staff may add to it. The guest is only ever shown guestNote, their
// own words, so nothing staff write reaches the guest.
const NOTE_SEP = ' — ';

// Staff also report repairs against an occupied room. Their tasks must
// neither appear in the guest history nor suppress a guest's own request.
// Filter before pagination so internal reports cannot bury guest requests.
function guestTasks(reservation) {
    return {
        reservationId: reservation.id,
        businessProfileId: reservation.businessProfileId,
        OR: [
            { taskType: { in: GUEST_TASK_TYPES.filter(type => type !== 'MAINTENANCE') } },
            { taskType: 'MAINTENANCE', guestNote: { not: null } },
        ],
    };
}

async function listRequests(prisma, { reservationId, userId }) {
    const { reservation } = await guestStay(prisma, { reservationId, userId });
    const tasks = await prisma.hotelHousekeepingTask.findMany({
        where: guestTasks(reservation),
        orderBy: { createdAt: 'desc' },
        take: 50,
    });
    return tasks.map((t) => requestView(t));
}

/**
 * POST /api/stays/:reservationId/requests { kind, note } — a checked-in guest
 * asks the hotel. The same kind asked again while the first is still open
 * answers the open one (a double tap is one request).
 */
async function createRequest(prisma, { reservationId, userId, username = null, kind, note = null, io = null, app = null }) {
    const k = typeof kind === 'string' ? kind.trim().toUpperCase() : '';
    const spec = REQUEST_KINDS[k];
    if (!spec) throw fail(400, 'INVALID_KIND', `Ask for one of: ${Object.keys(REQUEST_KINDS).join(', ')}.`);
    const words = note == null ? '' : String(note).replace(/\s+/g, ' ').trim();
    if (words.length > MAX_NOTE) throw fail(400, 'NOTE_TOO_LONG', `Keep it under ${MAX_NOTE} characters.`);
    if (k === 'AMENITY' && !words) throw fail(400, 'NOTE_REQUIRED', 'Say what you would like brought to the room.');

    const result = await prisma.$transaction(async (tx) => {
        // Authorise before taking a lock, then check again after waiting for
        // checkout, a desk reassignment or a move. A fault in the old room
        // must not turn into a repair request for the new room.
        const first = await guestStay(tx, { reservationId, userId });
        await lockStay(tx, first.reservation.id);
        const { reservation, room } = await guestStay(tx, { reservationId, userId });
        if (reservation.status !== 'CHECKED_IN') {
            throw fail(409, 'STAY_NOT_CHECKED_IN', 'Requests open when you have checked in.');
        }
        if (!room) throw fail(409, 'NO_ROOM', 'The hotel has not given this stay a room yet. Ask the front desk.');
        if (first.room?.id !== room.id) {
            throw fail(409, 'STAY_CHANGED', 'Your room changed. Check your room before asking again.');
        }
        const open = await tx.hotelHousekeepingTask.findMany({
            where: { ...guestTasks(reservation), roomId: room.id, status: { in: OPEN_TASK } },
        });
        const same = open.find((t) => t.taskType === spec.taskType && (t.guestNote || '') === words);
        if (same) return { task: same, duplicate: true, reservation };
        if (open.length >= MAX_OPEN_REQUESTS) {
            throw fail(429, 'TOO_MANY_REQUESTS', 'You have many requests waiting. The hotel will get to them; you can also message the front desk.');
        }
        const who = username ? ` · asked by ${username}` : '';
        const description = `${spec.label}${words ? `${NOTE_SEP}${words}` : ''}${who}`.slice(0, 500);
        const task = await tx.hotelHousekeepingTask.create({
            data: {
                businessProfileId: reservation.businessProfileId,
                roomId: room.id,
                taskType: spec.taskType,
                priority: spec.priority,
                description,
                // Staff repairs have a null guestNote. Keep an explicit empty
                // note for guest repairs so free text cannot establish origin.
                guestNote: k === 'MAINTENANCE' ? words : words || null,
                reservationId: reservation.id,
            },
        });
        return { task, duplicate: false, reservation, room };
    });
    if (!result.duplicate) {
        // Staff at other outlets may share this channel. The authorised
        // board fetches the details for the current outlet.
        tell(io, result.reservation.businessProfileId, 'hotel:guest_request', { refresh: true });
        if (app) {
            await notices.guestAsked(app, result.reservation.id, {
                request: requestView(result.task), roomNumber: result.room?.roomNumber ?? null, askedBy: userId,
            });
        }
    }
    return { request: requestView(result.task), duplicate: result.duplicate };
}

// ── Money on the room bill ──────────────────────────────────────────────────

/** Adds one hotel line to the stay's open room bill, inside the caller's transaction. */
async function postHotelLine(tx, { reservation, room, business, name, priceGhs, actorId }) {
    const tab = await folio.ensureRoomBill(tx, { reservation, room, actorId: business?.userId ?? actorId });
    await sharedBills.lockTabRow(tx, tab.id);
    const locked = await tx.dineInTab.findUnique({ where: { id: tab.id } });
    if (locked.status !== 'OPEN') {
        throw fail(409, 'BILL_CLOSED', 'The room bill has been brought already. Ask the front desk.');
    }
    const pesewas = BigInt(D(priceGhs).times(100).toFixed(0));
    const item = await tx.dineInTabItem.create({
        data: {
            dineInTabId: tab.id,
            productId: null,
            name: String(name).slice(0, 200),
            quantity: 1,
            ...ghsLineData(pesewas, 1),
            addedBy: business?.userId ?? actorId,
        },
    });
    return { tab, item };
}

const dayLabel = (d) => new Date(d).toLocaleDateString('en-GB', { weekday: 'short', day: 'numeric', month: 'short', timeZone: 'UTC' });

function readNights(nights) {
    const n = Number(nights ?? 1);
    if (!Number.isInteger(n) || n < 1 || n > MAX_EXTRA_NIGHTS) {
        throw fail(400, 'INVALID_NIGHTS', `Extend by 1 to ${MAX_EXTRA_NIGHTS} nights.`);
    }
    return n;
}

/** The price and whether the room is free for `n` more nights, read inside `client`. */
async function quoteNights(client, { reservation, room, nights }) {
    const fullRoom = await client.hotelRoom.findUnique({ where: { id: room.id } });
    const from = new Date(reservation.endDatetime);
    const to = addUtcDays(from, nights);
    const nightly = await findNightlyRates(client, fullRoom, startOfUtcDay(from), startOfUtcDay(to));
    const total = nightlyGhsTotal(nightly);
    let unavailable = null;
    if (isOutOfService(fullRoom)) unavailable = 'The room is out of service for those nights.';
    else if (await findBlock(client, room.id, from, to)) unavailable = 'The room is closed for those nights.';
    // The whole stay as it would be: the guest is in the room between now and
    // then, so nobody can have it for the day on what is now their last day.
    else if (await findOverlappingStay(client, {
        businessProfileId: reservation.businessProfileId, roomId: room.id, start: reservation.startDatetime, end: to, except: reservation.id,
    })) {
        unavailable = 'Another guest has the room booked for those nights.';
    }
    return {
        nights,
        from: from.toISOString(),
        to: to.toISOString(),
        nightly: nightly.map((n) => ({ date: n.date, priceGhs: n.priceGhs })),
        totalGhs: total ? money(total) : null,
        available: !unavailable,
        reason: unavailable || (total ? null : 'The hotel has not priced these nights in cedis yet. Ask the front desk.'),
    };
}

const DAY_STAY_WORDS = 'A day stay ends the same day. To stay longer or the night, ask the front desk.';

/** More nights, late checkout and early check-in belong to a night stay. */
function assertNightStay(reservation) {
    if (reservation.dayStay) throw fail(409, 'DAY_STAY_NO_EXTRAS', DAY_STAY_WORDS);
}

const LATE_TAKEN_WORDS = 'You have late checkout on your last day. To stay longer, ask the front desk: they can move it to your new last day.';

/**
 * A stay with late checkout taken is not extended in the app: the late
 * checkout was bought for the last day, and extending would leave it (and
 * its charge) on a day that is no longer the checkout. The front desk can
 * extend and move it by hand.
 */
function assertNoLateCheckout(reservation) {
    if (_obj(reservation.metadata).lateCheckout) throw fail(409, 'LATE_CHECKOUT_TAKEN', LATE_TAKEN_WORDS);
}

async function assertCanCharge(client, reservation) {
    if (reservation.status !== 'CHECKED_IN') {
        throw fail(409, 'STAY_NOT_CHECKED_IN', 'This can be added once you have checked in.');
    }
    if (!(await folio.isEnabled(client, reservation.businessProfileId))) {
        throw fail(403, 'STAY_FOLIO_DISABLED', 'The hotel cannot charge this in the app yet. Ask the front desk.');
    }
}

/** GET /api/stays/:reservationId/extension?nights=1 — the price of staying on. */
async function quoteExtension(prisma, { reservationId, userId, nights }) {
    const n = readNights(nights);
    const { reservation, room } = await guestStay(prisma, { reservationId, userId, hostOnly: true });
    assertNightStay(reservation);
    await assertCanCharge(prisma, reservation);
    if (!room) throw fail(409, 'NO_ROOM', 'The hotel has not given this stay a room yet. Ask the front desk.');
    assertNoLateCheckout(reservation);
    return quoteNights(prisma, { reservation, room, nights: n });
}

/**
 * POST /api/stays/:reservationId/extension { nights, totalGhs } — the guest
 * stays on. The price they saw must still be the price; the nights go on the
 * room bill and the stay ends later.
 */
async function extendStay(prisma, { reservationId, userId, nights, totalGhs, from, io = null }) {
    const n = readNights(nights);
    const seen = typeof totalGhs === 'string' && GHS.test(totalGhs.trim()) ? money(totalGhs.trim()) : null;
    if (!seen) throw fail(400, 'PRICE_REQUIRED', 'Send the price you were shown (totalGhs), as a string.');
    // The quote's first night: the stay must still end where it did when the
    // guest saw the price. A second tap, or a retry after the first went
    // through, finds the stay already longer and is refused, not charged.
    const seenFrom = typeof from === 'string' && from.length <= 40 ? new Date(from) : null;
    if (!seenFrom || Number.isNaN(seenFrom.getTime())) {
        throw fail(400, 'QUOTE_REQUIRED', 'Send the quote you were shown (from, the first extra night).');
    }
    const done = await prisma.$transaction(async (tx) => {
        const first = await guestStay(tx, { reservationId, userId, hostOnly: true });
        await lockForMoreTime(tx, { businessProfileId: first.reservation.businessProfileId, reservationId: first.reservation.id, roomId: first.room?.id });
        const { reservation, room, business } = await guestStay(tx, { reservationId, userId, hostOnly: true });
        assertNightStay(reservation);
        await assertCanCharge(tx, reservation);
        if (!room) throw fail(409, 'NO_ROOM', 'The hotel has not given this stay a room yet. Ask the front desk.');
        assertNoLateCheckout(reservation);
        if (new Date(reservation.endDatetime).getTime() !== seenFrom.getTime()) {
            const fresh = await quoteNights(tx, { reservation, room, nights: n });
            throw fail(409, 'STAY_CHANGED', `Your stay now ends ${dayLabel(reservation.endDatetime)}. Look at the price for the nights after that before you confirm.`, { quote: fresh });
        }
        const quote = await quoteNights(tx, { reservation, room, nights: n });
        if (!quote.available || !quote.totalGhs) throw fail(409, quote.available ? 'PRICE_UNKNOWN' : 'ROOM_NOT_FREE', quote.reason, { quote });
        if (quote.totalGhs !== seen) {
            throw fail(409, 'PRICE_CHANGED', 'The price has changed. Look at the new price before you confirm.', { quote });
        }
        // The bill opens (with the nights booked so far) before the stay is
        // made longer, so its first line still counts the original nights.
        const name = `${folio.roomLabel(room)} · ${n === 1 ? '1 more night' : `${n} more nights`} from ${dayLabel(quote.from)}`;
        const { tab } = await postHotelLine(tx, { reservation, room, business, name, priceGhs: quote.totalGhs, actorId: userId });
        // Read again: opening the bill may have posted an early check-in and
        // marked it on the stay.
        const meta = _obj((await tx.reservation.findUnique({ where: { id: reservation.id }, select: { metadata: true } })).metadata);
        const extensions = Array.isArray(meta.extensions) ? meta.extensions : [];
        const updated = await tx.reservation.update({
            where: { id: reservation.id },
            data: {
                endDatetime: new Date(quote.to),
                metadata: {
                    ...meta,
                    extensions: [...extensions, { nights: n, from: quote.from, to: quote.to, totalGhs: quote.totalGhs, at: new Date().toISOString(), by: userId }],
                },
            },
        });
        await tx.hotelRoom.updateMany({
            where: { id: room.id, currentReservationId: reservation.id },
            data: { checkoutDueAt: new Date(quote.to) },
        });
        return { quote, tabId: tab.id, reservation: updated };
    });
    await folio.announceBillChange(prisma, io, { tabId: done.tabId });
    tell(io, done.reservation.businessProfileId, 'hotel:stay_extended', { reservationId: done.reservation.id, to: done.quote.to });
    return { endDatetime: done.reservation.endDatetime, charged: done.quote };
}

/** The moment `hhmm` (Ghana time, UTC) on the day of `day`. */
function atTime(day, hhmm) {
    const [h, m] = hhmm.split(':').map(Number);
    const d = startOfUtcDay(day);
    d.setUTCHours(h, m, 0, 0);
    return d;
}

/** Another stay in the same room that starts on `day`: the room is needed. */
const nextStayThatDay = (client, { reservation, roomId, day }) => client.reservation.findFirst({
    where: {
        id: { not: reservation.id },
        businessProfileId: reservation.businessProfileId,
        serviceItemId: roomId,
        status: { in: ['PENDING', 'CONFIRMED', 'CHECKED_IN'] },
        startDatetime: { gte: startOfUtcDay(day), lt: addUtcDays(startOfUtcDay(day), 1) },
    },
    select: { id: true },
});

/** A stay in the same room that ends on `day`: the room is still being turned round. */
const stayLeavingThatDay = (client, { reservation, roomId, day }) => client.reservation.findFirst({
    where: {
        id: { not: reservation.id },
        businessProfileId: reservation.businessProfileId,
        serviceItemId: roomId,
        status: { in: ['CONFIRMED', 'CHECKED_IN'] },
        endDatetime: { gte: startOfUtcDay(day), lt: addUtcDays(startOfUtcDay(day), 1) },
    },
    select: { id: true },
});

/**
 * GET /api/stays/:reservationId/extras — what the guest can add now: the
 * hotel's late checkout and early check-in, with whether each is taken or
 * possible, and whether the stay can be extended in the app.
 */
async function stayExtras(prisma, { reservationId, userId }) {
    const { reservation, room, role, business } = await guestStay(prisma, { reservationId, userId });
    const offers = reservation.dayStay ? {} : hotelExtras(business);
    const meta = _obj(reservation.metadata);
    const charging = await folio.isEnabled(prisma, reservation.businessProfileId);
    const host = role === 'HOST';
    const late = offers.lateCheckout;
    const early = offers.earlyCheckIn;
    let lateBlocked = null;
    if (late && room && reservation.status === 'CHECKED_IN' && !meta.lateCheckout) {
        if (await nextStayThatDay(prisma, { reservation, roomId: room.id, day: reservation.endDatetime })) lateBlocked = 'The room is needed for the next guest that day.';
    }
    let earlyBlocked = null;
    if (early && room && reservation.status === 'CONFIRMED' && !meta.earlyCheckIn) {
        if (await stayLeavingThatDay(prisma, { reservation, roomId: room.id, day: reservation.startDatetime })) earlyBlocked = 'The room is still being got ready that morning.';
    }
    return {
        role,
        charging,
        extend: {
            possible: host && charging && reservation.status === 'CHECKED_IN' && Boolean(room) && !meta.lateCheckout && !reservation.dayStay,
            maxNights: MAX_EXTRA_NIGHTS,
            reason: reservation.dayStay ? DAY_STAY_WORDS : meta.lateCheckout ? LATE_TAKEN_WORDS : null,
        },
        lateCheckout: late ? {
            priceGhs: late.priceGhs,
            until: late.until,
            taken: meta.lateCheckout ? { until: meta.lateCheckout.until, priceGhs: meta.lateCheckout.priceGhs } : null,
            possible: host && charging && reservation.status === 'CHECKED_IN' && Boolean(room) && !meta.lateCheckout && !lateBlocked,
            reason: lateBlocked,
        } : null,
        earlyCheckIn: early ? {
            priceGhs: early.priceGhs,
            from: early.from,
            taken: meta.earlyCheckIn ? { from: meta.earlyCheckIn.from, priceGhs: meta.earlyCheckIn.priceGhs, status: meta.earlyCheckIn.status } : null,
            possible: host && charging && reservation.status === 'CONFIRMED' && Boolean(room) && !meta.earlyCheckIn && !earlyBlocked,
            reason: earlyBlocked,
        } : null,
    };
}

/**
 * POST /api/stays/:reservationId/late-checkout { priceGhs } — the guest who
 * booked takes the hotel's late checkout at the price they saw. It goes on
 * the room bill; the room is due out later that day.
 */
async function takeLateCheckout(prisma, { reservationId, userId, priceGhs, io = null }) {
    const seen = typeof priceGhs === 'string' && GHS.test(priceGhs.trim()) ? money(priceGhs.trim()) : null;
    if (!seen) throw fail(400, 'PRICE_REQUIRED', 'Send the price you were shown (priceGhs), as a string.');
    const done = await prisma.$transaction(async (tx) => {
        const first = await guestStay(tx, { reservationId, userId, hostOnly: true });
        await lockForMoreTime(tx, { businessProfileId: first.reservation.businessProfileId, reservationId: first.reservation.id, roomId: first.room?.id });
        const { reservation, room, business } = await guestStay(tx, { reservationId, userId, hostOnly: true });
        assertNightStay(reservation);
        await assertCanCharge(tx, reservation);
        if (!room) throw fail(409, 'NO_ROOM', 'The hotel has not given this stay a room yet. Ask the front desk.');
        const offer = hotelExtras(business).lateCheckout;
        if (!offer) throw fail(409, 'NOT_OFFERED', 'This hotel does not offer late checkout in the app. Ask the front desk.');
        const meta = _obj(reservation.metadata);
        if (meta.lateCheckout) throw fail(409, 'ALREADY_TAKEN', `You have late checkout until ${meta.lateCheckout.until} already.`);
        if (offer.priceGhs !== seen) throw fail(409, 'PRICE_CHANGED', 'The price has changed. Look at the new price before you confirm.', { offer });
        if (await nextStayThatDay(tx, { reservation, roomId: room.id, day: reservation.endDatetime })) {
            throw fail(409, 'ROOM_NEEDED', 'The room is needed for the next guest that day. Ask the front desk.');
        }
        const { tab } = await postHotelLine(tx, { reservation, room, business, name: `Late checkout until ${offer.until}`, priceGhs: offer.priceGhs, actorId: userId });
        const due = atTime(reservation.endDatetime, offer.until);
        // Read again: opening the bill may have marked an early check-in.
        const fresh = _obj((await tx.reservation.findUnique({ where: { id: reservation.id }, select: { metadata: true } })).metadata);
        await tx.reservation.update({
            where: { id: reservation.id },
            data: { metadata: { ...fresh, lateCheckout: { until: offer.until, priceGhs: offer.priceGhs, at: new Date().toISOString(), by: userId } } },
        });
        await tx.hotelRoom.updateMany({ where: { id: room.id, currentReservationId: reservation.id }, data: { checkoutDueAt: due } });
        return { tabId: tab.id, offer, due, businessProfileId: reservation.businessProfileId, reservationId: reservation.id };
    });
    await folio.announceBillChange(prisma, io, { tabId: done.tabId });
    tell(io, done.businessProfileId, 'hotel:late_checkout', { reservationId: done.reservationId, until: done.offer.until });
    return { until: done.offer.until, priceGhs: done.offer.priceGhs, checkoutDueAt: done.due };
}

/**
 * POST /api/stays/:reservationId/early-check-in { priceGhs } — before
 * arriving, the guest who booked asks to check in early at the hotel's
 * price. It is kept on the stay for the front desk, and goes on the room
 * bill when the bill opens at check-in.
 */
async function askEarlyCheckIn(prisma, { reservationId, userId, priceGhs, io = null }) {
    const seen = typeof priceGhs === 'string' && GHS.test(priceGhs.trim()) ? money(priceGhs.trim()) : null;
    if (!seen) throw fail(400, 'PRICE_REQUIRED', 'Send the price you were shown (priceGhs), as a string.');
    if (!(await folio.isEnabledForStay(prisma, reservationId))) {
        throw fail(403, 'STAY_FOLIO_DISABLED', 'The hotel cannot charge this in the app yet. Ask the front desk.');
    }
    const done = await prisma.$transaction(async (tx) => {
        const first = await guestStay(tx, { reservationId, userId, hostOnly: true });
        await lockStay(tx, first.reservation.id);
        const { reservation, room, business } = await guestStay(tx, { reservationId, userId, hostOnly: true });
        assertNightStay(reservation);
        if (reservation.status !== 'CONFIRMED') throw fail(409, 'NOT_BEFORE_ARRIVAL', 'Early check-in is asked before you arrive.');
        if (!room) throw fail(409, 'NO_ROOM', 'The hotel has not given this stay a room yet. Ask the front desk.');
        const offer = hotelExtras(business).earlyCheckIn;
        if (!offer) throw fail(409, 'NOT_OFFERED', 'This hotel does not offer early check-in in the app. Ask the front desk.');
        const meta = _obj(reservation.metadata);
        if (meta.earlyCheckIn) throw fail(409, 'ALREADY_TAKEN', `You have asked to check in from ${meta.earlyCheckIn.from} already.`);
        if (offer.priceGhs !== seen) throw fail(409, 'PRICE_CHANGED', 'The price has changed. Look at the new price before you confirm.', { offer });
        if (await stayLeavingThatDay(tx, { reservation, roomId: room.id, day: reservation.startDatetime })) {
            throw fail(409, 'ROOM_NEEDED', 'The room is still being got ready that morning. Ask the front desk.');
        }
        const early = { from: offer.from, priceGhs: offer.priceGhs, status: 'REQUESTED', at: new Date().toISOString(), by: userId };
        await tx.reservation.update({ where: { id: reservation.id }, data: { metadata: { ...meta, earlyCheckIn: early } } });
        return { early, businessProfileId: reservation.businessProfileId, reservationId: reservation.id };
    });
    tell(io, done.businessProfileId, 'hotel:early_check_in', { reservationId: done.reservationId, from: done.early.from });
    return { from: done.early.from, priceGhs: done.early.priceGhs, status: done.early.status };
}

// ── The front desk ──────────────────────────────────────────────────────────

const TALKING_STAYS = Object.freeze(['PENDING', 'CONFIRMED', 'CHECKED_IN', 'CHECKED_OUT', 'COMPLETED']);

async function frontDeskStay(prisma, { reservationId, userId }) {
    const stay = await guestStay(prisma, { reservationId, userId });
    if (!TALKING_STAYS.includes(stay.reservation.status)) {
        throw fail(409, 'STAY_CLOSED', 'This stay was cancelled. Message the hotel from its page.');
    }
    return stay;
}

/** GET /api/stays/:reservationId/front-desk — the conversation with the hotel. */
async function frontDeskThread(prisma, { reservationId, userId, service }) {
    const { business } = await frontDeskStay(prisma, { reservationId, userId });
    const { messages } = await service.thread({ user: { id: userId }, businessId: business.id, userId });
    return { businessProfileId: business.id, messages };
}

/** POST /api/stays/:reservationId/front-desk { text } — the guest writes to the hotel. */
async function messageFrontDesk(prisma, { reservationId, userId, text, service }) {
    const { business } = await frontDeskStay(prisma, { reservationId, userId });
    const message = await service.guestOpensThread({ user: { id: userId }, businessProfileId: business.id, ownerId: business.userId, text });
    return { businessProfileId: business.id, message };
}

module.exports = {
    lockForMoreTime,
    REQUEST_KINDS,
    GUEST_TASK_TYPES,
    guestAskedFor,
    MAX_OPEN_REQUESTS,
    hotelExtras,
    getHotelExtras,
    setHotelExtras,
    listRequests,
    createRequest,
    quoteExtension,
    extendStay,
    stayExtras,
    takeLateCheckout,
    askEarlyCheckIn,
    frontDeskThread,
    messageFrontDesk,
};
