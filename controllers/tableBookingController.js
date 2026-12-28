// controllers/tableBookingController.js
// =============================================================================
// Booking a table: /api/dine-in/bookings (services/tableBookingService.js).
//
// Guest routes act for req.user only. Business routes run after
// requirePermission, which resolved the caller's own business
// (req.businessProfileId) — never a value the client sends. Refusals carry a
// code.
// =============================================================================
'use strict';

const bookings = require('../services/tableBookingService');
const logger = require('../src/config/logger');

const prismaOf = (req) => req.prisma || req.app.get('prisma');
const ioOf = (req) => (req.app && typeof req.app.get === 'function' ? (req.app.get('socketio') || req.app.get('io')) : undefined);
const text = (v) => (typeof v === 'string' && v ? v : null);
const int = (v) => (typeof v === 'number' ? v : (typeof v === 'string' && /^\d+$/.test(v) ? Number(v) : v));

const handle = (where, fn) => async (req, res) => {
    try {
        await fn(req, res, prismaOf(req));
    } catch (err) {
        if (err && err.code && err.statusCode) {
            return res.status(err.statusCode).json({ success: false, code: err.code, message: err.message, ...(err.status ? { status: err.status } : {}) });
        }
        logger.error({ err }, `[tableBooking.${where}] failed`);
        return res.status(500).json({ success: false, message: 'Bookings could not be reached just now. Try again.' });
    }
};

// ── Guest ──────────────────────────────────────────────────────────────────
exports.slots = handle('slots', async (req, res, prisma) => {
    const out = await bookings.readSlots(prisma, {
        bizId: req.query.bizId,
        date: req.query.date,
        partySize: int(req.query.partySize),
        locationId: typeof req.query.locationId === 'string' && req.query.locationId ? req.query.locationId : null,
    });
    res.json({ success: true, ...out });
});

exports.book = handle('book', async (req, res, prisma) => {
    const body = req.body || {};
    const booking = await bookings.book(prisma, {
        bizId: body.bizId,
        startsAt: body.startsAt,
        partySize: body.partySize,
        note: body.note,
        locationId: text(body.locationId),
        by: { customerId: req.user.id },
    });
    res.status(201).json({ success: true, booking });
    if (!booking.replayed) bookings.tellBooked(req.app, booking);
});

exports.mine = handle('mine', async (req, res, prisma) => {
    res.json({ success: true, bookings: await bookings.listMine(prisma, { customerId: req.user.id }) });
});

exports.cancelMine = handle('cancelMine', async (req, res, prisma) => {
    const booking = await bookings.cancelByGuest(prisma, { id: req.params.id, customerId: req.user.id });
    res.json({ success: true, booking });
    bookings.tellCancelledByGuest(req.app, booking);
});

exports.joinWaitlist = handle('joinWaitlist', async (req, res, prisma) => {
    const body = req.body || {};
    const entry = await bookings.joinWaitlist(prisma, { bizId: body.bizId, partySize: body.partySize, customerId: req.user.id, locationId: text(body.locationId) });
    res.status(201).json({ success: true, entry });
});

exports.myWaitlist = handle('myWaitlist', async (req, res, prisma) => {
    res.json({ success: true, entries: await bookings.myWaitlist(prisma, { customerId: req.user.id }) });
});

exports.leaveWaitlist = handle('leaveWaitlist', async (req, res, prisma) => {
    res.json({ success: true, entry: await bookings.leaveWaitlist(prisma, { id: req.params.id, customerId: req.user.id }) });
});

// ── Business ───────────────────────────────────────────────────────────────
exports.forDay = handle('forDay', async (req, res, prisma) => {
    const date = typeof req.query.date === 'string' && req.query.date ? req.query.date : new Date().toISOString().slice(0, 10);
    const where = { businessProfileId: req.businessProfileId, locationId: text(req.query.locationId) };
    const [rows, toConfirm] = await Promise.all([bookings.listForDay(prisma, { ...where, date }), bookings.daysToConfirm(prisma, where)]);
    res.json({ success: true, date, bookings: rows, toConfirm });
});

exports.bookForGuest = handle('bookForGuest', async (req, res, prisma) => {
    const body = req.body || {};
    const booking = await bookings.book(prisma, {
        businessProfileId: req.businessProfileId,
        startsAt: body.startsAt,
        partySize: body.partySize,
        note: body.note,
        locationId: text(body.locationId),
        tableId: text(body.tableId),
        by: { staffId: req.user.id, guestName: body.guestName, phone: body.phone },
    });
    res.status(201).json({ success: true, booking });
});

// `guestTold`: false when the guest has no Azaman account (a booking taken by
// phone): staff call them.
exports.confirm = handle('confirm', async (req, res, prisma) => {
    const { booking, first } = await bookings.confirmByStaff(prisma, { id: req.params.id, businessProfileId: req.businessProfileId, staffId: req.user.id });
    const guestTold = first ? await bookings.tellGuest(req.app, booking, 'CONFIRMED') : booking.customer != null;
    res.json({ success: true, booking, guestTold });
});

exports.arrive = handle('arrive', async (req, res, prisma) => {
    const body = req.body || {};
    const booking = await bookings.arrive(prisma, {
        id: req.params.id,
        businessProfileId: req.businessProfileId,
        tableId: typeof body.tableId === 'string' && body.tableId ? body.tableId : null,
        io: ioOf(req),
    });
    res.json({ success: true, booking });
});

exports.cancel = handle('cancel', async (req, res, prisma) => {
    const booking = await bookings.cancelByStaff(prisma, { id: req.params.id, businessProfileId: req.businessProfileId });
    res.json({ success: true, booking, guestTold: await bookings.tellGuest(req.app, booking, 'CANCELLED') });
});

exports.noShow = handle('noShow', async (req, res, prisma) => {
    res.json({ success: true, booking: await bookings.markNoShow(prisma, { id: req.params.id, businessProfileId: req.businessProfileId }) });
});
