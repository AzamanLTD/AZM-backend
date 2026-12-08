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
 *       photo kept, and a cleaned room with nobody in it is free again.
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
    const NAME = 'HotelStaff Test';
    const USER = 'hotelstaff-user';
    const as = (u) => { global.__HS_USER__ = u ? { id: u.id, username: u.username } : null; };

    beforeAll(() => {
        db = new PrismaClient();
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
        }
        await db.businessProfile.deleteMany({ where: { businessName: { startsWith: NAME } } });
        await db.user.deleteMany({ where: { username: { startsWith: USER } } });
    }
    beforeEach(cleanup);
    afterAll(async () => { await cleanup(); await db.$disconnect(); });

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
        expect((await db.hotelRoom.findUnique({ where: { id: h.r305.id } })).status).toBe('AVAILABLE');
        expect((await request(app).post(`/api/business-os/hotel/housekeeping/${towels.id}/done`).send({})).status).toBe(409);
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
