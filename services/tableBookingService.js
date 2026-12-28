// services/tableBookingService.js
// =============================================================================
// Booking a table (2026-12-08).
//
//   slots      — the times a party of N can still book on a day: inside the
//                restaurant's opening hours (AvailabilityRule, general rules
//                only), each with a free table that seats the party for the
//                whole booking, and under the rule's maxBookingsPerSlot.
//   book       — the server picks the table: the smallest free table with
//                enough seats. Every booking of a business is decided under
//                one transaction-scoped advisory lock, so two guests can never
//                be given the same table for overlapping times.
//   confirm    — staff say they expect the guest. The table is held from the
//                moment of booking, confirmed or not. The guest is told once.
//   arrive     — staff seat the party: a cedi tab opens at the booked table
//                (or another free one staff choose), with the party size, and
//                the booking points to it.
//   waitlist   — a guest joins the restaurant's waitlist from the app and sees
//                their place; staff seat them or call them ("your table is
//                ready") from the waitlist, and the call reaches the guest.
//
// Who is told: the restaurant, of a booking a guest made or cancelled; the
// guest, when staff confirm or cancel it (tellBooked, tellCancelledByGuest,
// tellGuest). The controller calls these after the answer is saved.
//
// Times are UTC; Ghana keeps GMT all year, so opening hours ("12:00") read
// as UTC. A table without a seat count (metadata.seats) is taken to seat
// DEFAULT_SEATS. No money moves here: a booking holds no deposit.
// =============================================================================
'use strict';

const crypto = require('crypto');
const live = require('../src/sockets/liveChannels');
const logger = require('../src/config/logger');
const { testingTag } = require('./testingBusiness');
const { notOver } = require('./tableState');
const { tellBusiness, tellPerson } = require('./tellBusiness');
const { personName } = require('./names/personName');

const BOOKING_MINUTES = 90;      // how long a booking holds its table
const DEFAULT_STEP = 30;         // minutes between slots when a rule says none
const DEFAULT_SEATS = 4;         // a table without a seat count
const DEFAULT_HOURS = Object.freeze({ startTime: '12:00', endTime: '22:00' });
const LEAD_MINUTES = 15;         // the soonest a guest can book from now
const MAX_DAYS_AHEAD = 60;
const MAX_PARTY = 99;
const MAX_UPCOMING_PER_GUEST = 3;
const HOLDING = Object.freeze(['BOOKED', 'SEATED']);

const fail = (code, message, statusCode = 400, extra = {}) => Object.assign(new Error(message), { code, statusCode, ...extra });

const seatsOf = (table) => {
    const s = table?.metadata?.seats;
    return Number.isInteger(s) && s > 0 ? s : DEFAULT_SEATS;
};

const minutesOf = (hhmm) => {
    const m = /^(\d{1,2}):(\d{2})$/.exec(String(hhmm || ''));
    if (!m) return null;
    const v = Number(m[1]) * 60 + Number(m[2]);
    return v >= 0 && v <= 24 * 60 ? v : null;
};

function parseDay(date) {
    const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(String(date || ''));
    if (!m) throw fail('INVALID_DATE', 'The day must be a date like 2026-12-24.', 422);
    const day = new Date(Date.UTC(Number(m[1]), Number(m[2]) - 1, Number(m[3])));
    if (Number.isNaN(day.getTime()) || day.toISOString().slice(0, 10) !== date) {
        throw fail('INVALID_DATE', 'The day must be a date like 2026-12-24.', 422);
    }
    return day;
}

function checkParty(partySize) {
    if (!Number.isInteger(partySize) || partySize < 1 || partySize > MAX_PARTY) {
        throw fail('INVALID_PARTY_SIZE', `A party is 1 to ${MAX_PARTY} people.`, 422);
    }
}

const overlaps = (aStart, aEnd, bStart, bEnd) => aStart < bEnd && bStart < aEnd;

/** The opening windows for a day: [{ start, end, step, max }] in UTC Dates. */
function windowsFor(day, rules) {
    const dow = day.getUTCDay();
    const general = (rules || []).filter((r) => r.isActive !== false && !r.serviceItemId
        && (!Array.isArray(r.dayOfWeek) || r.dayOfWeek.length === 0 || r.dayOfWeek.includes(dow)));
    // A business that set general opening hours is closed on a day none of
    // them covers; one that set none gets DEFAULT_HOURS (and says so).
    const anyGeneral = (rules || []).some((r) => r.isActive !== false && !r.serviceItemId);
    const source = general.length ? general : anyGeneral ? [] : [DEFAULT_HOURS];
    const out = [];
    for (const r of source) {
        const a = minutesOf(r.startTime);
        const b = minutesOf(r.endTime);
        if (a == null || b == null || b <= a) continue;
        out.push({
            start: new Date(day.getTime() + a * 60000),
            end: new Date(day.getTime() + b * 60000),
            step: Number.isInteger(r.slotDurationMins) && r.slotDurationMins >= 15 ? r.slotDurationMins : DEFAULT_STEP,
            max: Number.isInteger(r.maxBookingsPerSlot) && r.maxBookingsPerSlot > 0 && r.slotDurationMins ? r.maxBookingsPerSlot : null,
        });
    }
    return { windows: out, defaultHours: !anyGeneral };
}

/**
 * Pure: the free table for a party over [start, end), or null. The smallest
 * table that seats the party; ties by label. `busy` is the bookings holding
 * tables; `openTableIds` are tables with a tab open now (taken until it
 * closes, for times starting before `until`).
 */
function pickTable({ tables, busy, partySize, start, end, openTableIds = new Set(), openUntil = null, except = null }) {
    const fits = tables
        .filter((t) => seatsOf(t) >= partySize)
        .filter((t) => !(openUntil && start < openUntil && openTableIds.has(t.id)))
        .filter((t) => !busy.some((b) => b.id !== except && b.tableId === t.id && overlaps(start, end, new Date(b.startsAt), new Date(b.endsAt))))
        .sort((a, b) => seatsOf(a) - seatsOf(b) || String(a.label).localeCompare(String(b.label)));
    return fits[0] || null;
}

/** Pure: the slots of one day. */
function slotsFor({ day, rules, tables, busy, partySize, now = new Date(), openTableIds = new Set() }) {
    const { windows, defaultHours } = windowsFor(day, rules);
    const soonest = new Date(now.getTime() + LEAD_MINUTES * 60000);
    const openUntil = new Date(now.getTime() + BOOKING_MINUTES * 60000);
    const slots = [];
    for (const w of windows) {
        for (let t = w.start.getTime(); t + BOOKING_MINUTES * 60000 <= w.end.getTime(); t += w.step * 60000) {
            const start = new Date(t);
            if (start < soonest) continue;
            const end = new Date(t + BOOKING_MINUTES * 60000);
            const startingHere = busy.filter((b) => new Date(b.startsAt).getTime() === t).length;
            const full = w.max != null && startingHere >= w.max;
            const table = full ? null : pickTable({ tables, busy, partySize, start, end, openTableIds, openUntil });
            slots.push({ startsAt: start.toISOString(), endsAt: end.toISOString(), available: !!table });
        }
    }
    slots.sort((a, b) => a.startsAt.localeCompare(b.startsAt));
    return { slots, defaultHours };
}

async function businessFor(prisma, bizId) {
    if (!bizId || typeof bizId !== 'string') throw fail('BUSINESS_REQUIRED', 'Which restaurant?', 400);
    const biz = await prisma.businessProfile.findFirst({
        where: { OR: [{ id: bizId }, { bizId }] },
        select: { id: true, bizId: true, businessName: true, isTesting: true, acceptsReservations: true, userId: true },
    });
    if (!biz) throw fail('BUSINESS_NOT_FOUND', 'Restaurant not found.', 404);
    return biz;
}

async function floorOf(db, businessProfileId, locationId = null) {
    return db.businessTable.findMany({
        where: { isActive: true, location: { businessProfileId }, ...(locationId ? { locationId } : {}) },
        select: { id: true, label: true, locationId: true, metadata: true },
    });
}

async function busyBetween(db, businessProfileId, from, to) {
    return db.tableBooking.findMany({
        where: { businessProfileId, status: { in: [...HOLDING] }, startsAt: { lt: to }, endsAt: { gt: from } },
        select: { id: true, tableId: true, startsAt: true, endsAt: true },
    });
}

async function openTableIds(db, businessProfileId) {
    const tabs = await db.dineInTab.findMany({
        where: { businessProfileId, status: notOver(), tableId: { not: null } },
        select: { tableId: true },
    });
    return new Set(tabs.map((t) => t.tableId));
}

async function readSlots(prisma, { bizId, date, partySize, locationId = null, now = new Date() }) {
    const biz = await businessFor(prisma, bizId);
    if (!biz.acceptsReservations) throw fail('BOOKINGS_OFF', `${biz.businessName} is not taking table bookings.`, 409);
    checkParty(partySize);
    const day = parseDay(date);
    const today = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate()));
    if (day < today) throw fail('INVALID_DATE', 'That day has passed.', 422);
    if (day.getTime() - today.getTime() > MAX_DAYS_AHEAD * 86400000) throw fail('INVALID_DATE', `Bookings open ${MAX_DAYS_AHEAD} days ahead.`, 422);

    const [rules, tables] = await Promise.all([
        prisma.availabilityRule.findMany({ where: { businessProfileId: biz.id, isActive: true, ...(locationId ? { OR: [{ locationId }, { locationId: null }] } : {}) } }),
        floorOf(prisma, biz.id, locationId),
    ]);
    const dayEnd = new Date(day.getTime() + 86400000 + BOOKING_MINUTES * 60000);
    const busy = await busyBetween(prisma, biz.id, day, dayEnd);
    const open = await openTableIds(prisma, biz.id);
    const largest = tables.reduce((m, t) => Math.max(m, seatsOf(t)), 0);
    const { slots, defaultHours } = slotsFor({ day, rules, tables, busy, partySize, now, openTableIds: open });
    return {
        business: { id: biz.id, bizId: biz.bizId, name: biz.businessName, ...testingTag(biz) },
        date,
        partySize,
        bookingMinutes: BOOKING_MINUTES,
        largestTable: largest || null,
        tooLarge: tables.length > 0 && partySize > largest,
        defaultHours,
        slots,
    };
}

const newRef = () => `TB-${crypto.randomBytes(4).toString('hex').toUpperCase()}`;

function bookingView(b, { tableLabel = null, customer = null } = {}) {
    return {
        id: b.id,
        ref: b.bookingRef,
        businessProfileId: b.businessProfileId,
        locationId: b.locationId,
        table: b.tableId ? { id: b.tableId, label: tableLabel } : null,
        customer: customer ? { id: customer.id, username: customer.username, displayName: customer.displayName ?? null } : (b.customerId ? { id: b.customerId } : null),
        guestName: b.guestName,
        phone: b.phone,
        partySize: b.partySize,
        startsAt: b.startsAt,
        endsAt: b.endsAt,
        status: b.status,
        note: b.note,
        confirmedAt: b.confirmedAt || null,
        dineInTabId: b.dineInTabId,
        seatedAt: b.seatedAt,
        cancelledAt: b.cancelledAt,
        cancelledBy: b.cancelledBy,
        createdAt: b.createdAt,
    };
}

function announce(b, what) {
    try {
        live.emitKitchen(b.businessProfileId, b.locationId, live.EVENTS.TABLE_BOOKING_UPDATED, {
            businessProfileId: b.businessProfileId,
            bookingId: b.id,
            status: b.status,
            startsAt: b.startsAt,
            what,
        });
    } catch (err) {
        logger.warn({ err }, '[table-booking] announce failed');
    }
}

/**
 * Book a table. `by` is { customerId } for a guest in the app, or
 * { staffId, guestName, phone } for a booking staff take by phone.
 */
async function book(prisma, { businessProfileId, bizId, startsAt, partySize, note, locationId = null, tableId = null, by, now = new Date() }) {
    checkParty(partySize);
    const start = new Date(String(startsAt || ''));
    if (Number.isNaN(start.getTime())) throw fail('INVALID_TIME', 'Choose a time.', 422);
    const biz = businessProfileId
        ? await prisma.businessProfile.findUnique({ where: { id: businessProfileId }, select: { id: true, bizId: true, businessName: true, isTesting: true, acceptsReservations: true, userId: true } })
        : await businessFor(prisma, bizId);
    if (!biz) throw fail('BUSINESS_NOT_FOUND', 'Restaurant not found.', 404);
    const fromGuest = by && by.customerId != null;
    if (fromGuest) {
        if (!biz.acceptsReservations) throw fail('BOOKINGS_OFF', `${biz.businessName} is not taking table bookings.`, 409);
        if (biz.userId === by.customerId) throw fail('OWN_BUSINESS', 'You cannot book a table at your own restaurant.', 409);
        if (start < new Date(now.getTime() + LEAD_MINUTES * 60000)) throw fail('TOO_SOON', `Book at least ${LEAD_MINUTES} minutes ahead.`, 422);
    }
    const guestName = typeof by?.guestName === 'string' ? by.guestName.trim().slice(0, 100) : null;
    if (!fromGuest && !guestName) throw fail('GUEST_NAME_REQUIRED', 'Whose booking is it?', 422);
    const end = new Date(start.getTime() + BOOKING_MINUTES * 60000);
    const day = new Date(Date.UTC(start.getUTCFullYear(), start.getUTCMonth(), start.getUTCDate()));

    const cleanNote = typeof note === 'string' && note.trim() ? note.trim().slice(0, 300) : null;
    const created = await prisma.$transaction(async (tx) => {
        await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${`table-booking:${biz.id}`}))`;
        if (fromGuest) {
            // A lost response or a double tap must not take the next free table.
            // Staff can still record separate parties with identical details.
            const prior = await tx.tableBooking.findFirst({
                where: {
                    businessProfileId: biz.id, customerId: by.customerId, status: 'BOOKED',
                    startsAt: start, partySize, note: cleanNote, ...(locationId ? { locationId } : {}),
                },
                orderBy: { createdAt: 'asc' },
            });
            if (prior) return { row: prior, label: (await labelsFor(tx, [prior])).get(prior.tableId), replayed: true };
            const upcoming = await tx.tableBooking.count({
                where: { businessProfileId: biz.id, customerId: by.customerId, status: 'BOOKED', startsAt: { gt: now } },
            });
            if (upcoming >= MAX_UPCOMING_PER_GUEST) {
                throw fail('TOO_MANY_BOOKINGS', `You already hold ${MAX_UPCOMING_PER_GUEST} bookings here. Cancel one first.`, 409);
            }
            // The time must be one of the day's slots (opening hours, capacity).
            const rules = await tx.availabilityRule.findMany({ where: { businessProfileId: biz.id, isActive: true } });
            const { windows } = windowsFor(day, rules);
            const inHours = windows.some((w) => start >= w.start && end <= w.end
                && ((start.getTime() - w.start.getTime()) / 60000) % w.step === 0);
            if (!inHours) throw fail('OUTSIDE_HOURS', 'That time is outside the opening hours.', 422);
            const w = windows.find((x) => start >= x.start && end <= x.end);
            if (w && w.max != null) {
                const startingHere = await tx.tableBooking.count({ where: { businessProfileId: biz.id, status: { in: [...HOLDING] }, startsAt: start } });
                if (startingHere >= w.max) throw fail('SLOT_FULL', 'That time is fully booked. Choose another.', 409);
            }
        }
        const tables = await floorOf(tx, biz.id, locationId);
        const busy = await busyBetween(tx, biz.id, start, end);
        const open = await openTableIds(tx, biz.id);
        const openUntil = new Date(now.getTime() + BOOKING_MINUTES * 60000);
        let table;
        if (tableId) {
            table = tables.find((t) => t.id === tableId) || null;
            if (!table) throw fail('TABLE_NOT_FOUND', 'Table not found.', 404);
            if (seatsOf(table) < partySize) throw fail('TABLE_TOO_SMALL', `${table.label} seats only ${seatsOf(table)}. Choose a larger table.`, 409);
            if (start < openUntil && open.has(table.id)) throw fail('TABLE_NOT_CLEARED', `${table.label} still has an open bill.`, 409);
            if (busy.some((b) => b.tableId === table.id)) throw fail('TABLE_BOOKED', `${table.label} is booked then.`, 409);
        } else {
            table = pickTable({ tables, busy, partySize, start, end, openTableIds: open, openUntil });
        }
        if (!table) throw fail('NO_TABLE', 'No table is free for that many people then. Choose another time.', 409);
        const row = await tx.tableBooking.create({
            data: {
                bookingRef: newRef(),
                businessProfileId: biz.id,
                locationId: table.locationId,
                tableId: table.id,
                customerId: fromGuest ? by.customerId : null,
                guestName: fromGuest ? null : guestName,
                phone: !fromGuest && typeof by?.phone === 'string' ? by.phone.trim().slice(0, 20) || null : null,
                partySize,
                startsAt: start,
                endsAt: end,
                note: cleanNote,
                createdById: fromGuest ? by.customerId : by?.staffId ?? null,
                // Staff who write a booking down have said yes to it.
                ...(fromGuest ? {} : { confirmedAt: now, confirmedById: by?.staffId ?? null }),
            },
        });
        return { row, label: table.label };
    }, { timeout: 15000 });
    const view = bookingView(created.row, { tableLabel: created.label });
    if (created.replayed) return { ...view, replayed: true };
    announce(created.row, 'BOOKED');
    return view;
}

/** "Mon 28 Dec, 12:00": Ghana's clock is UTC. */
const whenText = (startsAt) => {
    const at = new Date(startsAt);
    const part = (options) => at.toLocaleDateString('en-GB', { timeZone: 'UTC', ...options });
    return `${part({ weekday: 'short' })} ${part({ day: 'numeric', month: 'short' })}, ${at.toISOString().slice(11, 16)}`;
};
// Who runs the bookings, besides the owner.
const BOOKING_RIGHTS = Object.freeze(['reservations.manage', 'restaurant.tables.manage']);
const tellRestaurant = (app, booking, title, body) => tellBusiness(app, {
    businessProfileId: booking.businessProfileId, rights: BOOKING_RIGHTS, opens: 'TABLE_BOOKING', ids: { bookingId: booking.id }, title, body,
});

/** The restaurant hears of a booking a guest just made. The notice opens it. */
const tellBooked = (app, b) => tellRestaurant(app, b, 'New table booking',
    `A table for ${b.partySize} at ${whenText(b.startsAt)}${b.table?.label ? ` (${b.table.label})` : ''}. Ref ${b.ref}.`);
/** And of one the guest cancelled: that table is free again. */
const tellCancelledByGuest = (app, b) => tellRestaurant(app, b, 'Table booking cancelled',
    `The guest cancelled the table for ${b.partySize} at ${whenText(b.startsAt)}. Ref ${b.ref}.`);

// A tap opens the restaurant's page, where the guest's booking and place in the
// queue are.
const guestPayload = (businessProfileId, type, ids) => ({
    ...ids, type, action: 'OPEN_MARKETPLACE', route: `/storefront/${businessProfileId}`, businessProfileId,
});
const nameOf = async (prisma, businessProfileId) => (await prisma.businessProfile.findUnique({
    where: { id: businessProfileId }, select: { businessName: true },
}))?.businessName || 'The restaurant';

/** The guest hears that staff confirmed or cancelled. False when they have no account to tell. */
async function tellGuest(app, b, what) {
    if (b.customer?.id == null) return false;
    const name = await nameOf(app.get('prisma'), b.businessProfileId);
    const table = `${b.partySize} at ${whenText(b.startsAt)}. Ref ${b.ref}.`;
    return tellPerson(app, {
        userId: b.customer.id,
        ...(what === 'CONFIRMED'
            ? { title: 'Your table is confirmed', body: `${name} expects you: a table for ${table}` }
            : { title: 'Your table booking was cancelled', body: `${name} cancelled your table for ${table}` }),
        payload: guestPayload(b.businessProfileId, 'TABLE_BOOKING', { bookingId: b.id, status: what }),
    });
}

async function labelsFor(prisma, rows) {
    const ids = [...new Set(rows.map((r) => r.tableId).filter(Boolean))];
    const tables = ids.length ? await prisma.businessTable.findMany({ where: { id: { in: ids } }, select: { id: true, label: true } }) : [];
    return new Map(tables.map((t) => [t.id, t.label]));
}

async function listMine(prisma, { customerId, now = new Date() }) {
    const rows = await prisma.tableBooking.findMany({
        where: { customerId, OR: [{ startsAt: { gte: new Date(now.getTime() - 86400000) } }, { status: 'SEATED' }] },
        orderBy: { startsAt: 'asc' },
        take: 50,
    });
    const labels = await labelsFor(prisma, rows);
    const bizIds = [...new Set(rows.map((r) => r.businessProfileId))];
    const bizs = bizIds.length ? await prisma.businessProfile.findMany({ where: { id: { in: bizIds } }, select: { id: true, bizId: true, businessName: true, isTesting: true } }) : [];
    const byBiz = new Map(bizs.map((b) => [b.id, b]));
    return rows.map((r) => ({
        ...bookingView(r, { tableLabel: labels.get(r.tableId) || null }),
        business: byBiz.get(r.businessProfileId) ? { id: r.businessProfileId, bizId: byBiz.get(r.businessProfileId).bizId, name: byBiz.get(r.businessProfileId).businessName, ...testingTag(byBiz.get(r.businessProfileId)) } : null,
    }));
}

/** A business with two branches reads one: its own rows, and those of no branch. */
const atBranch = (locationId) => (locationId ? { OR: [{ locationId }, { locationId: null }] } : {});

async function listForDay(prisma, { businessProfileId, date, locationId = null }) {
    const day = parseDay(date);
    const rows = await prisma.tableBooking.findMany({
        where: { businessProfileId, startsAt: { gte: day, lt: new Date(day.getTime() + 86400000) }, ...atBranch(locationId) },
        orderBy: [{ startsAt: 'asc' }, { createdAt: 'asc' }],
    });
    const labels = await labelsFor(prisma, rows);
    const ids = [...new Set(rows.map((r) => r.customerId).filter((v) => v != null))];
    const users = ids.length ? await prisma.user.findMany({ where: { id: { in: ids } }, select: { id: true, username: true, displayName: true } }) : [];
    const byUser = new Map(users.map((u) => [u.id, u]));
    return rows.map((r) => bookingView(r, { tableLabel: labels.get(r.tableId) || null, customer: byUser.get(r.customerId) || null }));
}

/** The days still to come that hold bookings nobody has said yes to: [{ date, count }], soonest first. */
async function daysToConfirm(prisma, { businessProfileId, locationId = null, now = new Date() }) {
    const rows = await prisma.tableBooking.findMany({
        where: { businessProfileId, status: 'BOOKED', confirmedAt: null, endsAt: { gt: now }, ...atBranch(locationId) },
        select: { startsAt: true },
        orderBy: { startsAt: 'asc' },
        take: 500,
    });
    const days = new Map();
    for (const { startsAt } of rows) {
        const date = startsAt.toISOString().slice(0, 10);
        days.set(date, (days.get(date) || 0) + 1);
    }
    return [...days].map(([date, count]) => ({ date, count }));
}

const notOpen = (row) => fail('BOOKING_NOT_OPEN', `This booking is already ${row.status.toLowerCase().replace('_', '-')}.`, 409, { status: row.status });
const staffView = async (prisma, row) => bookingView(row, { tableLabel: (await labelsFor(prisma, [row])).get(row.tableId) || null });

/** Move a BOOKED row to a new status with one conditional update. */
async function settle(prisma, { id, where, data, missing }) {
    const { count } = await prisma.tableBooking.updateMany({ where: { id, status: 'BOOKED', ...where }, data });
    if (count !== 1) {
        const row = await prisma.tableBooking.findFirst({ where: { id, ...where } });
        if (!row) throw fail('BOOKING_NOT_FOUND', missing || 'Booking not found.', 404);
        throw notOpen(row);
    }
    const row = await prisma.tableBooking.findUnique({ where: { id } });
    announce(row, data.status);
    return staffView(prisma, row);
}

/**
 * Staff say they expect the guest. Answers { booking, first }: a second tap
 * changes nothing, and the guest is not told again.
 */
async function confirmByStaff(prisma, { id, businessProfileId, staffId }) {
    const own = { id: String(id), businessProfileId };
    const { count } = await prisma.tableBooking.updateMany({
        where: { ...own, status: 'BOOKED', confirmedAt: null }, data: { confirmedAt: new Date(), confirmedById: staffId ?? null },
    });
    const row = await prisma.tableBooking.findFirst({ where: own });
    if (!row) throw fail('BOOKING_NOT_FOUND', 'Booking not found.', 404);
    if (row.status !== 'BOOKED') throw notOpen(row);
    if (count) announce(row, 'CONFIRMED');
    return { booking: await staffView(prisma, row), first: count === 1 };
}

const cancelByGuest = (prisma, { id, customerId }) => settle(prisma, {
    id, where: { customerId }, data: { status: 'CANCELLED', cancelledAt: new Date(), cancelledBy: 'GUEST' },
});
const cancelByStaff = (prisma, { id, businessProfileId }) => settle(prisma, {
    id, where: { businessProfileId }, data: { status: 'CANCELLED', cancelledAt: new Date(), cancelledBy: 'STAFF' },
});
const markNoShow = (prisma, { id, businessProfileId }) => settle(prisma, {
    id, where: { businessProfileId }, data: { status: 'NO_SHOW' },
});

/**
 * Open a cedi tab for a party that came: under the guest's own account when
 * they have one, so the bill is on their phone; else under their name. Refused
 * with a code when the table is not free.
 */
async function openTableFor(prisma, { businessProfileId, customerId, guestLabel, partySize, tableId, locationId, io }) {
    const table = tableId
        ? await prisma.businessTable.findFirst({ where: { id: tableId, location: { businessProfileId } }, select: { id: true, label: true, locationId: true } })
        : null;
    if (tableId && !table) throw fail('TABLE_NOT_FOUND', 'Table not found.', 404);
    const guest = customerId == null ? null : await prisma.user.findUnique({ where: { id: customerId }, select: { azamanId: true } });
    const azamanId = guest?.azamanId || null;
    let opened;
    try {
        opened = await require('./dineInTabService').openTab(prisma, {
            businessProfileId,
            customerAzamanId: azamanId || undefined,
            walkIn: azamanId ? undefined : true,
            guestLabel: azamanId ? undefined : guestLabel,
            locationId: table?.locationId || locationId || undefined,
            tableId: table?.id,
            currency: 'GHS',
            io,
        });
    } catch (err) {
        throw fail(err.code || 'TAB_NOT_OPENED', err.message || 'The table could not be opened.', err.code === 'TABLE_NOT_CLEARED' ? 409 : 400);
    }
    const tabId = opened?.id || opened?.tab?.id;
    if (!tabId) throw fail('TAB_NOT_OPENED', 'The table could not be opened.', 400);
    await prisma.dineInTab.updateMany({ where: { id: tabId, businessProfileId }, data: { partySize } });
    return { tabId, table };
}

/**
 * The party is here: open a cedi tab at the booked table (or `tableId`),
 * with the party size, and link it. The booking moves to SEATED only if the
 * tab opened; a table with an open bill refuses (TABLE_NOT_CLEARED).
 */
async function arrive(prisma, { id, businessProfileId, tableId = null, io }) {
    const row = await prisma.tableBooking.findFirst({ where: { id, businessProfileId } });
    if (!row) throw fail('BOOKING_NOT_FOUND', 'Booking not found.', 404);
    if (row.status !== 'BOOKED') throw fail('BOOKING_NOT_OPEN', `This booking is already ${row.status.toLowerCase().replace('_', '-')}.`, 409, { status: row.status });
    const { tabId, table } = await openTableFor(prisma, {
        businessProfileId,
        customerId: row.customerId,
        guestLabel: row.guestName || `Booking ${row.bookingRef}`,
        partySize: row.partySize,
        tableId: tableId || row.tableId,
        locationId: row.locationId,
        io,
    });
    const { count } = await prisma.tableBooking.updateMany({
        where: { id, status: 'BOOKED' },
        data: { status: 'SEATED', seatedAt: new Date(), dineInTabId: tabId, ...(table ? { tableId: table.id, locationId: table.locationId } : {}) },
    });
    if (count !== 1) throw fail('BOOKING_NOT_OPEN', 'This booking changed while the table was opened.', 409);
    const seated = await prisma.tableBooking.findUnique({ where: { id } });
    announce(seated, 'SEATED');
    return bookingView(seated, { tableLabel: table?.label || null });
}

// ── Waitlist from the app ────────────────────────────────────────────────────

const WAITING = 'WAITING';
const CALLED = 'NOTIFIED';
/** Still to be seated. */
const IN_QUEUE = Object.freeze([WAITING, CALLED]);
const WAITLIST_STATUSES = Object.freeze([WAITING, CALLED, 'SEATED', 'LEFT', 'CANCELLED']);
// Calling a guest again sooner than this is the same call.
const CALL_AGAIN_MS = 2 * 60000;

async function waitlistView(prisma, entry, biz) {
    const ahead = entry.status === WAITING
        ? await prisma.restaurantWaitlistEntry.count({
            where: { businessProfileId: entry.businessProfileId, status: WAITING, createdAt: { lt: entry.createdAt }, ...atBranch(entry.locationId) },
        })
        : null;
    return {
        id: entry.id,
        business: biz ? { id: biz.id, bizId: biz.bizId, name: biz.businessName, ...testingTag(biz) } : { id: entry.businessProfileId },
        partySize: entry.partySize,
        status: entry.status,
        locationId: entry.locationId || null,
        // The table is ready and the restaurant waits for them.
        called: entry.status === CALLED,
        position: ahead == null ? null : ahead + 1,
        quotedWaitMinutes: entry.quotedWaitMinutes,
        notifiedAt: entry.notifiedAt,
        seatedAt: entry.seatedAt,
        createdAt: entry.createdAt,
    };
}

/** Staff: who is still to be seated, oldest first. One branch's queue when named. */
async function listWaitlist(prisma, { businessProfileId, status = null, locationId = null }) {
    return prisma.restaurantWaitlistEntry.findMany({
        where: { businessProfileId, status: status ? String(status) : { in: [...IN_QUEUE] }, ...atBranch(locationId) },
        orderBy: { createdAt: 'asc' },
        include: { table: { select: { label: true, id: true } } },
    });
}

/**
 * Staff move an entry on. Answers { entry, call }: `call` is true when the guest
 * has to be told now that their table is ready (tellTableReady).
 */
async function moveWaitlist(prisma, { businessProfileId, id, status, tableId, now = new Date() }) {
    if (status && !WAITLIST_STATUSES.includes(status)) throw fail('INVALID_STATUS', 'Invalid waitlist status', 400);
    // Seating may only reference a table of the SAME business.
    if (tableId) {
        const table = await prisma.businessTable.findFirst({ where: { id: String(tableId), location: { businessProfileId } }, select: { id: true } });
        if (!table) throw fail('TABLE_NOT_FOUND', 'Table not found', 404);
    }
    const own = { id: String(id), businessProfileId };
    const calling = status === CALLED;
    const { count } = await prisma.restaurantWaitlistEntry.updateMany({
        where: calling
            ? { ...own, OR: [{ status: WAITING }, { status: CALLED, notifiedAt: null }, { status: CALLED, notifiedAt: { lt: new Date(now.getTime() - CALL_AGAIN_MS) } }] }
            : own,
        data: {
            ...(status ? { status } : {}),
            ...(tableId ? { tableId: String(tableId) } : {}),
            ...(status === 'SEATED' ? { seatedAt: now } : {}),
            ...(calling ? { notifiedAt: now } : {}),
        },
    });
    const entry = await prisma.restaurantWaitlistEntry.findFirst({ where: own });
    if (!entry) throw fail('WAITLIST_NOT_FOUND', 'Entry not found', 404);
    // Nobody is called to a table after they left or sat down.
    if (calling && !IN_QUEUE.includes(entry.status)) throw fail('WAITLIST_NOT_OPEN', 'This party is no longer waiting.', 409);
    return { entry, call: calling && count === 1 };
}

/**
 * A waiting party sits down: their table is opened, then they leave the queue.
 * Two people pressing at once open one table: the second finds it taken.
 */
async function seatWaiting(prisma, { businessProfileId, id, tableId, io }) {
    if (!tableId) throw fail('TABLE_NEEDED', 'Choose a table.', 400);
    const own = { id: String(id), businessProfileId };
    const entry = await prisma.restaurantWaitlistEntry.findFirst({ where: own });
    if (!entry) throw fail('WAITLIST_NOT_FOUND', 'Entry not found', 404);
    if (!IN_QUEUE.includes(entry.status)) throw fail('WAITLIST_NOT_OPEN', 'This party is no longer waiting.', 409);
    const { tabId, table } = await openTableFor(prisma, {
        businessProfileId, customerId: entry.customerId, guestLabel: entry.partyName, partySize: entry.partySize, tableId: String(tableId), io,
    });
    await prisma.restaurantWaitlistEntry.updateMany({ where: own, data: { status: 'SEATED', seatedAt: new Date(), tableId: table.id } });
    return { tabId };
}

/** "Your table is ready." False when the party has no Azaman account: staff call them. */
async function tellTableReady(app, entry) {
    if (entry.customerId == null) return false;
    const name = await nameOf(app.get('prisma'), entry.businessProfileId);
    return tellPerson(app, {
        userId: entry.customerId,
        title: 'Your table is ready',
        body: `${name} is ready for your party of ${entry.partySize}. Please go to the host.`,
        payload: guestPayload(entry.businessProfileId, 'TABLE_READY', { waitlistEntryId: entry.id }),
    });
}

async function joinWaitlist(prisma, { bizId, partySize, customerId, locationId = null }) {
    checkParty(partySize);
    const biz = await businessFor(prisma, bizId);
    if (!biz.acceptsReservations) throw fail('BOOKINGS_OFF', `${biz.businessName} is not taking bookings or a waitlist.`, 409);
    if (biz.userId === customerId) throw fail('OWN_BUSINESS', 'You cannot join your own waitlist.', 409);
    if (locationId && !(await prisma.businessLocation.findFirst({ where: { id: locationId, businessProfileId: biz.id, isActive: true }, select: { id: true } }))) {
        throw fail('BRANCH_NOT_FOUND', 'Branch not found.', 404);
    }
    const user = await prisma.user.findUnique({ where: { id: customerId }, select: { username: true, displayName: true, phoneNumber: true } });
    const entry = await prisma.$transaction(async (tx) => {
        await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${`waitlist:${biz.id}:${customerId}`}))`;
        const existing = await tx.restaurantWaitlistEntry.findFirst({ where: { businessProfileId: biz.id, customerId, status: WAITING } });
        if (existing) return existing;
        return tx.restaurantWaitlistEntry.create({
            data: {
                businessProfileId: biz.id,
                customerId,
                partyName: personName(user, 'Azaman guest').slice(0, 100),
                phone: user?.phoneNumber ? String(user.phoneNumber).slice(0, 20) : null,
                partySize,
                ...(locationId ? { locationId } : {}),
            },
        });
    });
    try {
        live.emitKitchen(biz.id, null, live.EVENTS.TABLE_BOOKING_UPDATED, { businessProfileId: biz.id, waitlistEntryId: entry.id, what: 'WAITLIST_JOINED' });
    } catch { /* best effort */ }
    return waitlistView(prisma, entry, biz);
}

async function myWaitlist(prisma, { customerId }) {
    const rows = await prisma.restaurantWaitlistEntry.findMany({
        where: { customerId, OR: [{ status: WAITING }, { updatedAt: { gte: new Date(Date.now() - 6 * 3600000) } }] },
        orderBy: { createdAt: 'desc' },
        take: 20,
    });
    const bizs = rows.length
        ? await prisma.businessProfile.findMany({ where: { id: { in: [...new Set(rows.map((r) => r.businessProfileId))] } }, select: { id: true, bizId: true, businessName: true, isTesting: true } })
        : [];
    const byBiz = new Map(bizs.map((b) => [b.id, b]));
    return Promise.all(rows.map((r) => waitlistView(prisma, r, byBiz.get(r.businessProfileId))));
}

async function leaveWaitlist(prisma, { id, customerId }) {
    const { count } = await prisma.restaurantWaitlistEntry.updateMany({ where: { id, customerId, status: { in: [...IN_QUEUE] } }, data: { status: 'LEFT' } });
    if (count !== 1) {
        const row = await prisma.restaurantWaitlistEntry.findFirst({ where: { id, customerId } });
        if (!row) throw fail('WAITLIST_NOT_FOUND', 'Not on that waitlist.', 404);
        throw fail('WAITLIST_NOT_OPEN', 'You are no longer waiting there.', 409);
    }
    const row = await prisma.restaurantWaitlistEntry.findUnique({ where: { id } });
    return waitlistView(prisma, row, null);
}

module.exports = {
    BOOKING_MINUTES,
    DEFAULT_SEATS,
    MAX_UPCOMING_PER_GUEST,
    readSlots,
    book,
    listMine,
    listForDay,
    daysToConfirm,
    confirmByStaff,
    tellBooked,
    tellCancelledByGuest,
    tellGuest,
    cancelByGuest,
    cancelByStaff,
    markNoShow,
    arrive,
    listWaitlist,
    moveWaitlist,
    seatWaiting,
    tellTableReady,
    joinWaitlist,
    myWaitlist,
    leaveWaitlist,
    _internal: { pickTable, slotsFor, windowsFor, seatsOf, parseDay },
};
