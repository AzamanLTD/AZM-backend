'use strict';

const { randomUUID } = require('node:crypto');
const { rideWorld } = require('./helpers/ride');
const { hashPhone } = require('../services/identity/phoneHash');

const mine = '/api/marketplace/transit/parcel-requests';
const desk = '/transit/parcel-requests';
const run = process.env.TEST_DATABASE_URL ? describe : describe.skip;

run('Ride parcel requests through intake (PostgreSQL)', () => {
    const w = rideWorld();
    let owner, biz, trip, sender, body;
    beforeAll(w.start, 120000);
    afterAll(w.stop, 120000);
    beforeEach(async () => {
        ({ owner, biz } = await w.company());
        await w.db.businessProfile.update({ where: { id: biz.id }, data: { category: 'LOGISTICS' } });
        trip = await w.trip(biz, await w.vehicle(biz));
        sender = await w.person();
        const phoneNumber = '024' + String(sender.id).padStart(7, '0');
        await w.db.user.update({ where: { id: sender.id }, data: {
            displayName: 'Akosua', phoneVerified: true, phoneNumber, phoneHash: hashPhone(phoneNumber),
        } });
        body = { requestId: randomUUID(), transitTripId: trip.id, description: 'Books', size: 'SMALL',
            weightKg: 2, fragile: false, receiverName: 'Kojo', receiverPhone: '0501234567' };
    });
    const submit = async (fields = {}) => {
        const result = await w.post(sender, mine, { ...body, ...fields });
        expect(result.body).toMatchObject({ success: true, request: { senderName: 'Akosua', receiverPhone: '+233501234567' } });
        return result.body.request;
    };
    const intake = (request, over = {}) => w.post(owner, '/transit/cargo', {
        ...request, parcelRequestId: request.id, weightKg: 2.3, priceGhs: '10.50', ...over,
    });

    test('operator limits apply on search, request and inspection including walk-ins', async () => {
        const path = '/transit/parcel-limits';
        const viewer = await w.staff(biz, ['transit.cargo.view']);
        const manager = await w.staff(biz, ['transit.cargo.manage']);
        const limits = { maxSize: 'SMALL', maxWeightKg: 2, allowFragile: false };
        expect((await w.put(viewer, path, limits)).status).toBe(403);
        expect((await w.put(manager, path, { ...limits, maxWeightKg: 0 })).status).toBe(400);
        expect((await w.put(manager, path, limits)).body.parcelLimits).toEqual(limits);
        expect((await w.get(owner, path)).body.parcelLimits).toEqual(limits);
        const { search } = require('../services/transitSearchService');
        const result = await search(w.db, { date: trip.departureAt.toISOString().slice(0, 10), businessProfileId: biz.id });
        expect(result.departures.find(d => d.id === trip.id).parcelLimits).toEqual(limits);
        for (const [patch, code] of [[{ size: 'MEDIUM' }, 'SIZE'], [{ weightKg: 2.01 }, 'WEIGHT'], [{ fragile: true }, 'FRAGILE']]) {
            expect((await w.post(sender, mine, { ...body, ...patch })).body.code).toBe('PARCEL_' + code + '_LIMIT');
        }
        const request = await submit();
        expect((await intake(request)).body.code).toBe('PARCEL_WEIGHT_LIMIT');
        expect((await w.post(owner, '/transit/cargo', { ...request, priceGhs: '10.50', size: 'LARGE' })).body.code).toBe('PARCEL_SIZE_LIMIT');
        expect(await w.db.cargoParcel.count({ where: { transitTripId: trip.id } })).toBe(0);
        expect((await intake(request, { weightKg: 2 })).body.success).toBe(true);
    });

    const decline = (request, actor = owner, reason = 'SIZE') =>
        w.post(actor, desk + '/' + request.id + '/decline', { reason });

    test.each(['DEPARTED', 'CANCELLED', 'UNKNOWN'])('a walk-in cannot board after the trip becomes %s during intake', async status => {
        const cargo = require('../services/businessOS/cargoService');
        const request = await submit();
        // Finish the crew's competing write at the boundary between preparing
        // the desk form and opening the waybill transaction, without a timer.
        const db = {
            transitTrip: w.db.transitTrip, user: w.db.user,
            async $transaction(work) {
                await w.db.transitTrip.update({ where: { id: trip.id }, data: { status } });
                return w.db.$transaction(work);
            },
        };
        await expect(cargo.addParcel(db, {
            actor: owner, businessProfileId: biz.id, body: { ...request, priceGhs: '12.50' },
        })).rejects.toMatchObject({ statusCode: 409, code: 'TRIP_CLOSED' });
        expect(await w.db.cargoParcel.count({ where: { transitTripId: trip.id } })).toBe(0);
        expect((await w.db.transitTrip.findUnique({ where: { id: trip.id } })).availableSeats).toBe(trip.availableSeats);
    });

    test('a closed staff shift cannot take custody, decline, edit a price or change parcel limits', async () => {
        const cargo = require('../services/businessOS/cargoService');
        const requests = require('../services/businessOS/parcelRequests');
        const limits = require('../services/businessOS/parcelLimits');
        const actor = await w.staff(biz, ['transit.cargo.manage']);
        const input = { actor, businessProfileId: biz.id, context: { businessProfileId: biz.id, isEmployee: true } };
        const request = await submit();
        const form = { ...request, priceGhs: '12.50' };
        const { parcel } = (await w.post(owner, '/transit/cargo', form)).body;
        const current = await limits.settings(w.db, biz.id);
        await w.db.businessEmployee.update({ where: { id: actor.employee.id }, data: { status: 'SUSPENDED' } });
        const denial = { statusCode: 403, code: 'CARGO_ACCESS_CHANGED' };
        await expect(cargo.addParcel(w.db, { ...input, body: form })).rejects.toMatchObject(denial);
        await expect(cargo.addParcel(w.db, { ...input, body: { ...form, parcelRequestId: request.id } })).rejects.toMatchObject(denial);
        await expect(requests.decline(w.db, { ...input, id: request.id, reason: 'CAPACITY' })).rejects.toMatchObject(denial);
        await expect(cargo.setPrice(w.db, { ...input, parcelId: parcel.id, priceGhs: '30' })).rejects.toMatchObject(denial);
        await expect(limits.settings(w.db, biz.id, { ...current, maxWeightKg: 1 }, input)).rejects.toMatchObject(denial);
        expect(await limits.settings(w.db, biz.id)).toEqual(current);
        expect((await w.get(owner, desk)).body.requests).toEqual([request]);
        expect((await w.get(owner, '/transit/cargo')).body.parcels).toMatchObject([{ id: parcel.id, priceGhs: '12.50' }]);
        expect((await intake(request)).body.success).toBe(true);
    });

    test('simultaneous withdrawals both return the saved cancellation and staff hear once', async () => {
        const request = await submit();
        w.notices.length = 0;
        const path = mine + '/' + request.id;
        const answers = await Promise.all([w.delete(sender, path), w.delete(sender, path)]);
        for (const result of answers) {
            expect(result.status).toBe(200);
            expect(result.body.request).toEqual({ ...request, status: 'CANCELLED' });
        }
        expect(w.toldTo(owner)).toHaveLength(1);
        expect((await w.get(owner, desk)).body.requests).toEqual([]);
    });

    test('a pending waybill stays linked to its request until and after a recorded return', async () => {
        const request = await submit();
        const { parcel } = (await intake(request)).body;
        const path = '/transit/cargo/' + parcel.id;
        const viewer = await w.staff(biz, ['transit.cargo.view']);
        expect((await w.delete(viewer, path)).status).toBe(403);
        const retired = await w.delete(owner, path);
        expect(retired.status).toBe(410);
        expect(retired.body).toMatchObject({ success: false, code: 'PARCEL_DELETE_RETIRED' });
        expect((await w.delete(owner, '/transit/cargo/unknown')).body).toEqual(retired.body);
        expect((await w.get(owner, path)).body.history.map(entry => entry.step)).toEqual(['CREATED']);
        const result = await w.patch(owner, path + '/status', { status: 'RETURNED', reason: 'Sender collected at the desk' });
        expect(result.body.parcel.status).toBe('RETURNED');
        expect((await w.get(owner, path)).body.history.map(entry => entry.step)).toEqual(['CREATED', 'RETURNED']);
        expect((await w.db.parcelRequest.findUnique({ where: { id: request.id } })).parcelId).toBe(parcel.id);
    });

    test('only the sender can open the exact request with its current decision', async () => {
        const request = await submit();
        const path = mine + '/' + request.id;
        const original = await w.get(sender, path);
        expect(original.headers['cache-control']).toBe('private, no-store');
        expect(original.body).toEqual({ success: true, request });
        const missing = await w.get(sender, mine + '/' + body.requestId);
        expect(missing.status).toBe(404);
        expect(missing.body.code).toBe('PARCEL_REQUEST_NOT_FOUND');
        for (const other of [owner, await w.person()]) {
            const denied = await w.get(other, path + '?userId=' + sender.id);
            expect(denied.status).toBe(404);
            expect(denied.headers['cache-control']).toBe('private, no-store');
            expect(denied.body).toEqual(missing.body);
        }
        expect((await decline(request)).status).toBe(200);
        const exact = await w.get(sender, path);
        expect(exact.body.request).toEqual({ ...request, status: 'DECLINED', declineReason: 'SIZE' });
        expect(exact.body.request).toEqual((await w.get(sender, mine)).body.requests[0]);
    });

    test('only this operator can decline and only the sender hears once', async () => {
        const request = await submit();
        const viewer = await w.staff(biz, ['transit.cargo.view']);
        const manager = await w.staff(biz, ['transit.cargo.manage']);
        const other = await w.company('Other');
        w.notices.length = 0;
        expect((await decline(request, viewer)).status).toBe(403);
        expect((await decline(request, other.owner)).status).toBe(404);
        expect((await decline(request, owner, 'free text')).status).toBe(400);
        const both = await Promise.all([decline(request, manager), decline(request, manager)]);
        const expected = { ...request, status: 'DECLINED', declineReason: 'SIZE' };
        for (const r of both) expect(r.body.request).toEqual(expected);
        expect((await decline(request, owner, 'OTHER')).status).toBe(409);
        expect((await w.get(sender, mine)).body.requests).toEqual([expected]);
        expect((await w.get(owner, desk)).body.requests).toEqual([]);
        expect((await w.delete(sender, mine + '/' + request.id)).status).toBe(409);
        expect((await intake(request)).status).toBe(409);
        expect(w.notices).toHaveLength(1);
        expect(w.notices[0].userId).toBe(sender.id);
        expect(w.notices[0].actionPayload).toEqual({
            type: 'PARCEL_REQUEST_DECLINED',
            requestId: request.id,
            action: 'OPEN_TRANSIT_TRIPS',
            route: '/marketplace/transit/my-trips',
        });
        for (const value of [request.receiverPhone, request.senderPhone, request.description, 'SIZE']) {
            expect(JSON.stringify(w.notices)).not.toContain(value);
        }
        expect(await w.db.parcelRequest.findUnique({ where: { id: request.id } }))
            .toMatchObject({ declinedById: manager.id, parcelId: null });
    });

    test.each(['cancel', 'accept'])('decline and %s cannot both win', async action => {
        const request = await submit();
        const responses = await Promise.all([decline(request), action === 'cancel'
            ? w.delete(sender, mine + '/' + request.id) : intake(request)]);
        expect(responses.filter(r => r.body.success)).toHaveLength(1);
        expect(responses.find(r => !r.body.success).status).toBe(409);
        const row = await w.db.parcelRequest.findUnique({ where: { id: request.id } });
        expect([row.cancelledAt, row.acceptedAt, row.declinedAt].filter(Boolean)).toHaveLength(1);
        expect(Boolean(row.parcelId)).toBe(Boolean(row.acceptedAt));
    });

    test('tied timestamps, cancellation at the boundary and foreign cursors keep both lists scoped', async () => {
        const createdAt = new Date();
        const ids = Array.from({ length: 103 }, () => randomUUID()).sort();
        await w.db.parcelRequest.createMany({ data: ids.map(id => ({
            ...body, id, requestId: randomUUID(), userId: sender.id, createdAt,
            senderName: 'Akosua', senderPhone: '+233241234567',
        })) });
        const first = (await w.get(owner, desk)).body;
        expect(first.requests.map(r => r.id)).toEqual(ids.slice(0, 100));
        expect((await w.delete(sender, mine + '/' + ids[99])).body.request.status).toBe('CANCELLED');
        const next = '?cursor=' + encodeURIComponent(first.nextCursor);
        const second = (await w.get(owner, desk + next)).body;
        expect(second.requests.map(r => r.id)).toEqual(ids.slice(100));
        expect(second.nextCursor).toBeNull();
        expect((await w.get(owner, desk + next + '&tripId=other')).body.requests).toEqual([]);
        const other = await w.company('Other');
        expect((await w.get(other.owner, desk + next)).body.requests).toEqual([]);
        const history = (await w.get(sender, mine)).body;
        const older = '?cursor=' + encodeURIComponent(history.nextCursor);
        const last = (await w.get(sender, mine + older)).body;
        expect((await w.get(sender, mine + '/' + last.requests[0].id)).body.request).toEqual(last.requests[0]);
        expect([...history.requests, ...last.requests].map(r => r.id)).toEqual(ids.reverse());
        expect(last.nextCursor).toBeNull();
        expect((await w.get(other.owner, mine + older)).body.requests).toEqual([]);
        expect((await w.get(sender, mine + '?cursor=bad')).status).toBe(400);
        expect((await w.get(owner, desk + '?cursor=a&cursor=b')).status).toBe(400);
    });

    test('only the operator and cargo managers hear of new and withdrawn requests, once per change', async () => {
        const manager = await w.staff(biz, ['transit.cargo.manage']);
        await w.staff(biz, ['transit.cargo.view']);
        await w.staff((await w.company('Elsewhere')).biz, ['transit.cargo.manage']);
        w.notices.length = 0;
        const [request] = await Promise.all([submit(), submit()]);
        expect(request.businessProfileId).toBeUndefined();
        const url = mine + '/' + request.id;
        expect((await w.delete(sender, url)).status).toBe(200);
        expect((await w.delete(sender, url)).status).toBe(200);
        expect(w.notices).toHaveLength(4);
        for (const title of ['New parcel request', 'Parcel request cancelled']) {
            const notices = w.notices.filter(n => n.title === title);
            expect(notices.map(n => n.userId).sort()).toEqual([owner.id, manager.id].sort());
            for (const notice of notices) {
                expect(notice.actionPayload).toMatchObject({ businessId: biz.id, opens: 'TRIP', tripId: trip.id, parcelQueue: '1' });
                for (const field of ['senderName', 'receiverName', 'senderPhone', 'receiverPhone', 'description']) {
                    expect(JSON.stringify(notice)).not.toContain(request[field]);
                }
            }
        }
    });

    test('search offers parcel requests only for eligible departures even without a seat', async () => {
        const { search } = require('../services/transitSearchService');
        await w.db.transitTrip.update({ where: { id: trip.id }, data: { availableSeats: 0 } });
        const read = async () => (await search(w.db, { date: trip.departureAt.toISOString().slice(0, 10),
            businessProfileId: biz.id })).departures.find(d => d.id === trip.id);
        expect(await read()).toMatchObject({ parcelRequestsOpen: true, bookable: false });
        await w.db.businessProfile.update({ where: { id: biz.id }, data: { isPausedByOwner: true } });
        expect((await read()).parcelRequestsOpen).toBe(false);
        expect((await w.post(sender, mine, body)).body.code).toBe('TRIP_CLOSED');
    });

    test('retries create one request, no booking or waybill and no exposure to another operator', async () => {
        const [a, b] = await Promise.all([submit({ senderName: 'Other' }), submit()]);
        expect(a).toEqual(b);
        expect(a).toMatchObject({ status: 'REQUESTED', origin: trip.origin, destination: trip.destination });
        expect((await w.post(sender, mine, { ...body, weightKg: 3 })).body.code).toBe('REQUEST_ID_CONFLICT');
        expect((await w.get(sender, mine)).body.requests).toEqual([a]);
        expect((await w.get(owner, desk + '?tripId=' + trip.id)).body.requests).toEqual([a]);
        const other = await w.company('Other');
        expect((await w.get(other.owner, desk)).body.requests).toEqual([]);
        expect((await w.get(other.owner, mine)).body.requests).toEqual([]);
        expect((await w.get(await w.staff(biz, ['transit.counter.sell']), desk)).status).toBe(403);
        expect(await w.db.cargoParcel.count({ where: { transitTripId: trip.id } })).toBe(0);
        expect(await w.db.transitBooking.count({ where: { tripId: trip.id } })).toBe(0);
    });

    test('only the sender can cancel and the cancelled request cannot be taken in', async () => {
        const request = await submit();
        const url = mine + '/' + request.id;
        expect((await w.delete(owner, url)).status).toBe(404);
        expect((await w.delete(sender, url)).body.request.status).toBe('CANCELLED');
        expect((await submit()).status).toBe('CANCELLED');
        expect((await intake(request)).body.code).toBe('PARCEL_REQUEST_CLOSED');
        expect((await w.get(owner, desk)).body.requests).toEqual([]);
    });

    test('the desk can weigh again but never substitute contacts or issue a second waybill', async () => {
        const request = await submit();
        expect((await intake(request, { receiverPhone: '0501122334' })).body.code).toBe('PARCEL_REQUEST_MISMATCH');
        const both = await Promise.all([intake(request), intake(request)]);
        expect(both.filter(r => r.body.success)).toHaveLength(1);
        expect(both.find(r => !r.body.success).body.code).toBe('PARCEL_REQUEST_CLOSED');
        const row = await w.db.parcelRequest.findUnique({ where: { id: request.id } });
        expect(await w.db.cargoParcel.findUnique({ where: { id: row.parcelId } })).toMatchObject({
            senderUserId: sender.id, status: 'PENDING', weightKg: 2.3,
        });
        expect((await w.get(sender, mine)).body.requests).toEqual([{ ...request, status: 'ACCEPTED' }]);
        expect((await w.delete(sender, mine + '/' + request.id)).status).toBe(409);
        expect((await w.get(owner, desk)).body.requests).toEqual([]);
    });

    test('unverified sender, invalid contact, and closed departures are refused', async () => {
        expect((await w.post(await w.person(), mine, body)).status).toBe(403);
        expect((await w.post(sender, mine, { ...body, receiverPhone: '123' })).status).toBe(400);
        const request = await submit();
        await w.db.transitTrip.update({ where: { id: trip.id }, data: { departureAt: new Date(0) } });
        expect((await w.post(sender, mine, { ...body, requestId: randomUUID() })).body.code).toBe('TRIP_CLOSED');
        expect((await intake(request)).body.code).toBe('PARCEL_REQUEST_CLOSED');
        expect((await decline(request)).status).toBe(409);
        expect((await w.get(sender, mine)).body.requests[0].status).toBe('EXPIRED');
    });
});
