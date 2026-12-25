// A business with staff on a real database, the real Business OS router, and
// what was said to whom: for the people, shift and pay suites.
const express = require('express');
const jwt = require('jsonwebtoken');
const request = require('supertest');
const { PrismaClient } = require('@prisma/client');
const { EMPLOYEE_ROLE_TEMPLATES } = require('../../config/permissionTemplates');
const { setLiveIO } = require('../../src/sockets/liveChannels');

function peopleWorld(tag) {
    const w = { db: null, app: null, notices: [], emitted: [], sockets: [] };
    let seq = 0;

    // Sockets as Socket.IO gives them: rooms are sets, and in(room).fetchSockets()
    // answers the ones in that room.
    const io = {
        in: (room) => ({
            fetchSockets: async () => w.sockets.filter((s) => s.rooms.has(room)),
            disconnectSockets: () => w.sockets.filter((s) => s.rooms.has(room)).forEach((s) => { s.disconnected = true; }),
        }),
        to: (room) => ({ to: () => io.to(room), emit: (event, payload) => w.emitted.push({ room, event, payload }) }),
    };
    w.socket = (user, rooms) => {
        const socket = {
            rooms: new Set([`user_${user.id}`, ...rooms]),
            leave(room) { this.rooms.delete(room); },
            disconnected: false,
        };
        w.sockets.push(socket);
        return socket;
    };
    w.start = () => {
        w.db = new PrismaClient();
        w.app = express();
        w.app.use(express.json());
        w.app.set('prisma', w.db);
        w.app.set('socketio', io);
        w.app.set('notificationService', { sendNotification: async (notice) => { w.notices.push(notice); } });
        setLiveIO(io);
        // In the order of src/routes/index.js: the tablet's own routes answer first.
        w.app.use('/api/business-os', require('../../routes/businessOSKioskRoutes'));
        w.app.use('/api/business-os', require('../../routes/businessOSRoutes'));
    };
    w.clean = async () => {
        w.notices.length = 0;
        w.emitted.length = 0;
        w.sockets.length = 0;
        require('../../utils/kioskPinGuard').__reset();
        const users = await w.db.user.findMany({ where: { username: { startsWith: tag } }, select: { id: true } });
        const ids = users.map((u) => u.id);
        const places = await w.db.businessProfile.findMany({ where: { userId: { in: ids } }, select: { id: true } });
        await w.db.devicePairing.deleteMany({ where: { businessProfileId: { in: places.map((p) => p.id) } } });
        await w.db.auditLog.deleteMany({ where: { actorId: { in: ids } } });
        await w.db.businessProfile.deleteMany({ where: { userId: { in: ids } } });
        await w.db.user.deleteMany({ where: { id: { in: ids } } });
    };
    w.stop = async () => { await w.clean(); setLiveIO(null); await w.db.$disconnect(); };

    w.user = (name = 'p') => {
        seq += 1;
        return w.db.user.create({ data: { username: `${tag}-${name}-${seq}`, email: `${tag}-${name}-${seq}@example.com`, password: 'x' } });
    };
    w.business = async (category = 'FOOD_BEVERAGE') => {
        const owner = await w.user('owner');
        const biz = await w.db.businessProfile.create({
            data: { userId: owner.id, bizId: `BIZ-${tag}-${seq}`, businessName: `Place ${seq}`, category },
        });
        return { owner, biz };
    };
    w.staff = async (biz, role, over = {}) => {
        const { user: given, ...data } = over;
        const user = given || await w.user(role.toLowerCase());
        const row = await w.db.businessEmployee.create({
            data: { businessProfileId: biz.id, userId: user.id, role, permissions: EMPLOYEE_ROLE_TEMPLATES[role].permissions, ...data },
        });
        return { user, row };
    };
    w.shift = (biz, person, fromHours, toHours, over = {}) => {
        const at = (h) => new Date(Date.now() + h * 36e5);
        return w.db.shift.create({
            data: {
                businessProfileId: biz.id, employeeId: person.row.id, userId: person.user.id,
                shiftDate: at(fromHours), startTime: at(fromHours), endTime: at(toHours), ...over,
            },
        });
    };
    w.call = (person, method, path, body, headers = {}) => {
        const user = person.user || person;
        const token = jwt.sign({ id: user.id, username: user.username, tokenVersion: 0 }, process.env.JWT_SECRET);
        return request(w.app)[method](`/api/business-os${path}`).set({ Authorization: `Bearer ${token}`, ...headers }).send(body);
    };
    w.recordsOf = async (biz, action) => (await w.db.auditLog.findMany({ where: { action }, orderBy: { createdAt: 'asc' } }))
        .filter((r) => r.metadata && r.metadata.businessProfileId === biz.id);
    w.toldTo = (person) => w.notices.filter((n) => n.userId === (person.user || person).id);
    return w;
}

module.exports = { peopleWorld };
