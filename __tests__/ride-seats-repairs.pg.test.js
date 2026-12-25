'use strict';

/**
 * Seats reserved and not paid, and the repairs of a vehicle, on real
 * PostgreSQL through the real routes.
 */
const { rideWorld, HOUR } = require('./helpers/ride');

const run = process.env.TEST_DATABASE_URL ? describe : describe.skip;

run('reserved seats and repairs (PostgreSQL)', () => {
    const w = rideWorld();
    let owner; let biz; let other; let coach; let trip;
    beforeAll(w.start, 120000);
    afterAll(w.stop, 120000);
    beforeEach(async () => {
        w.notices.length = 0;
        ({ owner, biz } = await w.company());
        other = await w.company('Other Coaches');
        coach = await w.vehicle(biz, { seats: 8 });
        trip = await w.trip(biz, coach);
    });

    describe('reserved and not paid', () => {
        const unpaid = async (by = owner) => (await w.get(by, '/transit/reservations?unpaid=true')).body.reservations;
        const confirm = (id, body, by = owner) => w.post(by, `/transit/reservations/${id}/confirm`, body);
        const release = (id, by = owner) => w.post(by, `/transit/reservations/${id}/release`, {});
        const reserve = (who, seats, over = {}) => w.booking(trip, who, seats, { status: 'PENDING', expiresAt: new Date(Date.now() + 0.5 * HOUR), ...over });

        test('one list: what goes back on sale soonest first, then what is kept, with what is owed', async () => {
            const later = await reserve(await w.person(), ['S1'], { expiresAt: new Date(Date.now() + 2 * HOUR) });
            const soon = await reserve(await w.person(), ['S2', 'S3']);
            const kept = await reserve(await w.person(), ['S4']);
            await confirm(kept.id, { paid: false });
            const paid = await reserve(await w.person(), ['S5']);
            await confirm(paid.id, { paid: true, method: 'CASH' });
            await w.counter(trip, ['S6']);
            const rows = await unpaid();
            expect(rows.map((r) => [r.id, r.state, r.owedGhs])).toEqual([
                [soon.id, 'RESERVED', '240.00'], [later.id, 'RESERVED', '120.00'], [kept.id, 'KEPT', '120.00'],
            ]);
            expect(rows[0].minutesLeft).toBeGreaterThan(27);
            expect(rows[0].minutesLeft).toBeLessThanOrEqual(30);
            expect(rows[2].minutesLeft).toBeNull();
            // Older pages ask without it and get what they got.
            const before = (await w.get(owner, '/transit/reservations')).body.reservations;
            expect(before.map((r) => r.id)).toEqual([soon.id, later.id]);
            expect(before[0].state).toBeUndefined();
            expect(await unpaid(other.owner)).toEqual([]);
        });

        test('part of the price already received comes off, and a proof waiting to be checked is marked', async () => {
            const part = await reserve(await w.person(), ['S1']);
            const sent = await reserve(await w.person(), ['S2']);
            const paper = (booking, over) => w.db.outsidePayment.create({
                data: { kind: 'SEAT', billId: booking.id, payer: booking.customerId, owner: owner.id, business: biz.id, amount: '120.00', status: 'WAITING', ...over },
            });
            await paper(part, { status: 'PROBLEM', received: '50.00' });
            await paper(sent);
            const rows = Object.fromEntries((await unpaid()).map((r) => [r.id, r]));
            expect(rows[part.id]).toMatchObject({ owedGhs: '70.00', paymentToCheck: false });
            expect(rows[sent.id]).toMatchObject({ owedGhs: '120.00', paymentToCheck: true });
        });

        test('never by the person who reserved: not paid, not kept, not released', async () => {
            const seller = await w.staff(biz, ['transit.counter.sell']);
            const own = await reserve(seller, ['S1']);
            expect((await unpaid(seller))[0].yours).toBe(true);
            expect((await unpaid())[0].yours).toBe(false);
            for (const body of [{ paid: true, method: 'CASH' }, { paid: false }]) expect((await confirm(own.id, body, seller)).status).toBe(403);
            const out = await release(own.id, seller);
            expect([out.status, out.body.code]).toEqual([403, 'OWN_RESERVATION']);
            expect((await w.db.transitBooking.findUnique({ where: { id: own.id } })).status).toBe('PENDING');
            expect((await release(own.id)).body).toMatchObject({ released: true, booking: { status: 'CANCELLED' } });
            expect((await w.db.transitTrip.findUnique({ where: { id: trip.id } })).availableSeats).toBe(8);
        });
    });

    describe('a passenger gives up a seat', () => {
        const giveUp = (who, booking) => w.delete(who, `/api/marketplace/transit/bookings/${booking.id}`);
        const seatsLeft = async () => (await w.db.transitTrip.findUnique({ where: { id: trip.id } })).availableSeats;

        test('the seats are free again and whoever sells seats hears it, once', async () => {
            const ama = await w.person();
            const seller = await w.staff(biz, ['transit.counter.sell']);
            const booking = await w.booking(trip, ama, ['S1', 'S2']);
            const out = await giveUp(ama, booking);
            expect(out.status).toBe(200);
            expect(out.body).toMatchObject({ success: true, alreadyCancelled: false, refund: null, givenUp: true, seatIds: ['S1', 'S2'], paidDirectly: null, booking: { status: 'CANCELLED' } });
            expect(await seatsLeft()).toBe(8);
            for (const person of [owner, seller]) {
                expect(w.toldTo(person)).toHaveLength(1);
                expect(w.toldTo(person)[0]).toMatchObject({ title: 'Seats are free again', actionPayload: { opens: 'TRIP', tripId: trip.id } });
            }
            expect(w.toldTo(owner)[0].body).toMatch(/gave up seats S1, S2, Accra to Kumasi/);
            const again = await giveUp(ama, booking);
            expect(again.body).toMatchObject({ success: true, alreadyCancelled: true, paidDirectly: null });
            expect(await seatsLeft()).toBe(8);
            expect(w.toldTo(owner)).toHaveLength(1);
        });

        test('what was paid to the operator directly is said to both, and Azaman promises nothing', async () => {
            const ama = await w.person();
            const booking = await w.booking(trip, ama, ['S1'], { status: 'PENDING' });
            await w.post(owner, `/transit/reservations/${booking.id}/confirm`, { paid: true, method: 'MOMO' });
            w.notices.length = 0;
            const out = await giveUp(ama, booking);
            expect(out.body).toMatchObject({ refund: null, paidDirectly: { amountGhs: '120.00' } });
            expect(w.toldTo(owner)[0].body).toContain('They had paid you GH₵120.00 directly');
        });

        test('not once the coach has left or they are on board, and not somebody else\'s seat', async () => {
            const ama = await w.person();
            const booking = await w.booking(trip, ama, ['S1']);
            const stranger = await giveUp(await w.person(), booking);
            expect([stranger.status, stranger.body.code]).toEqual([403, 'FORBIDDEN']);
            expect([(await giveUp(ama, { id: 'none' })).status]).toEqual([404]);
            await w.db.transitTrip.update({ where: { id: trip.id }, data: { status: 'DEPARTED' } });
            const late = await giveUp(ama, booking);
            expect([late.status, late.body.code]).toEqual([409, 'TRIP_LEFT']);
            await w.db.transitTrip.update({ where: { id: trip.id }, data: { status: 'BOARDING' } });
            await w.db.transitBooking.update({ where: { id: booking.id }, data: { status: 'IN_PROGRESS' } });
            const aboard = await giveUp(ama, booking);
            expect([aboard.status, aboard.body.code]).toEqual([409, 'NOT_CANCELLABLE']);
            expect(aboard.body.message).not.toMatch(/IN_PROGRESS/);
            expect(await seatsLeft()).toBe(7);
            expect(w.notices).toHaveLength(0);
        });
    });

    describe('repairs', () => {
        const open = (over = {}) => w.post(owner, '/transit/fleet/maintenance', { vehicleId: coach.id, type: 'UNSCHEDULED', description: 'Brakes', ...over });
        const tap = (id, path, by = owner) => w.post(by, `/transit/fleet/maintenance/${id}/${path}`, {});

        test('a second repair is opened beside the first, and each goes and comes back by itself', async () => {
            const first = (await open()).body.record;
            const second = (await open({ description: 'Door' })).body.record;
            expect(second.id).not.toBe(first.id);
            const ama = await w.person();
            await w.booking(trip, ama, ['S1']);
            await w.trip(biz, coach, { departureAt: new Date(trip.departureAt.getTime() + 24 * HOUR), arrivalAt: null });
            const gone = await tap(first.id, 'workshop');
            expect(gone.status).toBe(200);
            expect(gone.body).toMatchObject({ repair: { id: first.id, status: 'IN_PROGRESS', workshopBackAt: null }, vehicle: { id: coach.id, isActive: true } });
            expect(gone.body.comingTrips.map((t) => t.id)).toEqual([trip.id]);
            // The same tap again keeps the first time.
            expect((await tap(first.id, 'workshop')).body.repair.workshopAt).toBe(gone.body.repair.workshopAt);
            const page = (await w.get(owner, `/transit/vehicles/${coach.id}`)).body;
            expect(page.repairs.map((r) => [r.id, Boolean(r.workshopAt)]).sort()).toEqual([[first.id, true], [second.id, false]].sort());
            expect(page.attention.map((a) => a.kind)).toContain('AT_WORKSHOP');
            const back = await tap(first.id, 'back');
            expect(back.body.repair.workshopBackAt).not.toBeNull();
            expect((await w.get(owner, `/transit/vehicles/${coach.id}`)).body.attention.map((a) => a.kind)).not.toContain('AT_WORKSHOP');
        });

        test('back without going, a finished repair, another business and no right are refused', async () => {
            const { id } = (await open()).body.record;
            const early = await tap(id, 'back');
            expect([early.status, early.body.code]).toEqual([409, 'NOT_AT_WORKSHOP']);
            expect((await tap(id, 'workshop', other.owner)).body).toEqual((await tap('none', 'workshop', other.owner)).body);
            expect((await tap(id, 'workshop', await w.staff(biz, ['transit.trips.view']))).status).toBe(403);
            await w.db.vehicleMaintenance.update({ where: { id }, data: { status: 'COMPLETED' } });
            const late = await tap(id, 'workshop');
            expect([late.status, late.body.code]).toEqual([409, 'REPAIR_CLOSED']);
        });
    });

    test('no page promises that family can follow the journey', async () => {
        const source = require('node:fs').readFileSync(require.resolve('../services/transitTripStatusService'), 'utf8');
        expect(source).not.toMatch(/family can follow/i);
    });
});
