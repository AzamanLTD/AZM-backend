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
