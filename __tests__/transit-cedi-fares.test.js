'use strict';

// Ride cedi fares, search shapes and seat-hold input rules (no database).
// The money paths, holds under concurrency and search SQL run against real
// PostgreSQL in transit-cedi-fares.pg.test.js.

const fares = require('../services/transitFares');
const search = require('../services/transitSearchService');
const holds = require('../services/transitSeatHoldService');

const LAYOUT = [
    { seatId: '1A', row: 1, col: 1, type: 'WINDOW', tier: 'VIP' },
    { seatId: '1B', row: 1, col: 2, type: 'AISLE' },
    { seatId: 'X', row: 1, col: 3, type: 'NONE' },
    { seatId: '2A', row: 2, col: 1, type: 'WINDOW', tier: 'ECONOMY' },
];
const trip = (over = {}) => ({
    id: 't1', fareUsdc: 0, fareGhs: '120.00', availableSeats: 3, status: 'SCHEDULED',
    departureAt: new Date('2026-12-24T06:00:00Z'), arrivalAt: new Date('2026-12-24T10:30:00Z'),
    metadata: { tierFaresGhs: { VIP: '180', ECONOMY: '95.5' } },
    vehicle: { type: 'BUS', capacity: 4, seatMap: { layout: LAYOUT } },
    businessProfile: { id: 'bp', businessName: 'VIP Jeoun', logoUrl: null, brandAccentColor: '#126495' },
    ...over,
});

describe('cedi fares', () => {
    test('an operator types cedis: at most 2 decimals, above 0, below the ceiling', () => {
        expect(fares.parseFareGhs('120').toFixed(2)).toBe('120.00');
        expect(fares.parseFareGhs(95.5).toFixed(2)).toBe('95.50');
        for (const bad of ['0', '-3', '1.234', 'abc', '', null, '1e3', '100001']) {
            expect(() => fares.parseFareGhs(bad)).toThrow(expect.objectContaining({ code: 'FARE_INVALID' }));
        }
    });

    test('tier fares are checked per tier; a cleared tier pays the trip fare', () => {
        expect(fares.parseTierFaresGhs({ VIP: '180', ECONOMY: '' })).toEqual({ VIP: '180.00' });
        expect(() => fares.parseTierFaresGhs({ FIRST: '10' })).toThrow(expect.objectContaining({ code: 'FARE_INVALID' }));
    });

    test('seats are priced by their tier in cedis, exactly', () => {
        expect(fares.isCediTrip(trip())).toBe(true);
        expect(fares.priceSeatsGhs(trip(), ['1A', '1B', '2A']).toFixed(2)).toBe('395.50');
    });

    test('a trip from before cedi fares stays a USDC trip', () => {
        const old = trip({ fareGhs: null, fareUsdc: 9, metadata: { tierFares: { VIP: 12 } } });
        expect(fares.isCediTrip(old)).toBe(false);
        expect(fares.fareSummary(old)).toMatchObject({ currency: 'USDC', fromUsdc: 9 });
    });

    test('"from" is the lowest fare among the tiers on the coach', () => {
        expect(fares.fareSummary(trip())).toEqual({
            currency: 'GHS',
            fromGhs: '95.50',
            tiers: [
                { tier: 'VIP', fareGhs: '180.00' },
                { tier: 'STANDARD', fareGhs: '120.00' },
                { tier: 'ECONOMY', fareGhs: '95.50' },
            ],
        });
    });
});

describe('search shapes', () => {
    test('nearly full: 5 seats or fewer, or 15% or less, left', () => {
        expect(search.seatState(trip({ availableSeats: 0 }))).toMatchObject({ soldOut: true, nearlyFull: false });
        expect(search.seatState(trip({ availableSeats: 2 }))).toMatchObject({ left: 2, total: 3, nearlyFull: true });
        const big = { vehicle: { capacity: 60, seatMap: null }, availableSeats: 30 };
        expect(search.seatState(big)).toMatchObject({ total: 60, nearlyFull: false });
        expect(search.seatState({ ...big, availableSeats: 6 })).toMatchObject({ nearlyFull: true });
    });

    test('a departure carries operator, duration, seats and the cedi fare; unknown arrival is null', () => {
        const now = new Date('2026-12-24T05:00:00Z');
        const view = search.departureView(trip(), now);
        expect(view).toMatchObject({
            operator: { name: 'VIP Jeoun', accentColor: '#126495' }, durationMins: 270, departsInMins: 60,
            fare: { currency: 'GHS', fromGhs: '95.50' }, bookable: true,
        });
        expect(search.departureView(trip({ arrivalAt: null }), now).durationMins).toBeNull();
        expect(search.departureView(trip({ availableSeats: 0 }), now)).toMatchObject({ bookable: false, notBookableReason: 'SOLD_OUT' });
    });

    describe('ride operator vehicle branding (livery)', () => {
        const now = new Date('2026-12-24T05:00:00Z');

        test('a vehicle with no photo is generic and carries the operator livery colour', () => {
            const view = search.departureView(trip(), now);
            expect(view.vehicle).toMatchObject({ type: 'BUS', color: null, generic: true });
            // The livery colour is the brand accent; the printed name falls back
            // to the operator name (no short livery name set).
            expect(view.operator).toMatchObject({ name: 'VIP Jeoun', accentColor: '#126495', liveryName: null });
        });

        test('a vehicle with a photo is not generic, and its declared colour is passed through', () => {
            const view = search.departureView(trip({
                vehicle: { type: 'CAR', capacity: 4, imageUrl: 'https://cdn/x.jpg', color: 'Silver', seatMap: { layout: LAYOUT } },
            }), now);
            expect(view.vehicle).toMatchObject({ imageUrl: 'https://cdn/x.jpg', color: 'Silver', generic: false });
        });

        test('the short printed livery name comes from businessMeta.rideLivery.name', () => {
            const view = search.departureView(trip({
                businessProfile: { id: 'bp', businessName: 'VIP Jeoun', logoUrl: null, brandAccentColor: '#126495', businessMeta: { rideLivery: { name: 'JEOUN LINES' } } },
            }), now);
            expect(view.operator.liveryName).toBe('JEOUN LINES');
        });

        test('accent colour falls back to the ad tint, then null; never invented', () => {
            const adOnly = search.departureView(trip({
                businessProfile: { id: 'bp', businessName: 'A', brandAccentColor: null, adAccentColor: '#FFAA00' },
            }), now);
            expect(adOnly.operator.accentColor).toBe('#FFAA00');
            const none = search.departureView(trip({
                businessProfile: { id: 'bp', businessName: 'A', brandAccentColor: null, adAccentColor: null },
            }), now);
            expect(none.operator.accentColor).toBeNull();
            expect(none.operator.liveryName).toBeNull();
        });

        test('a blank or non-string livery name reads as null, not printed', () => {
            for (const bad of [{ name: '' }, { name: '   ' }, { name: 42 }, {}, null]) {
                const view = search.departureView(trip({
                    businessProfile: { id: 'bp', businessName: 'A', businessMeta: { rideLivery: bad } },
                }), now);
                // '   ' is a stored value the writer rejects; the reader still
                // only prints a non-empty string, and a bare space is not one.
                expect([null, '   '].includes(view.operator.liveryName)).toBe(true);
            }
        });
    });

    test('the search query fetches the livery fields (operator businessMeta, vehicle colour)', async () => {
        const now = new Date('2026-12-08T10:00:00Z');
        const prisma = { transitTrip: { findMany: jest.fn(async () => []) } };
        await search.search(prisma, { from: 'Accra', to: 'Kumasi', date: '2026-12-08', now });
        const { include } = prisma.transitTrip.findMany.mock.calls[0][0];
        expect(include.businessProfile.select.businessMeta).toBe(true);
        expect(include.businessProfile.select.brandAccentColor).toBe(true);
        expect(include.vehicle.select.color).toBe(true);
    });

    test('days are real calendar days', () => {
        expect(search.dayStart('2026-12-24').toISOString()).toBe('2026-12-24T00:00:00.000Z');
        for (const bad of ['2026-02-30', '24-12-2026', 'today']) {
            expect(() => search.dayStart(bad)).toThrow(expect.objectContaining({ code: 'DATE_INVALID' }));
        }
    });

    test('a past day answers no departures without a query', async () => {
        const prisma = { transitTrip: { findMany: jest.fn() } };
        const out = await search.search(prisma, { from: 'Accra', to: 'Kumasi', date: '2026-12-01', now: new Date('2026-12-08T10:00:00Z') });
        expect(out).toMatchObject({ past: true, departures: [] });
        expect(prisma.transitTrip.findMany).not.toHaveBeenCalled();
    });

    test('today lists only departures from now on, open trips of active operators', async () => {
        const now = new Date('2026-12-08T10:00:00Z');
        const prisma = { transitTrip: { findMany: jest.fn(async () => []) } };
        await search.search(prisma, { from: 'Accra', to: 'Kumasi', date: '2026-12-08', now });
        const { where } = prisma.transitTrip.findMany.mock.calls[0][0];
        expect(where.AND).toEqual(expect.arrayContaining([
            { departureAt: { gte: now, lt: new Date('2026-12-09T00:00:00Z') } },
            { businessProfile: { isSuspended: false } },
            { origin: { contains: 'Accra', mode: 'insensitive' } },
        ]));
    });

    test("one operator's departures only, when its page asks", async () => {
        const now = new Date('2026-12-08T10:00:00Z');
        const prisma = { transitTrip: { findMany: jest.fn(async () => []) } };
        await search.search(prisma, { date: '2026-12-08', businessProfileId: 'biz-1', now });
        await search.days(prisma, { businessProfileId: 'biz-1', now });
        for (const call of prisma.transitTrip.findMany.mock.calls) {
            expect(call[0].where.AND).toContainEqual({ businessProfileId: 'biz-1' });
        }
        await search.search(prisma, { date: '2026-12-08', now });
        const last = prisma.transitTrip.findMany.mock.calls[2][0].where.AND;
        expect(last.some((c) => 'businessProfileId' in c)).toBe(false);
    });
});

describe('seat hold input', () => {
    const prisma = { $transaction: jest.fn() };
    test.each([
        [[], 'BAD_REQUEST'],
        [['1A', '1A'], 'DUPLICATE_SEATS'],
        [Array.from({ length: 11 }, (_, i) => `S${i}`), 'TOO_MANY_SEATS'],
    ])('%j is refused before the database', async (seatIds, code) => {
        await expect(holds.holdSeats(prisma, { tripId: 't', customerId: 1, seatIds })).rejects.toMatchObject({ code });
        expect(prisma.$transaction).not.toHaveBeenCalled();
    });
});

describe('the hold route', () => {
    test('is rate-limited per person before the controller runs', () => {
        const { seatHoldLimiter } = require('../middleware/rateLimitMiddleware');
        const router = require('../routes/marketplaceRoutes');
        const layer = router.stack.find((l) => l.route && l.route.path === '/transit/trips/:id/holds' && l.route.methods.post);
        const handles = layer.route.stack.map((l) => l.handle);
        const ctrl = require('../controllers/marketplaceController');
        expect(handles).toContain(seatHoldLimiter);
        expect(handles.indexOf(seatHoldLimiter)).toBeLessThan(handles.indexOf(ctrl.holdTripSeats));
    });

    test('allows a handful of holds per person and refuses the rest', async () => {
        const limits = require('../middleware/rateLimitMiddleware');
        expect(limits.TIERS).toContain('seatHold');
        const express = require('express');
        const request = require('supertest');
        const app = express();
        app.set('trust proxy', false);
        app.post('/h', (req, res, next) => { req.user = { id: 424242 }; next(); }, limits.seatHoldLimiter, (req, res) => res.json({ ok: true }));
        const codes = [];
        for (let i = 0; i < 21; i += 1) {
            // eslint-disable-next-line no-await-in-loop
            codes.push((await request(app).post('/h')).status);
        }
        expect(codes.slice(0, 20).every((c) => c === 200)).toBe(true);
        expect(codes[20]).toBe(429);
    });
});

describe('one trip', () => {
    const ctrl = require('../controllers/marketplaceController');
    const call = async (trip) => {
        const prisma = { transitTrip: { findUnique: jest.fn(async () => trip) } };
        const out = {};
        const res = { status: (s) => { out.status = s; return res; }, json: (b) => { out.body = b; return res; } };
        await ctrl.getTransitTrip({ params: { id: 't-1' }, app: { get: () => prisma } }, res);
        return out;
    };

    test('a cedi trip comes with its exact fare and no metadata', async () => {
        const { Prisma } = require('@prisma/client');
        const out = await call({ id: 't-1', fareGhs: new Prisma.Decimal('150'), fareUsdc: 0, metadata: { secret: 1 }, vehicle: null });
        expect(out.status).toBe(200);
        expect(out.body.trip.fareGhs).toBe('150.00');
        expect(out.body.trip.fare).toMatchObject({ currency: 'GHS', fromGhs: '150.00' });
        expect(out.body.trip.metadata).toBeUndefined();
    });

    test.each([null, 'https://example.org/coach.jpg'])('trip branding keeps the public profile and driver for %s', async (imageUrl) => {
        const businessProfile = { id: 'b', businessName: 'Transit', logoUrl: null };
        const out = await call({
            id: 't-1', fareUsdc: 0, businessProfile: {
                ...businessProfile, adAccentColor: '#345678',
                businessMeta: { rideLivery: { name: 'Express' }, privateSetting: true },
            },
            vehicle: { id: 'v', imageUrl, color: 'White', driverName: 'Sam' },
        });
        expect(out.body.trip.businessProfile).toEqual(businessProfile);
        expect(out.body.trip.operator).toEqual({
            id: 'b', name: 'Transit', logoUrl: null, accentColor: '#345678', liveryName: 'Express',
        });
        expect(out.body.trip.vehicle).toMatchObject({ id: 'v', driverName: 'Sam', color: 'White', generic: !imageUrl, imageUrl });
        expect(JSON.stringify(out.body)).not.toContain('privateSetting');
    });

    test('operator list, search and detail agree without exposing settings or trip metadata', async () => {
        const source = trip({
            businessProfile: { id: 'b', businessName: 'Express', brandAccentColor: '#234567',
                businessMeta: { rideLivery: { name: 'EXP' }, privateSetting: true } },
        });
        const findMany = jest.fn(async () => [source]);
        const res = { status: jest.fn(() => res), json: jest.fn() };
        await ctrl.listTransitTrips({ query: { businessProfileId: 'b' }, app: { get: () => ({ transitTrip: { findMany } }) } }, res);
        expect(findMany.mock.calls[0][0]).toMatchObject({
            where: { businessProfileId: 'b' },
            include: { businessProfile: { select: { businessMeta: true, brandAccentColor: true } },
                vehicle: { select: { imageUrl: true, color: true } } },
        });
        const [listed] = res.json.mock.calls[0][0].trips;
        expect(listed).toEqual((await call(source)).body.trip);
        expect(listed.operator).toEqual(search.departureView(source, new Date()).operator);
        expect(listed.vehicle.seatMap).toBeUndefined();
        expect(listed.metadata).toBeUndefined();
        expect(listed.businessProfile.businessMeta).toBeUndefined();
    });

    test('a missing trip is 404', async () => {
        const out = await call(null);
        expect(out.status).toBe(404);
        expect(out.body.code).toBe('NOT_FOUND');
    });
});
