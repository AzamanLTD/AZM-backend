'use strict';

/**
 * RIDE: THE STATION COUNTER, without a database:
 *   • the counter routes are behind "Sell tickets at the counter"
 *     (transit.counter.sell), which is in the catalogue and the general
 *     manager's template, so an owner can give it to any staff member;
 *   • the counter seat map is in cedis only (no USDC figures);
 *   • the SMS switch is an admin setting, a real boolean only, audited;
 *   • phone numbers and ticket QR codes are read strictly.
 * Selling, holding, boarding, the report and SMS queueing against
 * PostgreSQL are __tests__/transit-counter-sales.pg.test.js.
 */

jest.mock('../src/config/logger', () => ({
    info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn(),
}));
jest.mock('../middleware/authMiddleware', () => ({
    protect: (req, _res, next) => { if (!req.user) req.user = { id: 1 }; next(); },
    adminOnly: (_req, _res, next) => next(),
}));
jest.mock('../middleware/banGuardMiddleware', () => ({
    protectActive: (_req, _res, next) => next(),
}));
// requirePermission records the right each route asks for, and lets the
// request through only when the caller (x-test-rights) holds it.
const asked = [];
jest.mock('../middleware/requirePermission', () => ({
    requirePermission: (needed) => {
        const list = Array.isArray(needed) ? needed : [needed];
        return (req, res, next) => {
            asked.push({ path: req.path, method: req.method, list });
            const rights = String(req.headers['x-test-rights'] || '').split(',').filter(Boolean);
            if (!rights.includes('*') && !list.some((r) => rights.includes(r))) {
                return res.status(403).json({ success: false, code: 'FORBIDDEN' });
            }
            req.resolvedPermissions = rights;
            req.businessProfileId = 'biz-1';
            return next();
        };
    },
    resolveBusinessContext: async () => ({ businessProfileId: 'biz-1' }),
}));
jest.mock('../services/transitCounterSaleService', () => {
    const real = jest.requireActual('../services/transitCounterSaleService');
    return {
        ...real,
        sellForCash: jest.fn(async (_db, args) => ({
            booking: { id: 'b1', bookingRef: 'TRN-0A1B2C3D', status: 'CONFIRMED', tripId: args.tripId, metadata: { ticket: { code: 'ABC234' } } },
            ticket: { bookingRef: 'TRN-0A1B2C3D', code: 'ABC234', qr: 'AZT1.TRN-0A1B2C3D.ABC234', totalGhs: '150.00' },
            sms: { status: 'NOT_ASKED' },
        })),
        holdAtCounter: jest.fn(async () => ({ id: 'h1', seatIds: ['1A'], minutes: 8 })),
        boardCounterTicket: jest.fn(async () => ({ success: true, method: 'COUNTER_TICKET' })),
        holdForPassenger: jest.fn(async () => ({ hold: { id: 'h2', seatIds: ['1A'], minutes: 8 }, passenger: { azamanId: 'AZM-000000123', firstName: 'Ama' } })),
    };
});
jest.mock('../services/transitBookingService', () => ({
    ...jest.requireActual('../services/transitBookingService'),
    getTripSeatAvailability: jest.fn(async () => ({
        tripId: 't1', tripStatus: 'SCHEDULED', availableCount: 1, totalSeats: 2, fareUsdc: 2, tierFares: {}, currency: 'GHS',
        seats: [
            { seatId: '1A', status: 'AVAILABLE', fare: 2, fareGhs: '150.00' },
            { seatId: '1B', status: 'OCCUPIED', fare: 2, fareGhs: '150.00' },
        ],
    })),
}));

const express = require('express');
const request = require('supertest');
const router = require('../routes/businessOSRoutes');
const counterSvc = require('../services/transitCounterSaleService');

function app(prisma = {}) {
    const a = express();
    a.set('prisma', prisma);
    a.use(express.json());
    a.use((req, _res, next) => { req.user = { id: 9 }; req.businessProfileId = 'biz-1'; next(); });
    a.use('/api/business-os', router);
    return a;
}

describe('the counter routes', () => {
    beforeEach(() => { asked.length = 0; jest.clearAllMocks(); });

    test('ask for "Sell tickets at the counter"; staff without it are refused', async () => {
        const calls = [
            ['post', '/api/business-os/transit/counter/sales', { tripId: 't1', seatIds: ['1A'], buyerName: 'Efua' }],
            ['post', '/api/business-os/transit/counter/holds', { tripId: 't1', seatIds: ['1A'] }],
            ['post', '/api/business-os/transit/counter/wallet-holds', { tripId: 't1', seatIds: ['1A'], azamanId: 'AZM-1' }],
        ];
        for (const [m, path, body] of calls) {
            // eslint-disable-next-line no-await-in-loop
            const res = await request(app())[m](path).set('x-test-rights', 'transit.manifests.manage').send(body);
            expect({ path, status: res.status }).toEqual({ path, status: 403 });
        }
        expect(asked.every((a) => a.list.length === 1 && a.list[0] === 'transit.counter.sell')).toBe(true);
        expect(counterSvc.sellForCash).not.toHaveBeenCalled();
    });

    test('losing a counter grant during the write gives a definite refusal', async () => {
        counterSvc.sellForCash.mockRejectedValueOnce(Object.assign(new Error('internal detail'), {
            code: 'WORK_ACCESS_CHANGED', statusCode: 403,
        }));
        const res = await request(app()).post('/api/business-os/transit/counter/sales')
            .set('x-test-rights', 'transit.counter.sell')
            .send({ tripId: 't1', seatIds: ['1A'], buyerName: 'Efua' });
        expect(res.status).toBe(403);
        expect(res.body).toMatchObject({ success: false, code: 'WORK_ACCESS_CHANGED' });
        expect(res.body.message).not.toContain('internal detail');
    });

    test('an agent sells for cash and gets the printable ticket', async () => {
        const res = await request(app()).post('/api/business-os/transit/counter/sales')
            .set('x-test-rights', 'transit.counter.sell')
            .send({ tripId: 't1', seatIds: ['1A'], buyerName: 'Efua', buyerPhone: '0244123456', sendSms: 'yes' });
        expect(res.status).toBe(201);
        expect(res.body).toMatchObject({ success: true, booking: { id: 'b1', status: 'CONFIRMED' }, ticket: { qr: 'AZT1.TRN-0A1B2C3D.ABC234' } });
        // The booking's metadata (and its code) is not echoed apart from the ticket.
        expect(res.body.booking.metadata).toBeUndefined();
        const args = counterSvc.sellForCash.mock.calls[0][1];
        expect(args).toMatchObject({ businessProfileId: 'biz-1', sellerUserId: 9, sendSms: false });
    });

    test('the counter sends the departure review and uses only the signed-in seller', async () => {
        const reviewed = { expectedDepartureAt: '2027-01-04T10:00:00.000Z', expectedVehicleId: 'v1' };
        counterSvc.sellForCash.mockRejectedValueOnce(Object.assign(new Error('Check the trip again.'), {
            code: 'TRIP_CHANGED', httpStatus: 409,
        }));
        const res = await request(app()).post('/api/business-os/transit/counter/sales')
            .set('x-test-rights', 'transit.counter.sell')
            .send({ tripId: 't1', seatIds: ['1A'], buyerName: 'Efua', ...reviewed,
                authority: { role: 'ADMIN' }, sellerUserId: 99 });
        expect(res.status).toBe(409);
        expect(res.body).toEqual({ success: false, code: 'TRIP_CHANGED', message: 'Check the trip again.' });
        const args = counterSvc.sellForCash.mock.calls[0][1];
        expect(args).toMatchObject({ ...reviewed, businessProfileId: 'biz-1', sellerUserId: 9 });
        expect(args.authority).toEqual({ role: undefined, context: undefined });
    });

    test('the conductor boards a ticket with "Manage boarding"', async () => {
        const res = await request(app()).post('/api/business-os/transit/manifests/board-ticket')
            .set('x-test-rights', 'transit.manifests.manage').send({ ticket: 'AZT1.TRN-0A1B2C3D.ABC234' });
        expect(res.status).toBe(200);
        expect(counterSvc.boardCounterTicket.mock.calls[0][1]).toMatchObject({ businessProfileId: 'biz-1', actorUserId: 9, ticket: 'AZT1.TRN-0A1B2C3D.ABC234' });
    });

    test('the counter seat map is in cedis only', async () => {
        const prisma = { transitTrip: { findUnique: async () => ({ businessProfileId: 'biz-1' }) } };
        const res = await request(app(prisma)).get('/api/business-os/transit/counter/trips/t1/seats').set('x-test-rights', 'transit.counter.sell');
        expect(res.status).toBe(200);
        expect(res.body.currency).toBe('GHS');
        expect(JSON.stringify(res.body)).not.toMatch(/usdc|"fare":/i);
        expect(res.body.seats[0]).toEqual({ seatId: '1A', status: 'AVAILABLE', fareGhs: '150.00' });

        const other = { transitTrip: { findUnique: async () => ({ businessProfileId: 'biz-2' }) } };
        const gone = await request(app(other)).get('/api/business-os/transit/counter/trips/t1/seats').set('x-test-rights', 'transit.counter.sell');
        expect(gone.status).toBe(404);
    });

    test('a service refusal is the service\'s code and status', async () => {
        counterSvc.holdAtCounter.mockRejectedValueOnce(Object.assign(new Error('Seat 1A is being held by another passenger.'), { code: 'SEATS_HELD', httpStatus: 409, seats: ['1A'] }));
        const res = await request(app()).post('/api/business-os/transit/counter/holds')
            .set('x-test-rights', 'transit.counter.sell').send({ tripId: 't1', seatIds: ['1A'] });
        expect(res.status).toBe(409);
        expect(res.body).toEqual({ success: false, code: 'SEATS_HELD', message: 'Seat 1A is being held by another passenger.', seats: ['1A'] });
    });
});

describe('the right is delegable', () => {
    const tpl = require('../config/permissionTemplates');
    test('it is in the catalogue and the general manager\'s template', () => {
        const all = JSON.stringify(tpl);
        expect(all).toContain('transit.counter.sell');
        expect(tpl.ROLE_TEMPLATES.GENERAL_MANAGER.permissions).toContain('transit.counter.sell');
    });
});

describe('the counter SMS switch in admin settings', () => {
    const ctrl = require('../controllers/adminSettingsController');
    const resOf = () => ({
        statusCode: 200, body: null,
        status(c) { this.statusCode = c; return this; },
        json(b) { this.body = b; return this; },
    });
    const prismaWith = (settings) => {
        const writes = [];
        const prisma = {
            globalSettings: {
                findUnique: async () => settings,
                create: async () => settings,
                update: async (args) => { writes.push(args.data); return { ...settings, ...args.data }; },
            },
            adminSettingsAuditLog: { create: async (args) => { writes.push({ audit: args.data }); return args.data; } },
            $transaction: async (ops) => Promise.all(ops),
        };
        return { prisma, writes };
    };
    const req = (prisma, body = {}) => ({ app: { get: () => prisma }, user: { id: 7, username: 'admin' }, body });

    test('GET reports it, off unless turned on', async () => {
        const res = resOf();
        await ctrl.getSettings(req(prismaWith({ id: 1 }).prisma), res);
        expect(res.body.settings.rideCounterSmsEnabled).toBe(false);
    });

    test('PUT takes a real boolean only, audited', async () => {
        for (const body of [{ rideCounterSmsEnabled: 'true' }, { rideCounterSmsEnabled: 1 }, { rideCounterSmsEnabled: null }]) {
            const { prisma, writes } = prismaWith({ id: 1, rideCounterSmsEnabled: false });
            const bad = resOf();
            // eslint-disable-next-line no-await-in-loop
            await ctrl.updateSettings(req(prisma, body), bad);
            expect({ body, status: bad.statusCode }).toEqual({ body, status: 400 });
            expect(writes).toHaveLength(0);
        }
        const { prisma, writes } = prismaWith({ id: 1, rideCounterSmsEnabled: false });
        const ok = resOf();
        await ctrl.updateSettings(req(prisma, { rideCounterSmsEnabled: true }), ok);
        expect(ok.statusCode).toBe(200);
        expect(writes[0]).toEqual({ rideCounterSmsEnabled: true });
        expect(writes[1].audit.changes).toEqual({ rideCounterSmsEnabled: { old: false, new: true } });
    });
});

describe('reading what the agent types', () => {
    const { normalizePhone, parseTicket, ticketPayload } = jest.requireActual('../services/transitCounterSaleService');
    test('Ghana numbers become +233; anything else is refused', () => {
        expect(normalizePhone('024 412 3456')).toBe('+233244123456');
        expect(normalizePhone('233244123456')).toBe('+233244123456');
        expect(normalizePhone('+44 20 7946 0958')).toBe('+442079460958');
        for (const bad of ['12', '0244', 'call me', '', null, 244123456]) expect(normalizePhone(bad)).toBeNull();
    });
    test('a ticket QR carries today\'s long number, and the short ones already sold still scan', () => {
        const ref = 'AZM-20261225-123456789';
        expect(parseTicket(ticketPayload(ref, 'ABC234'))).toEqual({ bookingRef: ref, code: 'ABC234' });
        expect(parseTicket('AZT1.AZM-2026-123.ABC234')).toBeNull();
    });
    test('a ticket QR is the prefix, the booking ref and the code, nothing else', () => {
        expect(parseTicket(ticketPayload('TRN-0A1B2C3D', 'ABC234'))).toEqual({ bookingRef: 'TRN-0A1B2C3D', code: 'ABC234' });
        expect(parseTicket(' azt1.trn-0a1b2c3d.abc234 ')).toEqual({ bookingRef: 'TRN-0A1B2C3D', code: 'ABC234' });
        for (const bad of ['TRN-0A1B2C3D', 'AZT1.TRN-0A1B2C3D', 'AZT1.TRN-0A1B2C3D.ABC234.x', 'AZT2.TRN-0A1B2C3D.ABC234', '{"bid":"x"}']) {
            expect(parseTicket(bad)).toBeNull();
        }
    });
});

describe('wallet holds at the counter are rate limited', () => {
    test('per passenger: the sixth hold in ten minutes for one AZM-ID is refused, another passenger is not', async () => {
        const a = app();
        const hold = (azamanId) => request(a).post('/api/business-os/transit/counter/wallet-holds')
            .set('x-test-rights', 'transit.counter.sell').send({ tripId: 't1', seatIds: ['1A'], azamanId });
        for (let i = 0; i < 5; i += 1) expect((await hold('azm-000000123')).status).toBe(201);
        const sixth = await hold(' AZM-000000123 ');
        expect(sixth.status).toBe(429);
        expect(sixth.body.message).toMatch(/held for this passenger too often/);
        expect((await hold('AZM-000000456')).status).toBe(201);
    });

    test('both limiters are registered tiers', () => {
        const limits = require('../middleware/rateLimitMiddleware');
        expect(limits.TIERS).toEqual(expect.arrayContaining(['counterHoldAgent', 'counterHoldPassenger']));
    });
});

describe('a changed coach, told to a counter buyer', () => {
    const { reassignedBody } = require('../services/transitPassengerNotice');
    const trip = { origin: 'Accra', destination: 'Kumasi' };
    test('a cash buyer is sent to the counter, never to cancel in the app for a fee back', () => {
        const text = reassignedBody({ customerId: null }, { trip, when: '06:20', moved: { from: '2A', to: '3B' } });
        expect(text).toMatch(/see the counter before departure/);
        expect(text).toMatch(/Your seat is now 3B \(was 2A\)/);
        expect(text).not.toMatch(/cancel in the app|fee/);
    });
    test('an app passenger keeps the cancel-in-the-app wording', () => {
        expect(reassignedBody({ customerId: 7 }, { trip, when: '06:20' })).toMatch(/cancel in the app before departure and you get everything back, fee included/);
    });
});
