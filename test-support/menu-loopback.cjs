// Local integration fixture only. The temporary database and all identities
// disappear when this process exits. The real routes, sign-in check, rights
// and services run; only the sign-in itself is replaced (x-lab-user).
if (require.main !== module || process.env.MENU_LAB !== '1') {
    throw new Error('Run only as a standalone local menu lab with MENU_LAB=1');
}
const HOST = '127.0.0.1';
const PORT = 53128;
const DB_PORT = process.argv[2] === 'order-check' ? 55495 : 55494;
const { randomBytes } = require('node:crypto');
process.env.NODE_ENV = 'test';
process.env.DATABASE_URL = `postgresql://postgres:postgres@${HOST}:${DB_PORT}/postgres?connection_limit=1&max_idle_connection_lifetime=0&sslmode=disable`;
process.env.REDIS_URL = '';
process.env.JWT_SECRET = randomBytes(48).toString('hex');
process.env.CLOUDINARY_CLOUD_NAME = '';
process.env.SERVER_BASE_URL = `http://${HOST}:${PORT}`;

// The routers load many services. None may reach a provider or run an
// installer from here: connections leave for loopback only.
const net = require('node:net');
const connect = net.Socket.prototype.connect;
net.Socket.prototype.connect = function guarded(...args) {
    const first = Array.isArray(args[0]) ? args[0][0] : args[0];
    const host = first && typeof first === 'object' ? first.host : typeof args[1] === 'string' ? args[1] : undefined;
    const local = first && typeof first === 'object' && first.path;
    if (!local && host && ![HOST, 'localhost', '::1'].includes(host)) {
        throw new Error('Menu lab refused an outside connection');
    }
    return connect.apply(this, args);
};
const Module = require('node:module');
const load = Module._load;
Module._load = function guarded(name, ...rest) {
    if (/infra[\\/]install-/.test(name)) throw new Error('Menu lab refused an installer');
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

    // 1 owner, 2 manager, 3 waiter, 4 owner of another restaurant.
    for (let id = 1; id <= 4; id++) {
        await db.user.create({
            data: { id, username: 'local' + id, email: 'test' + id + '@example.invalid', password: 'disabled' },
        });
    }
    const restaurant = (id, userId, bizId) =>
        db.businessProfile.create({
            data: { id, userId, bizId, businessName: 'Local ' + id, category: 'FOOD_BEVERAGE', selfServiceDineIn: id === 'menu-lab', kybStatus: 'VERIFIED' },
        });
    await restaurant('menu-lab', 1, 'BIZ-MENU-LAB');
    await restaurant('other-menu-lab', 4, 'BIZ-OTHER-MENU-LAB');
    if (process.argv[2] === 'order-check') {
        // Exercise both lock clauses through Prisma, including its PostgreSQL array binding.
        // The lab uses one connection and cannot establish simultaneous transaction behaviour.
        const assert = require('node:assert/strict');
        const { findOrderRefusalLocked } = req('./services/menuAvailabilityService');
        const businessProfileId = 'menu-lab';
        const { id } = await db.businessProduct.create({
            data: { businessProfileId, name: 'Fried rice', slug: 'order-check', isAvailable: true },
        });
        for (const lock of ['UPDATE', 'SHARE']) {
            const read = () => db.$transaction((tx) =>
                findOrderRefusalLocked(tx, { businessProfileId, productIds: [id, id], lock }));
            assert.equal(await read(), null);
            await db.businessProduct.update({ where: { id }, data: { isAvailable: false } });
            const refusal = await read();
            assert.equal(refusal?.code, 'ITEM_SOLD_OUT');
            assert.deepEqual(refusal.productIds, [id]);
            await db.businessProduct.update({ where: { id }, data: { isAvailable: true } });
            assert.equal(await read(), null);
            console.log(lock + ' checked before, during and after sold-out state');
        }
        await db.$disconnect();
        await socket.stop();
        await pg.close();
        return;
    }
    await db.businessLocation.create({
        data: { id: 'menu-lab-branch', businessProfileId: 'menu-lab', label: 'Test', address: 'Local' },
    });
    // Both hold exactly what their role is given on hiring.
    const { EMPLOYEE_ROLE_TEMPLATES } = req('./config/permissionTemplates');
    for (const [userId, role] of [[2, 'MANAGER'], [3, 'WAITER']]) {
        await db.businessEmployee.create({
            data: {
                userId,
                businessProfileId: 'menu-lab',
                role,
                permissions: EMPLOYEE_ROLE_TEMPLATES[role].permissions,
            },
        });
    }

    const app = express();
    app.set('prisma', db);
    app.use(express.json());
    // A caller who names no test user stays signed out, so the public reads
    // are proved public and the business routes refuse them themselves.
    app.use((r, s, next) => {
        delete r.headers.authorization;
        const named = r.get('x-lab-user');
        if (named === undefined) return next();
        const id = Number(named);
        if (![1, 2, 3, 4].includes(id)) return s.sendStatus(401);
        r.headers.authorization =
            'Bearer ' + jwt.sign({ id, username: 'local' + id, tokenVersion: 0 }, process.env.JWT_SECRET, { expiresIn: '1m' });
        next();
    });
    // Only what the round trip uses.
    const only = (pattern) => (r, s, next) => (pattern.test(r.method + ' ' + r.path) ? next() : s.sendStatus(404));
    app.use(
        '/api/business',
        only(/^((GET|POST) \/(products|catalog\/sections)|GET \/BIZ-MENU-LAB\/(menu|products))$/),
        req('./routes/businessRoutes'),
    );
    app.use(
        '/api/business-os',
        only(/^(GET \/restaurant\/86ed-items|POST \/restaurant\/toggle-86|(GET|PATCH) \/shop\/fulfilment-settings)$/),
        req('./routes/shopFulfilmentRoutes').staffRouter,
        req('./routes/businessOSRoutes'),
    );
    const fulfilment = req('./routes/shopFulfilmentRoutes');
    app.use('/api/storefront', only(/^GET \/menu-lab\/fulfilment-options$/), fulfilment.publicRouter);
    if (process.argv[2] === 'live-check') {
        const assert = require('node:assert/strict');
        const { once } = require('node:events');
        const { Server } = req('socket.io');
        const { io } = require('socket.io-client');
        const live = req('./src/sockets/liveChannels');
        const businessProfileId = 'menu-lab';
        const other = 'other-menu-lab';
        await db.businessEmployee.create({ data: {
            businessProfileId: other, userId: 2, role: 'MANAGER',
            permissions: EMPLOYEE_ROLE_TEMPLATES.MANAGER.permissions,
        } });
        const product = await db.businessProduct.create({ data: {
            businessProfileId, name: 'Rice', slug: 'live-rice', isAvailable: true,
        } });
        const server = app.listen(PORT, HOST);
        const hub = new Server(server);
        live.setLiveIO(hub);
        hub.on('connection', (s) => live.registerLiveChannelHandlers(s, { prisma: db, userId: s.handshake.auth.labUser }));
        await once(server, 'listening');
        const clients = [2, 2, 4].map((labUser) => io(process.env.SERVER_BASE_URL, {
            forceNew: true, reconnection: false, transports: ['websocket'], auth: { labUser },
        }));
        const signals = clients.map(() => []);
        const join = (client, id) => client.timeout(5000).emitWithAck('join_business_menu', { businessProfileId: id });
        const toggle = async (is86ed) => {
            const reply = await fetch(process.env.SERVER_BASE_URL + '/api/business-os/restaurant/toggle-86', {
                method: 'POST', headers: { 'Content-Type': 'application/json', 'x-lab-user': '1' },
                body: JSON.stringify({ productId: product.id, is86ed }),
            });
            assert.equal(reply.status, 200);
            assert.equal((await reply.json()).product.isAvailable, !is86ed);
            // A following ack from each socket fences all preceding emits.
            await Promise.all(clients.map((c) => c.timeout(5000).emitWithAck('leave_dinein_tab', {})));
        };
        try {
            await Promise.all(clients.map((c, i) => {
                c.on('business_menu_changed', (event) => signals[i].push(event));
                return once(c, 'connect', { signal: AbortSignal.timeout(5000) });
            }));
            assert.equal((await join(clients[0], businessProfileId)).ok, true);
            assert.equal((await join(clients[1], other)).ok, true);
            assert.equal((await join(clients[2], businessProfileId)).ok, false);
            await toggle(true);
            assert.deepEqual(signals, [[{ businessProfileId }], [], []]);
            assert.equal((await join(clients[0], other)).ok, true);
            assert.equal((await join(clients[1], businessProfileId)).ok, true);
            await toggle(false);
            assert.deepEqual(signals, [[{ businessProfileId }], [{ businessProfileId }], []]);
            console.log('PASS: two sessions switched workplaces, outsider refused, one signal per change');
        } finally {
            clients.forEach((c) => c.close());
            live.setLiveIO(null);
            await hub.close();
            await db.$disconnect();
            await socket.stop();
            await pg.close();
        }
        return;
    }
    app.listen(PORT, HOST, () => console.log('READY'));
    setTimeout(() => process.exit(0), 1200000);
})().catch((e) => {
    console.error(String(e.stack || e).slice(-1200));
    process.exit(1);
});
