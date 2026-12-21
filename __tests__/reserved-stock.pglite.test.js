// Units set aside for orders awaiting handover: the real reservation triggers
// and the real query on an in-memory PostgreSQL, then the three reads that
// carry the figure. Figures are [stockQty, reservedQty].
process.env.JWT_SECRET = process.env.JWT_SECRET || 'test-only-secret-for-reserved';
jest.mock('../src/config/logger', () => ({ info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() }));
jest.mock('../services/businessPriceService', () => ({ ...jest.requireActual('../services/businessPriceService'), resolveEffectiveGhsPrices: async () => new Map() }));

const path = require('path');
const { execFileSync } = require('child_process');
const { schemaCheckedPrisma } = require('./helpers/schemaCheckedPrisma');
const router = require('../routes/businessOSRoutes');

describe('through an order\'s life, on PostgreSQL', () => {
    let out;
    beforeAll(() => {
        const text = execFileSync(process.execPath, [path.join(__dirname, '..', 'test-support', 'reserved-stock-pglite-run.js')], { encoding: 'utf8', timeout: 60000 });
        out = JSON.parse(text.split('\n').find((l) => l.startsWith('RESULT ')).slice(7));
    }, 70000);

    test('placing an order moves units from sellable to set aside, once', () => {
        expect([out.none, out.placed, out.second, out.paid]).toEqual([[20, 0], [15, 5], [11, 9], [11, 9]]);
    });

    test('handover takes them out of set aside and leaves stock alone, though the mark stays', () => {
        expect(out.markStaysAfterHandover).toBe(true);
        expect([out.handedOver, out.disputedAfterHandover, out.refundedAfterHandover]).toEqual([[11, 4], [11, 4], [11, 4]]);
        expect(out.completedWithoutHandoverStamp).toEqual([14, 0]);
    });

    test('a dispute before handover still holds the goods; a cancelled order gives them back once', () => {
        expect(out.disputedBeforeHandover).toEqual([11, 4]);
        expect(out.cancelled).toEqual([15, 0]);
    });

    test('till sales, uncounted products and other shops are never in it', () => {
        expect(out.tillSale).toEqual([14, 0]);
        expect(out.untracked).toBeNull();
        expect(out.trackedLater).toEqual([9, 0]);
        expect(out.otherShop).toEqual([null, [3, 7]]);
    });

    test('a figure is given only for the stock it was read with; otherwise it is unknown', () => {
        expect(out.oneProduct).toEqual([{ id: 'rice', stockQty: 12, reservedQty: 2 }]);
        expect(out.lookup).toEqual([2, null, null, null]);
    });
});

describe('the reads that carry it', () => {
    const rice = { id: 'p1', name: 'Rice', sku: 'R1', stockQty: 3, lowStockThreshold: 5 };
    const soap = { id: 'p2', name: 'Soap', sku: 'S1', stockQty: null, lowStockThreshold: 5 };
    const db = ({ reserved, fails, product = rice }) => {
        const checked = schemaCheckedPrisma({
            businessProfile: { findUnique: async ({ where }) => ({ id: where.id }), findFirst: async ({ where }) => ({ id: where.id }) },
            businessProduct: { findMany: async () => [rice], findFirst: async () => product },
            stockCount: { findMany: async () => [
                { id: 'c2', status: 'OPEN', items: [{ id: 'i1', productId: 'p1', systemQty: 3, countedQty: null }, { id: 'i2', productId: 'gone', systemQty: 1, countedQty: null }] },
                { id: 'c1', status: 'RECONCILED', items: [{ id: 'i0', productId: 'p1', systemQty: 3, countedQty: 3 }] },
            ] },
        });
        const raw = async () => { if (fails) throw new Error('column "stockReserved" does not exist'); return reserved; };
        return new Proxy(checked, { get: (t, k) => (k === '$queryRaw' ? raw : t[k]) });
    };
    const get = (at, prisma, query = {}) => new Promise((resolve, reject) => {
        const layer = router.stack.find((l) => l.route?.path === at && l.route.methods.get);
        const req = { params: {}, body: {}, query, headers: {}, user: { id: 1, role: 'ADMIN' }, adminBusinessScope: { businessProfileId: 'bp-1' }, app: { get: (k) => (k === 'prisma' ? prisma : undefined) }, get: () => undefined };
        const res = { code: 200, status(c) { this.code = c; return this; }, json(b) { resolve({ status: this.code, body: b }); return this; }, set() { return this; } };
        Promise.resolve(layer.route.stack.at(-1).handle(req, res, reject)).catch(reject);
    });
    const held = [{ id: 'p1', stockQty: 3, reservedQty: 2 }];

    test('low stock: beside the stock figure, which decides "low" on its own', async () => {
        const { body } = await get('/retail/low-stock', db({ reserved: held }));
        expect(body).toEqual({ success: true, items: [{ ...rice, reservedQty: 2 }] });
    });

    test('lookup: flat, as before, with the figure; null for a product nobody counts', async () => {
        const { body } = await get('/retail/products/lookup', db({ reserved: held }), { sku: 'R1' });
        expect(body).toMatchObject({ id: 'p1', stockQty: 3, reservedQty: 2, isLowStock: true });
        const none = await get('/retail/products/lookup', db({ reserved: [], product: soap }), { sku: 'S1' });
        expect(none.body).toMatchObject({ stockQty: null, reservedQty: null, isLowStock: false });
    });

    test('stock counts: on an open count only, null for a product that is gone', async () => {
        const { body } = await get('/retail/stock-counts', db({ reserved: held }));
        expect(body.stockCounts[0].items.map((i) => [i.currentQty, i.reservedQty])).toEqual([[3, 2], [null, null]]);
        expect(body.stockCounts[1].items[0]).not.toHaveProperty('reservedQty');
    });

    test('a failed read is null, never 0, and the stock still answers', async () => {
        const low = await get('/retail/low-stock', db({ fails: true }));
        expect([low.status, low.body.items[0].stockQty, low.body.items[0].reservedQty]).toEqual([200, 3, null]);
        const one = await get('/retail/products/lookup', db({ fails: true }), { sku: 'R1' });
        expect([one.status, one.body.stockQty, one.body.reservedQty]).toEqual([200, 3, null]);
    });

    test('the whole-shop read needs retail.view', () => {
        const stackOf = (at) => router.stack.find((l) => l.route?.path === at).route.stack.length;
        expect(stackOf('/retail/reserved-stock')).toBe(stackOf('/retail/low-stock'));
    });
});
