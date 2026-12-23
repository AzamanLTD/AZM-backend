// Local integration fixture only. The temporary database and all identities
// disappear when this process exits. No normal login or background workers.
if (require.main !== module || process.env.FLOOR_LAB !== '1') {
    throw new Error('Run only as a standalone local floor lab with FLOOR_LAB=1');
}
process.env.NODE_ENV = 'test';
process.env.DATABASE_URL =
    'postgresql://postgres:postgres@127.0.0.1:55483/postgres?connection_limit=1&max_idle_connection_lifetime=0&sslmode=disable';
process.env.REDIS_URL = '';
const path = require('node:path');
const root = path.resolve(__dirname, '..');
const req = require('node:module').createRequire(path.join(root, 'package.json'));
const { PGlite } = req('@electric-sql/pglite');
const { PGLiteSocketServer } = require('@electric-sql/pglite-socket');
const { PrismaClient } = req('@prisma/client');
const express = req('express');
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
    const socket = new PGLiteSocketServer({ db: pg, port: 55483, host: '127.0.0.1' });
    await socket.start();
    const db = new PrismaClient({ datasourceUrl: process.env.DATABASE_URL });
    const app = express();
    app.set('prisma', db);
    app.use(express.json());
    const ctrl = req('./controllers/dineInFloorController');
    const service = req('./services/dineInTableScanService');
    const { requirePermission } = req('./middleware/requirePermission');
    const users = [];
    for (let id = 1; id <= 6; id++)
        users.push(
            await db.user.create({
                data: {
                    id,
                    username: 'local' + id,
                    email: 'test' + id + '@example.invalid',
                    password: 'disabled',
                },
            }),
        );
    const biz = 'eat-lab';
    await db.businessProfile.create({
        data: {
            id: biz,
            userId: 1,
            bizId: 'BIZ-LAB',
            businessName: 'Local Eat',
            kybStatus: 'VERIFIED',
            selfServiceDineIn: true,
        },
    });
    await db.businessLocation.create({
        data: { id: 'kitchen', businessProfileId: biz, label: 'Test', address: 'Local' },
    });
    for (let i = 2; i <= 4; i++) {
        const emp = await db.businessEmployee.create({
            data: {
                userId: i,
                businessProfileId: biz,
                role: 'WAITER',
                permissions: ['restaurant.floor.serve'],
            },
        });
        const start = new Date(Date.now() - 60000 + i * 1000);
        await db.shift.create({
            data: {
                businessProfileId: biz,
                userId: i,
                employeeId: emp.id,
                locationId: 'kitchen',
                shiftDate: start,
                startTime: start,
                endTime: new Date(Date.now() + 3600000),
                clockInTime: start,
                status: i === 4 ? 'LATE' : 'CLOCKED_IN',
            },
        });
    }
    for (let i = 5; i <= 6; i++) {
        const token = String(i).repeat(32);
        await db.businessTable.create({
            data: { locationId: 'kitchen', label: 'Table ' + i, scanToken: token },
        });
        const t = await service.joinTable(db, { token, customerId: i });
        console.log('JOIN', i, t.tabId);
    }
    // Check both sides of a clock-out before exposing the temporary fixture.
    const { attention } = req('./services/floorAttention');
    const assert = require('node:assert/strict');
    const first = await attention(db, biz, 2);
    assert.equal(first.alerts[0].tableName, 'Table 5');
    const where = { businessProfileId: biz, userId: 2 };
    await db.shift.updateMany({ where, data: { clockOutTime: new Date(), status: 'CLOCKED_OUT' } });
    assert.deepEqual(await attention(db, biz, 2), { onDuty: false, alerts: [] });
    assert.equal((await attention(db, biz, 3)).alerts[0].tableName, 'Table 5');
    await db.shift.updateMany({ where, data: { clockOutTime: null, status: 'CLOCKED_IN' } });
    app.use((r, s, next) => {
        const n = Number(r.get('x-lab-user'));
        if (![2, 3, 4].includes(n)) return s.sendStatus(401);
        r.user = { id: users[n - 1].id };
        next();
    });
    const guard = requirePermission(['restaurant.floor.serve', 'restaurant.dinein.manage']);
    const base = '/api/dine-in/floor';
    app.get(base, guard, ctrl.getFloor);
    app.get(base + '/attention', guard, ctrl.attention);
    for (const path of ['claim', 'release']) app.post(base + '/tabs/:tabId/' + path, guard, ctrl[path]);
    app.listen(53117, '127.0.0.1', () => console.log('READY'));
    setTimeout(() => process.exit(0), 1200000);
})().catch((e) => {
    console.error(String(e).slice(-700));
    process.exit(1);
});
