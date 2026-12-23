'use strict';

// =============================================================================
// RIDE: THE STATION COUNTER (real PostgreSQL).
//
//   C1. The holiday coach, half in the app and half at the counter: the app
//       passenger pays by wallet, the agent sells two seats for cash to a
//       buyer without the app. One seat map, one seat count; the counter
//       booking has no account and carries channel, paidBy, buyer and ticket.
//   C2. A seat is never sold twice: the counter cannot sell a seat sold or
//       held in the app, the app cannot book or hold a seat sold or held at
//       the counter, and two agents racing for one seat sell it once.
//   C3. Wallet at the counter: the agent holds seats in the passenger's name
//       by AZM-ID; the passenger is told and pays from their own wallet; the
//       booking is a counter sale. Agents are never capped like passengers.
//   C4. Boarding by the ticket code: inside the window only, once, by this
//       business only; the ID check points to the ticket; the manifest shows
//       the buyer's name and how they board.
//   C5. On arrival the counter cash ticket completes and the report counts
//       counter seats, bookings and cash apart from released money.
//   C6. SMS only behind the admin switch and a connected channel, queued in
//       the message log; trip notices reach counter buyers the same way.
//   C7. A cancelled trip reports the counter cash the operator gives back.
//   C3b. A counter wallet hold never replaces the passenger's own hold; capped per trip.
//   C4c. A counter ticket boards only by its code, and not once the coach has arrived.
//   C4b. A ticket scanned offline is judged at the time it was scanned.
//   C8. The overlay DDL is idempotent on a converged database.
// =============================================================================

const { PrismaClient, Prisma } = require('@prisma/client');

const url = process.env.TEST_DATABASE_URL;
const run = url ? describe : describe.skip;

const D = (v) => new Prisma.Decimal(String(v));

run('ride station counter (PostgreSQL)', () => {
    let db;
    let svc;
    let counter;
    let holds;
    let boarding;
    let settle;
    let status;
    let nativeGhs;
    // Other suites restart User ids while the independent ledger survives.
    // Use a separate block for this run so a new rider never inherits an old wallet.
    let nextUserId = require('node:crypto').randomInt(100000000, 1000000000);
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
        previous = { on: gs.nativeGhsPurchaseEnabled, pct: gs.smartEscrowFeePctGhs, sms: gs.rideCounterSmsEnabled };
        await db.globalSettings.update({
            where: { id: 1 },
            data: { nativeGhsPurchaseEnabled: true, smartEscrowFeePctGhs: D('0.01'), rideCounterSmsEnabled: false },
        });
        svc = require('../services/transitBookingService');
        counter = require('../services/transitCounterSaleService');
        holds = require('../services/transitSeatHoldService');
        boarding = require('../services/transitBoardingService');
        settle = require('../services/transitTripSettlement');
        status = require('../services/transitTripStatusService');
        nativeGhs = require('../src/services/nativeGhsWalletService');
    });
    afterAll(async () => {
        if (db) {
            await db.globalSettings.update({
                where: { id: 1 },
                data: {
                    nativeGhsPurchaseEnabled: previous.on === true,
                    smartEscrowFeePctGhs: previous.pct,
                    rideCounterSmsEnabled: previous.sms === true,
                },
            });
            // Cash bookings have no customer, so other suites' "User" truncation
            // can't clear them: remove ours here.
            // Best effort: suites that count bookings also wipe on start.
            await db.$executeRawUnsafe('TRUNCATE TABLE "TransitBooking" CASCADE').catch(() => {});
            await db.$disconnect();
        }
    });

    const SEATS = ['1A', '1B', '1C', '1D', '2A', '2B', '2C', '2D'];

    async function seed({ departInMs = 6 * 3600_000 } = {}) {
        seq += 1;
        const tag = `${stamp}-${seq}`;
        const n = String(seq).padStart(3, '0');
        const user = (p, extra = {}) => db.user.create({ data: { id: nextUserId++, username: `ct-${p}-${tag}`, email: `ct-${p}-${tag}@t.test`, password: 'x', kycStatus: 'VERIFIED', ...extra } });
        const owner = await user('o');
        const agent = await user('g');
        const agent2 = await user('h');
        const ama = await user('a', { azamanId: `AZM-7${stamp.slice(-5)}${n}`, displayName: 'Ama Owusu' });
        const kofi = await user('k', { azamanId: `AZM-8${stamp.slice(-5)}${n}`, displayName: 'Kofi Mensah' });
        const biz = await db.businessProfile.create({
            data: { userId: owner.id, businessName: `Counter ${tag}`, bizId: `BIZ-CT-${tag}`, category: 'LOGISTICS' },
        });
        const vehicle = await db.transitVehicle.create({ data: { businessProfileId: biz.id, type: 'BUS', capacity: 8 } });
        await db.transitSeatMap.create({
            data: { vehicleId: vehicle.id, layout: SEATS.map((s, i) => ({ seatId: s, row: i < 4 ? 1 : 2, col: (i % 4) + 1, type: 'WINDOW' })), rows: 2, cols: 4 },
        });
        const trip = await db.transitTrip.create({
            data: {
                businessProfileId: biz.id, vehicleId: vehicle.id, routeName: `Accra - Kumasi ${tag}`,
                origin: 'Accra', destination: 'Kumasi', departureAt: new Date(Date.now() + departInMs),
                fareUsdc: 0, fareGhs: D('150.00'), availableSeats: SEATS.length,
            },
        });
        for (const u of [ama, kofi]) {
            // eslint-disable-next-line no-await-in-loop
            await db.$transaction((tx) => nativeGhs.creditNativeGhs({ tx, userId: u.id, amountGhs: '1000.00', idempotencyKey: `test:counter:${tag}:${u.id}` }));
        }
        const appPay = async (customerId, seatIds, extra = {}) => {
            const q = await svc.quoteSeats(db, { tripId: trip.id, customerId, seatIds });
            return svc.bookSeats(db, { tripId: trip.id, customerId, seatIds, payWith: 'WALLET', expectedTotalGhs: q.totalGhs, ...extra });
        };
        const cash = (seatIds, extra = {}) => counter.sellForCash(db, {
            tripId: trip.id, businessProfileId: biz.id, sellerUserId: agent.id, seatIds,
            buyerName: 'Efua Boateng', buyerPhone: '024 412 3456', ...extra,
        });
        return { tag, owner, agent, agent2, ama, kofi, biz, vehicle, trip, appPay, cash };
    }

    const wallet = async (id) => D((await db.user.findUnique({ where: { id }, select: { nativeGhsBalance: true } })).nativeGhsBalance || 0).toFixed(2);
    const code = async (fn) => { try { await fn(); return 'OK'; } catch (e) { return e.code || e.message; } };

    test('C1: app and counter sell from one seat map; a counter ticket needs no account', async () => {
        const s = await seed();
        await s.appPay(s.ama.id, ['1A', '1B']);
        const sold = await s.cash(['2A', '2B'], { passengerNames: ['Efua', 'Yaw'], expectedTotalGhs: '300.00' });

        const b = await db.transitBooking.findUnique({ where: { id: sold.booking.id }, include: { seats: true } });
        expect(b.customerId).toBeNull();
        expect(b.status).toBe('CONFIRMED');
        expect(b.escrowId).toBeNull();
        expect(D(b.amountGhs).toFixed(2)).toBe('300.00');
        expect(b.metadata).toMatchObject({
            channel: 'COUNTER', paidBy: 'CASH', soldBy: s.agent.id,
            buyer: { name: 'Efua Boateng', phone: '+233244123456' },
        });
        expect(b.metadata.ticket.code).toMatch(/^[A-Z2-9]{6}$/);
        expect(b.seats.map((x) => [x.seatId, x.passengerName]).sort()).toEqual([['2A', 'Efua'], ['2B', 'Yaw']]);
        expect(sold.ticket).toMatchObject({
            bookingRef: b.bookingRef, code: b.metadata.ticket.code, qr: `AZT1.${b.bookingRef}.${b.metadata.ticket.code}`,
            origin: 'Accra', destination: 'Kumasi', currency: 'GHS', totalGhs: '300.00', paidBy: 'CASH', buyerName: 'Efua Boateng',
        });
        expect(sold.sms).toEqual({ status: 'NOT_ASKED' });

        const map = await svc.getTripSeatAvailability(db, { tripId: s.trip.id });
        const st = Object.fromEntries(map.seats.map((x) => [x.seatId, x.status]));
        expect([st['1A'], st['1B'], st['2A'], st['2B']]).toEqual(['OCCUPIED', 'OCCUPIED', 'OCCUPIED', 'OCCUPIED']);
        expect((await db.transitTrip.findUnique({ where: { id: s.trip.id } })).availableSeats).toBe(4);

        // The fare the agent quoted changed: refused, nothing sold.
        expect(await code(() => s.cash(['2C'], { expectedTotalGhs: '100.00' }))).toBe('PRICE_CHANGED');
        // A USDC-only trip cannot be sold at the counter.
        await db.transitTrip.update({ where: { id: s.trip.id }, data: { fareGhs: null } });
        expect(await code(() => s.cash(['2C']))).toBe('CEDI_FARE_REQUIRED');
    });

    test('C2: a seat is never sold twice, counter or app', async () => {
        const s = await seed();
        await s.appPay(s.ama.id, ['1A']);
        expect(await code(() => s.cash(['1A']))).toBe('SEATS_TAKEN');

        await s.cash(['1B']);
        expect(await code(() => s.appPay(s.kofi.id, ['1B']))).not.toBe('OK');
        expect(await code(() => holds.holdSeats(db, { tripId: s.trip.id, customerId: s.kofi.id, seatIds: ['1B'] }))).toBe('SEATS_TAKEN');

        // A passenger paying in the app holds 1C: the counter cannot sell it.
        await holds.holdSeats(db, { tripId: s.trip.id, customerId: s.kofi.id, seatIds: ['1C'] });
        expect(await code(() => s.cash(['1C']))).toBe('SEATS_HELD');

        // The agent holds 1D while the buyer counts cash: the app cannot
        // hold or book it; the agent's sale uses the hold up.
        await counter.holdAtCounter(db, { tripId: s.trip.id, businessProfileId: s.biz.id, sellerUserId: s.agent.id, seatIds: ['1D'] });
        expect(await code(() => holds.holdSeats(db, { tripId: s.trip.id, customerId: s.ama.id, seatIds: ['1D'] }))).toBe('SEATS_HELD');
        expect(await code(() => s.appPay(s.ama.id, ['1D']))).toBe('SEATS_HELD');
        await s.cash(['1D']);
        expect(await db.transitSeatHold.count({ where: { tripId: s.trip.id, customerId: s.agent.id } })).toBe(0);

        // Two agents race for 2A: it is sold once.
        const sellAs = (agentId) => counter.sellForCash(db, {
            tripId: s.trip.id, businessProfileId: s.biz.id, sellerUserId: agentId, seatIds: ['2A'], buyerName: `Buyer ${agentId}`,
        });
        const race = await Promise.allSettled([sellAs(s.agent.id), sellAs(s.agent2.id)]);
        expect(race.filter((r) => r.status === 'fulfilled')).toHaveLength(1);
        expect(await db.transitBookingSeat.count({ where: { tripId: s.trip.id, seatId: '2A' } })).toBe(1);
        const trip = await db.transitTrip.findUnique({ where: { id: s.trip.id } });
        expect(trip.availableSeats).toBe(8 - 4);

        // Another business's agent cannot sell this trip.
        expect(await code(() => counter.sellForCash(db, {
            tripId: s.trip.id, businessProfileId: 'not-this-business', sellerUserId: s.agent.id, seatIds: ['2B'], buyerName: 'X',
        }))).toBe('NOT_FOUND');
    });

    test('C3: wallet at the counter: held in the passenger\'s name, paid by them, recorded as a counter sale', async () => {
        const s = await seed();
        const out = await counter.holdForPassenger(db, {
            tripId: s.trip.id, businessProfileId: s.biz.id, sellerUserId: s.agent.id, seatIds: ['1A', '1B', '1C'], azamanId: s.ama.azamanId.toLowerCase(),
        });
        expect(out.passenger).toEqual({ azamanId: s.ama.azamanId, firstName: 'Ama' });
        const note = await db.notification.findFirst({ where: { userId: s.ama.id }, orderBy: { createdAt: 'desc' } });
        expect(note.actionPayload).toMatchObject({ action: 'TRANSIT_COUNTER_HOLD', holdId: out.hold.id, tripId: s.trip.id });
        // Kofi cannot take them meanwhile.
        expect(await code(() => s.appPay(s.kofi.id, ['1A']))).toBe('SEATS_HELD');

        const paid = await s.appPay(s.ama.id, ['1A', '1B', '1C'], { holdId: out.hold.id });
        const b = await db.transitBooking.findUnique({ where: { id: paid.booking.id } });
        expect(b.customerId).toBe(s.ama.id);
        expect(b.escrowId).not.toBeNull();
        expect(b.metadata).toMatchObject({ channel: 'COUNTER', paidBy: 'WALLET', soldBy: s.agent.id });
        expect(await wallet(s.ama.id)).toBe('545.50'); // 450 + 1% fee

        // An unknown AZM-ID is refused.
        expect(await code(() => counter.holdForPassenger(db, {
            tripId: s.trip.id, businessProfileId: s.biz.id, sellerUserId: s.agent.id, seatIds: ['2A'], azamanId: 'AZM-000000001',
        }))).toBe('PASSENGER_NOT_FOUND');

        // An agent holds again and again while selling: never capped.
        for (let i = 0; i < holds.MAX_FRESH_HOLDS_PER_TRIP + 2; i++) {
            // eslint-disable-next-line no-await-in-loop
            const h = await counter.holdAtCounter(db, { tripId: s.trip.id, businessProfileId: s.biz.id, sellerUserId: s.agent.id, seatIds: ['2D'] });
            // eslint-disable-next-line no-await-in-loop
            await counter.releaseCounterHold(db, { holdId: h.id, sellerUserId: s.agent.id });
        }
        // A plain app booking (no counter hold) stays an app booking.
        const own = await s.appPay(s.kofi.id, ['2B']);
        expect((await db.transitBooking.findUnique({ where: { id: own.booking.id } })).metadata).toBeNull();
    });

    test('C4: the conductor boards a counter ticket by its code, in the window, once', async () => {
        const s = await seed({ departInMs: 3 * 3600_000 });
        const sold = await s.cash(['2A']);
        const { qr, code: ticketCode, bookingRef } = sold.ticket;

        expect(await code(() => counter.boardCounterTicket(db, { businessProfileId: s.biz.id, ticket: qr }))).toBe('BOARDING_NOT_OPEN');
        await db.transitTrip.update({ where: { id: s.trip.id }, data: { departureAt: new Date(Date.now() + 30 * 60000) } });

        expect(await code(() => counter.boardCounterTicket(db, { businessProfileId: s.biz.id, bookingRef, code: 'AAAAAA' }))).toBe('TICKET_NOT_FOUND');
        expect(await code(() => counter.boardCounterTicket(db, { businessProfileId: 'another', ticket: qr }))).toBe('TICKET_NOT_FOUND');
        expect(await code(() => boarding.boardByIdCheck(db, { bookingId: sold.booking.id, businessProfileId: s.biz.id, azamanId: 'AZM-000000001' }))).toBe('COUNTER_TICKET');

        const before = await boarding.buildTripManifest(db, { tripId: s.trip.id, businessProfileId: s.biz.id });
        const p = before.passengers.find((x) => x.id === sold.booking.id);
        expect(p).toMatchObject({ channel: 'COUNTER', buyerName: 'Efua Boateng', passenger: null, payment: 'CASH', paid: true, canBoardByTicket: true, canBoardById: false, amountGhs: '150.00' });
        expect(before.seats.find((x) => x.seatId === '2A')).toMatchObject({ displayName: 'Efua Boateng', channel: 'COUNTER' });

        const r = await counter.boardCounterTicket(db, { businessProfileId: s.biz.id, bookingRef: bookingRef.toLowerCase(), code: ticketCode.toLowerCase(), actorUserId: s.owner.id });
        expect(r).toMatchObject({ success: true, method: 'COUNTER_TICKET', booking: { status: 'IN_PROGRESS' }, buyerName: 'Efua Boateng' });
        const b = await db.transitBooking.findUnique({ where: { id: sold.booking.id } });
        expect(b.metadata.boarding).toMatchObject({ method: 'COUNTER_TICKET', by: s.owner.id });
        expect(await code(() => counter.boardCounterTicket(db, { businessProfileId: s.biz.id, ticket: qr }))).toBe('ALREADY_BOARDED');

        // The ticket reprints; an app booking has no counter ticket.
        const again = await counter.counterTicket(db, { bookingId: sold.booking.id, businessProfileId: s.biz.id });
        expect(again.ticket.qr).toBe(qr);
        const app = await s.appPay(s.ama.id, ['1A']);
        expect(await code(() => counter.counterTicket(db, { bookingId: app.booking.id, businessProfileId: s.biz.id }))).toBe('NOT_FOUND');
    });

    test('C4b: a ticket scanned offline is judged at the time it was scanned', async () => {
        const s = await seed({ departInMs: 3 * 3600_000 });
        const sold = await s.cash(['2C']);
        // The coach left two hours ago: the window has closed by the time the phone finds signal.
        const dep = Date.now() - 2 * 3600_000;
        await db.transitTrip.update({ where: { id: s.trip.id }, data: { departureAt: new Date(dep) } });
        const qr = sold.ticket.qr;
        expect(await code(() => counter.boardCounterTicket(db, { businessProfileId: s.biz.id, ticket: qr }))).toBe('BOARDING_CLOSED');
        expect(await code(() => counter.boardCounterTicket(db, { businessProfileId: s.biz.id, ticket: qr, scannedAt: new Date(Date.now() - 13 * 3600_000).toISOString() }))).toBe('SCAN_TOO_OLD');
        expect(await code(() => counter.boardCounterTicket(db, { businessProfileId: s.biz.id, ticket: qr, scannedAt: 'yesterday' }))).toBe('SCAN_TIME_INVALID');
        // Scanned ten minutes before it left, sent now.
        const scannedAt = new Date(dep - 10 * 60_000).toISOString();
        const r = await counter.boardCounterTicket(db, { businessProfileId: s.biz.id, ticket: qr, scannedAt });
        expect(r).toMatchObject({ success: true, booking: { status: 'IN_PROGRESS' } });
        const b = await db.transitBooking.findUnique({ where: { id: sold.booking.id } });
        expect(b.metadata.boarding.at).toBe(scannedAt);
        expect(b.metadata.boarding.receivedAt).toBeTruthy();
        expect(new Date(b.checkedInAt).toISOString()).toBe(scannedAt);
    });

    test('C4c: a counter ticket boards only with its code, and not once the coach has arrived', async () => {
        const s = await seed({ departInMs: 20 * 60_000 });
        const sold = await s.cash(['1C']);
        const qr = require('../services/qrCheckInService');
        // The staff fallback by bare booking id refuses a counter ticket.
        expect(await code(() => qr.transitCheckIn(db, { bookingId: sold.booking.id, businessProfileId: s.biz.id }))).toBe('COUNTER_TICKET');
        expect((await db.transitBooking.findUnique({ where: { id: sold.booking.id } })).status).toBe('CONFIRMED');
        // Arrived: the ticket can no longer board.
        await db.transitTrip.update({ where: { id: s.trip.id }, data: { status: 'ARRIVED' } });
        expect(await code(() => counter.boardCounterTicket(db, { businessProfileId: s.biz.id, ticket: sold.ticket.qr }))).toBe('TRIP_UNAVAILABLE');
    });

    test('C3b: a counter wallet hold never replaces a passenger hold made in the app, and is capped per trip', async () => {
        const s = await seed();
        const mine = await holds.holdSeats(db, { tripId: s.trip.id, customerId: s.ama.id, seatIds: ['1A'] });
        const forAma = () => counter.holdForPassenger(db, {
            tripId: s.trip.id, businessProfileId: s.biz.id, sellerUserId: s.agent.id, seatIds: ['1B'], azamanId: s.ama.azamanId,
        });
        expect(await code(forAma)).toBe('SEATS_HELD');
        const still = await db.transitSeatHold.findMany({ where: { tripId: s.trip.id, customerId: s.ama.id } });
        expect(still.map((h) => [h.seatId, h.holdGroup, h.soldById])).toEqual([['1A', mine.id, null]]);

        // Kofi has no hold of his own: counter holds replace one another, up to the cap.
        const forKofi = (seat) => counter.holdForPassenger(db, {
            tripId: s.trip.id, businessProfileId: s.biz.id, sellerUserId: s.agent.id, seatIds: [seat], azamanId: s.kofi.azamanId,
        });
        const first = await forKofi('2A');
        const second = await forKofi('2B');
        expect(second.hold.id).not.toBe(first.hold.id);
        const kofiHolds = await db.transitSeatHold.findMany({ where: { tripId: s.trip.id, customerId: s.kofi.id } });
        expect(kofiHolds.map((h) => [h.seatId, h.soldById])).toEqual([['2B', s.agent.id]]);
        await forKofi('2C');
        expect(await code(() => forKofi('2D'))).toBe('HOLD_LIMIT');
        const tally = await db.transitSeatHoldTally.findUnique({ where: { tripId_customerId: { tripId: s.trip.id, customerId: s.kofi.id } } });
        expect(tally).toMatchObject({ counterHolds: holds.MAX_COUNTER_HOLDS_PER_PASSENGER_PER_TRIP, holds: 0 });
        // His own holds in the app are counted apart and still allowed.
        await db.transitSeatHold.deleteMany({ where: { tripId: s.trip.id, customerId: s.kofi.id } });
        expect(await code(() => holds.holdSeats(db, { tripId: s.trip.id, customerId: s.kofi.id, seatIds: ['2D'] }))).toBe('OK');
    });

    test('C5: on arrival the counter cash ticket completes; the report counts the counter apart', async () => {
        const s = await seed({ departInMs: 30 * 60000 });
        const app = await s.appPay(s.ama.id, ['1A', '1B']);
        const sold = await s.cash(['2A', '2B', '2C']);
        await s.cash(['2D']); // never boards
        await counter.boardCounterTicket(db, { businessProfileId: s.biz.id, ticket: sold.ticket.qr });
        await db.transitBooking.update({
            where: { id: app.booking.id },
            data: { status: 'IN_PROGRESS', metadata: { boarding: { method: 'QR_TOKEN', at: new Date().toISOString() } } },
        });
        await db.transitTrip.update({ where: { id: s.trip.id }, data: { departureAt: new Date(Date.now() - 3600_000), status: 'DEPARTED' } });
        await status.applyTripStatus(db, { tripId: s.trip.id, businessProfileId: s.biz.id, body: { status: 'ARRIVED', eventId: `ev-${s.tag}` }, actorUserId: s.owner.id });
        const r = await settle.settleTrip(db, { tripId: s.trip.id, businessProfileId: s.biz.id, actorUserId: s.owner.id });

        const outcome = Object.fromEntries(r.settled.map((x) => [x.bookingId, x.outcome]));
        expect(outcome[sold.booking.id]).toBe('COMPLETED');
        expect(outcome[app.booking.id]).toBe('RELEASED');
        expect(r.report.seats).toMatchObject({ sold: 6, app: 2, counter: 4, boarded: 5, notBoarded: 1 });
        expect(r.report.bookings).toMatchObject({ sold: 3, app: 1, counter: 2 });
        expect(r.report.money).toEqual({ currency: 'GHS', sold: '900.00', released: '300.00', held: '0.00', counterCash: '600.00', amountUnknown: 0 });
        // Only the app fare reached the operator's wallet: the cash is theirs already.
        expect(await wallet(s.owner.id)).toBe('300.00');
    });

    test('C6: SMS only behind the switch and a connected channel; notices reach counter buyers', async () => {
        const s = await seed();
        const sms = (extra) => s.cash([extra.seat], { sendSms: true, ...extra });
        expect(await code(() => s.cash(['1A'], { sendSms: true, buyerPhone: '' }))).toBe('PHONE_REQUIRED');
        expect(await code(() => s.cash(['1A'], { buyerPhone: '12' }))).toBe('BAD_PHONE');

        expect((await sms({ seat: '1A' })).sms).toEqual({ status: 'OFF' });
        await db.globalSettings.update({ where: { id: 1 }, data: { rideCounterSmsEnabled: true } });
        try {
            expect((await sms({ seat: '1B' })).sms).toEqual({ status: 'NOT_CONNECTED' });
            await db.businessMessagingConfig.create({ data: { businessProfileId: s.biz.id, smsConnected: true } });
            const sent = await sms({ seat: '1C' });
            expect(sent.sms.status).toBe('QUEUED');
            const row = await db.businessMessageLog.findUnique({ where: { id: sent.sms.messageId } });
            expect(row).toMatchObject({ channel: 'sms', recipient: '+233244123456', status: 'QUEUED', eventType: 'TRANSIT_COUNTER_TICKET', providerMessageId: null });
            expect(row.message).toContain(sent.ticket.code);

            // A walk-up buyer with no phone is not reached; one with a phone is
            // told by SMS; the app passenger in the app.
            await s.cash(['2A'], { buyerPhone: '' });
            await s.appPay(s.ama.id, ['2B']);
            const told = await require('../services/transitPassengerNotice').notifyTripPassengers(db, {
                tripId: s.trip.id, title: 'Delayed 20 minutes', bodyFor: () => 'The coach leaves at 06:20.', action: 'TRANSIT_TRIP_DELAYED',
            });
            expect(told).toEqual({ told: 1, failed: 0, bySms: 3, notReached: 1 });
            expect(await db.businessMessageLog.count({ where: { businessProfileId: s.biz.id, eventType: 'TRANSIT_TRIP_NOTICE', status: 'QUEUED' } })).toBe(3);
        } finally {
            await db.globalSettings.update({ where: { id: 1 }, data: { rideCounterSmsEnabled: false } });
        }
    });

    test('C7: a cancelled trip reports the counter cash to give back', async () => {
        const s = await seed();
        await s.appPay(s.ama.id, ['1A']);
        await s.cash(['2A', '2B']);
        const { cancelTripWithRefunds } = require('../services/transitTripCancellationService');
        const r = await cancelTripWithRefunds(db, { tripId: s.trip.id, businessProfileId: s.biz.id });
        expect(r.summary).toMatchObject({ refunded: 1, cancelledWithoutEscrow: 1, counterCashToRefund: 1, failed: 0 });
        expect(await wallet(s.ama.id)).toBe('1000.00');
    });

    test('C8: the counter DDL is idempotent', async () => {
        const { RIDE_COUNTER_DDL } = require('../infra/lib/rideCounterDdl');
        expect(RIDE_COUNTER_DDL.some((q) => q.includes('"counterHolds"'))).toBe(true);
        for (const sql of RIDE_COUNTER_DDL) {
            // eslint-disable-next-line no-await-in-loop
            await db.$executeRawUnsafe(sql);
        }
        const cols = await db.$queryRaw`SELECT table_name, column_name, is_nullable FROM information_schema.columns
            WHERE table_schema = current_schema()
              AND ((table_name = 'TransitBooking' AND column_name = 'customerId')
                OR (table_name = 'TransitSeatHold' AND column_name = 'soldById')
                OR (table_name = 'GlobalSettings' AND column_name = 'rideCounterSmsEnabled'))
            ORDER BY table_name`;
        expect(cols.map((c) => [c.table_name, c.is_nullable])).toEqual([
            ['GlobalSettings', 'NO'], ['TransitBooking', 'YES'], ['TransitSeatHold', 'YES'],
        ]);
    });
});
