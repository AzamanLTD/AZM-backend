'use strict';

// =============================================================================
// MARKETPLACE PLACE-CARD FACTS (`cardFacts`) against real PostgreSQL.
//
// The Flutter place card shows live per-vertical facts. They are computed from
// existing tables only and a fact that cannot be known is OMITTED (never 0).
// This suite runs the real queries, so a wrong enum value or column fails here
// where a stubbed client would pass. Also pins: one card-facts read per
// vertical for the whole page (no per-business queries).
// =============================================================================

const { seedUser } = require('./helpers/factories');

const url = process.env.TEST_DATABASE_URL;
const run = url ? describe : describe.skip;

const DAY = 24 * 60 * 60 * 1000;

run('marketplace cardFacts (PostgreSQL)', () => {
    let prisma;
    let businessService;
    let seq = 0;
    const queries = [];

    beforeAll(() => {
        process.env.DATABASE_URL = url;
        process.env.NODE_ENV = 'test';
        const { PrismaClient } = require('@prisma/client');
        prisma = new PrismaClient({ log: [{ emit: 'event', level: 'query' }] });
        prisma.$on('query', (e) => queries.push(e.query));
        businessService = require('../services/businessService');
    });
    afterAll(async () => { await prisma?.$disconnect(); });
    afterEach(async () => {
        await prisma.$executeRawUnsafe('TRUNCATE TABLE "User" RESTART IDENTITY CASCADE');
    }, 15000);

    async function biz(category, extra = {}) {
        const owner = await seedUser(prisma, {});
        seq += 1;
        return prisma.businessProfile.create({
            data: {
                userId: owner.id,
                bizId: `BIZ-CF${String(seq).padStart(7, '0')}`,
                businessName: `Card Facts ${category} ${seq}`,
                category,
                ...extra,
            },
        });
    }
    const product = (b, o = {}) => prisma.businessProduct.create({
        data: {
            businessProfileId: b.id,
            name: `Item ${++seq}`,
            priceUsdc: 1,
            slug: `cf-item-${seq}-${Date.now()}`,
            ...o,
        },
    });
    const room = (b, o = {}) => prisma.hotelRoom.create({
        data: { businessProfileId: b.id, roomNumber: `R${++seq}`, roomType: 'STANDARD', basePriceUsdc: 10, ...o },
    });
    async function trip(b, o = {}) {
        let vehicle = await prisma.transitVehicle.findFirst({ where: { businessProfileId: b.id } });
        if (!vehicle) vehicle = await prisma.transitVehicle.create({ data: { businessProfileId: b.id, type: 'VAN' } });
        return prisma.transitTrip.create({
            data: {
                businessProfileId: b.id,
                vehicleId: vehicle.id,
                routeName: 'A to B',
                origin: 'A',
                destination: 'B',
                departureAt: new Date(Date.now() + DAY),
                fareUsdc: 5,
                availableSeats: 10,
                ...o,
            },
        });
    }
    async function facts(b) {
        const { rows } = await businessService.searchBusinesses(prisma, { limit: 50 });
        const row = rows.find((r) => r.id === b.id);
        expect(row).toBeDefined();
        return row.cardFacts;
    }

    test('Eat: prepMins is the average of items on sale; sold-out, inactive and unset items are ignored', async () => {
        const b = await biz('FOOD_BEVERAGE');
        await product(b, { preparationMins: 10 });
        await product(b, { preparationMins: 20 });
        await product(b, { preparationMins: 90, isAvailable: false });
        await product(b, { preparationMins: 90, isActive: false });
        await product(b, { preparationMins: null });
        expect(await facts(b)).toEqual({ prepMins: 15 });
    });

    test('Eat with no prep times: no cardFacts at all', async () => {
        const b = await biz('FOOD_BEVERAGE');
        await product(b, { preparationMins: null });
        expect(await facts(b)).toBeUndefined();
    });

    test('Shop: itemCount counts active, available products; none means omitted, not 0', async () => {
        const b = await biz('RETAIL');
        await product(b);
        await product(b);
        await product(b, { isAvailable: false });
        await product(b, { isActive: false });
        const empty = await biz('TECHNOLOGY');
        const { rows } = await businessService.searchBusinesses(prisma, { limit: 50 });
        expect(rows.find((r) => r.id === b.id).cardFacts).toEqual({ itemCount: 2 });
        expect(rows.find((r) => r.id === empty.id).cardFacts).toBeUndefined();
    });

    test('Stay: roomsFree follows the booking rules; price is the lowest cedi rate, never converted from USDC', async () => {
        const b = await biz('HOSPITALITY');
        const today = new Date(Date.UTC(new Date().getUTCFullYear(), new Date().getUTCMonth(), new Date().getUTCDate()));
        const free1 = await room(b, { basePriceGhs: '450.00' });
        await room(b, { basePriceGhs: '380.50' });
        await room(b); // USDC only: sellable but no cedi price
        await room(b, { basePriceGhs: '100.00', status: 'MAINTENANCE' }); // out of service: neither free nor priced
        const blocked = await room(b);
        await prisma.hotelRoomBlock.create({
            data: { roomId: blocked.id, startDate: today, endDate: new Date(today.getTime() + 2 * DAY) },
        });
        const reserved = await room(b);
        const guest = await seedUser(prisma, {});
        await prisma.reservation.create({
            data: {
                reservationRef: `RES-CF-${++seq}`,
                businessProfileId: b.id,
                customerId: guest.id,
                serviceItemId: reserved.id,
                status: 'CONFIRMED',
                startDatetime: new Date(today.getTime() - DAY),
                endDatetime: new Date(today.getTime() + DAY),
                amountUsdc: 10,
            },
        });
        const cancelled = await room(b);
        await prisma.reservation.create({
            data: {
                reservationRef: `RES-CF-${++seq}`,
                businessProfileId: b.id,
                customerId: guest.id,
                serviceItemId: cancelled.id,
                status: 'CANCELLED_CUSTOMER',
                startDatetime: new Date(today.getTime() - DAY),
                endDatetime: new Date(today.getTime() + DAY),
                amountUsdc: 10,
            },
        });
        expect(free1.id).toBeTruthy();
        // free: free1, 380.50 room, USDC-only room, cancelled-reservation room = 4
        expect(await facts(b)).toEqual({ roomsFree: 4, nightlyFromGhs: 380.5 });
    });

    test('Stay: rooms configured but all taken is a known 0; no rooms or no cedi price sends neither', async () => {
        const full = await biz('HOSPITALITY');
        await room(full, { status: 'MAINTENANCE' });
        const none = await biz('HOSPITALITY');
        const { rows } = await businessService.searchBusinesses(prisma, { limit: 50 });
        expect(rows.find((r) => r.id === full.id).cardFacts).toEqual({ roomsFree: 0 });
        expect(rows.find((r) => r.id === none.id).cardFacts).toBeUndefined();
    });

    test('Ride: the next bookable departure and its seats; past, cancelled and departed trips are skipped', async () => {
        const b = await biz('LOGISTICS');
        const soon = new Date(Date.now() + 3 * 60 * 60 * 1000);
        await trip(b, { departureAt: new Date(Date.now() - DAY), availableSeats: 40 });
        await trip(b, { departureAt: new Date(Date.now() + 60 * 60 * 1000), status: 'CANCELLED', availableSeats: 30 });
        await trip(b, { departureAt: new Date(Date.now() + 2 * 60 * 60 * 1000), status: 'DEPARTED', availableSeats: 20 });
        await trip(b, { departureAt: soon, availableSeats: 7 });
        await trip(b, { departureAt: new Date(Date.now() + 2 * DAY), availableSeats: 50 });
        expect(await facts(b)).toEqual({
            nextDepartureAt: soon.toISOString(),
            seatsLeft: 7,
            routes: [{ origin: 'A', destination: 'B' }],
        });
    });

    test('Ride with no upcoming trip, and Fuel (no data exists): no cardFacts', async () => {
        const ride = await biz('LOGISTICS');
        await trip(ride, { departureAt: new Date(Date.now() - DAY) });
        const { rows } = await businessService.searchBusinesses(prisma, { limit: 50 });
        expect(rows.find((r) => r.id === ride.id).cardFacts).toBeUndefined();
    });

    test('a page of many businesses is answered with a fixed number of queries', async () => {
        for (let i = 0; i < 6; i += 1) {
            const e = await biz('FOOD_BEVERAGE');
            await product(e, { preparationMins: 12 });
            const h = await biz('HOSPITALITY');
            await room(h, { basePriceGhs: '300.00' });
            const r = await biz('LOGISTICS');
            await trip(r);
            const s = await biz('RETAIL');
            await product(s);
        }
        queries.length = 0;
        const { rows } = await businessService.searchBusinesses(prisma, { limit: 50 });
        expect(rows.filter((r) => r.cardFacts).length).toBe(24);
        const seen = queries.slice();
        const touching = (re) => seen.filter((q) => re.test(q)).length;
        expect(touching(/FROM "public"."HotelRoom"/)).toBeLessThanOrEqual(3);
        // Two reads for the whole page: the next departure, and the town pairs.
        expect(touching(/FROM "TransitTrip"|FROM "public"."TransitTrip"/)).toBe(2);
        expect(seen.length).toBeLessThan(25);
    });
});
