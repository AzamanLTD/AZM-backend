// Local integration fixture only. The temporary database and all identities
// disappear when this process exits. The real routes, sign-in check, rights
// and services run; only the sign-in itself is replaced (x-lab-user).
if (require.main !== module || process.env.SHOP_LAB !== '1') {
    throw new Error('Run only as a standalone local shop lab with SHOP_LAB=1');
}
const HOST = '127.0.0.1';
const PORT = 53119;
const DB_PORT = 55485;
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
        throw new Error('Shop lab refused an outside connection');
    }
    return connect.apply(this, args);
};
const Module = require('node:module');
const load = Module._load;
Module._load = function guarded(name, ...rest) {
    if (/infra[\\/]install-/.test(name)) throw new Error('Shop lab refused an installer');
    return load.call(this, name, ...rest);
};

const fs = require('node:fs');
const path = require('node:path');
const root = path.resolve(__dirname, '..');
const req = Module.createRequire(path.join(root, 'package.json'));
const { PGlite } = req('@electric-sql/pglite');
const { PGLiteSocketServer } = require('@electric-sql/pglite-socket');
const { PrismaClient } = req('@prisma/client');
const express = req('express');
const jwt = req('jsonwebtoken');
const { execFileSync } = require('node:child_process');

const sql = (...parts) => fs.readFileSync(path.join(root, 'prisma', ...parts), 'utf8');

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
    // What the schema file cannot say: the stock triggers with their
    // "stockReserved" mark, and the cedi money checks. The second stock file
    // adds a column the schema already has, so it goes first.
    await pg.exec('ALTER TABLE "BusinessProduct" DROP COLUMN "outOfStockDisplay"');
    await pg.exec(sql('migrations', '20260829_retail_inventory_reservations', 'migration.sql'));
    await pg.exec(sql('migrations', '20261207170000_retail_stock_release_and_untracked_default', 'migration.sql'));
    await pg.exec(sql('sql', '2026-11-15-business-order-currency-contract.sql'));
    await pg.exec(sql('sql', '2026-11-28-business-order-item-currency-contract.sql'));
    const socket = new PGLiteSocketServer({ db: pg, port: DB_PORT, host: HOST });
    await socket.start();
    const db = new PrismaClient({ datasourceUrl: process.env.DATABASE_URL });

    // 1 owner, 2 stock keeper, 3 cashier, 4 owner of another shop, 5 stock
    // keeper at two shops of their own, 6 owner of those two.
    const people = [1, 2, 3, 4, 5, 6];
    for (const id of people) {
        await db.user.create({
            data: { id, username: 'local' + id, email: 'test' + id + '@example.invalid', password: 'disabled' },
        });
    }
    const shop = (id, userId, bizId) =>
        db.businessProfile.create({
            data: { id, userId, bizId, businessName: 'Local ' + id, category: 'RETAIL', kybStatus: 'VERIFIED' },
        });
    await shop('shop-lab', 1, 'BIZ-SHOP-LAB');
    await shop('other-lab', 4, 'BIZ-OTHER-LAB');
    await shop('switch-first', 6, 'BIZ-SWITCH-FIRST');
    await shop('switch-second', 6, 'BIZ-SWITCH-SECOND');
    // The cashier holds exactly what the role is given on hiring. The stock
    // keeper is also given the stock rights, as an owner would in Team.
    const { EMPLOYEE_ROLE_TEMPLATES } = req('./config/permissionTemplates');
    const hire = (userId, role, extra = [], job = {}) =>
        db.businessEmployee.create({
            data: {
                userId,
                businessProfileId: 'shop-lab',
                role,
                ...job,
                permissions: [...new Set([...EMPLOYEE_ROLE_TEMPLATES[role].permissions, ...extra])],
            },
        });
    await hire(2, 'STAFF', ['orders.view', 'retail.view', 'retail.manage']);
    await hire(3, 'CASHIER');
    // One person, two jobs with the same rights, so a refusal across them is
    // about whose stock it is. Both shops sell the same item under the same
    // barcode. The hiring dates settle which job answers when none is named.
    const switching = [
        ['switch-first', '2026-01-05', 8],
        ['switch-second', '2026-06-01', 20],
    ];
    // Enable only for the serial rehearsal so existing handoffs retain
    // their branchless catalogues, including on older clients.
    const serials = process.env.SHOP_SERIALS === '1';
    for (const [businessProfileId, hired, stockQty] of switching) {
        const locationId = businessProfileId + '-branch';
        const paired = serials && businessProfileId === 'switch-first';
        if (serials) {
            await db.businessLocation.create({
                data: { id: locationId, businessProfileId, label: 'Outlet ' + businessProfileId, address: 'Local lab' },
            });
        }
        await hire(5, 'STAFF', ['retail.view', 'retail.manage'], { businessProfileId, hireDate: new Date(hired) });
        await db.businessProduct.create({
            data: {
                id: businessProfileId + '-soap',
                ...(serials ? { locationId } : {}),
                ...(paired ? { sku: 'SOAP-A' } : {}),
                businessProfileId,
                name: 'Black soap 100g',
                slug: businessProfileId + '-soap',
                barcode: '6034000000024',
                category: 'RETAIL',
                stockQty,
            },
        });
        if (paired) {
            // A second physical shelf has its own SKU, but the same item
            // barcode. Only a confirmed receipt should increase its balance.
            const annex = await db.businessLocation.create({
                data: { id: 'switch-first-annex', businessProfileId, label: 'Outlet Annex', address: 'Local lab' },
            });
            await db.businessProduct.create({
                data: {
                    id: 'switch-first-annex-soap', businessProfileId, locationId: annex.id,
                    name: 'Black soap 100g', slug: 'switch-first-annex-soap',
                    barcode: '6034000000024', sku: 'SOAP-B', category: 'RETAIL', stockQty: 0,
                },
            });
        }
    }
    // The owner's switch for the cash till has no writer in the API. The tax
    // lands between two pesewas on the first sale, so rounding is exercised.
    await db.globalSettings.create({ data: { id: 1, posCashTillEnabled: true } });
    await db.businessTaxPreset.create({
        data: { businessProfileId: 'shop-lab', name: 'Local levy', type: 'PERCENTAGE', value: '2.5', isDefault: true },
    });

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
    // Only what the round trip uses, in the order the server mounts it.
    const only = (pattern, extra) => (r, s, next) => (pattern.test(r.path) || extra?.(r) ? next() : s.sendStatus(404));
    const products = '/api/business';
    app.use(products, only(/^\/(products(\/[^/]+)?|BIZ-SHOP-LAB\/products)$/), req('./routes/businessRoutes'));
    const base = '/api/business-os';
    const serialRoutes = r => {
        if (!serials) return false;
        if (r.path === '/retail/stock-transfers') return r.method === 'GET' || r.method === 'POST';
        return r.method === 'POST' && (
            r.path === '/retail/serials/lookup' || /^\/retail\/stock-transfers\/[^/]+\/actions$/.test(r.path)
        );
    };
    app.use(
        base,
        only(
            /^\/(employees\/(me|my-workplaces)|pos\/(products|settlement|order)|retail\/(suppliers|purchase-orders(\/[^/]+)?|stock-counts(\/[^/]+\/(reconcile|items\/[^/]+))?|stock-movements|stock-overview|reserved-stock|low-stock|products\/(lookup|[^/]+\/barcode)))$/,
            serialRoutes,
        ),
    );
    app.use(base, req('./routes/businessOSPosRoutes'));
    app.use(base, req('./routes/businessOSRoutes'));
    app.listen(PORT, HOST, () => console.log('READY'));
    setTimeout(() => process.exit(0), 1200000);
})().catch((e) => {
    console.error(String(e.stack || e).slice(-1200));
    process.exit(1);
});
