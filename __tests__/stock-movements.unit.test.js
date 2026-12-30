// The stock movement history, database-free: the questions it asks (checked
// against the real schema), what it claims about each row, and paging.
process.env.JWT_SECRET = process.env.JWT_SECRET || 'test-only-secret-for-stock';
jest.mock('../src/config/logger', () => ({ info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() }));

const { schemaCheckedPrisma } = require('./helpers/schemaCheckedPrisma');
const { listStockMovements } = require('../services/businessOS/stockMovementService');
const router = require('../routes/businessOSRoutes');

const at = (minute) => new Date(Date.UTC(2026, 11, 21, 9, minute));
const PHOTO = 'https://res.cloudinary.com/x/rice.jpg';
const product = { id: 'p1', name: 'Rice 5kg', imageUrls: ['javascript:alert(1)', PHOTO] };
const order = (id, minute, extra = {}) => ({
    id, orderRef: `ORD-${id}`, status: 'PAID', createdAt: at(minute), cancelledAt: null, updatedAt: at(minute), _count: { items: 1 },
    items: [{ id: `l-${id}`, productId: 'p1', name: 'Rice 5kg', quantity: 2, product }], ...extra,
});
const sourceOf = (args) => Object.keys(args.orderBy[0])[0];

function shop({ sales = [], cancelled = [], refunded = [], receipts = [], counts = [], audits = [], records = [], ledger = [], reserved = [] } = {}) {
    const raw = jest.fn(async () => reserved.map((id) => ({ id })));
    const checked = schemaCheckedPrisma({
        businessOrder: { findMany: async (a) => ({ createdAt: sales, cancelledAt: cancelled, updatedAt: refunded })[sourceOf(a)] },
        purchaseOrder: { findMany: async () => receipts },
        stockCount: { findMany: async () => counts },
        auditLog: { findMany: async (a) => (a.where.AND ? audits : records) },
        businessLedgerEntry: { findMany: async () => ledger },
        businessProduct: { findMany: async () => [product] },
    });
    return new Proxy(checked, { get: (t, k) => (k === '$queryRaw' ? raw : t[k]) });
}
const list = (db, args = {}) => listStockMovements(db, { businessProfileId: 'bp-1', ...args });

describe('what each row is said to have done', () => {
    test('an app sale: held until paid, applied only when the hold is on the line', async () => {
        const db = shop({ sales: [order('b', 2, { status: 'AWAITING_PAYMENT' }), order('a', 1)], reserved: ['l-b'] });
        const { movements } = await list(db);
        expect(movements.map((m) => [m.kind, m.ref, m.held, m.lines[0].change, m.lines[0].effect])).toEqual([
            ['SALE_APP', 'ORD-b', true, -2, 'APPLIED'],
            ['SALE_APP', 'ORD-a', false, -2, 'NOT_TRACKED'],
        ]);
        expect(movements[0].lines[0].photoUrl).toBe(PHOTO);
    });

    test('a till sale says what it took; an older one says it is not known', async () => {
        const till = (id, minute) => order(id, minute, { orderRef: `POS-${id}`, status: 'COMPLETED' });
        const db = shop({
            sales: [till('c', 3), till('b', 2), till('a', 1)],
            ledger: [{ sourceId: 'c', metadata: { stockTakenFor: ['p1'] } }, { sourceId: 'b', metadata: { stockTakenFor: [] } }, { sourceId: 'a', metadata: {} }],
        });
        const { movements } = await list(db);
        expect(movements.map((m) => [m.kind, m.lines[0].effect])).toEqual([['SALE_TILL', 'APPLIED'], ['SALE_TILL', 'NOT_TRACKED'], ['SALE_TILL', 'UNKNOWN']]);
    });

    test('a cancelled order is one sale out and one return in, neither claimed as proved', async () => {
        const gone = order('a', 1, { status: 'CANCELLED', cancelledAt: at(5) });
        const { movements } = await list(shop({ sales: [gone], cancelled: [gone] }));
        expect(movements.map((m) => [m.kind, m.lines[0].change, m.lines[0].effect])).toEqual([['ORDER_RETURN', 2, 'UNKNOWN'], ['SALE_APP', -2, 'UNKNOWN']]);
    });

    test('a receipt: counted, not counted, typed in by name, and an older one with no record', async () => {
        const item = (id, productId) => ({ id, productId, productName: `Line ${id}`, quantity: 24 });
        const po = (id, minute, items) => ({ id, poNumber: `PO-${id}`, receivedDate: at(minute), supplier: { name: 'Makola' }, _count: { items: items.length }, items });
        const db = shop({
            receipts: [po('new', 2, [item('i1', 'p1'), item('i2', 'p1'), item('i3', null)]), po('old', 1, [item('i4', 'p1')])],
            records: [{ targetId: 'new', actorName: 'ama', metadata: { lines: [{ itemId: 'i1', before: 3, after: 27 }, { itemId: 'i2', before: null, after: null }] } }],
        });
        const { movements: [fresh, old] } = await list(db);
        expect(fresh).toMatchObject({ kind: 'RECEIPT', ref: 'PO-new', supplier: 'Makola', by: 'ama', lineCount: 3 });
        expect(fresh.lines.map((l) => [l.change, l.before, l.after, l.effect])).toEqual([[24, 3, 27, 'APPLIED'], [24, null, null, 'NOT_TRACKED'], [24, null, null, 'NOT_LINKED']]);
        expect(old.by).toBeNull();
        expect(old.lines[0].effect).toBe('UNKNOWN');
    });

    test('a receipt ordered in packs moves units and says how it was ordered', async () => {
        const items = [
            { id: 'i1', productId: 'p1', productName: 'Rice', quantity: 5, unitsPerPack: 24 },
            { id: 'i2', productId: 'p1', productName: 'Rice', quantity: 24, unitsPerPack: null },
        ];
        const db = shop({
            receipts: [{ id: 'po', poNumber: 'PO-1', receivedDate: at(1), supplier: null, _count: { items: 2 }, items }],
            records: [{ targetId: 'po', actorName: 'ama', metadata: { lines: [{ itemId: 'i1', before: 3, after: 123 }, { itemId: 'i2', before: 123, after: 147 }] } }],
        });
        const { movements: [receipt] } = await list(db);
        expect(receipt.lines.map((l) => [l.change, l.before, l.after, l.packs])).toEqual([[120, 3, 123, { count: 5, size: 24 }], [24, 123, 147, null]]);
    });

    test('a count and a correction carry before and after; unknown stays null, never 0', async () => {
        const count = (id, minute) => ({ id, countNumber: `SC-${id}`, reconciledAt: at(minute), _count: { items: 1 }, items: [{ id: `ci-${id}`, productId: 'p1', countedQty: 9 }] });
        const db = shop({
            counts: [count('new', 3), count('old', 1)],
            audits: [{ id: 'au1', actorName: 'kofi', createdAt: at(2), metadata: { productId: 'p1', name: 'Rice 5kg', before: null, after: 4 } }],
            records: [{ targetId: 'new', actorName: 'ama', metadata: { lines: [{ itemId: 'ci-new', before: 12, after: 9 }] } }],
        });
        const { movements } = await list(db);
        expect(movements.map((m) => [m.kind, m.by, m.lines[0].change, m.lines[0].before, m.lines[0].after])).toEqual([
            ['COUNT', 'ama', -3, 12, 9], ['ADJUST', 'kofi', null, null, 4], ['COUNT', null, null, null, 9],
        ]);
    });
});

describe('scope and paging', () => {
    test('every read names the business, and one product narrows the lines too', async () => {
        const db = shop({ sales: [order('a', 1)] });
        await list(db, { productId: 'p1' });
        const first = db.calls.filter((c) => c.method === 'findMany' && c.args.where.AND);
        expect(first).toHaveLength(6);
        for (const c of first) expect(JSON.stringify(c.args.where.AND[0])).toContain('"bp-1"');
        const sale = first.find((c) => c.model === 'businessOrder').args;
        expect(sale.where.AND[0].items).toEqual({ some: { productId: 'p1' } });
        expect(sale.select.items.where).toEqual({ productId: 'p1' });
        expect(JSON.stringify(sale.select)).not.toMatch(/customer|amount|price/i);
    });

    test('a type asks only its own rows', async () => {
        const db = shop();
        await list(db, { type: 'RECEIPT' });
        expect(db.calls.map((c) => c.model)).toEqual(['purchaseOrder']);
    });

    test('receipt filters, counts and pages use the same physical arrivals', async () => {
        const db = shop();
        await list(db, { type: 'RECEIPT', productId: 'p1' });
        const { where, select } = db.calls[0].args;
        const filter = where.AND[0].items.some;
        expect(filter).toMatchObject({ productId: 'p1', OR: [{ receivedQty: { gt: 0 } },
            { receivedQty: 0, purchaseOrder: { is: { items: { none: { receivedQty: { gt: 0 } } } } } }] });
        expect(select.items.where).toEqual(filter);
        expect(select._count.select.items.where).toEqual(filter);
        expect(select.items.take).toBe(50);
    });

    test('rejects invalid receipt continuation offsets before querying', async () => {
        for (const suffix of ['-50', '2', '2500000000', '50|extra']) {
            const db = shop();
            const cursor = Buffer.from(`1672531200000|3|po|${suffix}`).toString('base64url');
            await expect(list(db, { cursor })).rejects.toMatchObject({ statusCode: 400 });
            expect(db.calls).toHaveLength(0);
        }
    });

    test('a page ends with a cursor that starts the next one after it', async () => {
        const db = shop({ sales: [order('b', 2), order('a', 1)] });
        const one = await list(db, { limit: 1 });
        expect(one.movements).toHaveLength(1);
        expect(one.hasMore).toBe(true);
        const next = shop();
        const last = await list(next, { limit: 1, cursor: one.nextCursor });
        expect(last).toEqual({ movements: [], hasMore: false, nextCursor: null });
        const reads = next.calls.map((c) => c.args.where.AND[1]);
        expect(reads[0]).toEqual({ OR: [{ createdAt: { lt: at(2) } }, { createdAt: at(2), id: { lt: 'b' } }] });
        expect(reads[1]).toEqual({ cancelledAt: { lte: at(2) } });
    });

    test.each([[{ cursor: 'nonsense' }], [{ type: 'SECRET' }], [{ productId: { not: 'x' } }], [{ productId: '' }]])('refuses %j', async (bad) => {
        await expect(list(shop(), bad)).rejects.toMatchObject({ statusCode: 400, code: 'INVALID_STOCK_MOVEMENT_QUERY' });
    });

    test('the route is read with retail.view', () => {
        const layer = router.stack.find((l) => l.route?.path === '/retail/stock-movements');
        expect(layer.route.methods.get).toBe(true);
        expect(layer.route.stack).toHaveLength(2);
    });
});

describe('stock changed during a count', () => {
    const { assertCurrentCount } = require('../services/businessOS/stockMovementService');
    const item = { productId: 'p', systemQty: 10, countedQty: 8 };
    test.each([9, 12, 0])('rejects stale counts when locked stock is %i', (stockQty) => {
        expect(() => assertCurrentCount([item], new Map([['p', { stockQty }]]))).toThrow(
            expect.objectContaining({ statusCode: 409, code: 'STOCK_COUNT_CHANGED' }));
    });
    test('unchanged counts and untouched rows can proceed', () => {
        assertCurrentCount([item], new Map([['p', { stockQty: 10 }]]));
        assertCurrentCount([{ ...item, countedQty: null }], new Map([['p', { stockQty: 2 }]]));
    });
});
