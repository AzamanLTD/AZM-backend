/**
 * Stock looked after from a phone, on real PostgreSQL through the real router:
 * a delivery that came short, what an open order and an open count say about
 * their products, who a shop buys from, and refusals in words.
 */
const { peopleWorld } = require('./helpers/peopleWorld');

const url = process.env.TEST_DATABASE_URL;
if (!url) console.warn('[stock-phone] TEST_DATABASE_URL not set — skipping.');
const run = url ? describe : describe.skip;

run('stock looked after from a phone (real PostgreSQL)', () => {
    const w = peopleWorld('stockphone');
    beforeAll(w.start);
    beforeEach(w.clean);
    afterAll(w.stop);

    let made = 0;
    const shop = async () => {
        const { owner, biz } = await w.business('RETAIL');
        const supplier = await w.db.supplier.create({ data: { businessProfileId: biz.id, name: 'Makola Traders' } });
        const product = (name, more = {}) => w.db.businessProduct.create({
            data: { businessProfileId: biz.id, name, slug: `stockphone-${Date.now()}-${made += 1}`, priceUsdc: 1, stockQty: 4, imageUrls: ['https://example.com/a.jpg'], ...more },
        });
        const order = async (items) => (await w.call(owner, 'post', '/retail/purchase-orders', { supplierId: supplier.id, items })).body.purchaseOrder;
        const receive = (po, body = {}, who = owner) => w.call(who, 'patch', `/retail/purchase-orders/${po.id}`, { status: 'RECEIVED', ...body });
        const stock = async (p) => (await w.db.businessProduct.findUnique({ where: { id: p.id } })).stockQty;
        const lineOf = (po, p) => po.items.find((i) => i.productId === p.id).id;
        return { owner, biz, supplier, product, order, receive, stock, lineOf };
    };
    const item = (p, quantity, more = {}) => ({ productId: p.id, productName: p.name, quantity, unitCostGhs: '10.00', ...more });

    async function revokeWhileQueued(worker, update, hold) {
        let pending;
        await w.db.$transaction(async tx => {
            await hold(tx);
            pending = Promise.resolve(update());
            const deadline = Date.now() + 6000;
            for (;;) {
                const [state] = await tx.$queryRaw`
                    SELECT EXISTS (
                        SELECT 1 FROM pg_locks
                        WHERE NOT granted AND pg_backend_pid() = ANY(pg_blocking_pids(pid))
                    ) AS blocked`;
                if (state.blocked) break;
                if (Date.now() > deadline) throw new Error('The stock write did not wait for its document.');
                await new Promise(resolve => setTimeout(resolve, 15));
            }
            await tx.businessEmployee.update({ where: { id: worker.row.id }, data: { permissions: ['retail.view'] } });
        }, { timeout: 10000 });
        expect(await pending).toMatchObject({ status: 403, body: { code: 'WORK_ACCESS_CHANGED' } });
    }

    test.each(['clear', 'recount', 'reconcile'])('a queued %s cannot change a count after permission loss', async action => {
        const s = await shop();
        const p = await s.product('Flour');
        const worker = await w.staff(s.biz, 'MANAGER', { permissions: ['retail.manage', 'retail.view'] });
        const { stockCount } = (await w.call(s.owner, 'post', '/retail/stock-counts', {})).body;
        const line = stockCount.items.find(item => item.productId === p.id);
        const path = `/retail/stock-counts/${stockCount.id}`;
        const edit = countedQty => w.call(worker, 'patch', `${path}/items/${line.id}`, { countedQty });
        expect((await edit(7)).status).toBe(200);
        const update = () => action === 'reconcile' ? w.call(worker, 'post', `${path}/reconcile`, {}) : edit(action === 'clear' ? null : 9);
        const read = () => w.db.stockCount.findUnique({ where: { id: stockCount.id }, include: { items: true } });
        const before = await read();
        await revokeWhileQueued(worker, update, tx => tx.$queryRaw`SELECT id FROM "StockCount" WHERE id = ${stockCount.id} FOR UPDATE`);
        expect(await read()).toEqual(before);
        expect(await s.stock(p)).toBe(4);
    }, 20000);

    test.each(['RECEIVED', 'CANCELLED'])('a queued %s change rolls back when stock management is revoked', async (status) => {
        const s = await shop();
        const p = await s.product('Coffee');
        const worker = await w.staff(s.biz, 'MANAGER', { permissions: ['retail.manage', 'retail.view'] });
        const po = await s.order([item(p, 5)]);
        const path = `/retail/purchase-orders/${po.id}`;
        const update = () => w.call(worker, 'patch', path, { status });
        await revokeWhileQueued(worker, update, tx => tx.$queryRaw`SELECT id FROM "PurchaseOrder" WHERE id = ${po.id} FOR UPDATE`);
        expect((await update()).status).toBe(403);
        expect(await s.stock(p)).toBe(4);
        expect(await w.db.purchaseOrder.findUnique({ where: { id: po.id } })).toMatchObject({
            status: 'SUBMITTED', receivedDate: null,
        });
        // An authorized member can still finish the untouched order exactly once.
        expect((await s.receive(po)).status).toBe(200);
        expect(await s.stock(p)).toBe(9);
    }, 20000);

    test('older open pages break ties by ID, skip closed orders and survive receiving the last visible order', async () => {
        const s = await shop();
        const createdAt = new Date();
        await w.db.purchaseOrder.createMany({ data: Array.from({ length: 203 }, (_, i) => ({
            businessProfileId: s.biz.id, supplierId: s.supplier.id, createdById: s.owner.id,
            status: i === 1 ? 'CANCELLED' : i === 2 ? 'RECEIVED' : i % 2 ? 'SUBMITTED' : 'DRAFT',
            id: 'open-' + String(i).padStart(3, '0'), poNumber: 'same-time-' + i, createdAt,
        })) });
        const read = async (key) => {
            const response = await w.call(s.owner, 'get', '/retail/purchase-orders' + (key ? '?openBefore=' + key : ''));
            expect(response.status).toBe(200);
            return response.body;
        };
        const first = await read();
        expect(first.olderOpenCursor).toBe('open-103');
        await w.db.purchaseOrder.update({ where: { id: first.olderOpenCursor }, data: { status: 'RECEIVED' } });
        const second = await read(first.olderOpenCursor);
        expect(second.purchaseOrders).toHaveLength(100);
        expect(second.olderOpenCursor).toBe('open-003');
        const last = await read(second.olderOpenCursor);
        expect(last.purchaseOrders.map(o => o.id)).toEqual(['open-000']);
        expect(last.olderOpenCursor).toBeNull();
        expect(new Set([...first.purchaseOrders, ...second.purchaseOrders, ...last.purchaseOrders].map(o => o.id)).size).toBe(201);
    });

    test('an older open pack order still counts after a hundred newer orders', async () => {
        const s = await shop();
        const rice = await s.product('Rice');
        const older = await s.order([item(rice, 4, { unitsPerPack: 6 })]);
        await w.db.purchaseOrderItem.update({ where: { id: older.items[0].id }, data: { receivedQty: 1 } });
        await w.db.purchaseOrder.createMany({ data: Array.from({ length: 100 }, (_, i) => ({
            businessProfileId: s.biz.id, supplierId: s.supplier.id, createdById: s.owner.id,
            status: 'RECEIVED', poNumber: 'received-' + i, createdAt: new Date(Date.now() + 1000),
        })) });
        const other = await shop();
        await other.order([item(await other.product('Rice'), 7)]);
        const answer = await w.call(s.owner, 'get', '/retail/purchase-orders');
        expect(answer.body.purchaseOrders).toHaveLength(100);
        expect(answer.body.purchaseOrders.some(order => order.id === older.id)).toBe(false);
        expect(answer.body.olderOpenCursor).toBe(answer.body.purchaseOrders.at(-1).id);
        const open = await w.call(s.owner, 'get', '/retail/purchase-orders?openBefore=' + answer.body.olderOpenCursor);
        expect(open.body.purchaseOrders.map(o => o.id)).toEqual([older.id]);
        expect(open.body.purchaseOrders[0].items[0]).toMatchObject({ productId: rice.id, receivedQty: 1, unitsPerPack: 6 });
        expect(open.body.olderOpenCursor).toBeNull();
        expect(open.body).not.toHaveProperty('incomingUnits');
        expect(open.body).not.toHaveProperty('submittedUnits');
        for (const key of ['', 'missing', answer.body.olderOpenCursor, 'a&openBefore=b']) {
            const denied = await w.call(other.owner, 'get', '/retail/purchase-orders?openBefore=' + key);
            expect(denied.status).toBe(400);
            expect(denied.body).not.toHaveProperty('purchaseOrders');
        }
        expect(answer.body.incomingUnits).toEqual({ [rice.id]: 18 });
        expect(answer.body.submittedUnits).toEqual({ [rice.id]: 18 });

        const salt = await s.product('Salt');
        const draft = await s.order([item(rice, 2, { unitsPerPack: 5 }), item(salt, 3)]);
        await w.db.purchaseOrder.update({ where: { id: draft.id }, data: { status: 'DRAFT' } });
        const mixed = await w.call(s.owner, 'get', '/retail/purchase-orders');
        expect(mixed.body.incomingUnits).toEqual({ [rice.id]: 28, [salt.id]: 3 });
        expect(mixed.body.submittedUnits).toEqual({ [rice.id]: 18, [salt.id]: 0 });

        await w.db.purchaseOrderItem.update({ where: { id: older.items[0].id }, data: { receivedQty: 5 } });
        const invalid = await w.call(s.owner, 'get', '/retail/purchase-orders');
        expect(invalid.status).toBe(200);
        expect(invalid.body).not.toHaveProperty('incomingUnits');
        expect(invalid.body).not.toHaveProperty('submittedUnits');
    });

    test('a short delivery puts on the shelf only what came, and says so in the history', async () => {
        const s = await shop();
        const [rice, oil, salt] = [await s.product('Rice'), await s.product('Oil'), await s.product('Salt')];
        const po = await s.order([item(rice, 5, { unitsPerPack: 24 }), item(oil, 6), item(salt, 3)]);
        const res = await s.receive(po, { came: { [s.lineOf(po, rice)]: 4, [s.lineOf(po, salt)]: 0 } });
        expect(res.status).toBe(200);
        expect([await s.stock(rice), await s.stock(oil), await s.stock(salt)]).toEqual([100, 10, 4]);
        const kept = Object.fromEntries(res.body.purchaseOrder.items.map((i) => [i.productName, [i.quantity, i.receivedQty]]));
        expect(kept).toEqual({ Rice: [5, 4], Oil: [6, 6], Salt: [3, 0] });
        const [move] = (await w.call(s.owner, 'get', '/retail/stock-movements?type=RECEIPT')).body.movements;
        expect(move.lineCount).toBe(2);
        expect(move.lines.map((l) => [l.name, l.change, l.before, l.after, l.packs]).sort()).toEqual([
            ['Oil', 6, 4, 10, null], ['Rice', 96, 4, 100, { count: 4, size: 24 }],
        ]);
        expect((await s.receive(po)).status).toBe(400);
        expect(await s.stock(rice)).toBe(100);
    });

    test('a delivery that cannot be right changes nothing, and the order stays open', async () => {
        const s = await shop();
        const rice = await s.product('Rice');
        const po = await s.order([item(rice, 5)]);
        const id = s.lineOf(po, rice);
        for (const came of [{ [id]: 6 }, { [id]: -1 }, { [id]: 1.5 }, { [id]: '3' }, { somebody: 1 }, [5], 'all']) {
            const res = await s.receive(po, { came });
            expect([JSON.stringify(came), res.status, res.body.code]).toEqual([JSON.stringify(came), 400, 'INVALID_DELIVERY']);
        }
        const none = await s.receive(po, { came: { [id]: 0 } });
        expect([none.status, none.body.code]).toEqual([400, 'NOTHING_CAME']);
        expect(await s.stock(rice)).toBe(4);
        expect((await w.db.purchaseOrder.findUnique({ where: { id: po.id } })).status).toBe('SUBMITTED');
        expect((await s.receive(po)).status).toBe(200);
        expect(await s.stock(rice)).toBe(9);
    });

    test('the sizes of what came add up to what came, not to what was ordered', async () => {
        const s = await shop();
        const tee = await s.product('Tee', { stockQty: 3, variants: [{ name: 'S' }, { name: 'M' }], sizeStock: { group: 'Size', left: { S: 1, M: 2 } } });
        const po = await s.order([item(tee, 5)]);
        const id = s.lineOf(po, tee);
        const [seen] = (await w.call(s.owner, 'get', '/retail/purchase-orders')).body.purchaseOrders;
        expect(seen.items[0]).toMatchObject({ sizes: ['S', 'M'], photoUrl: 'https://example.com/a.jpg' });
        const wrong = await s.receive(po, { came: { [id]: 4 }, sizes: { [id]: { S: 3, M: 2 } } });
        expect([wrong.status, wrong.body.code]).toEqual([409, 'SIZES_REQUIRED']);
        expect((await s.receive(po, { came: { [id]: 4 }, sizes: { [id]: { S: 3, M: 1 } } })).status).toBe(200);
        const row = await w.db.businessProduct.findUnique({ where: { id: tee.id } });
        expect([row.stockQty, row.sizeStock.left]).toEqual([7, { S: 4, M: 3 }]);
    });

    test('an open count names its products', async () => {
        const s = await shop();
        await s.product('Rice');
        await w.call(s.owner, 'post', '/retail/stock-counts', {});
        const [count] = (await w.call(s.owner, 'get', '/retail/stock-counts')).body.stockCounts;
        expect(count.items).toEqual([expect.objectContaining({ name: 'Rice', photoUrl: 'https://example.com/a.jpg', currentQty: 4, stockState: 'SAME' })]);
    });

    test('a supplier: only their details, in words, and one with orders is hidden, not removed', async () => {
        const s = await shop();
        const other = await shop();
        const add = (body) => w.call(s.owner, 'post', '/retail/suppliers', body);
        const change = (id, body, who = s.owner) => w.call(who, 'patch', `/retail/suppliers/${id}`, body);
        const remove = (id, who = s.owner) => w.call(who, 'delete', `/retail/suppliers/${id}`);

        const { supplier } = (await add({ name: '  Ama Cloth ', phone: '0244000111', email: '', businessProfileId: other.biz.id })).body;
        expect(supplier).toMatchObject({ name: 'Ama Cloth', phone: '0244000111', email: null, businessProfileId: s.biz.id });
        for (const body of [{}, { name: '   ' }, { name: 5 }, { name: 'x'.repeat(201) }]) {
            const res = await add(body);
            expect(res.status).toBe(400);
            expect(res.body.message).not.toMatch(/prisma|invocation/i);
        }
        expect((await change(supplier.id, { name: '' })).status).toBe(400);
        expect((await change(supplier.id, { notes: 'Pays on Friday' })).body.supplier).toMatchObject({ name: 'Ama Cloth', notes: 'Pays on Friday' });

        const stranger = await change(supplier.id, { name: 'Mine now' }, other.owner);
        expect([stranger.status, stranger.body.message]).toEqual([404, 'It is not here any more.']);
        expect((await remove(supplier.id, other.owner)).status).toBe(404);

        await s.order([item(await s.product('Rice'), 1)]);
        const kept = await remove(s.supplier.id);
        expect([kept.status, kept.body.code]).toEqual([409, 'SUPPLIER_HAS_ORDERS']);
        expect((await change(s.supplier.id, { isActive: false })).body.supplier.isActive).toBe(false);
        expect((await remove(supplier.id)).status).toBe(200);
        expect((await remove(supplier.id)).status).toBe(404);
    });
});
