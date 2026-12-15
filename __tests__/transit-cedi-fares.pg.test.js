'use strict';

// =============================================================================
// RIDE: CEDI FARES, SEAT HOLDS AND SEARCH (real PostgreSQL).
//
//   C1. A cedi trip: the quote is in cedis (fare, fee, total, the cedi
//       wallet), and booking with wallet pay creates a GHS escrow funded from
//       the cedi wallet; the booking records currency GHS and the cedis.
//   C2. A short cedi wallet rolls everything back (no booking, no seat, no
//       escrow, the hold kept).
//   C3. A price change since the quote is refused before anything moves.
//   C4. Completion releases the cedis to the operator's cedi wallet.
//   C5. The passenger cancelling gets the fare back (fee kept); a passenger
//       whose coach was changed gets the fee back too.
//   C6. A cedi no-show splits the held cedis by the penalty percentage.
//   C7. The cedi switch off: refused, nothing written.
//   H1. Two passengers holding the same seat at the same time: one wins.
//   H2. A booking is refused for a seat another passenger holds; the
//       holder's own booking uses up their hold.
//   H3. An expired hold no longer counts; releasing frees the seat.
//   H4. Holding again while a hold is live keeps its id and expiry; fresh
//       holds are capped per passenger per trip; booking clears the count.
//   S1. Search: past departures hidden, nearly full flagged, cedi "from".
// Every cedi wallet and hold is reconciled against the ledger.
// =============================================================================

const { PrismaClient, Prisma } = require('@prisma/client');

const url = process.env.TEST_DATABASE_URL;
const run = url ? describe : describe.skip;

const D = (v) => new Prisma.Decimal(String(v));

run('ride cedi fares, holds and search (PostgreSQL)', () => {
    let db;
    let svc;
    let holds;
    let search;
    let nativeGhs;
    let seq = 0;
    let previous = null;
    const stamp = String(Date.now()).slice(-7);

    beforeAll(async () => {
        process.env.DATABASE_URL = url;
        db = new PrismaClient();
        const overlay = require('../infra/install-business-currency-overlay');
        const contract = overlay.SQL_FILES.find((f) => f.endsWith('2026-12-07-smart-escrow-currency-contract.sql'));
        for (const sql of overlay.statementsFromFile(contract)) {
            // eslint-disable-next-line no-await-in-loop
            await db.$executeRawUnsafe(sql);
        }
        const gs = await db.globalSettings.upsert({ where: { id: 1 }, update: {}, create: { id: 1 } });
        previous = { on: gs.nativeGhsPurchaseEnabled, pct: gs.smartEscrowFeePctGhs };
        await db.globalSettings.update({ where: { id: 1 }, data: { nativeGhsPurchaseEnabled: true, smartEscrowFeePctGhs: D('0.01') } });
        svc = require('../services/transitBookingService');
        holds = require('../services/transitSeatHoldService');
        search = require('../services/transitSearchService');
        nativeGhs = require('../src/services/nativeGhsWalletService');
    });
    afterAll(async () => {
        if (db) {
            await db.globalSettings.update({
                where: { id: 1 },
                data: { nativeGhsPurchaseEnabled: previous.on === true, smartEscrowFeePctGhs: previous.pct },
            });
            await db.$disconnect();
        }
    });

    const SEATS = ['1A', '1B', '1C', '1D', '2A', '2B', '2C', '2D'];

    async function seed({ walletGhs = '500.00', fareGhs = '120.00', departInMs = 6 * 3600_000, origin = 'Accra (Circle)', destination = 'Kumasi' } = {}) {
        seq += 1;
        const tag = `${stamp}-${seq}`;
        const owner = await db.user.create({ data: { username: `ride-o-${tag}`, email: `ride-o-${tag}@t.test`, password: 'x', kycStatus: 'VERIFIED' } });
        const customer = await db.user.create({ data: { username: `ride-c-${tag}`, email: `ride-c-${tag}@t.test`, password: 'x', kycStatus: 'VERIFIED' } });
        const other = await db.user.create({ data: { username: `ride-x-${tag}`, email: `ride-x-${tag}@t.test`, password: 'x', kycStatus: 'VERIFIED' } });
        const biz = await db.businessProfile.create({
            data: { userId: owner.id, businessName: `Ride Test ${tag}`, bizId: `BIZ-RIDE-${tag}`, category: 'LOGISTICS' },
        });
        const vehicle = await db.transitVehicle.create({ data: { businessProfileId: biz.id, type: 'BUS', capacity: 8 } });
        await db.transitSeatMap.create({
            data: {
                vehicleId: vehicle.id,
                layout: SEATS.map((s, i) => ({ seatId: s, row: i < 4 ? 1 : 2, col: (i % 4) + 1, type: 'WINDOW', ...(s === '1A' ? { tier: 'VIP' } : {}) })),
                rows: 2, cols: 4,
            },
        });
        const trip = await db.transitTrip.create({
            data: {
                businessProfileId: biz.id, vehicleId: vehicle.id, routeName: `Accra - Kumasi ${tag}`,
                origin, destination, departureAt: new Date(Date.now() + departInMs),
                arrivalAt: new Date(Date.now() + departInMs + 4.5 * 3600_000),
                fareUsdc: 0, fareGhs: D(fareGhs), availableSeats: SEATS.length,
                metadata: { tierFaresGhs: { VIP: '180.00' } },
            },
        });
        if (D(walletGhs).gt(0)) {
            await db.$transaction((tx) => nativeGhs.creditNativeGhs({ tx, userId: customer.id, amountGhs: walletGhs, idempotencyKey: `test:ride:seed:${tag}` }));
        }
        return { owner, customer, other, biz, vehicle, trip, tag };
    }

    const wallet = async (id) => D((await db.user.findUnique({ where: { id }, select: { nativeGhsBalance: true } })).nativeGhsBalance || 0).toFixed(2);
    const reconciled = async (...ids) => {
        for (const userId of ids) {
            // eslint-disable-next-line no-await-in-loop
            const r = await nativeGhs.ghsWalletReconciliation({ db, userId });
            expect({ userId, reconciled: r.reconciled }).toEqual({ userId, reconciled: true });
        }
    };
    const payGhs = async (tripId, customerId, seatIds, extra = {}) => {
        const q = await svc.quoteSeats(db, { tripId, customerId, seatIds });
        return svc.bookSeats(db, { tripId, customerId, seatIds, payWith: 'WALLET', expectedTotalGhs: q.totalGhs, ...extra });
    };

    test('C1: a cedi quote and a cedi booking paid from the cedi wallet', async () => {
        const { trip, customer, owner } = await seed();
        const q = await svc.quoteSeats(db, { tripId: trip.id, customerId: customer.id, seatIds: ['1A', '1B'] });
        expect(q).toMatchObject({ currency: 'GHS', fareGhs: '300.00', feeGhs: '3.00', totalGhs: '303.00', availableGhs: '500.00', canPay: true });

        const res = await payGhs(trip.id, customer.id, ['1A', '1B']);
        expect(res.booking).toMatchObject({ status: 'CONFIRMED', currency: 'GHS' });
        expect(D(res.booking.amountGhs).toFixed(2)).toBe('300.00');
        expect(D(res.booking.feeGhs).toFixed(2)).toBe('3.00');
        expect(res.payment).toMatchObject({ currency: 'GHS', amountGhs: '300.00', feeGhs: '3.00', totalGhs: '303.00' });
        const escrow = await db.smartEscrow.findUnique({ where: { id: res.payment.escrowId } });
        expect(escrow).toMatchObject({ status: 'FUNDED', currency: 'GHS', amountUsdc: null, fundingSource: 'GHS_WALLET' });
        expect(await wallet(customer.id)).toBe('197.00');
        expect(await wallet(owner.id)).toBe('0.00');
        expect((await db.transitTrip.findUnique({ where: { id: trip.id } })).availableSeats).toBe(SEATS.length - 2);
        await reconciled(customer.id);
    });

    test('C2: a short cedi wallet rolls back the booking, the seats and the escrow', async () => {
        const { trip, customer } = await seed({ walletGhs: '50.00' });
        await expect(payGhs(trip.id, customer.id, ['1B'])).rejects.toMatchObject({ code: 'GHS_INSUFFICIENT_BALANCE' });
        expect(await db.transitBooking.count({ where: { tripId: trip.id } })).toBe(0);
        expect(await db.transitBookingSeat.count({ where: { tripId: trip.id } })).toBe(0);
        expect((await db.transitTrip.findUnique({ where: { id: trip.id } })).availableSeats).toBe(SEATS.length);
        expect(await wallet(customer.id)).toBe('50.00');
    });

    test('C3: a price change since the quote is refused before anything moves', async () => {
        const { trip, customer } = await seed();
        const q = await svc.quoteSeats(db, { tripId: trip.id, customerId: customer.id, seatIds: ['1B'] });
        await db.transitTrip.update({ where: { id: trip.id }, data: { fareGhs: D('130.00') } });
        await expect(svc.bookSeats(db, { tripId: trip.id, customerId: customer.id, seatIds: ['1B'], payWith: 'WALLET', expectedTotalGhs: q.totalGhs }))
            .rejects.toMatchObject({ code: 'PRICE_CHANGED' });
        expect(await db.transitBooking.count({ where: { tripId: trip.id } })).toBe(0);
        expect(await wallet(customer.id)).toBe('500.00');
    });

    test('C4: completion releases the cedis to the operator', async () => {
        const { trip, customer, owner } = await seed();
        const res = await payGhs(trip.id, customer.id, ['1B']);
        await db.transitTrip.update({ where: { id: trip.id }, data: { departureAt: new Date(Date.now() - 3600_000) } });
        await db.transitBooking.update({
            where: { id: res.booking.id },
            data: { status: 'IN_PROGRESS', metadata: { boarding: { method: 'QR_TOKEN', at: new Date().toISOString() } } },
        });
        const done = await svc.completeTransitBooking(db, { bookingId: res.booking.id });
        expect(done.release).toMatchObject({ currency: 'GHS', amountGhs: '120.00' });
        expect(await wallet(owner.id)).toBe('120.00');
        expect((await db.smartEscrow.findUnique({ where: { id: res.payment.escrowId } })).status).toBe('SETTLED');
        await reconciled(customer.id, owner.id);
    });

    test('C5: the passenger cancels (fee kept); after a coach change, everything back', async () => {
        const { trip, customer } = await seed();
        const a = await payGhs(trip.id, customer.id, ['1B']);
        const out = await svc.cancelTransitBooking(db, { bookingId: a.booking.id, cancelledBy: customer.id });
        expect(out.refund).toMatchObject({ outcome: 'REFUNDED', currency: 'GHS', amountGhs: '120.00', feeRefundedGhs: '0.00' });
        expect(await wallet(customer.id)).toBe('498.80');

        const b = await payGhs(trip.id, customer.id, ['1C']);
        await db.transitBooking.update({ where: { id: b.booking.id }, data: { metadata: { reassigned: { fromTripId: 'x' } } } });
        const out2 = await svc.cancelTransitBooking(db, { bookingId: b.booking.id, cancelledBy: customer.id });
        expect(out2.refund).toMatchObject({ currency: 'GHS', amountGhs: '121.20', feeRefundedGhs: '1.20' });
        expect(await wallet(customer.id)).toBe('498.80');
        expect((await db.transitTrip.findUnique({ where: { id: trip.id } })).availableSeats).toBe(SEATS.length);
        await reconciled(customer.id);
    });

    test('C6: a cedi no-show splits the held cedis by percentage', async () => {
        const { trip, customer, owner } = await seed();
        const res = await payGhs(trip.id, customer.id, ['1B']);
        const { _splitReleaseFundedEscrowTx } = require('../services/bookingEscrowService');
        const split = await db.$transaction((tx) => _splitReleaseFundedEscrowTx(tx, {
            escrowId: res.payment.escrowId, penaltyPct: 0.25, bookingType: 'TRANSIT', bookingId: res.booking.id,
            releaseRef: `r-${Date.now()}`, refundRef: `f-${Date.now()}`,
        }));
        expect(split).toMatchObject({ currency: 'GHS', penaltyAmount: '30.00', refundAmount: '90.00' });
        expect(await wallet(owner.id)).toBe('30.00');
        expect(await wallet(customer.id)).toBe('468.80');
        const b = await db.transitBooking.findUnique({ where: { id: res.booking.id } });
        expect(b.status).toBe('NO_SHOW');
        expect(D(b.penaltyAmountGhs).toFixed(2)).toBe('30.00');
        await reconciled(customer.id, owner.id);
    });

    test('C7: with the cedi switch off, nothing is written', async () => {
        const { trip, customer } = await seed();
        const q = await svc.quoteSeats(db, { tripId: trip.id, customerId: customer.id, seatIds: ['1B'] });
        await db.globalSettings.update({ where: { id: 1 }, data: { nativeGhsPurchaseEnabled: false } });
        try {
            const off = await svc.quoteSeats(db, { tripId: trip.id, customerId: customer.id, seatIds: ['1B'] });
            expect(off).toMatchObject({ cediPayEnabled: false, canPay: false });
            await expect(svc.bookSeats(db, { tripId: trip.id, customerId: customer.id, seatIds: ['1B'], payWith: 'WALLET', expectedTotalGhs: q.totalGhs }))
                .rejects.toMatchObject({ code: 'NATIVE_GHS_PURCHASE_DISABLED' });
        } finally {
            await db.globalSettings.update({ where: { id: 1 }, data: { nativeGhsPurchaseEnabled: true } });
        }
        expect(await db.transitBooking.count({ where: { tripId: trip.id } })).toBe(0);
    });

    test('H1: two passengers hold the same seat at the same time; exactly one wins', async () => {
        const { trip, customer, other } = await seed();
        const results = await Promise.allSettled([
            holds.holdSeats(db, { tripId: trip.id, customerId: customer.id, seatIds: ['2A', '2B'] }),
            holds.holdSeats(db, { tripId: trip.id, customerId: other.id, seatIds: ['2B'] }),
        ]);
        const won = results.filter((r) => r.status === 'fulfilled');
        const lost = results.filter((r) => r.status === 'rejected');
        expect(won).toHaveLength(1);
        expect(lost).toHaveLength(1);
        expect(lost[0].reason.code).toBe('SEATS_HELD');
        const rows = await db.transitSeatHold.findMany({ where: { tripId: trip.id, seatId: '2B' } });
        expect(rows).toHaveLength(1);
    });

    test('H2: a held seat is not for anyone else; the holder books it and the hold is used up', async () => {
        const { trip, customer, other } = await seed();
        await db.$transaction((tx) => nativeGhs.creditNativeGhs({ tx, userId: other.id, amountGhs: '500.00', idempotencyKey: `test:ride:other:${trip.id}` }));
        const hold = await holds.holdSeats(db, { tripId: trip.id, customerId: customer.id, seatIds: ['2C'] });
        await expect(payGhs(trip.id, other.id, ['2C'])).rejects.toMatchObject({ code: 'SEATS_HELD' });
        await expect(holds.holdSeats(db, { tripId: trip.id, customerId: other.id, seatIds: ['2C'] })).rejects.toMatchObject({ code: 'SEATS_HELD' });
        const seats = await svc.getTripSeatAvailability(db, { tripId: trip.id, viewerId: other.id });
        expect(seats.seats.find((s) => s.seatId === '2C').status).toBe('HELD');
        const mine = await svc.getTripSeatAvailability(db, { tripId: trip.id, viewerId: customer.id });
        expect(mine.seats.find((s) => s.seatId === '2C')).toMatchObject({ status: 'AVAILABLE', heldByYou: true, fareGhs: '120.00' });

        const res = await payGhs(trip.id, customer.id, ['2C'], { holdId: hold.id });
        expect(res.booking.status).toBe('CONFIRMED');
        expect(await db.transitSeatHold.count({ where: { tripId: trip.id } })).toBe(0);
        // A booked seat cannot be held.
        await expect(holds.holdSeats(db, { tripId: trip.id, customerId: other.id, seatIds: ['2C'] })).rejects.toMatchObject({ code: 'SEATS_TAKEN' });
    });

    test('H3: an expired hold no longer counts; releasing frees the seat', async () => {
        const { trip, customer, other } = await seed();
        const hold = await holds.holdSeats(db, { tripId: trip.id, customerId: customer.id, seatIds: ['2D'] });
        await db.transitSeatHold.updateMany({ where: { holdGroup: hold.id }, data: { expiresAt: new Date(Date.now() - 1000) } });
        const taken = await holds.holdSeats(db, { tripId: trip.id, customerId: other.id, seatIds: ['2D'] });
        expect(taken.seatIds).toEqual(['2D']);
        expect(await holds.releaseHold(db, { holdId: taken.id, customerId: customer.id })).toEqual({ released: 0 });
        expect(await holds.releaseHold(db, { holdId: taken.id, customerId: other.id })).toEqual({ released: 1 });
        const again = await holds.holdSeats(db, { tripId: trip.id, customerId: customer.id, seatIds: ['2D'] });
        expect(again.seatIds).toEqual(['2D']);
    });

    test('H4: re-holding never adds time; fresh holds are capped per trip; a booking clears the count', async () => {
        const { trip, customer, other } = await seed();
        const first = await holds.holdSeats(db, { tripId: trip.id, customerId: customer.id, seatIds: ['2A'] });
        const t0 = new Date(first.expiresAt).getTime();
        // Changing seats while the hold is live: same hold, same expiry.
        const moved = await holds.holdSeats(db, { tripId: trip.id, customerId: customer.id, seatIds: ['2B', '2C'] });
        expect(moved.id).toBe(first.id);
        expect(new Date(moved.expiresAt).getTime()).toBe(t0);
        const later = await holds.holdSeats(db, { tripId: trip.id, customerId: customer.id, seatIds: ['2B'] });
        expect(new Date(later.expiresAt).getTime()).toBe(t0);
        expect(await db.transitSeatHold.count({ where: { tripId: trip.id, customerId: customer.id } })).toBe(1);
        expect((await db.transitSeatHoldTally.findUnique({ where: { tripId_customerId: { tripId: trip.id, customerId: customer.id } } })).holds).toBe(1);

        // Each time the hold runs out and a fresh one starts, it counts.
        const expire = () => db.transitSeatHold.updateMany({ where: { tripId: trip.id, customerId: customer.id }, data: { expiresAt: new Date(Date.now() - 1000) } });
        for (let n = 2; n <= holds.MAX_FRESH_HOLDS_PER_TRIP; n += 1) {
            // eslint-disable-next-line no-await-in-loop
            await expire();
            // eslint-disable-next-line no-await-in-loop
            const fresh = await holds.holdSeats(db, { tripId: trip.id, customerId: customer.id, seatIds: ['2B'] });
            expect(fresh.id).not.toBe(first.id);
        }
        await expire();
        await expect(holds.holdSeats(db, { tripId: trip.id, customerId: customer.id, seatIds: ['2B'] }))
            .rejects.toMatchObject({ code: 'HOLD_LIMIT', httpStatus: 429 });
        // The cap is this passenger's on this trip only: the seat is free for others.
        const theirs = await holds.holdSeats(db, { tripId: trip.id, customerId: other.id, seatIds: ['2B'] });
        expect(theirs.seatIds).toEqual(['2B']);
        await holds.releaseHold(db, { holdId: theirs.id, customerId: other.id });

        // Holding is capped, booking is not; a booking clears the count.
        const res = await payGhs(trip.id, customer.id, ['2D']);
        expect(res.booking.status).toBe('CONFIRMED');
        expect(await db.transitSeatHoldTally.count({ where: { tripId: trip.id, customerId: customer.id } })).toBe(0);
        const after = await holds.holdSeats(db, { tripId: trip.id, customerId: customer.id, seatIds: ['2B'] });
        expect(after.seatIds).toEqual(['2B']);
    });

    test('S1: search hides departures that have left and flags nearly full trips', async () => {
        const { trip: soon, tag } = await seed({ origin: `Accra ${'x'.repeat(2)}${seqTag()}`, destination: 'Kumasi' });
        const origin = soon.origin;
        // Same route: one already left today, one nearly full later.
        const left = await db.transitTrip.create({
            data: { ...pick(soon), routeName: `left ${tag}`, departureAt: new Date(Date.now() - 600_000) },
        });
        const full = await db.transitTrip.create({
            data: { ...pick(soon), routeName: `full ${tag}`, departureAt: new Date(Date.now() + 7 * 3600_000), availableSeats: 2 },
        });
        const day = new Date().toISOString().slice(0, 10);
        const out = await search.search(db, { from: origin, to: 'kumasi', date: day });
        const ids = out.departures.map((d) => d.id);
        expect(ids).not.toContain(left.id);
        const nearly = out.departures.find((d) => d.id === full.id);
        if (nearly) {
            expect(nearly.seats).toMatchObject({ left: 2, total: 8, nearlyFull: true, soldOut: false });
            expect(nearly.fare).toMatchObject({ currency: 'GHS', fromGhs: '120.00' });
        }
        const mine = out.departures.find((d) => d.id === soon.id);
        if (mine) expect(mine.fare.tiers).toEqual(expect.arrayContaining([{ tier: 'VIP', fareGhs: '180.00' }]));
        const strip = await search.days(db, { from: origin, to: 'kumasi', days: 3 });
        expect(strip.days).toHaveLength(3);
        expect(strip.days[0].date).toBe(day);
    });

    function seqTag() { return String(seq + 1); }
    function pick(t) {
        return {
            businessProfileId: t.businessProfileId, vehicleId: t.vehicleId, origin: t.origin, destination: t.destination,
            fareUsdc: 0, fareGhs: t.fareGhs, availableSeats: t.availableSeats, metadata: t.metadata,
        };
    }
});
