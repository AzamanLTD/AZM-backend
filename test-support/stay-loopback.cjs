// Local integration fixture only. The temporary database and all identities
// disappear when this process exits. The real routes, sign-in check, rights
// and services run; only the sign-in itself is replaced (x-lab-user).
if (require.main !== module || process.env.STAY_LAB !== '1') {
    throw new Error('Run only as a standalone local stay lab with STAY_LAB=1');
}
const HOST = '127.0.0.1';
const PORT = 53118;
const DB_PORT = 55484;
const { randomBytes } = require('node:crypto');
process.env.NODE_ENV = 'test';
process.env.DATABASE_URL = `postgresql://postgres:postgres@${HOST}:${DB_PORT}/postgres?connection_limit=1&max_idle_connection_lifetime=0&sslmode=disable`;
process.env.REDIS_URL = '';
process.env.JWT_SECRET = randomBytes(48).toString('hex');
// Photo addresses on this server count as our own uploads.
process.env.CLOUDINARY_CLOUD_NAME = '';
process.env.SERVER_BASE_URL = `http://${HOST}:${PORT}`;

// The Business OS router loads many services. None may reach a provider or
// run an installer from here: connections leave for loopback only.
const net = require('node:net');
const connect = net.Socket.prototype.connect;
net.Socket.prototype.connect = function guarded(...args) {
    const first = Array.isArray(args[0]) ? args[0][0] : args[0];
    const host = first && typeof first === 'object' ? first.host : typeof args[1] === 'string' ? args[1] : undefined;
    const local = first && typeof first === 'object' && first.path;
    if (!local && host && ![HOST, 'localhost', '::1'].includes(host)) {
        throw new Error('Stay lab refused an outside connection');
    }
    return connect.apply(this, args);
};
const Module = require('node:module');
const load = Module._load;
Module._load = function guarded(name, ...rest) {
    if (/infra[\\/]install-/.test(name)) throw new Error('Stay lab refused an installer');
    return load.call(this, name, ...rest);
};

const path = require('node:path');
const root = path.resolve(__dirname, '..');
const req = Module.createRequire(path.join(root, 'package.json'));
const { PGlite } = req('@electric-sql/pglite');
const { PGLiteSocketServer } = require('@electric-sql/pglite-socket');
const { PrismaClient } = req('@prisma/client');
const express = req('express');
const jwt = req('jsonwebtoken');
const { execFileSync } = require('node:child_process');

(async () => {
    const pg = await PGlite.create();
    const schema = execFileSync(
        process.execPath,
        [
            req.resolve('prisma/build/index.js'),
            'migrate',
            'diff',
            '--from-empty',
            '--to-schema-datamodel',
            'prisma/schema.prisma',
            '--script',
        ],
        { cwd: root, encoding: 'utf8', maxBuffer: 16 * 1024 * 1024 },
    );
    await pg.exec(schema);
    const socket = new PGLiteSocketServer({ db: pg, port: DB_PORT, host: HOST });
    await socket.start();
    const db = new PrismaClient({ datasourceUrl: process.env.DATABASE_URL });

    // 1 owner, 2 supervisor who inspects, 3 and 4 housekeepers, 5 employed at
    // two other hotels, 6 owner of those two.
    const people = [1, 2, 3, 4, 5, 6];
    for (const id of people) {
        await db.user.create({
            data: { id, username: 'local' + id, email: 'test' + id + '@example.invalid', password: 'disabled' },
        });
    }
    const biz = 'stay-lab';
    await db.businessProfile.create({
        data: { id: biz, userId: 1, bizId: 'BIZ-STAY-LAB', businessName: 'Local Stay', kybStatus: 'VERIFIED' },
    });
    // Housekeepers hold exactly what their role is given on hiring. The
    // supervisor is also given the inspect right, as an owner would in Team.
    const { EMPLOYEE_ROLE_TEMPLATES } = req('./config/permissionTemplates');
    const hire = (userId, role, extra = [], job = {}) =>
        db.businessEmployee.create({
            data: {
                userId,
                businessProfileId: biz,
                role,
                ...job,
                permissions: [...new Set([...EMPLOYEE_ROLE_TEMPLATES[role].permissions, ...extra])],
            },
        });
    await hire(2, 'SUPERVISOR', ['employees.view', 'hotel.rooms.view', 'hotel.housekeeping.inspect']);
    await hire(3, 'HOUSEKEEPER');
    await hire(4, 'HOUSEKEEPER');
    // A room a guest has just left.
    await db.hotelRoom.create({
        data: {
            id: 'room-204',
            businessProfileId: biz,
            roomNumber: '204',
            roomType: 'STANDARD',
            floor: 2,
            basePriceUsdc: 0,
            status: 'CLEANING',
        },
    });
    // One person, two jobs, each hotel with its own room 301. They may change
    // rooms at both, so a refusal across them is about whose room it is; only
    // the first job may inspect. The hiring dates settle which job answers
    // when none is named.
    const switching = [
        ['switch-first', 'BIZ-SWITCH-FIRST', '2026-01-05', 'SUPERVISOR', 'hotel.housekeeping.inspect'],
        ['switch-second', 'BIZ-SWITCH-SECOND', '2026-06-01', 'HOUSEKEEPER', 'hotel.rooms.manage'],
    ];
    for (const [id, bizId, hired, role, right] of switching) {
        await db.businessProfile.create({
            data: { id, userId: 6, bizId, businessName: 'Local ' + id, category: 'HOSPITALITY', kybStatus: 'VERIFIED' },
        });
        await hire(5, role, [right], { businessProfileId: id, hireDate: new Date(hired) });
        await db.hotelRoom.create({
            data: {
                id: id + '-301',
                businessProfileId: id,
                roomNumber: '301',
                roomType: 'STANDARD',
                floor: 3,
                basePriceUsdc: 0,
                status: 'CLEANING',
            },
        });
    }

    const app = express();
    app.set('prisma', db);
    app.use(express.json());
    app.use((r, s, next) => {
        const id = Number(r.get('x-lab-user'));
        if (!people.includes(id)) return s.sendStatus(401);
        r.headers.authorization =
            'Bearer ' + jwt.sign({ id, username: 'local' + id, tokenVersion: 0 }, process.env.JWT_SECRET, { expiresIn: '1m' });
        next();
    });
    // Only what the handoff uses, in the order the server mounts it.
    const base = '/api/business-os';
    app.use(base, (r, s, next) =>
        /^\/(employees(\/(me|my-workplaces))?|hotel\/rooms(\/[^/]+(\/status)?)?|hotel\/housekeeping(\/[^/]+(\/(take|done|assign|checklist|complete|inspect))?)?)$/.test(r.path)
            ? next()
            : s.sendStatus(404),
    );
    app.use(base, req('./routes/businessOSHotelStaffRoutes'));
    app.use(base, req('./routes/businessOSRoutes'));
    app.listen(PORT, HOST, () => console.log('READY'));
    setTimeout(() => process.exit(0), 1200000);
})().catch((e) => {
    console.error(String(e.stack || e).slice(-1200));
    process.exit(1);
});
