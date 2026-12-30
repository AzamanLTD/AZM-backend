// Counting stock through the real routes, database-free: a counted figure only
// replaces the stock it was counted against, a line whose stock moved is
// counted again on purpose, and a count is applied once or not at all.
process.env.JWT_SECRET = process.env.JWT_SECRET || 'test-only-secret-for-counts';
jest.mock('../src/config/logger', () => ({ info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() }));

const { schemaCheckedPrisma } = require('./helpers/schemaCheckedPrisma');
const router = require('../routes/businessOSRoutes');

const route = (method, at) => router.stack.find((l) => l.route?.path === at && l.route.methods[method]).route.stack.at(-1).handle;
function call(method, at, db, { params = {}, body = {}, business = 'bp-1' } = {}) {
    return new Promise((resolve, reject) => {
        const req = { params, body, query: {}, headers: {}, ip: '127.0.0.1', user: { id: 1, username: 'ama', role: 'ADMIN' }, adminBusinessScope: { businessProfileId: business }, app: { get: (k) => (k === 'prisma' ? db : undefined) }, get: () => undefined };
        const res = { code: 200, status(c) { this.code = c; return this; }, json(b) { resolve({ status: this.code, body: b }); return this; }, set() { return this; } };
        Promise.resolve(route(method, at)(req, res, reject)).catch(reject);
    });
}

/** One shop with one open count of rice (10) and oil (5), kept in memory. */
function shop({ auditFails = false } = {}) {
    const state = {
        count: { id: 'c1', businessProfileId: 'bp-1', status: 'OPEN', reconciledAt: null },
        items: [
            { id: 'i1', stockCountId: 'c1', productId: 'p1', systemQty: 10, countedQty: null, discrepancy: null },
            { id: 'i2', stockCountId: 'c1', productId: 'p2', systemQty: 5, countedQty: null, discrepancy: null },
        ],
        stock: { p1: { name: 'Rice', stockQty: 10 }, p2: { name: 'Oil', stockQty: 5 } },
        audits: [], locks: [],
    };
    const mine = (where) => where.businessProfileId === 'bp-1';
    const checked = schemaCheckedPrisma({
        businessProfile: { findUnique: async ({ where }) => ({ id: where.id }), findFirst: async ({ where }) => ({ id: where.id }) },
        stockCount: {
            findMany: async ({ where }) => (mine(where) ? [{ ...state.count, items: state.items.map((i) => ({ ...i })) }] : []),
            findFirst: async ({ where }) => (mine(where) ? { ...state.count, items: state.items } : null),
            updateMany: async ({ where, data }) => {
                if (!mine(where) || state.count.status === where.status.not) return { count: 0 };
                Object.assign(state.count, data);
                return { count: 1 };
            },
        },
        stockCountItem: {
            findFirst: async ({ where }) => { const i = state.items.find((x) => x.id === where.id && x.stockCountId === where.stockCountId); return i ? { ...i } : null; },
            findMany: async () => state.items.map((i) => ({ ...i })),
            update: async ({ where, data }) => ({ ...Object.assign(state.items.find((i) => i.id === where.id), JSON.parse(JSON.stringify(data))) }),
        },
        businessProduct: {
            findMany: async ({ where }) => (mine(where) ? where.id.in.filter((id) => state.stock[id]).map((id) => ({ id, stockQty: state.stock[id].stockQty })) : []),
            updateMany: async ({ where, data }) => {
                const p = state.stock[where.id];
                if (!mine(where) || !p || p.stockQty !== where.stockQty) return { count: 0 };
                p.stockQty = data.stockQty;
                return { count: 1 };
            },
        },
        auditLog: { create: async ({ data }) => { if (auditFails) throw new Error('audit is down'); state.audits.push(data); return { id: 'a' }; } },
    });
    const db = new Proxy(checked, { get: (t, k) => {
        // One transaction at a time, rolled back when it throws, as the count's row lock makes them.
        if (k === '$transaction') return (fn) => { const next = (state.tail || Promise.resolve()).then(async () => {
            const before = structuredClone({ count: state.count, items: state.items, stock: state.stock, audits: state.audits });
            try { return await fn(db); } catch (err) { Object.assign(state, before); throw err; }
        }); state.tail = next.catch(() => {}); return next; };
        if (k === '$queryRaw') return async (parts, ...values) => {
            const sql = parts.join('?');
            if (sql.includes('FROM "BusinessProfile"')) {
                expect(sql).toMatch(/FOR SHARE/);
                expect(values).toEqual(['bp-1']);
                return [{ userId: 1, isSuspended: false, isTesting: false }];
            }
            expect(sql).toMatch(/FOR UPDATE/);
            if (/"StockCount"/.test(sql)) {
                state.locks.push('count');
                return values[0] === 'c1' && values[1] === 'bp-1' ? [{ id: 'c1', status: state.count.status }] : [];
            }
            state.locks.push('products');
            return values[0] === 'bp-1' ? values[1].values.filter((id) => state.stock[id]).map((id) => ({ id, ...state.stock[id] })) : [];
        };
        return t[k];
    } });
    const line = (id, body, extra) => call('patch', '/retail/stock-counts/:id/items/:itemId', db, { params: { id: 'c1', itemId: id }, body, ...extra });
    const reconcile = (extra) => call('post', '/retail/stock-counts/:id/reconcile', db, { params: { id: 'c1' }, ...extra });
    const read = async () => (await call('get', '/retail/stock-counts', db)).body.stockCounts[0];
    return { state, line, reconcile, read };
}

test('an unchanged count is applied once, with its record', async () => {
    const s = shop();
    expect((await s.line('i1', { countedQty: 8 })).body.item).toMatchObject({ systemQty: 10, countedQty: 8, discrepancy: -2 });
    const answers = await Promise.all([s.reconcile(), s.reconcile()]);
    expect(answers.map((a) => a.status)).toEqual([200, 400]);
    expect(answers[1].body.message).toBe('Already reconciled.');
    expect([s.state.stock.p1.stockQty, s.state.stock.p2.stockQty]).toEqual([8, 5]);
    expect(s.state.audits.map((a) => [a.action, a.targetId, a.metadata.lines])).toEqual([
        ['RETAIL_STOCK_COUNTED', 'c1', [{ itemId: 'i1', productId: 'p1', name: 'Rice', before: 10, after: 8 }]],
    ]);
    // The count is always locked before the products.
    expect(s.state.locks.slice(0, 4)).toEqual(['count', 'products', 'count', 'products']);
});

test.each([['a sale', 7], ['a delivery', 34]])('%s after counting refuses the whole count until that line alone is counted again', async (_what, moved) => {
    const s = shop();
    await s.line('i1', { countedQty: 8 });
    await s.line('i2', { countedQty: 4 });
    s.state.stock.p1.stockQty = moved;

    const refused = await s.reconcile();
    expect([refused.status, refused.body.code]).toEqual([409, 'STOCK_COUNT_CHANGED']);
    expect(refused.body.message).toContain('Rice');
    expect(refused.body.message).not.toContain('Oil');
    expect([s.state.count.status, s.state.stock.p1.stockQty, s.state.stock.p2.stockQty, s.state.audits.length]).toEqual(['OPEN', moved, 5, 0]);
    expect((await s.read()).items.map((i) => [i.id, i.stockState, i.currentQty, i.countedQty])).toEqual([['i1', 'CHANGED', moved, 8], ['i2', 'SAME', 5, 4]]);

    const again = await s.line('i1', { countedQty: moved - 1, systemQty: moved });
    expect(again.body.item).toMatchObject({ systemQty: moved, countedQty: moved - 1, discrepancy: -1 });
    expect(s.state.audits.at(-1)).toMatchObject({
        action: 'RETAIL_STOCK_LINE_RECOUNTED', targetId: 'c1', actorName: 'ama',
        metadata: { itemId: 'i1', systemQty: { before: 10, after: moved }, countedQty: { before: 8, after: moved - 1 } },
    });
    expect((await s.reconcile()).status).toBe(200);
    expect([s.state.stock.p1.stockQty, s.state.stock.p2.stockQty]).toEqual([moved - 1, 4]);
});

test('a count taken between a sale and a delivery that cancel out is refused, not applied', async () => {
    const s = shop();
    s.state.stock.p1.stockQty = 8; // sold 2 before this line was counted
    const refused = await s.line('i1', { countedQty: 8 });
    expect([refused.status, refused.body.code]).toEqual([409, 'STOCK_COUNT_CHANGED']);
    s.state.stock.p1.stockQty = 10; // 2 delivered
    expect((await s.reconcile()).status).toBe(200);
    expect(s.state.stock.p1.stockQty).toBe(10);
});

test('the figure a person was shown must be the one the product has', async () => {
    const s = shop();
    s.state.stock.p1.stockQty = 7;
    expect((await s.line('i1', { countedQty: 9, systemQty: 9 })).body.code).toBe('STOCK_COUNT_CHANGED');
    expect(s.state.items[0]).toMatchObject({ systemQty: 10, countedQty: null });
    expect(s.state.audits).toEqual([]);
});

test('a product no longer tracked, or gone, is never written and can be taken out of the count', async () => {
    const s = shop();
    s.state.items[1].systemQty = 0; s.state.stock.p2.stockQty = 0;
    await s.line('i1', { countedQty: 8 });
    await s.line('i2', { countedQty: 3 });
    s.state.stock.p2.stockQty = null;
    expect((await s.reconcile()).body.code).toBe('STOCK_COUNT_CHANGED');
    expect(s.state.stock.p2.stockQty).toBeNull();
    expect((await s.line('i2', { countedQty: 3 })).body.code).toBe('STOCK_COUNT_NOT_TRACKED');
    expect((await s.read()).items[1]).toMatchObject({ stockState: 'NOT_TRACKED', currentQty: null });

    delete s.state.stock.p2;
    const gone = await s.reconcile();
    expect(gone.status).toBe(400);
    expect(gone.body.message).toMatch(/no stock changes applied/);
    expect([s.state.count.status, s.state.stock.p1.stockQty]).toEqual(['OPEN', 10]);
    expect((await s.line('i2', { countedQty: 3 })).body.code).toBe('STOCK_COUNT_PRODUCT_MISSING');
    expect((await s.read()).items[1].stockState).toBe('MISSING');

    expect((await s.line('i2', { countedQty: null })).body.item).toMatchObject({ countedQty: null, discrepancy: null });
    expect((await s.reconcile()).status).toBe(200);
    expect(s.state.stock.p1.stockQty).toBe(8);
});

test('stock does not move without its record', async () => {
    const s = shop({ auditFails: true });
    await s.line('i1', { countedQty: 8 });
    expect((await s.reconcile()).status).toBe(400);
    expect([s.state.count.status, s.state.stock.p1.stockQty]).toEqual(['OPEN', 10]);
});

test('another business finds no count, and a closed one takes no more figures', async () => {
    const s = shop();
    await s.line('i1', { countedQty: 8 });
    expect((await s.line('i1', { countedQty: 1 }, { business: 'bp-2' })).status).toBe(404);
    expect((await s.reconcile({ business: 'bp-2' })).status).toBe(404);
    expect((await s.reconcile()).status).toBe(200);
    const late = await s.line('i1', { countedQty: 1, systemQty: 8 });
    expect(late.status).toBe(400);
    expect(late.body.message).toContain('already been reconciled');
    expect((await s.read()).items[0]).not.toHaveProperty('stockState');
});

test.each([[{ countedQty: -1 }], [{ countedQty: 2.5 }], [{ countedQty: '7x' }], [{ countedQty: 1_000_001 }], [{ countedQty: 4, systemQty: -2 }]])('refuses %j', async (body) => {
    const s = shop();
    expect((await s.line('i1', body)).body.code).toBe('INVALID_STOCK_COUNT');
    expect(s.state.items[0].countedQty).toBeNull();
});

test.each(['edit', 'add', 'clear'])('a second worker can %s a count, but the old review cannot apply it', async (change) => {
    const s = shop();
    await s.line('i1', { countedQty: 8 });
    const expectedLines = [{ id: 'i1', systemQty: 10, countedQty: 8 }];
    await s.line(change === 'add' ? 'i2' : 'i1', { countedQty: change === 'clear' ? null : 0 });
    const res = await s.reconcile({ body: { expectedLines } });
    expect([res.status, res.body.code]).toEqual([409, 'STOCK_COUNT_REVIEW_CHANGED']);
    expect(s.state.count.status).toBe('OPEN');
    expect(s.state.audits).toHaveLength(0);
    expect([s.state.stock.p1.stockQty, s.state.stock.p2.stockQty]).toEqual([10, 5]);
});

test('a matching review includes zero and accepts any line order', async () => {
    const s = shop();
    await s.line('i1', { countedQty: 0 });
    await s.line('i2', { countedQty: 5 });
    const first = { id: 'i1', systemQty: 10, countedQty: 0 };
    const second = { id: 'i2', systemQty: 5, countedQty: 5 };
    for (const expectedLines of [null, [first, first], [first, {...second, systemQty: 2}]]) {
        expect((await s.reconcile({ body: { expectedLines } })).status).toBe(409);
    }
    expect((await s.reconcile({ body: { expectedLines: [second, first] } })).status).toBe(200);
    expect(s.state.stock.p1.stockQty).toBe(0);
});

test('removing a missing line cannot erase a newer count', async () => {
    const s = shop();
    await s.line('i1', { countedQty: 7 });
    const res = await s.line('i1', { countedQty: null, expectedCountedQty: 8 });
    expect(res.status).toBe(409);
    expect(s.state.items[0].countedQty).toBe(7);
});

test('a previously empty shelf count cannot overwrite a recorded zero', async () => {
    const s = shop();
    expect((await s.line('i1', { countedQty: 0, expectedCountedQty: null })).status).toBe(200);
    expect((await s.line('i1', { countedQty: 9, expectedCountedQty: null })).status).toBe(409);
    expect(s.state.items[0].countedQty).toBe(0);
    expect((await s.line('i1', { countedQty: 9, expectedCountedQty: 0 })).status).toBe(200);
    expect(s.state.items[0].countedQty).toBe(9);
});
