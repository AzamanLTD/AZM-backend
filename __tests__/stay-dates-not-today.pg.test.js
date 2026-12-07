'use strict';

// =============================================================================
// A ROOM IS BOOKED FOR ITS DATES, NOT FOR WHAT IT IS DOING TODAY
// (real PostgreSQL, with the reservation-capacity triggers installed).
//
// A room with a guest in it tonight, or being cleaned this morning, is free
// next week. The quote, the booking (pay later), the paid booking and the
// database trigger used to refuse any room whose status at that moment was
// not AVAILABLE, so a busy room could only be booked while it stood empty.
// What decides now:
//   D1. a room occupied today can be quoted, booked and paid for next week;
//       the same room for tonight is refused because its guest's stay
//       overlaps (BOOKED);
//   D2. a room being cleaned (DIRTY / CLEANING) can be booked for any dates,
//       tonight included;
//   D3. a room closed for some dates (HotelRoomBlock) is refused for nights
//       inside the closure and bookable outside it;
//   D4. a room out of service (MAINTENANCE) is refused for every date;
//   D5. a guest still in the room after their check-out day (not yet checked
//       out) keeps the room from being sold for tonight; next week is fine;
//   D6. the front-desk walk-in still needs a ready room now, and is refused
//       when another booking or a closure falls inside the nights asked for.
// =============================================================================

const { seedUser, seedBusiness } = require('./helpers/factories');

const url = process.env.TEST_DATABASE_URL;
const run = url ? describe : describe.skip;

run('a room is booked for its dates, not for today (PostgreSQL)', () => {
    let prisma;
    let stay;
    let ctrl;
    let HotelOpsService;

    const truncate = () => prisma.$executeRawUnsafe(
        'TRUNCATE TABLE "User", "BusinessProfile", "HotelRoom", "HotelRoomBlock", "Reservation", "Ticket", "SmartEscrow", '
        + '"SystemProfitFees", "AdminProfitLog", "FinancialOperation" RESTART IDENTITY CASCADE'
    );

    beforeAll(async () => {
        process.env.DATABASE_URL = url;
        process.env.NODE_ENV = 'test';
        const { PrismaClient } = require('@prisma/client');
        prisma = new PrismaClient();
        stay = require('../services/stayPaymentService');
        ctrl = require('../controllers/hotelMarketplaceController');
        ({ HotelOpsService } = require('../services/businessOS/hotelOpsService'));
    });
    afterAll(async () => { await prisma.$disconnect(); });
    beforeEach(truncate, 60000);
    afterEach(truncate, 60000);

    const dayDate = (offset) => {
        const n = new Date();
        return new Date(Date.UTC(n.getUTCFullYear(), n.getUTCMonth(), n.getUTCDate() + offset));
    };
    const day = (offset) => dayDate(offset).toISOString().slice(0, 10);
    const TONIGHT = { checkIn: day(0), checkOut: day(1) };
    const NEXT_WEEK = { checkIn: day(7), checkOut: day(9) };

    async function seedHotel() {
        const { owner, biz } = await seedBusiness(prisma, { owner: { availableBalance: 0 } });
        await prisma.businessProfile.update({ where: { id: biz.id }, data: { category: 'HOSPITALITY' } });
        const room = await prisma.hotelRoom.create({
            data: {
                businessProfileId: biz.id, roomNumber: '101', roomType: 'DELUXE', capacity: 2,
                basePriceUsdc: 50, amenities: [], imageUrls: [],
            },
        });
        return { owner, biz, room };
    }

    // A guest checked in at the front desk tonight for two nights: the room
    // is OCCUPIED and held by their stay.
    async function occupy(ctx) {
        const guest = await seedUser(prisma, { availableBalance: 0 });
        const svc = new HotelOpsService(prisma);
        const walkIn = await svc.createWalkIn(ctx.biz.id, { customerId: guest.id, roomId: ctx.room.id, nights: 2 });
        const room = await prisma.hotelRoom.findUnique({ where: { id: ctx.room.id } });
        expect(room).toEqual(expect.objectContaining({ status: 'OCCUPIED', currentReservationId: walkIn.id }));
        return walkIn;
    }

    const quote = async (ctx, dates) => {
        let status = null; let body = null;
        await ctrl.getStayQuote({
            app: { get: () => prisma },
            params: { bizId: ctx.biz.bizId },
            query: { ...dates, guests: '2' },
        }, { status(c) { status = c; return this; }, json(b) { body = b; return this; } });
        expect(status).toBe(200);
        return body.rooms.find((r) => r.roomId === ctx.room.id);
    };

    const payFor = async (ctx, dates, key) => {
        const guest = await seedUser(prisma, { availableBalance: 500 });
        const p = await stay.priceStay(prisma, {
            bizId: ctx.biz.bizId, roomId: ctx.room.id, checkInDate: dates.checkIn, checkOutDate: dates.checkOut, partySize: 2,
        });
        return stay.bookPaidStay(prisma, {
            bizId: ctx.biz.bizId, roomId: ctx.room.id, customerId: guest.id,
            checkInDate: dates.checkIn, checkOutDate: dates.checkOut, partySize: 2,
            expectedTotalUsdc: p.totalUsdc.toFixed(6), clientRequestKey: key,
        });
    };

    // The pay-later booking (no payWith): through the controller.
    const bookUnpaid = async (ctx, dates) => {
        const guest = await seedUser(prisma, { availableBalance: 0 });
        let status = null; let body = null;
        await ctrl.createHotelReservation({
            app: { get: () => prisma },
            params: { bizId: ctx.biz.bizId },
            headers: {},
            get: () => undefined,
            body: { roomId: ctx.room.id, checkInDate: dates.checkIn, checkOutDate: dates.checkOut, partySize: 2 },
            user: { id: guest.id },
        }, { status(c) { status = c; return this; }, json(b) { body = b; return this; } });
        return { status, body };
    };

    test('D1: a room occupied today is bookable next week, and refused for tonight', async () => {
        const ctx = await seedHotel();
        await occupy(ctx);

        expect(await quote(ctx, NEXT_WEEK)).toEqual(expect.objectContaining({ bookable: true, reason: null }));
        const paid = await payFor(ctx, NEXT_WEEK, 'd1-paid');
        expect(paid.reservation.status).toBe('CONFIRMED');
        expect(paid.reservation.startDatetime.toISOString().slice(0, 10)).toBe(NEXT_WEEK.checkIn);

        // Pay later, for the week after (the paid stay holds next week).
        const later = await bookUnpaid(ctx, { checkIn: day(14), checkOut: day(15) });
        expect(later.status).toBe(201);
        expect(later.body.reservation.status).toBe('PENDING');

        // Tonight: the guest in the room is staying, so the dates overlap.
        expect(await quote(ctx, TONIGHT)).toEqual(expect.objectContaining({ bookable: false, reason: 'BOOKED' }));
        await expect(payFor(ctx, TONIGHT, 'd1-tonight')).rejects.toMatchObject({ code: 'BOOKED' });
        expect((await bookUnpaid(ctx, TONIGHT)).status).toBe(409);
        // The room is still the occupying guest's, untouched.
        expect((await prisma.hotelRoom.findUnique({ where: { id: ctx.room.id } })).status).toBe('OCCUPIED');
    });

    test('D2: a room being cleaned is bookable, tonight included', async () => {
        for (const status of ['DIRTY', 'CLEANING']) {
            const ctx = await seedHotel();
            await prisma.hotelRoom.update({ where: { id: ctx.room.id }, data: { status } });
            expect(await quote(ctx, TONIGHT)).toEqual(expect.objectContaining({ bookable: true, reason: null }));
            const paid = await payFor(ctx, TONIGHT, `d2-${status}`);
            expect(paid.reservation.status).toBe('CONFIRMED');
            expect((await bookUnpaid(ctx, NEXT_WEEK)).status).toBe(201);
            await truncate();
        }
    });

    test('D3: a room closed for some dates is refused inside the closure and bookable outside it', async () => {
        const ctx = await seedHotel();
        await prisma.hotelRoom.update({ where: { id: ctx.room.id }, data: { status: 'DIRTY' } });
        await prisma.hotelRoomBlock.create({ data: { roomId: ctx.room.id, startDate: dayDate(7), endDate: dayDate(10), reason: 'Painting' } });

        expect(await quote(ctx, NEXT_WEEK)).toEqual(expect.objectContaining({ bookable: false, reason: 'BLOCKED' }));
        await expect(payFor(ctx, NEXT_WEEK, 'd3-blocked')).rejects.toMatchObject({ code: 'BLOCKED' });
        expect((await bookUnpaid(ctx, NEXT_WEEK)).status).toBe(409);

        const after = { checkIn: day(10), checkOut: day(12) };
        expect(await quote(ctx, after)).toEqual(expect.objectContaining({ bookable: true, reason: null }));
        expect((await payFor(ctx, after, 'd3-after')).reservation.status).toBe('CONFIRMED');
        expect(await prisma.reservation.count()).toBe(1);
    });

    test('D4: a room out of service is refused for every date', async () => {
        const ctx = await seedHotel();
        await prisma.hotelRoom.update({ where: { id: ctx.room.id }, data: { status: 'MAINTENANCE' } });

        for (const dates of [TONIGHT, NEXT_WEEK]) {
            expect(await quote(ctx, dates)).toEqual(expect.objectContaining({ bookable: false, reason: 'ROOM_UNAVAILABLE' }));
            await expect(payFor(ctx, dates, `d4-${dates.checkIn}`)).rejects.toMatchObject({ code: 'ROOM_UNAVAILABLE' });
            expect((await bookUnpaid(ctx, dates)).status).toBe(409);
        }
        // The database refuses it too, whatever writes the row.
        const guest = await seedUser(prisma, { availableBalance: 0 });
        await expect(prisma.reservation.create({
            data: {
                reservationRef: 'RES-D4-DIRECT', businessProfileId: ctx.biz.id, customerId: guest.id, serviceItemId: ctx.room.id,
                startDatetime: dayDate(7), endDatetime: dayDate(9), amountUsdc: 100, depositUsdc: 0, status: 'PENDING',
            },
        })).rejects.toThrow();
        expect(await prisma.reservation.count()).toBe(0);
    });

    test('D5: a guest past their check-out day keeps the room for tonight; next week is fine', async () => {
        const ctx = await seedHotel();
        const walkIn = await occupy(ctx);
        // Their stay ended yesterday on paper, but they have not checked out.
        await prisma.reservation.update({ where: { id: walkIn.id }, data: { startDatetime: dayDate(-3), endDatetime: dayDate(-1) } });

        expect(await quote(ctx, TONIGHT)).toEqual(expect.objectContaining({ bookable: false, reason: 'OCCUPIED' }));
        await expect(payFor(ctx, TONIGHT, 'd5-tonight')).rejects.toMatchObject({ code: 'OCCUPIED' });
        expect((await bookUnpaid(ctx, TONIGHT)).status).toBe(409);
        expect(await prisma.reservation.count({ where: { status: { in: ['PENDING', 'CONFIRMED'] } } })).toBe(0);

        expect(await quote(ctx, NEXT_WEEK)).toEqual(expect.objectContaining({ bookable: true, reason: null }));
        expect((await payFor(ctx, NEXT_WEEK, 'd5-next')).reservation.status).toBe('CONFIRMED');
    });

    test('D6: a walk-in needs a ready room now, and nights free of other bookings and closures', async () => {
        const svc = new HotelOpsService(prisma);

        // Being cleaned: not ready for a guest at the desk.
        let ctx = await seedHotel();
        let guest = await seedUser(prisma, { availableBalance: 0 });
        await prisma.hotelRoom.update({ where: { id: ctx.room.id }, data: { status: 'CLEANING' } });
        await expect(svc.createWalkIn(ctx.biz.id, { customerId: guest.id, roomId: ctx.room.id, nights: 1 }))
            .rejects.toThrow(/not ready|not available/i);
        await truncate();

        // Booked from tomorrow: a three-night walk-in would run into it.
        ctx = await seedHotel();
        guest = await seedUser(prisma, { availableBalance: 0 });
        await payFor(ctx, { checkIn: day(1), checkOut: day(3) }, 'd6-booked');
        await expect(svc.createWalkIn(ctx.biz.id, { customerId: guest.id, roomId: ctx.room.id, nights: 3 }))
            .rejects.toThrow(/booked/i);
        expect((await prisma.hotelRoom.findUnique({ where: { id: ctx.room.id } })).status).toBe('AVAILABLE');
        await truncate();

        // Closed from tomorrow.
        ctx = await seedHotel();
        guest = await seedUser(prisma, { availableBalance: 0 });
        await prisma.hotelRoomBlock.create({ data: { roomId: ctx.room.id, startDate: dayDate(1), endDate: dayDate(4), reason: 'Painting' } });
        await expect(svc.createWalkIn(ctx.biz.id, { customerId: guest.id, roomId: ctx.room.id, nights: 3 }))
            .rejects.toThrow(/closed/i);
        expect(await prisma.reservation.count()).toBe(0);
    });
});
