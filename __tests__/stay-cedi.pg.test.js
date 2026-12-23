'use strict';

// =============================================================================
// HOTEL STAYS IN CEDIS (real PostgreSQL).
//   C1. A room with cedi rates is quoted in cedis (exact, nightly, weekend
//       and an override with no cedi price make the night unknown), never a
//       conversion of the USDC rate; a rate never set is null, never 0.
//   C2. Paying a cedi stay: the cedi wallet funds a GHS booking escrow (price
//       held, fee realized), the stay is confirmed, the QR check-in releases
//       the price to the hotel's cedi wallet once. The GHS ledger balances.
//   C3. A short cedi balance rolls everything back: nothing written.
//   C4. The approved cedi total must match exactly (PRICE_CHANGED otherwise);
//       an old USDC approval is refused for a cedi stay.
//   C5. The hotel cancelling refunds the price and the fee in cedis; the
//       guest cancelling early gets the price back and the fee is kept.
//   C6. A no-show split of a cedi stay: the agreed share to the hotel, the
//       rest back to the guest, to the pesewa.
//   C7. With the cedi-wallet switch off, a cedi-only room cannot be paid in
//       the app (NO_PRICE, nothing written); a room that also has a USDC
//       rate still books in USDC.
//   C8. A pay-at-the-hotel booking of a cedi room is a cedi reservation.
//   C10. A walk-in in cedis with a cedi deposit; the guest list in exact cedi strings.
//   C9. Room and override writes: cedi rates are validated; an override in
//       cedis only is allowed; the DDL re-runs without change.
// =============================================================================

const { seedUser, seedBusiness } = require('./helpers/factories');

const url = process.env.TEST_DATABASE_URL;
const run = url ? describe : describe.skip;

run('hotel stays in cedis (PostgreSQL)', () => {
    jest.setTimeout(60000);
    let prisma;
    let stay;
    let lifecycle;
    let escrowSvc;
    let ledger;

    const truncate = () => prisma.$executeRawUnsafe(
        'TRUNCATE TABLE "User", "BusinessProfile", "HotelRoom", "HotelRateOverride", "Reservation", "Ticket", "SmartEscrow", '
        + '"SystemProfitFees", "AdminProfitLog", "FinancialOperation" RESTART IDENTITY CASCADE'
    );

    beforeAll(async () => {
        process.env.DATABASE_URL = url;
        process.env.NODE_ENV = 'test';
        const { PrismaClient } = require('@prisma/client');
        prisma = new PrismaClient();
        stay = require('../services/stayPaymentService');
        lifecycle = require('../services/reservationLifecycleService');
        escrowSvc = require('../services/bookingEscrowService');
        ledger = require('../services/ledgerService');
    });
    afterAll(async () => {
        await prisma.globalSettings.update({ where: { id: 1 }, data: { nativeGhsPurchaseEnabled: false, smartEscrowFeePctGhs: null } }).catch(() => null);
        await prisma.$disconnect();
    });
    beforeEach(async () => {
        await truncate();
        await prisma.globalSettings.upsert({
            where: { id: 1 },
            update: { nativeGhsPurchaseEnabled: true, smartEscrowFeePctGhs: '0.0100' },
            create: { id: 1, nativeGhsPurchaseEnabled: true, smartEscrowFeePctGhs: '0.0100' },
        });
    }, 60000);
    afterEach(truncate, 60000);

    // A Monday at least a week ahead, so the nights are Mon and Tue (no weekend).
    const monday = () => {
        const n = new Date();
        const d = new Date(Date.UTC(n.getUTCFullYear(), n.getUTCMonth(), n.getUTCDate() + 8));
        while (d.getUTCDay() !== 1) d.setUTCDate(d.getUTCDate() + 1);
        return d;
    };
    const iso = (d) => d.toISOString().slice(0, 10);
    const plus = (d, n) => { const x = new Date(d); x.setUTCDate(x.getUTCDate() + n); return x; };
    const IN = iso(monday());
    const OUT = iso(plus(monday(), 2));

    async function seedHotel({ ghs = '450.00', weekendGhs = null, usdc = 0 } = {}) {
        const { owner, biz } = await seedBusiness(prisma, { owner: { availableBalance: 0 } });
        await prisma.businessProfile.update({ where: { id: biz.id }, data: { category: 'HOSPITALITY' } });
        const room = await prisma.hotelRoom.create({
            data: {
                businessProfileId: biz.id, roomNumber: '204', roomType: 'DELUXE', floor: 2, capacity: 2,
                basePriceUsdc: usdc, basePriceGhs: ghs, weekendPriceGhs: weekendGhs, amenities: [], imageUrls: [],
            },
        });
        return { owner, biz, room };
    }
    const ghsOf = async (id) => Number((await prisma.user.findUnique({ where: { id }, select: { nativeGhsBalance: true } })).nativeGhsBalance);
    const pay = (ctx, guest, key, approved) => stay.bookPaidStay(prisma, {
        bizId: ctx.biz.bizId, roomId: ctx.room.id, customerId: guest.id, checkInDate: IN, checkOutDate: OUT,
        partySize: 2, expectedTotalGhs: approved, clientRequestKey: key,
    });
    const balanceOf = async (code) => (await ledger.accountBalance(prisma, code)).balance;

    test('C1: cedi quote, nightly rule, unknown is never 0', async () => {
        const ctx = await seedHotel({ ghs: '450.00', weekendGhs: '520.00' });
        const p = await stay.priceStay(prisma, { bizId: ctx.biz.bizId, roomId: ctx.room.id, checkInDate: IN, checkOutDate: OUT, partySize: 2 });
        expect(p.currency).toBe('GHS');
        expect(p.amountGhs.toFixed(2)).toBe('900.00');
        expect(p.feeGhs.toFixed(2)).toBe('9.00');
        expect(p.totalGhsWithFee.toFixed(2)).toBe('909.00');

        // A weekend night takes the weekend cedi rate.
        const sat = plus(monday(), 5);
        const wk = await stay.priceStay(prisma, { bizId: ctx.biz.bizId, roomId: ctx.room.id, checkInDate: iso(sat), checkOutDate: iso(plus(sat, 1)), partySize: 1 });
        expect(wk.amountGhs.toFixed(2)).toBe('520.00');

        // An override with a USDC price only makes that night's cedi price
        // unknown; with no USDC rate either, nothing can be priced.
        await prisma.hotelRateOverride.create({ data: { businessProfileId: ctx.biz.id, roomType: 'DELUXE', date: new Date(`${IN}T00:00:00Z`), priceUsdc: 40 } });
        const { findNightlyRates, nightlyGhsTotal } = require('../services/hotelPricingService');
        const room = await prisma.hotelRoom.findUnique({ where: { id: ctx.room.id } });
        const nights = await findNightlyRates(prisma, room, new Date(`${IN}T00:00:00Z`), new Date(`${OUT}T00:00:00Z`));
        expect(nights.map((n) => n.priceGhs)).toEqual([null, '450.00']);
        expect(nightlyGhsTotal(nights)).toBeNull();

        // The public room: cedi rate as an exact string, the unset USDC rate null.
        const ctrl = require('../controllers/hotelMarketplaceController');
        const res = { statusCode: 200, status(c) { this.statusCode = c; return this; }, json(b) { this.body = JSON.parse(JSON.stringify(b)); return this; } };
        await ctrl.getBusinessDetail({ app: { get: () => prisma }, params: { bizId: ctx.biz.bizId } }, res);
        expect(res.statusCode).toBe(200);
        const pub = res.body.data.hotelRooms[0];
        expect(pub).toEqual(expect.objectContaining({ priceGhs: '450.00', weekendPriceGhs: '520.00', basePriceUsdc: null, weekendPriceUsdc: null }));

        // The stay quote: cedi totals with the fee; the USDC total unknown.
        const q = { statusCode: 200, status(c) { this.statusCode = c; return this; }, json(b) { this.body = JSON.parse(JSON.stringify(b)); return this; } };
        const later = plus(monday(), 14);
        await ctrl.getStayQuote({ app: { get: () => prisma }, params: { bizId: ctx.biz.bizId }, query: { checkIn: iso(later), checkOut: iso(plus(later, 2)), guests: '2' } }, q);
        expect(q.statusCode).toBe(200);
        expect(q.body.rooms[0]).toEqual(expect.objectContaining({
            roomNumber: '204', bookable: true, payCurrency: 'GHS', totalGhs: '900.00', feeGhs: '9.00', payTotalGhs: '909.00', totalUsdc: null, payTotalUsdc: null,
        }));
    });

    test('an unready room rolls back check-in and leaves the booking unchanged', async () => {
        const ctx = await seedHotel();
        const guest = await seedUser(prisma, { nativeGhsBalance: '1000.00' });
        const out = await pay(ctx, guest, 'room-unready', '909.00');
        await prisma.hotelRoom.update({ where: { id: ctx.room.id }, data: { status: 'DIRTY' } });
        await expect(lifecycle.checkInReservation(prisma, {
            method: 'QR', reservationId: out.reservation.id, businessProfileId: ctx.biz.id, requireFreshClaim: true,
        })).rejects.toMatchObject({ code: 'RESERVATION_NOT_CHECKIN_READY' });
        expect(await prisma.reservation.findUnique({ where: { id: out.reservation.id } }))
            .toMatchObject({ status: 'CONFIRMED', checkedInAt: null });
        expect(await prisma.smartEscrow.findUnique({ where: { id: out.payment.escrowId } }))
            .toMatchObject({ status: 'FUNDED' });
        expect(await ghsOf(ctx.owner.id)).toBe(0);
    });

    test('C2: pay in cedis, held, released to the hotel once at the QR check-in', async () => {
        const ctx = await seedHotel();
        const guest = await seedUser(prisma, { nativeGhsBalance: '1000.00' });
        const out = await pay(ctx, guest, 'c2', '909.00');
        expect(out.reservation).toEqual(expect.objectContaining({ status: 'CONFIRMED', currency: 'GHS' }));
        expect(Number(out.reservation.amountGhs)).toBe(900);
        expect(out.payment).toEqual(expect.objectContaining({ currency: 'GHS', amountGhs: '900.00', feeGhs: '9.00', totalGhs: '909.00', heldUntil: 'CHECK_IN' }));
        const escrow = await prisma.smartEscrow.findUnique({ where: { id: out.payment.escrowId } });
        expect(escrow).toEqual(expect.objectContaining({ status: 'FUNDED', currency: 'GHS', fundingSource: 'GHS_WALLET', amountUsdc: null }));
        expect(await ghsOf(guest.id)).toBeCloseTo(91, 2);
        expect(Number(await balanceOf(`ghs:escrow:escrow-${escrow.id}:locked`))).toBeCloseTo(900, 2);
        // No USDC moved at all.
        const g = await prisma.user.findUnique({ where: { id: guest.id }, select: { escrowLockedBalance: true } });
        expect(Number(g.escrowLockedBalance)).toBe(0);

        await lifecycle.checkInReservation(prisma, { method: 'QR', reservationId: out.reservation.id, businessProfileId: ctx.biz.id, requireFreshClaim: true });
        expect(await prisma.hotelRoom.findUnique({ where: { id: ctx.room.id } }))
            .toMatchObject({ status: 'OCCUPIED', currentReservationId: out.reservation.id, checkedInAt: expect.any(Date) });
        expect((await prisma.smartEscrow.findUnique({ where: { id: escrow.id } })).status).toBe('SETTLED');
        expect(await ghsOf(ctx.owner.id)).toBeCloseTo(900, 2);
        expect(Number(await balanceOf(`ghs:escrow:escrow-${escrow.id}:locked`))).toBeCloseTo(0, 2);
        await expect(lifecycle.checkInReservation(prisma, { method: 'QR', reservationId: out.reservation.id, businessProfileId: ctx.biz.id, requireFreshClaim: true }))
            .rejects.toMatchObject({ code: 'RESERVATION_ALREADY_CHECKED_IN' });
        expect(await ghsOf(ctx.owner.id)).toBeCloseTo(900, 2);

        // A replay with the same key returns the stay, charges nothing.
        const again = await pay(ctx, guest, 'c2', '909.00');
        expect(again.replayed).toBe(true);
        expect(await ghsOf(guest.id)).toBeCloseTo(91, 2);
    });

    test('C3: a short cedi balance writes nothing', async () => {
        const ctx = await seedHotel();
        const guest = await seedUser(prisma, { nativeGhsBalance: '100.00' });
        await expect(pay(ctx, guest, 'c3', '909.00')).rejects.toMatchObject({ code: 'GHS_INSUFFICIENT_BALANCE' });
        expect(await prisma.reservation.count()).toBe(0);
        expect(await prisma.smartEscrow.count()).toBe(0);
        expect(await prisma.ticket.count()).toBe(0);
        expect(await ghsOf(guest.id)).toBeCloseTo(100, 2);
    });

    test('C4: the approved cedi total must match exactly', async () => {
        const ctx = await seedHotel();
        const guest = await seedUser(prisma, { nativeGhsBalance: '1000.00' });
        await expect(pay(ctx, guest, 'c4', '900.00')).rejects.toMatchObject({ code: 'PRICE_CHANGED', payTotalGhs: '909.00' });
        await expect(stay.bookPaidStay(prisma, {
            bizId: ctx.biz.bizId, roomId: ctx.room.id, customerId: guest.id, checkInDate: IN, checkOutDate: OUT,
            partySize: 2, expectedTotalUsdc: '60.000000', clientRequestKey: 'c4-usdc',
        })).rejects.toMatchObject({ code: 'PRICE_CHANGED' });
        expect(await prisma.reservation.count()).toBe(0);
        expect(await ghsOf(guest.id)).toBeCloseTo(1000, 2);
    });

    test('C5: hotel cancel refunds price and fee in cedis; guest cancel keeps the fee', async () => {
        const ctx = await seedHotel();
        const guest = await seedUser(prisma, { nativeGhsBalance: '2000.00' });
        const first = await pay(ctx, guest, 'c5-a', '909.00');
        await lifecycle.businessCancelReservation(prisma, { reservationId: first.reservation.id, businessProfileId: ctx.biz.id, reason: 'Flooded' });
        const e1 = await prisma.smartEscrow.findUnique({ where: { id: first.payment.escrowId } });
        expect(e1.status).toBe('REFUNDED');
        expect(await ghsOf(guest.id)).toBeCloseTo(2000, 2);
        const h1 = await prisma.transactionHistory.findUnique({ where: { txHash: e1.refundTxHash } });
        expect(Number(h1.amountGhs)).toBeCloseTo(909, 2);

        // The guest cancels well before the stay: price back, fee kept.
        const second = await pay(ctx, guest, 'c5-b', '909.00');
        await lifecycle.cancelReservation(prisma, { reservationId: second.reservation.id, customerId: guest.id });
        expect((await prisma.reservation.findUnique({ where: { id: second.reservation.id } })).status).toBe('CANCELLED_CUSTOMER');
        expect(await ghsOf(guest.id)).toBeCloseTo(2000 - 9, 2);
        expect(Number(await balanceOf(`ghs:escrow:escrow-${second.payment.escrowId}:locked`))).toBeCloseTo(0, 2);
    });

    test('C6: a no-show split of a cedi stay, to the pesewa', async () => {
        const ctx = await seedHotel({ ghs: '333.33' });
        const guest = await seedUser(prisma, { nativeGhsBalance: '1000.00' });
        const p = await stay.priceStay(prisma, { bizId: ctx.biz.bizId, roomId: ctx.room.id, checkInDate: IN, checkOutDate: OUT, partySize: 2 });
        const out = await pay(ctx, guest, 'c6', p.totalGhsWithFee.toFixed(2));
        const before = await ghsOf(guest.id);
        const split = await escrowSvc.splitReleaseFundedEscrow(prisma, {
            escrowId: out.payment.escrowId, penaltyPct: 0.25, maxPct: 1, reason: 'No-show',
            bookingType: 'RESERVATION', bookingId: out.reservation.id,
        });
        expect(split.escrow.status).toBe('RELEASED');
        const r = await prisma.reservation.findUnique({ where: { id: out.reservation.id } });
        expect(r.status).toBe('NO_SHOW');
        // 666.66 x 25% = 166.665 -> 166.67 to the hotel, 499.99 back.
        expect(Number(r.penaltyAmountGhs)).toBeCloseTo(166.67, 2);
        expect(await ghsOf(ctx.owner.id)).toBeCloseTo(166.67, 2);
        expect(await ghsOf(guest.id)).toBeCloseTo(before + 499.99, 2);
        expect(Number(await balanceOf(`ghs:escrow:escrow-${out.payment.escrowId}:locked`))).toBeCloseTo(0, 2);
    });

    test('C7: cedi wallet switch off: a cedi-only room is not paid in the app; a room with a USDC rate is', async () => {
        await prisma.globalSettings.update({ where: { id: 1 }, data: { nativeGhsPurchaseEnabled: false } });
        const ctx = await seedHotel();
        const guest = await seedUser(prisma, { nativeGhsBalance: '1000.00', availableBalance: 500 });
        await expect(pay(ctx, guest, 'c7', '909.00')).rejects.toMatchObject({ code: 'NO_PRICE' });
        expect(await prisma.reservation.count()).toBe(0);

        const both = await seedHotel({ usdc: 50 });
        const p = await stay.priceStay(prisma, { bizId: both.biz.bizId, roomId: both.room.id, checkInDate: IN, checkOutDate: OUT, partySize: 2 });
        expect(p.currency).toBe('USDC');
        const out = await stay.bookPaidStay(prisma, {
            bizId: both.biz.bizId, roomId: both.room.id, customerId: guest.id, checkInDate: IN, checkOutDate: OUT,
            partySize: 2, expectedTotalUsdc: p.totalUsdc.toFixed(6), clientRequestKey: 'c7-usdc',
        });
        expect(out.payment.currency).toBe('USDC');
        expect(out.reservation.currency).toBeNull();
    });

    test('C8: booking a cedi room to pay at the hotel is a cedi reservation', async () => {
        const ctx = await seedHotel();
        const guest = await seedUser(prisma, {});
        const ctrl = require('../controllers/hotelMarketplaceController');
        const headers = {};
        const res = { locals: {}, statusCode: 200, status(c) { this.statusCode = c; return this; }, json(b) { this.body = JSON.parse(JSON.stringify(b)); return this; } };
        await ctrl.createHotelReservation({
            app: { get: () => prisma }, params: { bizId: ctx.biz.bizId }, headers, get: (h) => headers[String(h).toLowerCase()],
            user: { id: guest.id }, body: { roomId: ctx.room.id, checkInDate: IN, checkOutDate: OUT, partySize: 2 },
        }, res);
        expect(res.statusCode).toBe(201);
        expect(res.body.reservation).toEqual(expect.objectContaining({ currency: 'GHS', status: 'PENDING' }));
        expect(Number(res.body.reservation.amountGhs)).toBe(900);
    });

    test('C9: room and override writes; the DDL re-runs cleanly', async () => {
        const { HotelOpsService } = require('../services/businessOS/hotelOpsService');
        const ctx = await seedHotel({ ghs: null });
        const svc = new HotelOpsService(prisma);
        await expect(svc.updateRoom(ctx.room.id, { basePriceGhs: '12.345' }, ctx.biz.id)).rejects.toMatchObject({ code: 'INVALID_GHS_RATE' });
        await expect(svc.updateRoom(ctx.room.id, { basePriceGhs: '0' }, ctx.biz.id)).rejects.toMatchObject({ code: 'INVALID_GHS_RATE' });
        const updated = await svc.updateRoom(ctx.room.id, { basePriceGhs: '480', weekendPriceGhs: '550.50' }, ctx.biz.id);
        expect(Number(updated.basePriceGhs)).toBe(480);
        const cleared = await svc.updateRoom(ctx.room.id, { weekendPriceGhs: '' }, ctx.biz.id);
        expect(cleared.weekendPriceGhs).toBeNull();

        const created = await svc.createRoom({ businessProfileId: ctx.biz.id, roomNumber: '305', roomType: 'SUITE', floor: 3, basePriceGhs: '900', capacity: 3 });
        expect(Number(created.basePriceUsdc)).toBe(0);
        expect(Number(created.basePriceGhs)).toBe(900);

        await expect(svc.upsertRateOverride(ctx.biz.id, { roomType: 'DELUXE', date: IN })).rejects.toMatchObject({ code: 'PRICE_REQUIRED' });
        const ov = await svc.upsertRateOverride(ctx.biz.id, { roomType: 'DELUXE', date: IN, priceGhs: '600.00', note: 'Festival' });
        expect(ov.priceUsdc).toBeNull();
        expect(Number(ov.priceGhs)).toBe(600);
        const cal = await svc.getRateCalendar(ctx.biz.id, 30);
        const cell = cal.calendar.find((d) => d.date === IN).cells.DELUXE;
        expect(cell).toEqual(expect.objectContaining({ priceGhs: '600.00', hasOverride: true }));

        // The database refuses a zero cedi rate and a currency-less cedi price.
        await expect(prisma.hotelRoom.update({ where: { id: ctx.room.id }, data: { basePriceGhs: '0' } })).rejects.toBeTruthy();
        await expect(prisma.reservation.create({ data: {
            reservationRef: 'RES-BAD1', businessProfileId: ctx.biz.id, customerId: ctx.owner.id,
            startDatetime: new Date(`${IN}T00:00:00Z`), endDatetime: new Date(`${OUT}T00:00:00Z`), amountUsdc: 0, amountGhs: '10.00',
        } })).rejects.toBeTruthy();

        const { STAY_CEDI_DDL } = require('../infra/lib/stayCediDdl');
        for (const sql of STAY_CEDI_DDL) await prisma.$executeRawUnsafe(sql);
        for (const sql of STAY_CEDI_DDL) await prisma.$executeRawUnsafe(sql);
    });

    test('C10: a walk-in in cedis with a cedi deposit; the guest list sends cedi as exact strings', async () => {
        const { HotelOpsService } = require('../services/businessOS/hotelOpsService');
        const ctx = await seedHotel();
        const guest = await seedUser(prisma, {});
        const svc = new HotelOpsService(prisma);
        await expect(svc.createWalkIn(ctx.biz.id, { customerId: guest.id, roomId: ctx.room.id, nights: 2, depositGhs: '-5' }))
            .rejects.toMatchObject({ code: 'INVALID_GHS_RATE' });
        expect(await prisma.reservation.count()).toBe(0);

        const r = await svc.createWalkIn(ctx.biz.id, { customerId: guest.id, roomId: ctx.room.id, nights: 2, depositGhs: '200.50' });
        expect(r.currency).toBe('GHS');
        expect(Number(r.amountGhs)).toBe(900);
        expect(Number(r.depositGhs)).toBe(200.5);
        // The database refuses a zero cedi deposit (none is NULL).
        await expect(prisma.reservation.update({ where: { id: r.id }, data: { depositGhs: '0' } })).rejects.toBeTruthy();

        const ctrl = require('../controllers/reservationController');
        const res = { statusCode: 200, status(c) { this.statusCode = c; return this; }, json(b) { this.body = JSON.parse(JSON.stringify(b)); return this; } };
        await ctrl.listMyReservations({ app: { get: () => prisma }, user: { id: guest.id }, query: {} }, res);
        expect(res.statusCode).toBe(200);
        const mine = res.body.reservations[0];
        expect(mine).toEqual(expect.objectContaining({
            currency: 'GHS', amountGhs: '900.00', depositGhs: '200.50', penaltyAmountGhs: null,
            room: { id: ctx.room.id, roomNumber: '204', roomType: 'DELUXE', floor: 2 },
        }));
    });
});
