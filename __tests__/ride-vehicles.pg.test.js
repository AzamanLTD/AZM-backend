'use strict';

/**
 * A vehicle's page on real PostgreSQL through the real routes: adding and
 * correcting it, its seats, its pictures, its papers, and taking it off the road.
 */
const sharp = require('sharp');
const { rideWorld, HOUR, DAY } = require('./helpers/ride');

const run = process.env.TEST_DATABASE_URL ? describe : describe.skip;

run('vehicles (PostgreSQL)', () => {
    const w = rideWorld();
    let owner; let biz; let other;
    beforeAll(w.start, 120000);
    afterAll(w.stop, 120000);
    beforeEach(async () => {
        w.notices.length = 0;
        ({ owner, biz } = await w.company());
        other = await w.company('Other Coaches');
    });

    const good = { type: 'bus', make: 'Toyota', model: 'Coaster', year: 2019, color: 'White', licensePlate: 'gt  1234-19', capacity: 30, driverName: 'Kofi', driverPhone: '0240000001' };
    const add = async (over = {}) => (await w.post(owner, '/transit/fleet', { ...good, ...over })).body.vehicle;
    const save = (id, body, by = owner) => w.patch(by, `/transit/vehicles/${id}`, body);
    const page = async (id, by = owner) => (await w.get(by, `/transit/vehicles/${id}`)).body;

    describe('adding and correcting', () => {
        test('every field survives saving and opening again', async () => {
            const made = await w.post(owner, '/transit/fleet', { ...good, imageUrls: ['https://pics.example/a.jpg', 'https://pics.example/b.jpg'] });
            expect(made.status).toBe(201);
            const { vehicle } = await page(made.body.vehicle.id);
            expect(vehicle).toMatchObject({
                type: 'BUS', make: 'Toyota', model: 'Coaster', year: 2019, color: 'White', licensePlate: 'GT 1234-19', capacity: 30,
                driverName: 'Kofi', driverPhone: '0240000001', isActive: true,
                imageUrl: 'https://pics.example/a.jpg', imageUrls: ['https://pics.example/a.jpg', 'https://pics.example/b.jpg'],
            });
            const saved = await save(vehicle.id, { expectedUpdatedAt: vehicle.updatedAt, model: 'HiAce', color: '', driverPhone: null });
            expect(saved.status).toBe(200);
            // Changed, emptied, and left out.
            expect(saved.body.vehicle).toMatchObject({ model: 'HiAce', color: null, driverPhone: null, make: 'Toyota', year: 2019, driverName: 'Kofi' });
            expect((await page(vehicle.id)).vehicle).toMatchObject({ model: 'HiAce', color: null, driverPhone: null, make: 'Toyota' });
        });

        test.each([
            ['no plate', { licensePlate: '' }, 'PLATE_REQUIRED'],
            ['a plate of signs', { licensePlate: '???' }, 'PLATE_INVALID'],
            ['a year that is no number', { year: 'old' }, 'YEAR_INVALID'],
            ['a year too far ahead', { year: 2999 }, 'YEAR_INVALID'],
            ['no seats', { capacity: 0 }, 'SEATS_INVALID'],
            ['too many seats', { capacity: 5000 }, 'SEATS_INVALID'],
            ['half a seat', { capacity: 4.5 }, 'SEATS_INVALID'],
            ['a picture that is not https', { imageUrls: ['javascript:alert(1)'] }, 'PICTURES_INVALID'],
        ])('%s is refused when adding and when correcting', async (_, wrong, code) => {
            const added = await w.post(owner, '/transit/fleet', { ...good, ...wrong });
            expect([added.status, added.body.code]).toEqual([400, code]);
            const vehicle = await add();
            const saved = await save(vehicle.id, { expectedUpdatedAt: vehicle.updatedAt, ...wrong });
            expect([saved.status, saved.body.code]).toEqual([400, code]);
            // The older route has the same check.
            const older = await w.patch(owner, `/api/business/vehicles/${vehicle.id}`, wrong);
            expect([older.status, older.body.code]).toEqual([400, code]);
            expect(await w.db.transitVehicle.count({ where: { businessProfileId: biz.id } })).toBe(1);
        });

        test('one plate, one vehicle on the road; another business is not affected', async () => {
            const first = await add();
            const again = await w.post(owner, '/transit/fleet', { ...good, licensePlate: 'GT-1234 19' });
            expect([again.status, again.body.code, again.body.vehicleId]).toEqual([409, 'PLATE_TAKEN', first.id]);
            const second = await add({ licensePlate: 'GW 5' });
            const taken = await save(second.id, { expectedUpdatedAt: second.updatedAt, licensePlate: 'gt123419' });
            expect([taken.status, taken.body.code]).toEqual([409, 'PLATE_TAKEN']);
            expect((await w.post(other.owner, '/transit/fleet', good)).status).toBe(201);
            // Its own plate again is no clash.
            expect((await save(first.id, { expectedUpdatedAt: first.updatedAt, licensePlate: 'GT-1234-19' })).status).toBe(200);
            // Sold, and its plate now on a new one: the old one cannot come back beside it.
            await w.patch(owner, `/transit/vehicles/${first.id}/status`, { status: 'INACTIVE' });
            expect((await w.post(owner, '/transit/fleet', good)).status).toBe(201);
            const back = await w.patch(owner, `/transit/vehicles/${first.id}/status`, { status: 'ACTIVE' });
            expect([back.status, back.body.code]).toEqual([409, 'PLATE_TAKEN']);
        });

        test('two people editing: the second is told and gets the vehicle as it is', async () => {
            const vehicle = await add();
            expect((await save(vehicle.id, { expectedUpdatedAt: vehicle.updatedAt, driverName: 'Yaw' })).status).toBe(200);
            const late = await save(vehicle.id, { expectedUpdatedAt: vehicle.updatedAt, driverName: 'Esi' });
            expect([late.status, late.body.code, late.body.vehicle.driverName]).toEqual([409, 'VEHICLE_CHANGED', 'Yaw']);
            const blind = await save(vehicle.id, { driverName: 'Esi' });
            expect([blind.status, blind.body.code]).toEqual([400, 'VERSION_REQUIRED']);
        });

        test('another business gets the answer of a vehicle that does not exist; the business in the body is ignored', async () => {
            const vehicle = await add();
            const body = { expectedUpdatedAt: vehicle.updatedAt, make: 'Mine' };
            const theirs = await save(vehicle.id, body, other.owner);
            const nobodys = await save('no-such-vehicle', body, other.owner);
            expect(theirs.status).toBe(404);
            expect(theirs.body).toEqual(nobodys.body);
            expect((await w.get(other.owner, `/transit/vehicles/${vehicle.id}`)).status).toBe(404);
            const planted = await w.post(owner, '/transit/fleet', { ...good, licensePlate: 'GX 1', businessProfileId: other.biz.id });
            expect((await w.db.transitVehicle.findUnique({ where: { id: planted.body.vehicle.id } })).businessProfileId).toBe(biz.id);
        });

        test('somebody who only looks can open the page and change nothing', async () => {
            const vehicle = await add();
            const looker = await w.staff(biz, ['transit.fleet.view']);
            expect((await page(vehicle.id, looker)).vehicle.id).toBe(vehicle.id);
            expect((await save(vehicle.id, { expectedUpdatedAt: vehicle.updatedAt, make: 'X' }, looker)).status).toBe(403);
            expect((await w.post(looker, `/transit/vehicles/${vehicle.id}/papers`, {})).status).toBe(403);
        });
    });

    describe('seats', () => {
        test('two editors can neither draw the first map twice nor overwrite the same revision twice', async () => {
            // No trips exist to serialize these editors and there is initially no map row either.
            const vehicle = await add();
            const path = `/transit/vehicles/${vehicle.id}/seat-map`;
            const compete = async (expectedUpdatedAt) => {
                const replies = await Promise.all([
                    w.put(owner, path, { ...w.map(8), expectedUpdatedAt }),
                    w.post(owner, '/api/marketplace/business/seat-map', { vehicleId: vehicle.id, ...w.map(12), expectedUpdatedAt }),
                ]);
                expect(replies.map((r) => r.status).sort()).toEqual([200, 409]);
                expect(replies.find((r) => r.status === 409).body).toMatchObject({ success: false, code: 'SEAT_MAP_CHANGED' });
                const won = replies.find((r) => r.status === 200).body.seatMap;
                const now = await page(vehicle.id);
                expect(now.seats.map).toMatchObject({ layout: won.layout, updatedAt: won.updatedAt });
                expect(now.vehicle.capacity).toBe(won.layout.length);
                return won.updatedAt;
            };
            expect((await page(vehicle.id)).seats.map).toBeNull();
            const created = await compete(null);
            const edited = await compete(created);
            expect(Date.parse(edited)).toBeGreaterThan(Date.parse(created));
            const viewer = await w.staff(biz, ['transit.fleet.view']);
            expect((await w.put(viewer, path, { ...w.map(4), expectedUpdatedAt: created })).status).toBe(403);
            expect((await w.put(other.owner, path, { ...w.map(4), expectedUpdatedAt: created })).status).toBe(404);
        });

        test('the seat map decides, and never goes below what is sold', async () => {
            const vehicle = await add({ capacity: 20 });
            const trip = await w.trip(biz, vehicle);
            const smaller = await save(vehicle.id, { expectedUpdatedAt: vehicle.updatedAt, capacity: 12 });
            expect(smaller.status).toBe(200);
            expect((await w.db.transitTrip.findUnique({ where: { id: trip.id } })).availableSeats).toBe(12);
            await w.booking(await w.db.transitTrip.findUnique({ where: { id: trip.id } }), await w.person(), ['S1', 'S2', 'S3']);
            const low = await save(vehicle.id, { expectedUpdatedAt: smaller.body.vehicle.updatedAt, capacity: 2 });
            expect([low.status, low.body.code, low.body.seatsTaken]).toEqual([409, 'SEATS_BELOW_SOLD', 3]);

            // Drawing the seats sets the number, also of what is left to sell.
            expect((await w.put(owner, `/transit/vehicles/${vehicle.id}/seat-map`, w.map(8))).status).toBe(200);
            const now = await page(vehicle.id);
            expect(now.vehicle.capacity).toBe(8);
            expect(now.seats).toMatchObject({ total: 8, decidedByMap: true });
            expect(now.comingTrips[0]).toMatchObject({ seatsTotal: 8, seatsSold: 3, seatsLeft: 5 });
            const typed = await save(vehicle.id, { expectedUpdatedAt: now.vehicle.updatedAt, capacity: 30 });
            expect([typed.status, typed.body.code, typed.body.seats]).toEqual([409, 'SEAT_MAP_DECIDES', 8]);
        });
    });

    describe('off the road', () => {
        test('answers the coming trips with passengers, soonest first, and changes none of them', async () => {
            const vehicle = await w.vehicle(biz, { seats: 8 });
            const later = await w.trip(biz, vehicle, { departureAt: new Date(Date.now() + 5 * DAY), arrivalAt: null });
            const sooner = await w.trip(biz, vehicle);
            const empty = await w.trip(biz, vehicle, { departureAt: new Date(Date.now() + 9 * DAY), arrivalAt: null });
            await w.booking(later, await w.person(), ['S1']);
            await w.counter(sooner, ['S1', 'S2']);
            await w.booking(sooner, await w.person(), ['S3'], { status: 'PENDING' });
            const off = await w.patch(owner, `/transit/vehicles/${vehicle.id}/status`, { status: 'INACTIVE' });
            expect(off.status).toBe(200);
            expect(off.body.vehicle.isActive).toBe(false);
            expect(off.body.comingTrips.map((t) => [t.id, t.seatsSold, t.seatsReserved])).toEqual([[sooner.id, 2, 1], [later.id, 1, 0]]);
            expect(off.body.emptyTrips).toBe(1);
            expect(await w.db.transitTrip.count({ where: { id: { in: [later.id, sooner.id, empty.id] }, status: 'SCHEDULED' } })).toBe(3);
            expect((await page(vehicle.id)).attention[0]).toEqual({ kind: 'OFF_ROAD', text: 'Off the road' });
            const on = await w.patch(owner, `/transit/vehicles/${vehicle.id}/status`, { status: 'ACTIVE' });
            expect([on.body.vehicle.isActive, on.body.comingTrips]).toEqual([true, []]);
        });
    });

    describe('papers', () => {
        const day = (n) => new Date(Date.now() + n * DAY).toISOString().slice(0, 10);
        const paper = async (vehicle, body) => (await w.post(owner, `/transit/vehicles/${vehicle.id}/papers`, body)).body.paper;

        test('added, renewed and removed, with what needs attention on the page and the list', async () => {
            const vehicle = await add();
            const made = await paper(vehicle, { kind: 'INSURANCE', endsOn: day(6) });
            expect(made).toMatchObject({ kind: 'INSURANCE', name: 'Insurance', endsOn: day(6), daysLeft: 6, state: 'SOON', hasPhoto: false });
            await paper(vehicle, { kind: 'ROADWORTHY', endsOn: day(-2) });
            await paper(vehicle, { kind: 'DRIVER_LICENCE', label: 'Kofi', endsOn: day(300) });
            const texts = (await page(vehicle.id)).attention.map((a) => a.text);
            expect(texts.slice(0, 2)).toEqual(['Roadworthy has ended', 'Insurance ends in 6 days']);
            const row = (await w.get(owner, '/transit/fleet')).body.fleet.find((v) => v.id === vehicle.id);
            expect(row.attention.map((a) => a.text)).toEqual(texts);

            const renewed = await w.patch(owner, `/transit/vehicles/${vehicle.id}/papers/${made.id}`, { endsOn: day(371) });
            expect(renewed.body.paper).toMatchObject({ endsOn: day(371), state: 'OK' });
            expect((await w.delete(owner, `/transit/vehicles/${vehicle.id}/papers/${made.id}`)).status).toBe(200);
            expect((await page(vehicle.id)).papers).toHaveLength(2);
        });

        test.each([
            [{ kind: 'PASSPORT', endsOn: '2030-01-01' }, 'PAPER_KIND_INVALID'],
            [{ kind: 'OTHER', endsOn: '2030-01-01' }, 'LABEL_REQUIRED'],
            [{ kind: 'PERMIT', endsOn: '2030-02-31' }, 'END_DATE_INVALID'],
            [{ kind: 'PERMIT' }, 'END_DATE_INVALID'],
        ])('%j is refused', async (body, code) => {
            const vehicle = await add();
            const out = await w.post(owner, `/transit/vehicles/${vehicle.id}/papers`, body);
            expect([out.status, out.body.code]).toEqual([400, code]);
        });

        test('the photo is sealed, and only the business opens it', async () => {
            const vehicle = await add();
            const made = await paper(vehicle, { kind: 'INSURANCE', endsOn: day(90) });
            const path = `/transit/vehicles/${vehicle.id}/papers/${made.id}/photo`;
            const none = await w.get(owner, path);
            expect([none.status, none.body.code]).toEqual([404, 'NO_PHOTO']);
            const picture = await sharp({ create: { width: 20, height: 20, channels: 3, background: '#c00' } }).jpeg().toBuffer();
            const sent = await w.post(owner, path).attach('photo', picture, { filename: 'p.jpg', contentType: 'image/jpeg' });
            expect(sent.body).toEqual({ success: true, paperId: made.id, hasPhoto: true });
            const row = await w.db.vehiclePaper.findUnique({ where: { id: made.id } });
            expect(row.sealedImage).not.toContain(picture.toString('base64').slice(0, 40));
            const open = await w.get(owner, path);
            expect(open.body.mime).toBe('image/jpeg');
            expect(Buffer.from(open.body.image, 'base64').subarray(0, 2)).toEqual(Buffer.from([0xff, 0xd8]));
            expect(open.headers['cache-control']).toBe('private, no-store');
            // Nowhere else, and for nobody else.
            expect(JSON.stringify(await page(vehicle.id))).not.toContain('sealedImage');
            expect((await w.get(await w.staff(biz, ['transit.fleet.view']), path)).status).toBe(403);
            expect((await w.get(other.owner, path)).status).toBe(404);
            const wrong = await w.post(owner, path).attach('photo', Buffer.from('hello'), { filename: 'p.jpg', contentType: 'image/jpeg' });
            expect([wrong.status, wrong.body.code]).toEqual([400, 'INVALID_PHOTO']);
        });

        test('reminders 30, 7 and 1 day before, once each, to whoever runs the vehicles', async () => {
            const { remindPapers } = require('../services/businessOS/vehiclePapers');
            const vehicle = await add();
            const made = await paper(vehicle, { kind: 'INSURANCE', endsOn: day(60) });
            const manager = await w.staff(biz, ['transit.fleet.manage']);
            const looker = await w.staff(biz, ['transit.fleet.view']);
            const at = async (left) => {
                w.notices.length = 0;
                const now = new Date(Date.now() + (60 - left) * DAY);
                await remindPapers(w.app, { now });
                await remindPapers(w.app, { now });
                return w.toldTo(owner).map((x) => x.title);
            };
            expect(await at(31)).toEqual([]);
            expect(await at(30)).toEqual(['Insurance ends in 30 days']);
            expect(w.toldTo(manager)).toHaveLength(1);
            expect(w.toldTo(looker)).toHaveLength(0);
            expect(w.toldTo(owner)[0].actionPayload).toMatchObject({ opens: 'VEHICLE', vehicleId: vehicle.id, businessId: biz.id });
            expect(await at(20)).toEqual([]);
            expect(await at(7)).toEqual(['Insurance ends in 7 days']);
            expect(await at(1)).toEqual(['Insurance ends tomorrow']);
            expect(await at(0)).toEqual([]);
            // Renewed: the round starts again.
            await w.patch(owner, `/transit/vehicles/${vehicle.id}/papers/${made.id}`, { endsOn: day(100) });
            w.notices.length = 0;
            await remindPapers(w.app, { now: new Date(Date.now() + 93 * DAY) });
            expect(w.toldTo(owner).map((x) => x.title)).toEqual(['Insurance ends in 7 days']);
        });

        test('no reminder for an old paper when the new one is already there', async () => {
            const { remindPapers } = require('../services/businessOS/vehiclePapers');
            const vehicle = await add();
            await paper(vehicle, { kind: 'PERMIT', endsOn: day(30) });
            await paper(vehicle, { kind: 'PERMIT', endsOn: day(395) });
            await remindPapers(w.app, {});
            expect(w.notices).toEqual([]);
        });
    });

    test('the page holds the coming trips with their crew, and the open repairs', async () => {
        const vehicle = await w.vehicle(biz, { seats: 8, driverName: 'Kofi' });
        await w.trip(biz, vehicle, { departureAt: new Date(Date.now() - 3 * DAY), arrivalAt: new Date(Date.now() - 3 * DAY + HOUR) });
        const trip = await w.trip(biz, vehicle);
        const driver = await w.staff(biz, [], { role: 'DRIVER' });
        await w.post(owner, '/transit/drivers/assign', { employeeId: driver.employee.id, tripId: trip.id, vehicleId: vehicle.id, assignmentDate: trip.departureAt });
        await w.post(owner, '/transit/fleet/maintenance', { vehicleId: vehicle.id, scheduledDate: new Date(Date.now() + DAY), description: 'Oil' });
        const now = await page(vehicle.id);
        expect(now.comingTrips.map((t) => t.id)).toEqual([trip.id]);
        expect(now.comingTrips[0].crew).toEqual([expect.objectContaining({ name: driver.username, role: 'DRIVER', status: 'ASSIGNED', owner: false })]);
        expect(now.usualDriver).toMatchObject({ name: 'Kofi' });
        expect(now.repairs).toEqual([expect.objectContaining({ description: 'Oil', journal: 'OPEN', atWorkshop: false })]);
    });

    test('whoever runs the vehicles, or the rooms, may upload their pictures, and nobody else\'s kind', async () => {
        const { requireProductPhotoUploader } = require('../services/productMedia');
        const may = async (user, folder) => {
            let answer = 200;
            const res = { status: (s) => { answer = s; return res; }, json: () => res };
            await requireProductPhotoUploader({ app: w.app, user, query: { folder }, headers: {}, method: 'POST' }, res, () => {});
            return answer;
        };
        const fleet = await w.staff(biz, ['transit.fleet.manage']);
        const seller = await w.staff(biz, ['retail.manage']);
        expect([await may(fleet, 'vehicles'), await may(fleet, undefined), await may(seller, 'vehicles'), await may(owner, 'vehicles')]).toEqual([200, 403, 403, 200]);
        const rooms = await w.staff(biz, ['hotel.rooms.manage']);
        expect([await may(rooms, 'rooms'), await may(rooms, 'vehicles'), await may(fleet, 'rooms'), await may(rooms, 'constructor')]).toEqual([200, 403, 403, 403]);
    });
});
