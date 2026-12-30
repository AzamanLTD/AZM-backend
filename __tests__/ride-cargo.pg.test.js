'use strict';

/**
 * Parcels on real PostgreSQL through the real routes: the price in cedis, the
 * waybill number, steps in order with a history, the handover code, moving
 * them to another trip, and who hears of it.
 */
const { rideWorld, DAY } = require('./helpers/ride');
const { hashPhone } = require('../services/identity/phoneHash');

const run = process.env.TEST_DATABASE_URL ? describe : describe.skip;

run('parcels (PostgreSQL)', () => {
    const w = rideWorld();
    let owner; let biz; let other; let coach; let trip; let seq = 1000000;
    beforeAll(w.start, 120000);
    afterAll(w.stop, 120000);
    beforeEach(async () => {
        w.notices.length = 0;
        ({ owner, biz } = await w.company());
        other = await w.company('Other Coaches');
        coach = await w.vehicle(biz, { seats: 4 });
        trip = await w.trip(biz, coach);
    });
    const phone = () => { seq += 1; return `024${seq}`; };
    const account = async (number, over = {}) => {
        const user = await w.person();
        await w.db.user.update({ where: { id: user.id }, data: { phoneHash: hashPhone(number), phoneVerified: true, ...over } });
        return user;
    };
    const add = (over = {}, by = owner) => w.post(by, '/transit/cargo', {
        transitTripId: trip.id, senderName: 'Efua', senderPhone: phone(), receiverName: 'Kojo', receiverPhone: phone(), description: 'Box of books', weightKg: 12.5, priceGhs: '25', ...over,
    });
    const set = (id, status, more = {}, by = owner) => w.patch(by, `/transit/cargo/${id}/status`, { status, ...more });
    const code = async (r) => [r.status, r.body.code];
    const version = parcel => ({ expectedTripId: parcel.transitTripId, expectedUpdatedAt: parcel.updatedAt });
    const inTransit = async () => {
        const { parcel, handoverCode } = (await add()).body;
        await set(parcel.id, 'LOADED');
        const live = (await set(parcel.id, 'IN_TRANSIT')).body.parcel;
        return { id: live.id, path: `/transit/cargo/${live.id}`, guard: version(live), handoverCode };
    };

    test('GH₵ 25 is GH₵ 25.00 in every answer, and an old parcel without a price in cedis says so', async () => {
        const made = await add();
        expect(made.body.parcel).toMatchObject({ priceGhs: '25.00', status: 'PENDING', hasCode: true, nextSteps: ['LOADED', 'RETURNED', 'LOST'], needsTrip: false });
        expect(made.body.parcel.waybillNumber).toMatch(/^W-[2-9A-HJKMNP-Z]{6}$/);
        expect(made.body.handoverCode).toMatch(/^\d{6}$/);
        const { id } = made.body.parcel;
        expect((await w.get(owner, '/transit/cargo')).body.parcels[0].priceGhs).toBe('25.00');
        expect((await w.get(owner, `/transit/cargo/${id}`)).body.parcel.priceGhs).toBe('25.00');
        expect((await set(id, 'LOADED')).body.parcel.priceGhs).toBe('25.00');
        const old = await w.db.cargoParcel.create({
            data: { transitTripId: trip.id, businessProfileId: biz.id, senderName: 'A', receiverName: 'B', receiverPhone: '1', description: 'Old', weightKg: 1, priceUsdc: 3 },
        });
        expect((await w.get(owner, `/transit/cargo/${old.id}`)).body.parcel).toMatchObject({ priceGhs: null, hasCode: false, waybillNumber: null });
        const priced = await w.patch(owner, `/transit/cargo/${old.id}`, { priceGhs: '30.5' });
        expect(priced.body.parcel.priceGhs).toBe('30.50');
        // Neither the code nor whose account it is ever comes back.
        const all = JSON.stringify([(await w.get(owner, '/transit/cargo')).body, (await w.get(owner, `/transit/cargo/${id}`)).body]);
        expect(all).not.toMatch(/handoverSealed|receiverUserId|senderUserId/);
        expect(all).not.toContain(made.body.handoverCode);
    });

    test('it is found by its waybill number, typed either way', async () => {
        const { parcel } = (await add()).body;
        await add();
        for (const typed of [parcel.waybillNumber, parcel.waybillNumber.slice(2).toLowerCase()]) {
            expect((await w.get(owner, `/transit/cargo?waybill=${typed}`)).body.parcels.map((p) => p.id)).toEqual([parcel.id]);
        }
        expect((await w.get(other.owner, `/transit/cargo?waybill=${parcel.waybillNumber}`)).body.parcels).toEqual([]);
    });

    test('intake, list and renewal never cache private waybills or codes', async () => {
        const made = await add();
        const { parcel } = made.body;
        const list = await w.get(owner, '/transit/cargo');
        const renewed = await w.post(owner, `/transit/cargo/${parcel.id}/code`, version(parcel));
        expect(renewed.body.handoverCode).toMatch(/^\d{6}$/);
        for (const answer of [made, list, renewed]) {
            expect(answer.headers['cache-control']).toBe('private, no-store');
        }
        expect(JSON.stringify(list.body)).not.toMatch(/handoverSealed|handoverCode/);
    });

    test('a pricing change checks the operator and the exact reviewed version under the parcel lock', async () => {
        const { parcel } = (await add()).body;
        const path = `/transit/cargo/${parcel.id}`;
        const manager = await w.staff(biz, ['transit.cargo.manage']);
        const inUse = (await set(parcel.id, 'LOADED')).body.parcel;
        expect(await code(await w.patch(manager, path, { ...version(parcel), priceGhs: '30' })))
            .toEqual([409, 'PARCEL_CHANGED']);
        expect((await w.patch(other.owner, path, { ...version(inUse), priceGhs: '40' })).status).toBe(404);
        expect((await w.patch(manager, path, { expectedTripId: inUse.transitTripId, priceGhs: '30' })).status).toBe(400);
        const changed = await w.patch(manager, path, { ...version(inUse), priceGhs: '29.50' });
        expect(changed.body.parcel).toMatchObject({ id: parcel.id, priceGhs: '29.50', status: 'LOADED' });
    });

    test('competing price changes cannot overwrite a newer desk decision', async () => {
        const { parcel } = (await add()).body;
        const path = `/transit/cargo/${parcel.id}`;
        const manager = await w.staff(biz, ['transit.cargo.manage']);
        const results = await Promise.all([
            w.patch(owner, path, { ...version(parcel), priceGhs: '24.50' }),
            w.patch(manager, path, { ...version(parcel), priceGhs: '26.50' }),
        ]);
        expect(results.map(r => r.status).sort()).toEqual([200, 409]);
        const saved = results.find(r => r.status === 200).body.parcel;
        expect(results.find(r => r.status === 409).body.code).toBe('PARCEL_CHANGED');
        expect(+new Date(saved.updatedAt)).toBeGreaterThan(+new Date(parcel.updatedAt));
        expect((await w.get(owner, path)).body.parcel).toMatchObject({
            priceGhs: saved.priceGhs, updatedAt: saved.updatedAt,
        });
        expect(await w.db.cargoParcelEvent.count({ where: { parcelId: parcel.id, step: 'PRICE_CHANGED' } })).toBe(1);
    });

    test.each(['DELIVERED', 'RETURNED'])('a %s legacy record can receive exactly one missing price, including zero', async status => {
        const { id } = await inTransit();
        const path = `/transit/cargo/${id}`;
        const closed = (await set(id, status, { reason: 'Collected by sender' })).body.parcel;
        expect(closed.status).toBe(status);
        expect(await code(await w.patch(owner, path, { priceGhs: '15' }))).toEqual([409, 'PARCEL_PRICE_CLOSED']);
        await w.db.cargoParcel.update({ where: { id }, data: { priceGhs: null } });
        const legacy = (await w.get(owner, path)).body.parcel;
        const free = (await w.patch(owner, path, { ...version(legacy), priceGhs: '0' })).body.parcel;
        expect(free).toMatchObject({ priceGhs: '0.00', status });
        const replay = await w.patch(owner, path, { ...version(free), priceGhs: '0.00' });
        expect(replay.body.parcel.updatedAt).toBe(free.updatedAt);
        expect(await code(await w.patch(owner, path, { ...version(free), priceGhs: '15' }))).toEqual([409, 'PARCEL_PRICE_CLOSED']);
        const record = (await w.get(owner, path)).body;
        expect(record.history.filter(h => h.step.startsWith('PRICE_'))).toMatchObject([
            { step: 'PRICE_RECORDED', status, note: 'GHS 0.00', tripId: trip.id, by: owner.username },
        ]);
        if (status === 'DELIVERED') expect(record.parcel.handoverReview.method).toBe('WITHOUT_CODE');
    });

    test('steps go in order, each with one row, and a repeat changes nothing', async () => {
        const { parcel } = (await add()).body;
        const skipped = await set(parcel.id, 'IN_TRANSIT');
        expect([skipped.status, skipped.body.code, skipped.body.nextSteps]).toEqual([409, 'PARCEL_STEP', ['LOADED', 'RETURNED', 'LOST']]);
        expect(await code(await set(parcel.id, 'DELIVERED'))).toEqual([409, 'PARCEL_STEP']);
        for (const status of ['LOADED', 'IN_TRANSIT', 'DELIVERED']) {
            expect((await set(parcel.id, status)).body).toMatchObject({ changed: true, parcel: { status } });
            expect((await set(parcel.id, status)).body).toMatchObject({ changed: false, parcel: { status } });
        }
        expect(await code(await set(parcel.id, 'LOADED'))).toEqual([409, 'PARCEL_STEP']);
        const { history } = (await w.get(owner, `/transit/cargo/${parcel.id}`)).body;
        expect(history.map((h) => h.step)).toEqual(['CREATED', 'LOADED', 'IN_TRANSIT', 'DELIVERED']);
        expect(history.every((h) => h.by === owner.username)).toBe(true);
        expect(history[3].note).toBe('Handed over without the code');
        expect(await code(await set(parcel.id, 'FLYING'))).toEqual([400, 'STATUS_INVALID']);
    });

    test('the receiver says the code; five wrong ones block it until there is a new one', async () => {
        const { parcel, handoverCode } = (await add()).body;
        const hand = (typed) => w.post(owner, `/transit/cargo/${parcel.id}/handover`, { code: typed });
        expect(await code(await hand(handoverCode))).toEqual([409, 'PARCEL_STEP']);
        await set(parcel.id, 'LOADED');
        await set(parcel.id, 'IN_TRANSIT');
        const wrong = handoverCode === '000000' ? '111111' : '000000';
        for (let left = 4; left >= 0; left -= 1) {
            const out = await hand(wrong);
            expect([out.status, out.body.code, out.body.triesLeft]).toEqual([409, 'CODE_WRONG', left]);
        }
        expect(await code(await hand(handoverCode))).toEqual([409, 'CODE_BLOCKED']);
        const renewed = await w.post(owner, `/transit/cargo/${parcel.id}/code`, {});
        expect(renewed.body.handoverCode).toMatch(/^\d{6}$/);
        expect(renewed.body.parcel).toMatchObject({ codeBlocked: false, waybillNumber: parcel.waybillNumber });
        const done = await hand(renewed.body.handoverCode);
        expect(done.body).toMatchObject({ changed: true, parcel: { status: 'DELIVERED' } });
        expect((await hand(renewed.body.handoverCode)).body.changed).toBe(false);
        expect((await w.get(owner, `/transit/cargo/${parcel.id}`)).body.history.at(-1).note).toBe('The receiver gave the code');
    });

    test('customer waybill hides a blocked code and shows the confirmed handover method after renewal', async () => {
        const receiverPhone = phone();
        const recipient = await account(receiverPhone);
        const { parcel, handoverCode } = (await add({ receiverPhone })).body;
        const read = async () => (await w.get(recipient, `/api/marketplace/transit/parcels/${parcel.id}`)).body.parcel;
        const collect = typed => w.post(owner, `/transit/cargo/${parcel.id}/handover`, { code: typed });
        await set(parcel.id, 'LOADED');
        await set(parcel.id, 'IN_TRANSIT');
        const wrong = handoverCode === '000000' ? '111111' : '000000';
        for (let i = 0; i < 5; i++) expect((await collect(wrong)).body.code).toBe('CODE_WRONG');
        expect(await read()).toMatchObject({ codeBlocked: true, handoverCode: null });
        const renewed = await w.post(owner, `/transit/cargo/${parcel.id}/code`, {});
        expect((await read()).handoverCode).toBe(renewed.body.handoverCode);
        const done = await collect(renewed.body.handoverCode);
        const delivered = await read();
        expect(delivered.handoverCode).toBeNull();
        expect(delivered.steps.at(-1)).toEqual({
            step: 'DELIVERED', text: 'Handed over', handoverMethod: 'CODE', at: done.body.parcel.deliveredAt,
        });
        expect(delivered.steps.some(e => e.step === 'NEW_CODE')).toBe(false);
    });

    test('returned and lost need a reason; a lost one that turns up is handed over', async () => {
        const { parcel } = (await add()).body;
        for (const status of ['RETURNED', 'LOST']) expect(await code(await set(parcel.id, status))).toEqual([400, 'REASON_REQUIRED']);
        expect((await set(parcel.id, 'LOST', { reason: 'Not on the coach at Kumasi' })).body.parcel.status).toBe('LOST');
        expect((await set(parcel.id, 'DELIVERED')).body.parcel.status).toBe('DELIVERED');
        const { history } = (await w.get(owner, `/transit/cargo/${parcel.id}`)).body;
        expect(history.map((h) => [h.step, h.note])).toContainEqual(['LOST', 'Not on the coach at Kumasi']);
    });

    test('the crew\'s taps take the loaded parcels along, and leave the others', async () => {
        await w.db.transitTrip.update({ where: { id: trip.id }, data: { departureAt: new Date(Date.now() - 60000), arrivalAt: null } });
        const loaded = (await add()).body.parcel;
        const left = (await add()).body.parcel;
        await set(loaded.id, 'LOADED');
        const tap = (status) => w.post(owner, `/transit/trips/${trip.id}/status`, { status });
        await tap('BOARDING');
        expect((await tap('DEPARTED')).status).toBe(200);
        expect((await w.get(owner, `/transit/cargo/${loaded.id}`)).body.parcel.status).toBe('IN_TRANSIT');
        expect((await w.get(owner, `/transit/cargo/${left.id}`)).body.parcel).toMatchObject({ status: 'PENDING', needsTrip: true });
        // An hour on the road: Arrived counts from the tap that it left.
        const { metadata } = await w.db.transitTrip.findUnique({ where: { id: trip.id } });
        await w.db.transitTrip.update({ where: { id: trip.id }, data: { metadata: { ...metadata, departedAt: new Date(Date.now() - 3600000).toISOString() } } });
        expect((await tap('ARRIVED')).status).toBe(200);
        const { history } = (await w.get(owner, `/transit/cargo/${loaded.id}`)).body;
        expect(history.map((h) => h.step)).toEqual(['CREATED', 'LOADED', 'IN_TRANSIT', 'ARRIVED']);
    });

    test('a different cargo manager reviews the exact record once, privately, after delivery', async () => {
        const number = phone();
        const customer = await account(number);
        const { parcel } = (await add({ receiverPhone: number })).body;
        const reviewer = await w.staff(biz, ['transit.cargo.manage', 'transit.cargo.view']);
        const viewer = await w.staff(biz, ['transit.cargo.view']);
        const path = `/transit/cargo/${parcel.id}`;
        const review = async by => (await w.get(by, path)).body.parcel.handoverReview;
        const submit = (by, record, decision) => w.post(by, `${path}/review`, {
            deliveryId: record.deliveryId, version: record.version, decision,
        });
        expect(await review(owner)).toBeUndefined();
        await set(parcel.id, 'LOADED');
        await set(parcel.id, 'IN_TRANSIT');
        await set(parcel.id, 'DELIVERED');
        const pending = await review(reviewer);
        expect(pending).toMatchObject({ method: 'WITHOUT_CODE', state: 'PENDING', independent: true });
        expect((await review(owner)).independent).toBe(false);
        w.notices.length = 0;
        expect((await submit(viewer, pending, 'CHECKED')).status).toBe(403);
        expect((await submit(other.owner, pending, 'CHECKED')).status).toBe(404);
        expect(await code(await submit(owner, pending, 'CHECKED'))).toEqual([403, 'SECOND_REVIEWER']);
        expect(await code(await submit(reviewer, { ...pending, deliveryId: 'old' }, 'CHECKED'))).toEqual([409, 'REVIEW_CHANGED']);
        const answers = await Promise.all([submit(reviewer, pending, 'FOLLOW_UP'), submit(reviewer, pending, 'FOLLOW_UP')]);
        expect(answers.map(a => a.body.changed).sort()).toEqual([false, true]);
        expect(await code(await submit(reviewer, pending, 'CHECKED'))).toEqual([409, 'REVIEW_CHANGED']);
        const flagged = await review(reviewer);
        expect(flagged.state).toBe('FOLLOW_UP');
        expect((await submit(reviewer, flagged, 'CHECKED')).body.review.state).toBe('CHECKED');
        expect(await code(await submit(reviewer, flagged, 'FOLLOW_UP'))).toEqual([409, 'REVIEW_CHANGED']);
        const staffView = (await w.get(owner, path)).body;
        expect(staffView.history.map(e => e.step).slice(-2)).toEqual(['HANDOVER_FLAGGED', 'HANDOVER_CHECKED']);
        const mine = (await w.get(customer, `/api/marketplace/transit/parcels/${parcel.id}`)).body.parcel;
        expect(mine.steps.at(-1)).toMatchObject({ step: 'DELIVERED', handoverMethod: 'WITHOUT_CODE' });
        expect(JSON.stringify(mine)).not.toMatch(/HANDOVER_FLAGGED|HANDOVER_CHECKED|handoverReview|actorId|reviewer|deliveryId/);
        expect(w.notices).toHaveLength(0);
    });

    async function connection() {
        const number = phone();
        const receiver = await account(number);
        const { parcel, handoverCode } = (await add({ receiverPhone: number })).body;
        await set(parcel.id, 'LOADED');
        await set(parcel.id, 'IN_TRANSIT');
        await w.db.transitTrip.update({ where: { id: trip.id }, data: { status: 'ARRIVED' } });
        const read = async () => (await w.get(owner, `/transit/cargo/${parcel.id}`)).body.parcel;
        expect((await read()).transferArrivalId).toBeUndefined();
        const arrival = await w.db.cargoParcelEvent.create({
            data: { parcelId: parcel.id, tripId: trip.id, step: 'ARRIVED', status: 'IN_TRANSIT' },
        });
        expect((await read()).transferArrivalId).toBe(arrival.id);
        const next = await w.trip(biz, coach, { origin: 'Kumasi', destination: 'Tamale', departureAt: new Date(Date.now() + 3 * DAY), arrivalAt: null });
        const transfer = (over = {}, as = owner) => w.post(as, `/transit/cargo/${parcel.id}/transfer`, {
            arrivalId: arrival.id, fromTripId: trip.id, tripId: next.id, origin: next.origin,
            destination: next.destination, departureAt: next.departureAt.toISOString(), receivedAtStation: true, ...over,
        });
        w.notices.length = 0;
        return { transfer, next, parcel, receiver, handoverCode };
    }

    test('two station taps record one receipt, preserve the collection code and do not claim delivery', async () => {
        const { transfer, next, parcel, receiver, handoverCode } = await connection();
        const staff = await w.staff(biz, ['transit.cargo.manage']);
        const answers = await Promise.all([transfer({}, staff), transfer({}, staff)]);
        expect(answers.map(a => a.status)).toEqual([200, 200]);
        expect(answers.map(a => a.body.changed).sort()).toEqual([false, true]);
        expect(w.toldTo(receiver)).toHaveLength(1);
        expect(JSON.stringify(w.toldTo(receiver))).not.toContain('Tamale');
        const page = (await w.get(owner, `/transit/cargo/${parcel.id}`)).body;
        expect(page.parcel).toMatchObject({ status: 'PENDING', transitTripId: next.id, loadedAt: null, deliveredAt: null, waybillNumber: parcel.waybillNumber });
        expect(page.parcel.transferArrivalId).toBeUndefined();
        expect(page.history.filter(h => h.step === 'TRANSFER')).toHaveLength(1);
        const mine = (await w.get(receiver, `/api/marketplace/transit/parcels/${parcel.id}`)).body.parcel;
        expect(mine).toMatchObject({ status: 'PENDING', handoverCode, trip: { id: next.id } });
        expect(mine.steps.at(-1)).toEqual({ step: 'TRANSFER', text: expect.any(String), at: expect.any(String) });
    });

    test('a desk price change is private to cargo managers and does not hide the original transfer receipt', async () => {
        const { transfer, parcel, receiver } = await connection();
        const viewer = await w.staff(biz, ['transit.cargo.view']);
        const manager = await w.staff(biz, ['transit.cargo.manage', 'transit.cargo.view']);
        const moved = (await transfer()).body.parcel;
        const path = `/transit/cargo/${parcel.id}`;
        w.notices.length = 0;
        const changed = await w.patch(manager, path, { ...version(moved), priceGhs: '31.50' });
        expect(changed.body.parcel.priceGhs).toBe('31.50');
        const managerRecord = (await w.get(manager, path)).body;
        expect(managerRecord.history.at(-1)).toMatchObject({
            step: 'PRICE_CHANGED', by: manager.username, tripId: moved.transitTripId,
            note: 'GHS 25.00 to GHS 31.50', at: changed.body.parcel.updatedAt,
        });
        const view = (await w.get(viewer, path)).body;
        expect(view.history.at(-1).step).toBe('TRANSFER');
        expect(JSON.stringify(view.history)).not.toMatch(/PRICE_|GHS/);
        const mine = (await w.get(receiver, `/api/marketplace/transit/parcels/${parcel.id}`)).body.parcel;
        expect(mine.steps.at(-1).step).toBe('TRANSFER');
        expect(JSON.stringify(mine)).not.toMatch(/PRICE_|priceGhs|GHS 31/);
        expect((await transfer()).body.changed).toBe(false);
        expect(w.notices).toHaveLength(0);
    });

    test.each(['first transfer', 'lost receipt'])(
        'a desk role withdrawn while locking a connection stops the %s',
        async scenario => {
            const { transfer, next, parcel, receiver } = await connection();
            const staff = await w.staff(biz, ['transit.cargo.manage']);
            const replay = scenario === 'lost receipt';
            if (replay) {
                const first = await transfer({}, staff);
                expect(first.status).toBe(200);
                expect(first.body.changed).toBe(true);
                expect(w.toldTo(receiver)).toHaveLength(1);
            }
            const before = await w.db.cargoParcel.findUnique({ where: { id: parcel.id } });
            expect(before.transitTripId).toBe(replay ? next.id : trip.id);
            const { PrismaClient } = require('@prisma/client');
            const second = new PrismaClient();
            const overlay = (source, methods) => new Proxy({}, {
                get: (_, key) => Object.hasOwn(methods, key) ? methods[key] : source[key],
            });
            let revoked = false;
            try {
                // The HTTP permission check has passed. Commit the change on
                // another connection as the desk receives the waybill lock.
                w.app.set('prisma', overlay(w.db, {
                    $transaction: (work, options) => w.db.$transaction(tx => work(overlay(tx, {
                        $queryRawUnsafe: async (sql, ...args) => {
                            const rows = await tx.$queryRawUnsafe(sql, ...args);
                            if (!revoked && sql.includes('FROM "CargoParcel"')) {
                                await second.businessEmployee.update({
                                    where: { id: staff.employee.id },
                                    data: replay ? { status: 'SUSPENDED' } : { permissions: ['transit.cargo.view'] },
                                });
                                revoked = true;
                            }
                            return rows;
                        },
                    })), options),
                }));
                const result = await transfer({}, staff);
                expect(revoked).toBe(true);
                expect(await code(result)).toEqual([403, 'CARGO_ACCESS_CHANGED']);
                expect(result.body).not.toHaveProperty('parcel');
                expect(result.body).not.toHaveProperty('changed');
            } finally {
                w.app.set('prisma', w.db);
                await second.$disconnect();
            }
            expect(await w.db.cargoParcel.findUnique({ where: { id: parcel.id } })).toEqual(before);
            expect(await w.db.cargoParcelEvent.count({ where: { parcelId: parcel.id, step: 'TRANSFER' } })).toBe(replay ? 1 : 0);
            expect(w.toldTo(receiver)).toHaveLength(replay ? 1 : 0);
        },
    );

    test('the station desk needs the exact arrival and onward departure, never a stale or foreign one', async () => {
        const { transfer, next, parcel } = await connection();
        const readOnly = await w.staff(biz, ['transit.cargo.view']);
        expect((await transfer({}, readOnly)).status).toBe(403);
        expect((await transfer({}, other.owner)).status).toBe(404);
        expect(await code(await transfer({ receivedAtStation: false }))).toEqual([400, 'TRANSFER_REQUIRED']);
        expect(await code(await transfer({ arrivalId: 'other' }))).toEqual([409, 'TRANSFER_CHANGED']);
        expect(await code(await transfer({ destination: 'Accra' }))).toEqual([409, 'TRANSFER_CHANGED']);
        const move = await w.post(owner, '/transit/cargo/move', { parcelIds: [parcel.id], tripId: next.id });
        expect(await code(move)).toEqual([409, 'TRANSFER_REQUIRED']);
        await w.db.transitTrip.update({ where: { id: next.id }, data: { origin: 'Kumasi East' } });
        expect(await code(await transfer({ origin: 'Kumasi East' }))).toEqual([409, 'TRANSFER_STATION']);
        await w.db.transitTrip.update({ where: { id: next.id }, data: { origin: 'Kumasi', status: 'DEPARTED' } });
        expect(await code(await transfer())).toEqual([409, 'TRIP_CLOSED']);
        expect(w.notices).toHaveLength(0);
        expect(await w.db.cargoParcelEvent.count({ where: { parcelId: parcel.id, step: 'TRANSFER' } })).toBe(0);
    });

    test('a cancelled trip lists its parcels, and they move together or not at all', async () => {
        const [a, b] = [(await add()).body.parcel, (await add()).body.parcel];
        await set(a.id, 'LOADED');
        const next = await w.trip(biz, coach, { departureAt: new Date(trip.departureAt.getTime() + DAY), arrivalAt: null });
        const cancelled = await w.post(owner, `/transit/trips/${trip.id}/cancel`, {});
        expect(cancelled.body.parcels.map((p) => p.id).sort()).toEqual([a.id, b.id].sort());
        expect((await w.get(owner, `/transit/cargo/${a.id}`)).body.parcel.needsTrip).toBe(true);
        const move = (parcelIds, tripId, by = owner) => w.post(by, '/transit/cargo/move', { parcelIds, tripId });
        const theirs = await w.trip(other.biz, await w.vehicle(other.biz));
        expect(await code(await move([a.id, b.id], theirs.id))).toEqual([404, 'TRIP_NOT_FOUND']);
        expect(await code(await move([a.id], theirs.id, other.owner))).toEqual([404, 'PARCEL_NOT_FOUND']);
        expect(await code(await move([a.id, 'none'], next.id))).toEqual([404, 'PARCEL_NOT_FOUND']);
        expect(await w.db.cargoParcel.count({ where: { transitTripId: next.id } })).toBe(0);
        expect(await code(await move([a.id], trip.id))).toEqual([409, 'TRIP_CLOSED']);
        const moved = await move([a.id, b.id], next.id);
        expect(moved.body).toMatchObject({ moved: 2, trip: { id: next.id } });
        expect(moved.body.parcels.every((p) => p.status === 'PENDING' && !p.needsTrip)).toBe(true);
        expect((await move([a.id, b.id], next.id)).body.moved).toBe(0);
        expect((await w.get(owner, `/transit/cargo/${a.id}`)).body.history.at(-1)).toMatchObject({ step: 'MOVED', tripId: next.id });
    });

    test('one reviewed renewal produces exactly one fresh code and one receiver notice across retries', async () => {
        const number = phone();
        const receiver = await account(number);
        const { parcel, handoverCode } = (await add({ receiverPhone: number })).body;
        const path = `/transit/cargo/${parcel.id}`;
        const staff = await w.staff(biz, ['transit.cargo.manage']);
        const renew = (guard = version(parcel)) => w.post(staff, `${path}/code`, guard);
        w.notices.length = 0;
        expect(await code(await renew({ expectedTripId: trip.id }))).toEqual([400, 'PARCEL_VERSION_INVALID']);
        expect(await code(await renew({ ...version(parcel), expectedTripId: 'prior' }))).toEqual([409, 'PARCEL_CHANGED']);
        const answers = await Promise.all([renew(), renew()]);
        expect(answers.map(r => r.status).sort()).toEqual([200, 409]);
        const accepted = answers.find(r => r.status === 200);
        expect(accepted.headers['cache-control']).toContain('no-store');
        expect(accepted.body).toMatchObject({ changed: true, parcel: { id: parcel.id, status: 'PENDING' } });
        expect(accepted.body.handoverCode).toMatch(/^\d{6}$/);
        expect(accepted.body.handoverCode).not.toBe(handoverCode);
        expect(accepted.body.parcel.updatedAt).not.toBe(parcel.updatedAt);
        expect(answers.find(r => r.status === 409).body).toMatchObject({ code: 'PARCEL_CHANGED' });
        expect((await renew()).body.handoverCode).toBeUndefined();
        const mine = await w.get(receiver, `/api/marketplace/transit/parcels/${parcel.id}`);
        expect(mine.body.parcel.handoverCode).toBe(accepted.body.handoverCode);
        expect(w.toldTo(receiver)).toHaveLength(1);
        expect((await w.get(owner, path)).body.history.filter(h => h.step === 'NEW_CODE')).toHaveLength(1);
    });

    test('a reviewed move checks every waybill and the destination before changing any parcel', async () => {
        const a = (await add()).body.parcel;
        const b = (await add()).body.parcel;
        const next = await w.trip(biz, coach, { departureAt: new Date(+trip.departureAt + DAY), arrivalAt: null });
        const expectedParcels = [a, b].map(p => ({ id: p.id, ...version(p) }));
        const guard = {
            parcelIds: [b.id, a.id], tripId: next.id, expectedParcels, expectedDepartureAt: next.departureAt.toISOString(),
            origin: next.origin, destination: next.destination,
        };
        const move = (over = {}) => w.post(owner, '/transit/cargo/move', { ...guard, ...over });
        for (const invalid of [
            { expectedParcels: [expectedParcels[0]] },
            { expectedParcels: [expectedParcels[0], expectedParcels[0]] },
            { expectedParcels: [expectedParcels[0], { id: b.id }] },
            { expectedParcels: [expectedParcels[0], { ...expectedParcels[1], id: 'not-in-list' }] },
            { expectedDepartureAt: null }, { origin: null }, { destination: null },
        ]) {
            expect(await code(await move(invalid))).toEqual([400, 'PARCEL_VERSION_INVALID']);
        }
        for (const stale of [
            { expectedDepartureAt: trip.departureAt.toISOString() }, { origin: 'Wrong' }, { destination: 'Wrong' },
        ]) {
            expect(await code(await move(stale))).toEqual([409, 'TRIP_CHANGED']);
        }
        const loaded = (await set(b.id, 'LOADED')).body.parcel;
        expect(await code(await move())).toEqual([409, 'PARCEL_CHANGED']);
        expect(await w.db.cargoParcel.count({ where: { transitTripId: next.id } })).toBe(0);
        const reviewed = { expectedParcels: [expectedParcels[0], { id: b.id, ...version(loaded) }] };
        const results = await Promise.all([move(reviewed), move(reviewed)]);
        expect(results.map(r => r.status).sort()).toEqual([200, 409]);
        expect(results.find(r => r.status === 200).body).toMatchObject({
            moved: 2, trip: { id: next.id, departureAt: guard.expectedDepartureAt, origin: next.origin, destination: next.destination },
        });
        expect(results.find(r => r.status === 409).body.code).toBe('PARCEL_CHANGED');
        for (const parcel of [a, b]) {
            const current = (await w.get(owner, `/transit/cargo/${parcel.id}`)).body;
            expect(current.parcel).toMatchObject({ status: 'PENDING', transitTripId: next.id });
            expect(current.history.filter(e => e.step === 'MOVED')).toHaveLength(1);
            expect((await move({ parcelIds: [parcel.id], expectedParcels: [{ id: parcel.id, ...version(current.parcel) }] })).body)
                .toMatchObject({ moved: 0, parcels: [] });
        }
    });

    test('sender and receiver with an account hear of it and see it; no phone number, price or staff name', async () => {
        const [from, to] = [phone(), phone()];
        const [efua, kojo] = [await account(from), await account(to)];
        const { parcel, handoverCode } = (await add({ senderPhone: from, receiverPhone: `+233${to.slice(1)}`, notes: 'Owes us' })).body;
        expect(w.toldTo(kojo)[0]).toMatchObject({ title: 'A parcel is coming to you', actionPayload: { action: 'OPEN_PARCEL', parcelId: parcel.id } });
        expect(w.toldTo(efua)[0].title).toBe('Your parcel is with the operator');
        const mine = (await w.get(kojo, `/api/marketplace/transit/parcels/${parcel.id}`)).body.parcel;
        expect(mine).toMatchObject({ you: 'RECEIVER', handoverCode, waybillNumber: parcel.waybillNumber, operator: { name: biz.businessName } });
        const seen = JSON.stringify([mine, (await w.get(efua, '/api/marketplace/transit/parcels')).body]);
        for (const hidden of [from, to, to.slice(1), '25.00', 'Owes us', owner.username]) expect(seen).not.toContain(hidden);
        const stranger = await w.person();
        expect((await w.get(stranger, `/api/marketplace/transit/parcels/${parcel.id}`)).status).toBe(404);
        expect((await w.get(stranger, '/api/marketplace/transit/parcels')).body.parcels).toEqual([]);
        await set(parcel.id, 'LOADED');
        expect(w.toldTo(kojo)).toHaveLength(1);
        await set(parcel.id, 'IN_TRANSIT');
        await set(parcel.id, 'IN_TRANSIT');
        expect(w.toldTo(kojo).map((x) => x.title)).toEqual(['A parcel is coming to you', 'The parcel is on the way']);
    });

    test('a number nobody has proved is theirs matches no account', async () => {
        const number = phone();
        const claimed = await account(number, { phoneVerified: false });
        await add({ receiverPhone: number });
        expect(w.toldTo(claimed)).toEqual([]);
        expect((await w.get(claimed, '/api/marketplace/transit/parcels')).body.parcels).toEqual([]);
    });

    test('a contact note or two verified matches never grants a collection code', async () => {
        const number = phone();
        const first = await account(number);
        const note = await add({ receiverPhone: 'Ask ' + number });
        expect(note.status).toBe(200);
        const second = await account(number);
        const duplicate = await add({ receiverPhone: number });
        expect(duplicate.status).toBe(200);
        for (const person of [first, second]) {
            expect(w.toldTo(person)).toEqual([]);
            expect((await w.get(person, '/api/marketplace/transit/parcels')).body.parcels).toEqual([]);
        }
    });

    test('verification withdrawn just before intake does not bind the old receiver', async () => {
        const cargo = require('../services/businessOS/cargoService');
        const receiverPhone = phone();
        const original = await account(receiverPhone);
        const db = {
            transitTrip: w.db.transitTrip, user: w.db.user,
            async $transaction(work) {
                await w.db.user.update({ where: { id: original.id }, data: { phoneVerified: false } });
                return w.db.$transaction(work);
            },
        };
        const { parcel } = await cargo.addParcel(db, {
            businessProfileId: biz.id, actor: owner,
            body: { transitTripId: trip.id, senderName: 'Efua', receiverName: 'Kojo', receiverPhone,
                description: 'Books', weightKg: 2, priceGhs: '25' },
        });
        expect(parcel.receiverUserId).toBeNull();
        expect((await w.get(original, '/api/marketplace/transit/parcels/' + parcel.id)).status).toBe(404);
    });

    test('the present portal page keeps working: add, step by step, and the photo of the handover', async () => {
        const made = await add({ receiverAddress: 'Kejetia', notes: '', fragile: true });
        expect(made.status).toBe(200);
        expect(made.body).toMatchObject({ success: true, parcel: { fragile: true, receiverAddress: 'Kejetia' } });
        const { id } = made.body.parcel;
        await set(id, 'LOADED');
        await set(id, 'IN_TRANSIT');
        const proof = await w.patch(owner, `/transit/cargo/${id}/proof`, { proofOfDeliveryUrl: 'https://files.example/p.jpg' });
        expect(proof.body.cargo).toMatchObject({ status: 'DELIVERED', proofOfDeliveryUrl: 'https://files.example/p.jpg' });
    });

    test('a new trip or a stale waybill blocks every delivery path before a code is tried', async () => {
        const { id, path, guard, handoverCode } = await inTransit();
        const photo = { proofOfDeliveryUrl: 'https://files.example/parcel.jpg' };
        const hand = (body) => w.post(owner, `${path}/handover`, { code: handoverCode, ...body });
        for (const invalid of [
            { expectedTripId: trip.id }, { expectedUpdatedAt: guard.expectedUpdatedAt },
            { ...guard, expectedUpdatedAt: 0 }, { ...guard, expectedTripId: null },
        ]) {
            expect(await code(await hand(invalid))).toEqual([400, 'PARCEL_VERSION_INVALID']);
        }
        const replacement = await w.trip(biz, coach);
        for (const stale of [
            { ...guard, expectedTripId: replacement.id },
            { ...guard, expectedUpdatedAt: '2020-01-01T00:00:00.000Z' },
        ]) {
            expect(await code(await hand({ ...stale, code: 'bad' }))).toEqual([409, 'PARCEL_CHANGED']);
            expect(await code(await hand(stale))).toEqual([409, 'PARCEL_CHANGED']);
            expect(await code(await w.patch(owner, `${path}/proof`, { ...photo, ...stale }))).toEqual([409, 'PARCEL_CHANGED']);
            expect(await code(await set(id, 'DELIVERED', stale))).toEqual([409, 'PARCEL_CHANGED']);
        }
        expect(await w.db.cargoParcel.findUnique({ where: { id } })).toMatchObject({
            status: 'IN_TRANSIT', handoverTries: 0, proofOfDeliveryUrl: null, deliveredAt: null,
        });
        expect((await hand({ ...guard, code: 'bad' })).body).toMatchObject({ code: 'CODE_WRONG', triesLeft: 4 });
        expect(await code(await hand(guard))).toEqual([409, 'PARCEL_CHANGED']);
        const fresh = version((await w.get(owner, path)).body.parcel);
        expect((await hand(fresh)).body).toMatchObject({ changed: true, parcel: { status: 'DELIVERED' } });
        expect((await hand(fresh)).body.changed).toBe(false);
        expect(await code(await hand({ ...fresh, code: 'bad' }))).toEqual([409, 'PARCEL_CHANGED']);
        expect(await code(await set(id, 'DELIVERED', fresh))).toEqual([409, 'PARCEL_CHANGED']);
        expect(await code(await w.patch(owner, `${path}/proof`, photo))).toEqual([409, 'PARCEL_CHANGED']);
    });

    test('a collection reviewed on the previous leg cannot finish the onward trip', async () => {
        const { transfer, parcel, handoverCode, receiver } = await connection();
        const path = `/transit/cargo/${parcel.id}`;
        const previous = version((await w.get(owner, path)).body.parcel);
        expect((await transfer()).body.changed).toBe(true);
        await set(parcel.id, 'LOADED');
        const current = version((await set(parcel.id, 'IN_TRANSIT')).body.parcel);
        w.notices.length = 0;
        const collect = guard => w.post(owner, `${path}/handover`, { ...guard, code: handoverCode });
        expect(await code(await collect(previous))).toEqual([409, 'PARCEL_CHANGED']);
        expect(w.toldTo(receiver)).toHaveLength(0);
        expect((await collect(current)).body.changed).toBe(true);
        expect((await collect(current)).body.changed).toBe(false);
        expect(await code(await collect(previous))).toEqual([409, 'PARCEL_CHANGED']);
        expect(w.toldTo(receiver)).toHaveLength(1);
    });

    test('a photo can only finish an in-transit waybill, and the saved proof cannot be replaced', async () => {
        const staff = await w.staff(biz, ['transit.cargo.manage', 'transit.cargo.view']);
        const { parcel, handoverCode } = (await add()).body;
        const path = `/transit/cargo/${parcel.id}`;
        const url = 'https://files.example/first.jpg';
        const attach = (by, guard, proofOfDeliveryUrl = url) => w.patch(by, `${path}/proof`, { ...guard, proofOfDeliveryUrl });
        expect(await code(await attach(staff, version(parcel)))).toEqual([409, 'PARCEL_STEP']);
        await set(parcel.id, 'LOADED');
        const live = (await set(parcel.id, 'IN_TRANSIT')).body.parcel;
        const guard = version(live);
        const results = await Promise.all([attach(staff, guard), attach(staff, guard)]);
        expect(results.map(r => r.body.changed).sort()).toEqual([false, true]);
        for (const result of results) {
            expect(result.body.parcel).toMatchObject({ status: 'DELIVERED', proofOfDeliveryUrl: url, transitTripId: trip.id });
            expect(result.body.cargo).toEqual(result.body.parcel);
        }
        expect(await code(await attach(owner, guard))).toEqual([409, 'PARCEL_CHANGED']);
        expect(await code(await attach(staff, guard, 'https://files.example/new.jpg'))).toEqual([409, 'PARCEL_CHANGED']);
        expect(await code(await attach(staff, { ...guard, expectedTripId: 'wrong' }))).toEqual([409, 'PARCEL_CHANGED']);
        expect(await code(await w.post(staff, `${path}/handover`, { code: handoverCode, ...guard }))).toEqual([409, 'PARCEL_CHANGED']);
        const { parcel: saved, history } = (await w.get(staff, path)).body;
        expect(saved).toMatchObject({ proofOfDeliveryUrl: url, handoverReview: { method: 'PROOF_LINK', independent: false } });
        expect(history.filter(e => e.step === 'DELIVERED')).toHaveLength(1);
    });

    test.each(['CODE', 'WITHOUT_CODE', 'RETURNED'])(
        'two staff retry collection against %s and only the winning desk can replay its decision',
        async competing => {
            const senderPhone = phone();
            const receiverPhone = phone();
            const customers = [await account(senderPhone), await account(receiverPhone)];
            const desk = () => w.staff(biz, ['transit.cargo.manage']);
            const staff = [await desk(), await desk()];
            const { parcel, handoverCode } = (await add({ senderPhone, receiverPhone })).body;
            await set(parcel.id, 'LOADED');
            const guard = version((await set(parcel.id, 'IN_TRANSIT')).body.parcel);
            const methods = ['CODE', competing];
            const submit = i => {
                if (methods[i] === 'RETURNED') {
                    return set(parcel.id, 'RETURNED', { ...guard, reason: 'Collected by the sender' }, staff[i]);
                }
                if (methods[i] === 'WITHOUT_CODE') return set(parcel.id, 'DELIVERED', guard, staff[i]);
                return w.post(staff[i], `/transit/cargo/${parcel.id}/handover`, { ...guard, code: handoverCode });
            };

            // Both desks retry against the same snapshot before seeing the first response.
            w.notices.length = 0;
            const results = await Promise.all([submit(0), submit(1), submit(0), submit(1)]);
            const winner = results.findIndex(r => r.body.changed === true) % 2;
            expect(winner).toBeGreaterThanOrEqual(0);
            const accepted = [results[winner], results[winner + 2]];
            expect(accepted.map(r => r.status)).toEqual([200, 200]);
            expect(accepted.map(r => r.body.changed).sort()).toEqual([false, true]);
            for (const rejected of [results[1 - winner], results[3 - winner]]) {
                expect(await code(rejected)).toEqual([409, 'PARCEL_CHANGED']);
            }

            const returned = methods[winner] === 'RETURNED';
            const status = returned ? 'RETURNED' : 'DELIVERED';
            const terminal = await w.db.cargoParcelEvent.findMany({
                where: { parcelId: parcel.id, step: { in: ['RETURNED', 'DELIVERED'] } },
            });
            expect(terminal).toHaveLength(1);
            expect(terminal[0]).toMatchObject({ step: status, status, tripId: trip.id, actorId: staff[winner].id });
            for (const customer of customers) {
                expect(w.toldTo(customer).map(n => n.title)).toEqual([
                    returned ? 'The parcel was returned' : 'The parcel was handed over',
                ]);
                const current = (await w.get(customer, `/api/marketplace/transit/parcels/${parcel.id}`)).body.parcel;
                expect(current).toMatchObject({ status, handoverCode: null });
                const step = current.steps.at(-1);
                expect(step.step).toBe(status);
                expect(step.handoverMethod).toBe(returned ? undefined : methods[winner]);
            }
        },
    );

    test('simultaneous code and photo handovers cannot claim each other’s result', async () => {
        const { id, path, guard, handoverCode } = await inTransit();
        const proofOfDeliveryUrl = 'https://files.example/pickup.jpg';
        const [hand, photo] = await Promise.all([
            w.post(owner, `${path}/handover`, { ...guard, code: handoverCode }),
            w.patch(owner, `${path}/proof`, { ...guard, proofOfDeliveryUrl }),
        ]);
        expect([hand.status, photo.status].sort()).toEqual([200, 409]);
        expect((hand.status === 409 ? hand : photo).body.code).toBe('PARCEL_CHANGED');
        const { parcel, history } = (await w.get(owner, path)).body;
        expect(parcel).toMatchObject({
            id, status: 'DELIVERED', proofOfDeliveryUrl: photo.status === 200 ? proofOfDeliveryUrl : null,
            handoverReview: { method: photo.status === 200 ? 'PROOF_LINK' : 'CODE' },
        });
        expect(history.filter(e => e.step === 'DELIVERED')).toHaveLength(1);
    });

    test('a previously authorized staff context cannot collect after access is withdrawn', async () => {
        const cargo = require('../services/businessOS/cargoService');
        const actor = await w.staff(biz, ['transit.cargo.manage']);
        const { path, id, guard, handoverCode } = await inTransit();
        const next = await w.trip(biz, coach, { departureAt: new Date(+trip.departureAt + DAY), arrivalAt: null });
        const input = {
            actor, parcelId: id, businessProfileId: biz.id, body: guard, code: handoverCode,
            context: { businessProfileId: biz.id, isEmployee: true },
        };
        // A suspension after the desk was opened also stops the owner.
        await w.db.businessProfile.update({ where: { id: biz.id }, data: { isSuspended: true } });
        try {
            await expect(cargo.handOver(w.db, {
                ...input, actor: owner, context: { businessProfileId: biz.id, isBusinessOwner: true },
            })).rejects.toMatchObject({ code: 'CARGO_ACCESS_CHANGED' });
        } finally {
            await w.db.businessProfile.update({ where: { id: biz.id }, data: { isSuspended: false } });
        }
        for (const data of [{ permissions: ['transit.cargo.view'] }, { permissions: ['*'], status: 'SUSPENDED' }]) {
            await w.db.businessEmployee.update({ where: { id: actor.employee.id }, data });
            await expect(cargo.handOver(w.db, input)).rejects.toMatchObject({ code: 'CARGO_ACCESS_CHANGED' });
            await expect(cargo.renewCode(w.db, input)).rejects.toMatchObject({ code: 'CARGO_ACCESS_CHANGED' });
            await expect(cargo.moveParcels(w.db, {
                ...input, tripId: next.id, parcelIds: [id], body: {
                    expectedParcels: [{ id, ...guard }], origin: next.origin,
                    destination: next.destination, expectedDepartureAt: next.departureAt.toISOString(),
                },
            })).rejects.toMatchObject({ code: 'CARGO_ACCESS_CHANGED' });
            await expect(cargo.attachProof(w.db, { ...input, url: 'https://files.example/p.jpg' })).rejects.toMatchObject({ code: 'CARGO_ACCESS_CHANGED' });
            await expect(cargo.setStatus(w.db, { ...input, status: 'DELIVERED' })).rejects.toMatchObject({ code: 'CARGO_ACCESS_CHANGED' });
        }
        expect((await w.get(owner, path)).body.parcel).toMatchObject({ status: 'IN_TRANSIT', proofOfDeliveryUrl: null });
        expect((await set(id, 'DELIVERED', guard)).body.changed).toBe(true);
        expect((await set(id, 'DELIVERED', guard)).body.changed).toBe(false);
    });

    test('nobody without the right, or from another business, touches a parcel', async () => {
        const { parcel } = (await add()).body;
        const seller = await w.staff(biz, ['transit.counter.sell']);
        expect((await add({}, seller)).status).toBe(403);
        expect((await w.get(seller, '/transit/cargo')).status).toBe(403);
        for (const out of [await set(parcel.id, 'LOADED', {}, other.owner), await w.get(other.owner, `/transit/cargo/${parcel.id}`)]) {
            expect(await code(out)).toEqual([404, 'PARCEL_NOT_FOUND']);
        }
        expect((await add({}, other.owner)).status).toBe(404);
    });
});
