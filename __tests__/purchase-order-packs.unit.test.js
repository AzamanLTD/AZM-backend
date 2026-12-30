// Receiving a purchase order through the real route, database-free: a line in
// packs adds packs x units, a line in units adds what it always did, and the
// record written beside the stock says the same figures.
process.env.JWT_SECRET = process.env.JWT_SECRET || 'test-only-secret-for-packs';
jest.mock('../src/config/logger', () => ({ info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() }));

const fs = require('fs');
const path = require('path');
const { schemaCheckedPrisma } = require('./helpers/schemaCheckedPrisma');
const router = require('../routes/businessOSRoutes');

const route = (method, at) => router.stack.find((l) => l.route?.path === at && l.route.methods[method]).route.stack.at(-1).handle;

/** Runs the route's own handler (after its permission check) and resolves with its answer. */
function call(method, at, db, { params = {}, body = {} } = {}) {
    return new Promise((resolve, reject) => {
        const req = { params, body, query: {}, headers: {}, ip: '127.0.0.1', user: { id: 1, username: 'ama' }, adminBusinessScope: { businessProfileId: 'bp-1' }, app: { get: (k) => (k === 'prisma' ? db : undefined) }, get: () => undefined };
        const res = { code: 200, status(c) { this.code = c; return this; }, json(b) { resolve({ status: this.code, body: b }); return this; }, set() { return this; } };
        Promise.resolve(route(method, at)(req, res, reject)).catch(reject);
    });
}

function shop({ items = [], stock = [] } = {}) {
    const checked = schemaCheckedPrisma({
        businessProfile: { findUnique: async () => ({ id: 'bp-1' }), findFirst: async () => ({ id: 'bp-1' }) },
        supplier: { findFirst: async () => ({ id: 's1' }) },
        businessProduct: { findMany: async () => stock.map(({ id }) => ({ id })), updateMany: async () => ({ count: 1 }) },
        purchaseOrder: { findFirst: async () => ({ id: 'po', status: 'SUBMITTED' }), updateMany: async () => ({ count: 1 }), findUnique: async () => ({ id: 'po' }) },
        purchaseOrderItem: { findMany: async () => items },
    });
    const db = new Proxy(checked, { get: (t, k) => {
        if (k === '$transaction') return (fn) => fn(db);
        if (k === '$queryRaw') return async (sql, ...values) => {
            if (sql.join('?').includes('FROM "BusinessProfile"')) {
                expect(values).toEqual(['bp-1']);
                return [{ userId: 1, isSuspended: false, isTesting: false }];
            }
            return stock.map((p) => ({ ...p }));
        };
        return t[k];
    } });
    return db;
}
const sentTo = (db, model, method) => db.calls.filter((c) => c.model === model && c.method === method).map((c) => c.args);

test('packs are added as units, units as themselves, and the record matches the stock', async () => {
    const line = (id, productId, quantity, unitsPerPack = null) => ({ id, productId, quantity, unitsPerPack });
    const db = shop({
        items: [line('i1', 'p1', 5, 24), line('i2', 'p1', 6), line('i3', 'p2', 2, 12), line('i4', null, 9, 10)],
        stock: [{ id: 'p1', name: 'Rice', stockQty: 4 }, { id: 'p2', name: 'Oil', stockQty: null }],
    });
    expect((await call('patch', '/retail/purchase-orders/:id', db, { params: { id: 'po' }, body: { status: 'RECEIVED' } })).status).toBe(200);
    expect(sentTo(db, 'businessProduct', 'updateMany').map((a) => [a.where.id, a.data.stockQty.increment])).toEqual([['p1', 120], ['p1', 6], ['p2', 24]]);
    const [record] = sentTo(db, 'auditLog', 'create');
    expect(record.data.metadata.lines).toEqual([
        { itemId: 'i1', productId: 'p1', quantity: 120, packs: 5, unitsPerPack: 24, before: 4, after: 124 },
        { itemId: 'i2', productId: 'p1', quantity: 6, before: 124, after: 130 },
        { itemId: 'i3', productId: 'p2', quantity: 24, packs: 2, unitsPerPack: 12, before: null, after: null },
    ]);
});

test.each([
    [{ unitCostGhs: '100.00', unitsPerPack: 1 }, 'INVALID_PO_PACK'],
    [{ unitCost: 2, unitsPerPack: 24 }, 'INVALID_COST_GHS'],
])('an order with %j is refused and nothing is written', async (extra, code) => {
    const db = shop();
    const answer = await call('post', '/retail/purchase-orders', db, { body: { supplierId: 's1', items: [{ productName: 'Rice', quantity: 5, ...extra }] } });
    expect([answer.status, answer.body.code]).toEqual([400, code]);
    expect(sentTo(db, 'purchaseOrder', 'create')).toEqual([]);
});

test('the prepared migration adds one nullable column and touches no row', () => {
    const sql = fs.readFileSync(path.join(__dirname, '../prisma/migrations/20261221200000_purchase_order_packs/migration.sql'), 'utf8').replace(/^--.*$/gm, '');
    expect(sql).toMatch(/ADD COLUMN "unitsPerPack" INTEGER,/);
    expect(sql).toContain('"unitsPerPack" IS NULL OR "unitsPerPack" >= 2');
    expect(sql).toMatch(/SET lock_timeout/);
    expect(sql).not.toMatch(/UPDATE|DROP|NOT NULL|DEFAULT/);
});
