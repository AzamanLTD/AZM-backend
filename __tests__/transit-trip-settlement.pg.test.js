'use strict';

// =============================================================================
// RIDE: THE TRIP SETTLES ON ARRIVAL; THE TRIP REPORT; THE PASSENGER LIST
// EXPORT (real PostgreSQL).
//
//   P1. The holiday coach: a mother (three seats, boarded by her pass), a
//       student (boarded by an ID check she has not confirmed) and one who
//       never came. Arrived: the mother's cedis reach the operator, the
//       student's wait out her window to report, the no-show is untouched.
//       The report says so, and every wallet reconciles with the ledger.
//   P2. Settling again pays nobody twice, and settles a booking boarded
//       after the first run.
//   P3. A trip that has not arrived is not settled; another business cannot
//       settle or read this trip.
//   P4. The passenger list as CSV: one row per seat, and a name that looks
//       like a spreadsheet formula is written as text.
//   P5. A no-show split pays the operator the penalty only: the report counts
//       the penalty as paid out, never the refunded rest.
//   P6. A booking with no cedi amount is unknown, never GH₵0: every total it
//       belongs to is null and money.amountUnknown counts it. With no counter
//       sale on the trip the counter figures are real zeros (counter sales
//       are recorded; transit-counter-sales.pg.test.js covers them).
//   P7. A conductor's arrival pays nobody: the sweep settles the trip once
//       its wait is over, and leaves a trip a manager already settled alone.
// =============================================================================

const { PrismaClient, Prisma } = require('@prisma/client');

const url = process.env.TEST_DATABASE_URL;
const run = url ? describe : describe.skip;

const D = (v) => new Prisma.Decimal(String(v));

run('ride trip settlement and report (PostgreSQL)', () => {
    let db;
    let svc;
    let status;
    let settle;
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
        status = require('../services/transitTripStatusService');
        settle = require('../services/transitTripSettlement');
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

    async function seed() {
        seq += 1;
        const tag = `${stamp}-${seq}`;
        // Other suites restart User IDs without recycling the cedi ledger.
        // Reserve a fresh sequence value rather than inheriting an old wallet.
        const user = async (p) => {
            let id;
            do {
                [{ id }] = await db.$queryRaw`SELECT nextval(pg_get_serial_sequence('"User"', 'id'))::int AS id`;
            } while (await db.ledgerAccount.findUnique({ where: { code: `ghs:user:${id}:liability` } }));
            return db.user.create({ data: { id, username: `st-${p}-${tag}`, email: `st-${p}-${tag}@t.test`, password: 'x', kycStatus: 'VERIFIED' } });
        };
        const owner = await user('o');
        const mother = await user('m');
        const student = await user('s');
        const absent = await user('a');
        const biz = await db.businessProfile.create({
            data: { userId: owner.id, businessName: `Settle ${tag}`, bizId: `BIZ-ST-${tag}`, category: 'LOGISTICS' },
        });
        const vehicle = await db.transitVehicle.create({ data: { businessProfileId: biz.id, type: 'BUS', capacity: 8 } });
        await db.transitSeatMap.create({
            data: { vehicleId: vehicle.id, layout: SEATS.map((s, i) => ({ seatId: s, row: i < 4 ? 1 : 2, col: (i % 4) + 1, type: 'WINDOW' })), rows: 2, cols: 4 },
        });
        const trip = await db.transitTrip.create({
            data: {
                businessProfileId: biz.id, vehicleId: vehicle.id, routeName: `Accra - Kumasi ${tag}`,
                origin: 'Accra', destination: 'Kumasi', departureAt: new Date(Date.now() + 6 * 3600_000),
                arrivalAt: new Date(Date.now() + 10.5 * 3600_000),
                fareUsdc: 0, fareGhs: D('150.00'), availableSeats: SEATS.length,
            },
        });
        for (const u of [mother, student, absent]) {
            // eslint-disable-next-line no-await-in-loop
            await db.$transaction((tx) => nativeGhs.creditNativeGhs({ tx, userId: u.id, amountGhs: '1000.00', idempotencyKey: `test:settle:${tag}:${u.id}` }));
        }
        const pay = async (customerId, seatIds, passengers) => {
            const q = await svc.quoteSeats(db, { tripId: trip.id, customerId, seatIds });
            return svc.bookSeats(db, { tripId: trip.id, customerId, seatIds, payWith: 'WALLET', expectedTotalGhs: q.totalGhs, ...(passengers ? { passengers } : {}) });
        };
        const fam = await pay(mother.id, ['1A', '1B', '1C']);
        const stu = await pay(student.id, ['2A']);
        const gone = await pay(absent.id, ['2D']);
        // It left an hour ago; the mother boarded by her pass, the student by
        // an ID check she has not confirmed.
        await db.transitTrip.update({ where: { id: trip.id }, data: { departureAt: new Date(Date.now() - 3600_000), status: 'DEPARTED' } });
        const board = (id, method) => db.transitBooking.update({
            where: { id }, data: { status: 'IN_PROGRESS', metadata: { boarding: { method, at: new Date(Date.now() - 3600_000).toISOString() } } },
        });
        await board(fam.booking.id, 'QR_TOKEN');
        await board(stu.booking.id, 'ID_CHECK');
        return { owner, mother, student, absent, biz, trip, fam, stu, gone, tag };
    }

    const wallet = async (id) => D((await db.user.findUnique({ where: { id }, select: { nativeGhsBalance: true } })).nativeGhsBalance || 0).toFixed(2);
    const reconciled = async (...ids) => {
        for (const userId of ids) {
            // eslint-disable-next-line no-await-in-loop
            const r = await nativeGhs.ghsWalletReconciliation({ db, userId });
            expect({ userId, reconciled: r.reconciled }).toEqual({ userId, reconciled: true });
        }
    };
    const arrive = (s) => status.applyTripStatus(db, {
        tripId: s.trip.id, businessProfileId: s.biz.id, body: { status: 'ARRIVED', eventId: `ev-${s.tag}-arr` }, actorUserId: s.owner.id,
    });

    test('P1: arrived: the boarded fares settle in one go; the report says what happened', async () => {
        const s = await seed();
        await arrive(s);
        const r = await settle.settleTrip(db, { tripId: s.trip.id, businessProfileId: s.biz.id, actorUserId: s.owner.id });

        const outcome = Object.fromEntries(r.settled.map((x) => [x.bookingId, x.outcome]));
        expect(outcome).toEqual({ [s.fam.booking.id]: 'RELEASED', [s.stu.booking.id]: 'HELD' });
        expect(await wallet(s.owner.id)).toBe('450.00');
        expect((await db.transitBooking.findUnique({ where: { id: s.gone.booking.id } })).status).toBe('CONFIRMED');

        expect(r.report.seats).toMatchObject({ capacity: 8, sold: 5, app: 5, counter: 0, boarded: 4, notBoarded: 1, cancelled: 0 });
        expect(r.report.bookings).toMatchObject({ sold: 3, app: 3, counter: 0, noShow: 0 });
        expect(r.report.money).toEqual({ currency: 'GHS', sold: '750.00', released: '450.00', held: '300.00', counterCash: '0.00', amountUnknown: 0 });
        const trip = await db.transitTrip.findUnique({ where: { id: s.trip.id } });
        expect(trip.metadata.settlement).toMatchObject({ settledNow: 2, failed: 0, money: { released: '450.00' } });
        await reconciled(s.owner.id, s.mother.id, s.student.id, s.absent.id);
    });

    test('P2: settling again pays nobody twice and settles a late boarding', async () => {
        const s = await seed();
        await arrive(s);
        await settle.settleTrip(db, { tripId: s.trip.id, businessProfileId: s.biz.id });
        expect(await wallet(s.owner.id)).toBe('450.00');
        // The last passenger is found boarded after all (an ID check the
        // desk records late, confirmed by her).
        await db.transitBooking.update({
            where: { id: s.gone.booking.id },
            data: { status: 'IN_PROGRESS', metadata: { boarding: { method: 'QR_TOKEN', at: new Date(Date.now() - 3000_000).toISOString() } } },
        });
        const again = await settle.settleTrip(db, { tripId: s.trip.id, businessProfileId: s.biz.id });
        expect(again.settled).toEqual([expect.objectContaining({ bookingId: s.gone.booking.id, outcome: 'RELEASED' })]);
        expect(await wallet(s.owner.id)).toBe('600.00');
        await settle.settleTrip(db, { tripId: s.trip.id, businessProfileId: s.biz.id });
        expect(await wallet(s.owner.id)).toBe('600.00');
        const trip = await db.transitTrip.findUnique({ where: { id: s.trip.id } });
        expect(trip.metadata.settlement.firstAt <= trip.metadata.settlement.at).toBe(true);
        await reconciled(s.owner.id, s.absent.id);
    });

    test('P3: not before arrival, and not by another business', async () => {
        const s = await seed();
        await expect(settle.settleTrip(db, { tripId: s.trip.id, businessProfileId: s.biz.id }))
            .rejects.toMatchObject({ code: 'NOT_ARRIVED', httpStatus: 409 });
        expect(await wallet(s.owner.id)).toBe('0.00');
        const other = await seed();
        await arrive(s);
        await expect(settle.settleTrip(db, { tripId: s.trip.id, businessProfileId: other.biz.id }))
            .rejects.toMatchObject({ code: 'NOT_FOUND', httpStatus: 404 });
        await expect(settle.tripReport(db, { tripId: s.trip.id, businessProfileId: other.biz.id }))
            .rejects.toMatchObject({ code: 'NOT_FOUND' });
    });

    test('P4: the passenger list as CSV, a row per seat; a formula-looking name is text', async () => {
        const s = await seed();
        await db.transitBookingSeat.updateMany({ where: { bookingId: s.fam.booking.id, seatId: '1B' }, data: { passengerName: '=HYPERLINK("x")' } });
        const csv = await settle.manifestCsv(db, { tripId: s.trip.id, businessProfileId: s.biz.id });
        const lines = csv.trim().split('\r\n');
        expect(lines[0]).toBe('Seat,Passenger,Booked by,AZM-ID,Booking,Status,Paid,Boarded at');
        expect(lines).toHaveLength(1 + 5);
        expect(lines.map((l) => l.split(',')[0]).slice(1)).toEqual(['1A', '1B', '1C', '2A', '2D']);
        expect(lines[2]).toContain('"\'=HYPERLINK(""x"")"');
        await expect(settle.manifestCsv(db, { tripId: s.trip.id, businessProfileId: (await seed()).biz.id }))
            .rejects.toMatchObject({ code: 'NOT_FOUND' });
    });
    test('P5: a no-show split counts the penalty as paid out, not the refunded rest', async () => {
        const s = await seed();
        await arrive(s);
        await settle.settleTrip(db, { tripId: s.trip.id, businessProfileId: s.biz.id });
        // The absent passenger's GH₵150 seat: 20% to the operator, 80% back.
        const { _splitReleaseFundedEscrowTx } = require('../services/bookingEscrowService');
        await db.$transaction((tx) => _splitReleaseFundedEscrowTx(tx, {
            escrowId: s.gone.payment.escrowId, penaltyPct: 0.2, maxPct: 1, bookingType: 'TRANSIT', bookingId: s.gone.booking.id,
            releaseRef: `r-${s.tag}`, refundRef: `f-${s.tag}`,
        }));
        expect(await wallet(s.owner.id)).toBe('480.00');
        const report = await settle.tripReport(db, { tripId: s.trip.id, businessProfileId: s.biz.id });
        expect(report.bookings.noShow).toBe(1);
        // Still held: the student's fare (her ID check), no longer the no-show's.
        expect(report.money).toMatchObject({ sold: '750.00', released: '480.00', held: '150.00', amountUnknown: 0 });
        await reconciled(s.owner.id, s.absent.id);
    });

    test('P6: an amount nobody knows is null with a count, never 0.00', async () => {
        const s = await seed();
        // Sold before cedi fares: no cedi amount on the booking.
        await db.transitBooking.update({ where: { id: s.gone.booking.id }, data: { currency: null, amountGhs: null, feeGhs: null } });
        await arrive(s);
        const r = await settle.settleTrip(db, { tripId: s.trip.id, businessProfileId: s.biz.id });
        expect(r.report.money).toEqual({
            currency: 'GHS', sold: null, released: '450.00', held: null, counterCash: '0.00', amountUnknown: 1,
        });
        expect(r.report.seats.counter).toBe(0);
        const trip = await db.transitTrip.findUnique({ where: { id: s.trip.id } });
        expect(trip.metadata.settlement.money).toMatchObject({ sold: null, amountUnknown: 1 });
    });

    test('P7: a conductor arrival settles when its wait is over; a trip already settled is left alone', async () => {
        const { sweepDueTripSettlements } = require('../workers/transitSettlementWorker');
        const managed = await seed();
        await arrive(managed);
        await settle.settleTrip(db, { tripId: managed.trip.id, businessProfileId: managed.biz.id });
        const firstRun = (await db.transitTrip.findUnique({ where: { id: managed.trip.id } })).metadata.settlement;

        const s = await seed();
        const arrived = await arrive(s);
        const after = new Date(arrived.trip.metadata.settleAfter).getTime();
        expect(after).toBe(new Date(arrived.trip.metadata.arrivedAt).getTime() + 60 * 60000);
        expect(await wallet(s.owner.id)).toBe('0.00');

        // Not yet due: nothing is paid.
        await sweepDueTripSettlements(db, { now: after - 60000 });
        expect(await wallet(s.owner.id)).toBe('0.00');
        expect((await db.transitTrip.findUnique({ where: { id: s.trip.id } })).metadata.settlement).toBeUndefined();

        // Due: the trip settles once; a second sweep pays nobody twice.
        await sweepDueTripSettlements(db, { now: after + 1000 });
        expect(await wallet(s.owner.id)).toBe('450.00');
        await sweepDueTripSettlements(db, { now: after + 120000 });
        expect(await wallet(s.owner.id)).toBe('450.00');
        expect((await db.transitTrip.findUnique({ where: { id: s.trip.id } })).metadata.settlement).toMatchObject({ settledNow: 2 });

        // The trip a manager settled was not settled again.
        expect((await db.transitTrip.findUnique({ where: { id: managed.trip.id } })).metadata.settlement).toEqual(firstRun);
        await reconciled(s.owner.id, managed.owner.id);
    });
});
