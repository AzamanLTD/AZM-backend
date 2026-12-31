'use strict';

/**
 * A HOTEL'S STAFF ON THEIR PHONES (real PostgreSQL). services/hotelStaffService,
 * routes/businessOSHotelStaffRoutes.js, with the real permission check.
 *
 *   H1. My rooms: a housekeeper sees the tasks given to them, the ones nobody
 *       has (to take) and what they finished today; never another
 *       housekeeper's. Taking one starts it; a second housekeeper taking the
 *       same one is told it is taken.
 *   H2. A problem with a room: a repair task, priority 2, with the photo as
 *       its "before" picture and tied to the guest in the room; a bad photo
 *       address or no words is refused; a room of another hotel is not found.
 *   H4. Done: only the housekeeper whose task is under way finishes it; the
 *       note is added to the guest's words (never swapped in), the "after"
 *       photo kept. Towels are not a clean: the room stays as it was.
 *   H5. Only a clean frees a CLEANING room, and only the room's last open
 *       clean: a repair finished leaves it CLEANING; with two cleans open the
 *       room is freed by the second, not the first.
 *   H6. The hotel's owner (no employee row) sees, takes and finishes tasks.
 *   H7. Photos only from our own upload host (our Cloudinary account, or this
 *       server's /uploads/); another host, or another Cloudinary account, is
 *       refused.
 *   H3. Rights: a waiter (no housekeeping right) is refused; front desk staff
 *       can report a problem but have no rooms of their own to clean.
 */
const request = require('supertest');
const express = require('express');

jest.mock('../middleware/authMiddleware', () => ({
    protect: (req, _res, next) => {
        req.user = global.__HS_USER__;
        next();
    },
    adminOnly: (_req, _res, next) => next(),
}));
jest.mock('../middleware/banGuardMiddleware', () => {
    const actual = jest.requireActual('../middleware/banGuardMiddleware');
    return { ...actual, protectActive: (_req, _res, next) => next(), checkBan: (_req, _res, next) => next() };
});

const { PrismaClient } = require('@prisma/client');
const { EMPLOYEE_ROLE_TEMPLATES } = require('../config/permissionTemplates');

const url = process.env.TEST_DATABASE_URL;
const run = url ? describe : describe.skip;

run('hotel staff on their phones (real PostgreSQL)', () => {
    jest.setTimeout(60000);
    let db;
    let app;
    let seq = 0;
    const savedEnv = {};
    const ENV_KEYS = ['CLOUDINARY_CLOUD_NAME', 'SERVER_BASE_URL', 'RENDER_EXTERNAL_URL'];
    const NAME = 'HotelStaff Test';
    const USER = 'hotelstaff-user';
    const as = (u) => { global.__HS_USER__ = u ? { id: u.id, username: u.username } : null; };

    beforeAll(() => {
        for (const k of ENV_KEYS) savedEnv[k] = process.env[k];
        process.env.CLOUDINARY_CLOUD_NAME = 'demo';
        process.env.SERVER_BASE_URL = 'https://api.azaman.test';
        delete process.env.RENDER_EXTERNAL_URL;
        db = new PrismaClient({ datasources: { db: { url } } });
        app = express();
        app.use(express.json());
        app.set('prisma', db);
        app.use('/api/business-os', require('../routes/businessOSHotelStaffRoutes'));
    });

    async function cleanup() {
        global.__HS_USER__ = null;
        const profiles = await db.businessProfile.findMany({ where: { businessName: { startsWith: NAME } }, select: { id: true } });
        const ids = profiles.map((p) => p.id);
        if (ids.length) {
            await db.hotelHousekeepingTask.deleteMany({ where: { businessProfileId: { in: ids } } });
            await db.reservation.deleteMany({ where: { businessProfileId: { in: ids } } });
            await db.hotelRoom.deleteMany({ where: { businessProfileId: { in: ids } } });
            await db.businessEmployee.deleteMany({ where: { businessProfileId: { in: ids } } });
            await db.businessRole.deleteMany({ where: { businessProfileId: { in: ids } } });
            await db.businessLocation.deleteMany({ where: { businessProfileId: { in: ids } } });
        }
        await db.businessProfile.deleteMany({ where: { businessName: { startsWith: NAME } } });
        await db.user.deleteMany({ where: { username: { startsWith: USER } } });
    }
    beforeEach(cleanup);
    afterAll(async () => {
        await cleanup();
        await db.$disconnect();
        for (const k of ENV_KEYS) {
            if (savedEnv[k] === undefined) delete process.env[k];
            else process.env[k] = savedEnv[k];
        }
    });

    async function seedUser(role) {
        seq += 1;
        const stamp = `${Date.now()}-${seq}`;
        return db.user.create({
            data: {
                username: `${USER}-${role}${stamp}`, email: `hotelstaff-${role}${stamp}@t.test`, password: 'x',
                azamanId: `AZM-${String(800000000 + (Date.now() % 100000000) + seq).slice(-9)}`,
            },
        });
    }
    async function seedHotel() {
        seq += 1;
        const owner = await seedUser('o');
        const profile = await db.businessProfile.create({
            data: { userId: owner.id, businessName: `${NAME} ${Date.now()}-${seq}`, bizId: `BIZ-HS-${seq}-${String(Date.now()).slice(-6)}`, category: 'HOSPITALITY', kybStatus: 'VERIFIED', isVerified: true },
        });
        const room = (n) => db.hotelRoom.create({ data: { businessProfileId: profile.id, roomNumber: n, roomType: 'DELUXE', floor: Number(n[0]), basePriceUsdc: 0, amenities: [], imageUrls: [] } });
        const r204 = await room('204');
        const r305 = await room('305');
        const staffOf = async (role) => {
            const u = await seedUser(role.toLowerCase());
            const e = await db.businessEmployee.create({ data: { businessProfileId: profile.id, userId: u.id, role, permissions: EMPLOYEE_ROLE_TEMPLATES[role].permissions } });
            return { user: u, employee: e };
        };
        return { owner, profile, r204, r305, staffOf };
    }
    const task = (h, roomId, o = {}) => db.hotelHousekeepingTask.create({
        data: { businessProfileId: h.profile.id, roomId, taskType: o.type || 'CHECKOUT_CLEAN', priority: o.priority ?? 5, status: o.status || 'PENDING', employeeId: o.employeeId ?? null, completedAt: o.completedAt ?? null },
    });

    test('claim follows the actual room and rechecks its outlet and worker rights after authorization', async () => {
        const h = await seedHotel();
        const businessProfileId = h.profile.id;
        const { user, employee } = await h.staffOf('HOUSEKEEPER');
        const location = label => db.businessLocation.create({
            data: { businessProfileId, label, address: 'Accra', latitude: 5.56, longitude: -0.18 },
        });
        const local = await location('East');
        const other = await location('West');
        await db.hotelRoom.update({ where: { id: h.r204.id }, data: { locationId: local.id } });
        const free = await task(h, h.r204.id);
        const role = await db.businessRole.create({
            data: { businessProfileId, key: 'STAY_CLEANER', label: 'Cleaner', permissions: ['hotel.housekeeping.manage'] },
        });
        const grant = await db.employeeRoleAssignment.create({
            data: { businessProfileId, employeeId: employee.id, roleId: role.id, locationId: other.id },
        });
        as(user);
        const claim = () => request(app).post(`/api/business-os/hotel/housekeeping/${free.id}/take`).send({ locationId: other.id });
        expect((await claim()).status).toBe(403);
        const afterAuthorization = locationId => require('../services/hotelStaffService').takeTask(db, {
            taskId: free.id, userId: user.id, businessProfileId,
            authority: { actor: { id: user.id }, context: { businessProfileId }, locationId },
        });
        await expect(afterAuthorization(other.id)).rejects.toMatchObject({ code: 'HOUSEKEEPING_CHANGED' });
        await expect(afterAuthorization(local.id)).rejects.toMatchObject({ code: 'WORK_ACCESS_CHANGED' });
        await db.employeeRoleAssignment.update({ where: { id: grant.id }, data: { locationId: local.id } });
        await db.businessLocation.update({ where: { id: local.id }, data: { isActive: false } });
        const closed = await claim();
        expect(closed.status).toBe(409);
        expect(closed.body.code).toBe('HOUSEKEEPING_CHANGED');
        expect(await db.hotelHousekeepingTask.findUnique({ where: { id: free.id } }))
            .toMatchObject({ status: 'PENDING', employeeId: null, userId: null });
        await db.businessLocation.update({ where: { id: local.id }, data: { isActive: true } });
        const taken = await claim();
        expect(taken.status).toBe(200);
        expect(taken.body.data).toMatchObject({ id: free.id, mine: true, status: 'IN_PROGRESS', room: { id: h.r204.id } });
    });

    test('a front desk role does not widen the cleaning list or allow finishing a clean at another branch', async () => {
        const h = await seedHotel();
        const businessProfileId = h.profile.id;
        const { user, employee } = await h.staffOf('HOUSEKEEPER');
        const branch = label => db.businessLocation.create({
            data: { businessProfileId, label, address: 'Accra', latitude: 5.56, longitude: -0.18 },
        });
        const east = await branch('East');
        const west = await branch('West');
        const assign = async (key, permissions, locationId) => {
            const role = await db.businessRole.create({ data: { businessProfileId, key, label: key, permissions } });
            return db.employeeRoleAssignment.create({ data: { businessProfileId, employeeId: employee.id, roleId: role.id, locationId } });
        };
        await assign('STAY_CLEANER', ['hotel.housekeeping.manage'], east.id);
        const desk = await assign('STAY_DESK', ['hotel.front_desk.manage'], null);
        const seedRoom = async (room, locationId) => {
            await db.hotelRoom.update({ where: { id: room.id }, data: { locationId } });
            const mine = await task(h, room.id, { employeeId: employee.id, status: 'IN_PROGRESS' });
            const done = await task(h, room.id, { employeeId: employee.id, status: 'COMPLETED', completedAt: new Date() });
            const open = await task(h, room.id);
            return { mine, done, open };
        };
        const local = await seedRoom(h.r204, east.id);
        const other = await seedRoom(h.r305, west.id);
        as(user);
        const rooms = () => request(app).get('/api/business-os/hotel/housekeeping/mine').query({ locationId: west.id });
        const mine = await rooms();
        expect(mine.status).toBe(200);
        expect(mine.headers['cache-control']).toBe('no-store');
        expect(mine.body.data.mine.map(t => t.id)).toEqual([local.mine.id]);
        expect(mine.body.data.doneToday.map(t => t.id)).toEqual([local.done.id]);
        expect(mine.body.data.open.map(t => t.id)).toEqual([local.open.id]);
        const finish = t => request(app).post(`/api/business-os/hotel/housekeeping/${t.id}/done`).send({ locationId: east.id });
        expect((await finish(other.mine)).status).toBe(403);
        const report = () => request(app).post(`/api/business-os/hotel/rooms/${h.r305.id}/problem`).send({ note: 'Door lock', locationId: east.id });
        const allowed = await report();
        expect(allowed.status).toBe(201);
        expect(allowed.body.data).toMatchObject({ room: { id: h.r305.id }, taskType: 'MAINTENANCE', status: 'PENDING' });
        await db.employeeRoleAssignment.delete({ where: { id: desk.id } });
        expect((await report()).status).toBe(403);
        await db.businessLocation.update({ where: { id: east.id }, data: { isActive: false } });
        expect((await rooms()).body.data).toEqual({ mine: [], open: [], doneToday: [] });
        expect((await finish(local.mine)).status).toBe(409);
        await db.businessLocation.update({ where: { id: east.id }, data: { isActive: true } });
        expect((await finish(local.mine)).status).toBe(200);
        expect(await db.hotelHousekeepingTask.count({ where: { businessProfileId, taskType: 'MAINTENANCE' } })).toBe(1);
        expect(await db.hotelHousekeepingTask.findUnique({ where: { id: other.mine.id } })).toMatchObject({ status: 'IN_PROGRESS' });
    });

    test('H1: my rooms, and taking a task nobody has', async () => {
        const h = await seedHotel();
        const efua = await h.staffOf('HOUSEKEEPER');
        const yaw = await h.staffOf('HOUSEKEEPER');
        const given = await task(h, h.r204.id, { employeeId: efua.employee.id, status: 'IN_PROGRESS', priority: 3 });
        const free = await task(h, h.r305.id, { type: 'GUEST_TOWELS', priority: 3 });
        await task(h, h.r305.id, { employeeId: yaw.employee.id, status: 'IN_PROGRESS' }); // Yaw's, not hers
        await task(h, h.r204.id, { employeeId: efua.employee.id, status: 'COMPLETED', completedAt: new Date() });

        as(efua.user);
        const mine = await request(app).get('/api/business-os/hotel/housekeeping/mine');
        expect(mine.status).toBe(200);
        expect(mine.body.data.mine.map((t) => [t.id, t.room.roomNumber, t.mine])).toEqual([[given.id, '204', true]]);
        expect(mine.body.data.open.map((t) => t.id)).toEqual([free.id]);
        expect(mine.body.data.doneToday).toHaveLength(1);

        const took = await request(app).post(`/api/business-os/hotel/housekeeping/${free.id}/take`).send({});
        expect(took.status).toBe(200);
        expect(took.body.data).toMatchObject({ id: free.id, status: 'IN_PROGRESS', mine: true });
        as(yaw.user);
        const late = await request(app).post(`/api/business-os/hotel/housekeeping/${free.id}/take`).send({});
        expect(late.status).toBe(409);
        expect(late.body.code).toBe('TASK_TAKEN');
        expect((await request(app).post('/api/business-os/hotel/housekeeping/nope/take').send({})).status).toBe(404);
    });

    test('H2: a problem with a room becomes a repair task with its photo', async () => {
        const h = await seedHotel();
        const efua = await h.staffOf('HOUSEKEEPER');
        const guest = await seedUser('g');
        const stay = await db.reservation.create({
            data: { reservationRef: `RES-HS${String(Date.now()).slice(-6)}`, businessProfileId: h.profile.id, customerId: guest.id, serviceItemId: h.r204.id, startDatetime: new Date(), endDatetime: new Date(Date.now() + 86400000), amountUsdc: 0, status: 'CHECKED_IN' },
        });
        await db.hotelRoom.update({ where: { id: h.r204.id }, data: { currentReservationId: stay.id, status: 'OCCUPIED' } });

        as(efua.user);
        const r = await request(app).post(`/api/business-os/hotel/rooms/${h.r204.id}/problem`).send({ note: 'AC  leaking onto the floor', photoUrl: 'https://res.cloudinary.com/demo/image/upload/ac.jpg' });
        expect(r.status).toBe(201);
        expect(r.body.data).toMatchObject({ taskType: 'MAINTENANCE', priority: 2, status: 'PENDING', forGuest: true, beforePhotoUrl: 'https://res.cloudinary.com/demo/image/upload/ac.jpg', room: { roomNumber: '204' } });
        expect(r.body.data.description).toBe(`AC leaking onto the floor · reported by ${efua.user.username}`);
        const row = await db.hotelHousekeepingTask.findUnique({ where: { id: r.body.data.id } });
        expect(row.reservationId).toBe(stay.id);

        expect((await request(app).post(`/api/business-os/hotel/rooms/${h.r204.id}/problem`).send({ note: '' })).body.code).toBe('NOTE_REQUIRED');
        expect((await request(app).post(`/api/business-os/hotel/rooms/${h.r204.id}/problem`).send({ note: 'x', photoUrl: 'http://evil.test/a.jpg' })).body.code).toBe('INVALID_PHOTO');
        const other = await seedHotel();
        expect((await request(app).post(`/api/business-os/hotel/rooms/${other.r204.id}/problem`).send({ note: 'x' })).status).toBe(404);
        // A room with no guest: no stay on the task.
        const empty = await request(app).post(`/api/business-os/hotel/rooms/${h.r305.id}/problem`).send({ note: 'Bulb out' });
        expect(empty.body.data).toMatchObject({ forGuest: false, beforePhotoUrl: null });
    });

    test('H4: finishing my task keeps what the guest asked', async () => {
        const h = await seedHotel();
        const efua = await h.staffOf('HOUSEKEEPER');
        const yaw = await h.staffOf('HOUSEKEEPER');
        await db.hotelRoom.update({ where: { id: h.r305.id }, data: { status: 'CLEANING' } });
        const towels = await db.hotelHousekeepingTask.create({
            data: { businessProfileId: h.profile.id, roomId: h.r305.id, taskType: 'GUEST_TOWELS', priority: 3, status: 'IN_PROGRESS', employeeId: efua.employee.id, description: 'Fresh towels — two bath towels · asked by ama' },
        });
        const pending = await task(h, h.r204.id, { employeeId: efua.employee.id });

        as(yaw.user);
        const notHers = await request(app).post(`/api/business-os/hotel/housekeeping/${towels.id}/done`).send({ note: 'done' });
        expect(notHers.status).toBe(409);
        expect(notHers.body.code).toBe('NOT_YOUR_TASK');

        as(efua.user);
        expect((await request(app).post(`/api/business-os/hotel/housekeeping/${pending.id}/done`).send({})).status).toBe(409);
        expect((await request(app).post(`/api/business-os/hotel/housekeeping/${towels.id}/done`).send({ photoUrl: 'ftp://x/y.jpg' })).status).toBe(400);
        const done = await request(app).post(`/api/business-os/hotel/housekeeping/${towels.id}/done`).send({ note: ' Left  at the door ', photoUrl: 'https://res.cloudinary.com/demo/image/upload/towels.jpg' });
        expect(done.status).toBe(200);
        expect(done.body.data).toMatchObject({ status: 'COMPLETED', mine: true, afterPhotoUrl: 'https://res.cloudinary.com/demo/image/upload/towels.jpg' });
        expect(done.body.data.description).toBe('Fresh towels — two bath towels · asked by ama · Left at the door');
        // Towels are not a clean: the room waiting for its clean stays CLEANING.
        expect((await db.hotelRoom.findUnique({ where: { id: h.r305.id } })).status).toBe('CLEANING');
        expect((await request(app).post(`/api/business-os/hotel/housekeeping/${towels.id}/done`).send({})).status).toBe(409);
    });

    test('review at Finish rejects a stale snapshot and commits the checks, note and photo with the room', async () => {
        const h = await seedHotel();
        const efua = await h.staffOf('HOUSEKEEPER');
        const yaw = await h.staffOf('HOUSEKEEPER');
        const roomId = h.r204.id;
        const checklistItems = [{ task: ' Beds ', done: false, source: 'template' }, { task: 'Floor', done: true }];
        const where = { id: roomId };
        await db.hotelRoom.update({ where, data: { status: 'CLEANING' } });
        const { id } = await db.hotelHousekeepingTask.create({ data: {
            businessProfileId: h.profile.id, roomId, taskType: 'CHECKOUT_CLEAN', checklistItems,
        } });
        const base = '/api/business-os/hotel/housekeeping';
        as(efua.user);
        const take = await request(app).post(`${base}/${id}/take`).send({}).expect(200);
        const read = async () => (await request(app).get(`${base}/mine`).expect(200)).body.data.mine.find(t => t.id === id);
        const first = await read();
        expect(first.checklistVersion).toEqual(expect.any(String));
        expect(first.checklistVersion).toBe(take.body.data.checklistVersion);
        const photoUrl = 'https://api.azaman.test/uploads/after.jpg';
        const finish = version => request(app).post(`${base}/${id}/done`).send({
            note: 'All done', photoUrl, checklistReview: { roomId, version,
                items: [{ task: 'Beds', done: true }, { task: 'Floor', done: true }] },
        });
        await db.hotelHousekeepingTask.update({ where: { id }, data: {
            description: 'Fresh sheets', updatedAt: new Date(+new Date(first.checklistVersion) + 1000),
        } });
        expect((await finish(first.checklistVersion).expect(409)).body.code).toBe('HOUSEKEEPING_CHANGED');
        const current = await read();
        as(yaw.user);
        await finish(current.checklistVersion).expect(409);
        const stored = () => db.hotelHousekeepingTask.findUnique({ where: { id } });
        expect(await stored()).toMatchObject({ status: 'IN_PROGRESS', checklistItems, afterPhotoUrl: null });
        expect((await db.hotelRoom.findUnique({ where })).status).toBe('CLEANING');
        as(efua.user);
        const done = await finish(current.checklistVersion).expect(200);
        expect(done.body.data).not.toHaveProperty('checklistVersion');
        await finish(current.checklistVersion).expect(409);
        expect(await stored()).toMatchObject({ status: 'COMPLETED', description: 'Fresh sheets · All done',
            afterPhotoUrl: photoUrl, checklistItems: [{ task: ' Beds ', done: true, source: 'template' }, checklistItems[1]] });
        expect((await db.hotelRoom.findUnique({ where })).status).toBe('AVAILABLE');
    });

    test('H5: only a clean frees the room, and only its last open clean', async () => {
        const h = await seedHotel();
        const efua = await h.staffOf('HOUSEKEEPER');
        await db.hotelRoom.update({ where: { id: h.r204.id }, data: { status: 'CLEANING' } });
        const repair = await task(h, h.r204.id, { type: 'MAINTENANCE', employeeId: efua.employee.id, status: 'IN_PROGRESS' });
        const clean = await task(h, h.r204.id, { type: 'CHECKOUT_CLEAN', employeeId: efua.employee.id, status: 'IN_PROGRESS' });
        const deep = await task(h, h.r204.id, { type: 'DEEP_CLEAN', employeeId: efua.employee.id, status: 'IN_PROGRESS' });
        const roomNow = async () => (await db.hotelRoom.findUnique({ where: { id: h.r204.id } })).status;

        as(efua.user);
        expect((await request(app).post(`/api/business-os/hotel/housekeeping/${repair.id}/done`).send({ note: 'Fixed the tap' })).status).toBe(200);
        expect(await roomNow()).toBe('CLEANING');
        expect((await request(app).post(`/api/business-os/hotel/housekeeping/${clean.id}/done`).send({})).status).toBe(200);
        expect(await roomNow()).toBe('CLEANING'); // the deep clean is still under way
        expect((await request(app).post(`/api/business-os/hotel/housekeeping/${deep.id}/done`).send({})).status).toBe(200);
        expect(await roomNow()).toBe('AVAILABLE');
    });

    test('H6: the hotel owner sees, takes and finishes tasks', async () => {
        const h = await seedHotel();
        await db.hotelRoom.update({ where: { id: h.r305.id }, data: { status: 'CLEANING' } });
        const free = await task(h, h.r305.id, { type: 'CHECKOUT_CLEAN' });

        as(h.owner);
        const mine = await request(app).get('/api/business-os/hotel/housekeeping/mine');
        expect(mine.status).toBe(200);
        expect(mine.body.data.mine).toEqual([]);
        expect(mine.body.data.open.map((t) => t.id)).toEqual([free.id]);

        const took = await request(app).post(`/api/business-os/hotel/housekeeping/${free.id}/take`).send({});
        expect(took.status).toBe(200);
        expect(took.body.data).toMatchObject({ id: free.id, status: 'IN_PROGRESS', mine: true });
        const row = await db.hotelHousekeepingTask.findUnique({ where: { id: free.id } });
        expect(row).toMatchObject({ employeeId: null, userId: h.owner.id });

        const after = await request(app).get('/api/business-os/hotel/housekeeping/mine');
        expect(after.body.data.mine.map((t) => t.id)).toEqual([free.id]);
        expect(after.body.data.open).toEqual([]); // the owner's task is nobody else's to take

        const efua = await h.staffOf('HOUSEKEEPER');
        as(efua.user);
        expect((await request(app).get('/api/business-os/hotel/housekeeping/mine')).body.data.open).toEqual([]);
        expect((await request(app).post(`/api/business-os/hotel/housekeeping/${free.id}/done`).send({})).status).toBe(409);

        as(h.owner);
        const done = await request(app).post(`/api/business-os/hotel/housekeeping/${free.id}/done`).send({ note: 'Done myself' });
        expect(done.status).toBe(200);
        expect(done.body.data).toMatchObject({ status: 'COMPLETED', mine: true });
        expect((await db.hotelRoom.findUnique({ where: { id: h.r305.id } })).status).toBe('AVAILABLE');
        expect((await request(app).get('/api/business-os/hotel/housekeeping/mine')).body.data.doneToday).toHaveLength(1);

        // Another hotel's owner works in their own hotel: this task is not there.
        const other = await seedHotel();
        const late = await task(h, h.r204.id, { type: 'CHECKOUT_CLEAN' });
        as(other.owner);
        expect((await request(app).post(`/api/business-os/hotel/housekeeping/${late.id}/take`).send({})).status).toBe(404);
        expect(await db.hotelHousekeepingTask.findUnique({ where: { id: late.id } })).toMatchObject({ status: 'PENDING', userId: null });
        // Someone with no hotel and no team is refused.
        as(await seedUser('nobody'));
        expect((await request(app).get('/api/business-os/hotel/housekeeping/mine')).status).toBe(403);
    });

    test('H7: photos only from our own upload host', async () => {
        const h = await seedHotel();
        const efua = await h.staffOf('HOUSEKEEPER');
        as(efua.user);
        const report = (photoUrl) => request(app).post(`/api/business-os/hotel/rooms/${h.r204.id}/problem`).send({ note: 'Cracked mirror', photoUrl });
        for (const bad of [
            'https://evil.test/a.jpg',
            'https://res.cloudinary.com/someone-else/image/upload/a.jpg',
            'http://res.cloudinary.com/demo/image/upload/a.jpg',
            'https://res.cloudinary.com.evil.test/demo/a.jpg',
            'https://api.azaman.test/api/whatever.jpg',
            'https://api.azaman.test.evil.test/uploads/a.jpg',
        ]) {
            const r = await report(bad);
            expect([bad, r.status, r.body.code]).toEqual([bad, 400, 'INVALID_PHOTO']);
        }
        expect((await report('https://res.cloudinary.com/demo/image/upload/v1/mirror.jpg')).status).toBe(201);
        expect((await report('https://api.azaman.test/uploads/hotel/mirror.jpg')).status).toBe(201);
    });

    test('H3: rights', async () => {
        const h = await seedHotel();
        const waiter = await h.staffOf('WAITER');
        const desk = await h.staffOf('RECEPTIONIST');
        as(waiter.user);
        expect((await request(app).get('/api/business-os/hotel/housekeeping/mine')).status).toBe(403);
        expect((await request(app).post(`/api/business-os/hotel/rooms/${h.r204.id}/problem`).send({ note: 'x' })).status).toBe(403);
        as(desk.user);
        const report = await request(app).post(`/api/business-os/hotel/rooms/${h.r204.id}/problem`).send({ note: 'Door lock sticks' });
        expect(report.status).toBe(201);
    });
});
