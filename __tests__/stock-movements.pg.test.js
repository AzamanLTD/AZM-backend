// __tests__/stock-movements.pg.test.js
// =============================================================================
// Stock moves once and is written down once (real PostgreSQL, real routes).
//   1. A till sale takes stock once; the same sale sent again takes nothing
//      and adds no movement.
//   2. An app order takes stock once through the reservation trigger; paying
//      and handing over take no more; cancelling before that puts it back once.
//   3. A receipt adds its units once, records who and the figures, and leaves
//      an uncounted product uncounted.
//   4. A cancelled purchase order cannot be received, nor a received one
//      reopened.
//   5. A count and a correction record before and after; the same figure
//      typed again records nothing.
//   6. The history is one business's own, needs retail.view, pages without a
//      gap or a repeat, and carries no money or customer.
// =============================================================================
const request = require('supertest');
const express = require('express');

jest.mock('../middleware/authMiddleware', () => ({
    protect: (req, _res, next) => { req.user = global.__STOCK_USER__; next(); },
    adminOnly: (_req, _res, next) => next(),
}));
jest.mock('../middleware/banGuardMiddleware', () => {
    const actual = jest.requireActual('../middleware/banGuardMiddleware');
    return { ...actual, protectActive: (_req, _res, next) => next() };
});

const { PrismaClient } = require('@prisma/client');
const { seedBusiness, seedUser } = require('./helpers/factories');

const url = process.env.TEST_DATABASE_URL;
const run = url ? describe : describe.skip;

run('shop stock movements (PostgreSQL)', () => {
    jest.setTimeout(60000);
    const businessOSRoutes = require('../routes/businessOSRoutes');
    const { PosOrderService } = require('../services/businessOS/posOrderService');
    const priceService = require('../services/businessPriceService');
    let db; let app; let A; let B; let supplier; let seq = 0;

    const as = (user) => { global.__STOCK_USER__ = { id: user.id, username: user.username }; };
    const api = (method, path, body) => request(app)[method](`/api/business-os/retail${path}`).send(body);
    const history = async (query = '') => {
        const res = await api('get', `/stock-movements${query}`);
        expect([res.status, res.body.message]).toEqual([200, undefined]);
        return res.body;
    };
    const stockOf = async (id) => (await db.businessProduct.findUnique({ where: { id }, select: { stockQty: true } })).stockQty;
    const addProduct = async (biz, owner, stockQty) => {
        seq += 1;
        const p = await db.businessProduct.create({ data: { businessProfileId: biz.id, name: `Rice ${seq}`, slug: `stock-mv-${Date.now()}-${seq}`, stockQty, imageUrls: ['https://res.cloudinary.com/x/rice.jpg'] } });
        await db.$transaction((tx) => priceService.setPrice(tx, { businessProductId: p.id, amountGhs: '20.00', confirmedByType: 'BUSINESS', confirmedById: String(owner.id) }));
        return p;
    };
    const appOrder = (customer, product, quantity) => {
        const unitPriceGhs = 20;
        const total = (unitPriceGhs * quantity).toFixed(2);
        return db.businessOrder.create({ data: {
            businessProfileId: A.biz.id, customerId: customer.id, status: 'AWAITING_PAYMENT', orderRef: `ORD-MV-${Date.now()}-${++seq}`,
            title: 'Rice', currency: 'GHS', amountGhs: total,
            items: { create: [{ productId: product.id, name: product.name, quantity, unitPriceGhs: unitPriceGhs.toFixed(2), lineTotalGhs: total }] },
        } });
    };
    const makePO = async (items) => (await api('post', '/purchase-orders', { supplierId: supplier.id, items })).body.purchaseOrder;
    const setPO = (id, status) => api('patch', `/purchase-orders/${id}`, { status });

    beforeAll(async () => {
        db = new PrismaClient();
        await db.$executeRawUnsafe('INSERT INTO "GlobalSettings" ("id", "updatedAt", "posCashTillEnabled") VALUES (1, now(), true) ON CONFLICT ("id") DO UPDATE SET "posCashTillEnabled" = true');
        app = express();
        app.use(express.json());
        app.set('prisma', db);
        app.use('/api/business-os', businessOSRoutes);
    });
    beforeEach(async () => {
        A = await seedBusiness(db); B = await seedBusiness(db); as(A.owner);
        supplier = await db.supplier.create({ data: { businessProfileId: A.biz.id, name: 'Makola Wholesale' } });
    });
    afterEach(async () => {
        global.__STOCK_USER__ = null;
        const mine = { businessProfileId: { in: [A.biz.id, B.biz.id] } };
        await db.businessOrder.deleteMany({ where: mine });
        await db.businessLedgerEntry.deleteMany({ where: mine });
        await db.purchaseOrder.deleteMany({ where: mine });
        await db.stockCount.deleteMany({ where: mine });
        await db.supplier.deleteMany({ where: mine });
        await db.businessProduct.deleteMany({ where: mine });
    });
    afterAll(async () => {
        await db.$executeRawUnsafe('UPDATE "GlobalSettings" SET "posCashTillEnabled" = false WHERE id = 1');
        await db.$disconnect();
    });

    test('the shelf separates app commitments, saleable units and inbound packs without double counting', async () => {
        const rice = await addProduct(A.biz, A.owner, 13);
        const buyer = await seedUser(db);
        const first = await appOrder(buyer, rice, 2);
        await appOrder(buyer, rice, 3);
        const line = { productId: rice.id, productName: rice.name, unitCostGhs: '20.00' };
        const po = await makePO([{ ...line, quantity: 4, unitsPerPack: 6 }, { ...line, quantity: 3 }]);
        await db.purchaseOrderItem.update({ where: { id: po.items.find(i => i.unitsPerPack === 6).id }, data: { receivedQty: 1 } });
        const read = async () => (await api('get', '/stock-overview')).body;
        expect(await read()).toEqual({
            success: true, businessProfileId: A.biz.id, nextCursor: null,
            items: [{
                id: rice.id, name: rice.name, sku: null, stockQty: 8, reservedQty: 5, incomingQty: 21,
                draftIncomingQty: 0, undatedIncomingQty: 21, overdueIncomingQty: 0,
            }],
        });
        await db.businessOrder.update({ where: { id: first.id }, data: { deliveredAt: new Date() } });
        expect((await read()).items[0]).toMatchObject({ stockQty: 8, reservedQty: 3, incomingQty: 21 });
        await db.purchaseOrderItem.update({ where: { id: po.items[0].id }, data: { receivedQty: 9 } });
        expect((await read()).items[0]).toMatchObject({
            incomingQty: null, draftIncomingQty: null, undatedIncomingQty: null, overdueIncomingQty: null,
        });
        await setPO(po.id, 'CANCELLED');
        expect((await read()).items[0]).toMatchObject({
            incomingQty: 0, draftIncomingQty: 0, undatedIncomingQty: 0, overdueIncomingQty: 0,
        });
    });

    test('only outstanding submitted units can be late or undated, with the whole Ghana due day still on time', async () => {
        const rice = await addProduct(A.biz, A.owner, 13);
        const today = new Date();
        today.setUTCHours(0, 0, 0, 0);
        const past = new Date(today.getTime() - 1);
        const future = new Date(today.getTime() + 86400000);
        const line = (status, expectedDate, quantity, receivedQty = 0, unitsPerPack = null) =>
            db.purchaseOrder.create({ data: {
                businessProfileId: A.biz.id, supplierId: supplier.id, createdById: A.owner.id,
                poNumber: 'arrival-' + (++seq), status, expectedDate,
                items: { create: { productId: rice.id, productName: rice.name, quantity, receivedQty, unitsPerPack } },
            } });
        await line('SUBMITTED', past, 4, 1, 6);
        await line('SUBMITTED', past, 3, 1); // Older lines count singles.
        await line('SUBMITTED', null, 3, 1, 5);
        await line('SUBMITTED', null, 2);
        await line('SUBMITTED', today, 7);
        await line('SUBMITTED', future, 9);
        await line('DRAFT', past, 2, 0, 6);
        await line('DRAFT', null, 1);
        await line('CANCELLED', past, 40);
        await line('RECEIVED', past, 50, 1);
        const answer = await api('get', '/stock-overview').expect(200);
        expect(answer.body.items[0]).toMatchObject({
            id: rice.id, stockQty: 13, incomingQty: 61,
            draftIncomingQty: 13, undatedIncomingQty: 12, overdueIncomingQty: 20,
        });
    });

    test('stock search is literal and scoped, keeps equal names and never includes untracked or inactive items', async () => {
        const a = await addProduct(A.biz, A.owner, 0);
        const b = await addProduct(A.biz, A.owner, 11);
        const inactive = await addProduct(A.biz, A.owner, 6);
        await addProduct(B.biz, B.owner, 12);
        await addProduct(A.biz, A.owner, null);
        await db.businessProduct.update({ where: { id: inactive.id }, data: { isActive: false } });
        await db.businessProduct.update({ where: { id: a.id }, data: { name: b.name, sku: 'X_55%', barcode: '0174132' } });
        const read = query => api('get', '/stock-overview' + query);
        const first = (await read('?limit=1')).body;
        expect(first.items).toHaveLength(1);
        const cursor = first.nextCursor;
        expect(cursor).toEqual(expect.any(String));
        const second = (await read('?limit=1&cursor=' + cursor)).body;
        expect(second.nextCursor).toBeNull();
        expect([first.items[0].id, second.items[0].id]).toEqual([a.id, b.id].sort());
        expect((await read('?q=rice')).body.items).toHaveLength(2);
        for (const q of ['0174132', 'x_55', '%25']) {
            expect((await read('?q=' + q)).body.items).toEqual([expect.objectContaining({ id: a.id, stockQty: 0 })]);
        }
        for (const query of ['?limit=0', '?limit=51', '?cursor=bad', '?q=rice&cursor=' + cursor]) {
            expect((await read(query)).status).toBe(400);
        }
        as(B.owner);
        expect((await read('?cursor=' + cursor)).status).toBe(400);
        const cashier = await seedUser(db);
        await db.businessEmployee.create({ data: { businessProfileId: A.biz.id, userId: cashier.id, role: 'STAFF', permissions: ['orders.view'], status: 'ACTIVE' } });
        as(cashier);
        expect((await read('')).status).toBe(403);
    });

    test('1. a till sale takes stock once, and a repeat of it takes nothing', async () => {
        const counted = await addProduct(A.biz, A.owner, 10);
        const uncounted = await addProduct(A.biz, A.owner, null);
        const sell = () => new PosOrderService(db).createOrder({
            businessProfileId: A.biz.id, actorId: A.owner.id, paymentMethod: 'CASH', cashGiven: '100.00', idempotencyKey: `mv-${counted.id}`,
            items: [{ productId: counted.id, quantity: 3 }, { productId: uncounted.id, quantity: 1 }],
        });
        expect((await sell()).duplicate).toBe(false);
        expect((await sell()).duplicate).toBe(true);
        expect(await stockOf(counted.id)).toBe(7);
        expect(await stockOf(uncounted.id)).toBeNull();
        const { movements } = await history();
        expect(movements).toHaveLength(1);
        expect(movements[0]).toMatchObject({ kind: 'SALE_TILL', held: false, lineCount: 2 });
        const byProduct = new Map(movements[0].lines.map((l) => [l.productId, l]));
        expect(byProduct.get(counted.id)).toMatchObject({ change: -3, effect: 'APPLIED', photoUrl: 'https://res.cloudinary.com/x/rice.jpg' });
        expect(byProduct.get(uncounted.id)).toMatchObject({ change: -1, effect: 'NOT_TRACKED' });
    });

    test('2. an app order takes stock once; only one that ends before hand-over gives it back, once', async () => {
        const p = await addProduct(A.biz, A.owner, 10);
        const buyer = await seedUser(db);
        const kept = await appOrder(buyer, p, 2);
        expect(await stockOf(p.id)).toBe(8);
        expect((await history()).movements[0]).toMatchObject({ kind: 'SALE_APP', held: true, lines: [{ change: -2, effect: 'APPLIED' }] });
        await db.businessOrder.update({ where: { id: kept.id }, data: { status: 'PAID' } });
        await db.businessOrder.update({ where: { id: kept.id }, data: { status: 'DELIVERED', deliveredAt: new Date() } });
        expect(await stockOf(p.id)).toBe(8);
        await db.businessOrder.update({ where: { id: kept.id }, data: { status: 'REFUNDED' } });
        expect(await stockOf(p.id)).toBe(8);

        const dropped = await appOrder(buyer, p, 5);
        expect(await stockOf(p.id)).toBe(3);
        await db.businessOrder.update({ where: { id: dropped.id }, data: { status: 'CANCELLED', cancelledAt: new Date() } });
        await db.businessOrder.update({ where: { id: dropped.id }, data: { status: 'CANCELLED' } });
        expect(await stockOf(p.id)).toBe(8);

        const { movements } = await history('?type=SALE');
        expect(movements.map((m) => [m.kind, m.ref, m.lines[0].change]).sort()).toEqual([
            ['ORDER_RETURN', dropped.orderRef, 5], ['SALE_APP', dropped.orderRef, -5], ['SALE_APP', kept.orderRef, -2],
        ].sort());
        expect(JSON.stringify(movements)).not.toMatch(new RegExp(`${buyer.username}|40\\.00|100\\.00|customer`, 'i'));
    });

    test('3. a receipt adds its units once and says who, before and after', async () => {
        const counted = await addProduct(A.biz, A.owner, 4);
        const uncounted = await addProduct(A.biz, A.owner, null);
        const cost = { unitCostGhs: '10.00' };
        const po = await makePO([
            { productId: counted.id, productName: counted.name, quantity: 24, ...cost },
            { productId: counted.id, productName: counted.name, quantity: 6, ...cost },
            { productId: uncounted.id, productName: uncounted.name, quantity: 12, ...cost },
            { productName: 'Paper bags', quantity: 100, ...cost },
        ]);
        expect((await setPO(po.id, 'RECEIVED')).status).toBe(200);
        const again = await setPO(po.id, 'RECEIVED');
        expect([again.status, again.body.message]).toEqual([400, 'Purchase order already received.']);
        expect(await stockOf(counted.id)).toBe(34);
        expect(await stockOf(uncounted.id)).toBeNull();
        const { movements } = await history('?type=RECEIPT');
        expect(movements).toHaveLength(1);
        expect(movements[0]).toMatchObject({ kind: 'RECEIPT', ref: po.poNumber, supplier: 'Makola Wholesale', by: A.owner.username, lineCount: 4 });
        const lines = movements[0].lines;
        expect(lines.filter((l) => l.productId === counted.id).map((l) => l.change).sort()).toEqual([24, 6]);
        expect(Math.max(...lines.map((l) => l.after ?? 0))).toBe(34);
        expect(lines.find((l) => l.change === 12).effect).toBe('NOT_TRACKED');
        expect(lines.find((l) => l.change === 100).effect).toBe('NOT_LINKED');
    });

    test('3b. a receipt ordered in packs adds packs x units, once, and the history agrees', async () => {
        const p = await addProduct(A.biz, A.owner, 4);
        const line = { productId: p.id, productName: p.name, unitCostGhs: '100.00' };
        const po = await makePO([{ ...line, quantity: 5, unitsPerPack: 24 }]);
        expect(po.items[0]).toMatchObject({ quantity: 5, unitsPerPack: 24 });
        expect(Number(po.totalCostGhs)).toBe(500);
        expect((await setPO(po.id, 'RECEIVED')).status).toBe(200);
        expect((await setPO(po.id, 'RECEIVED')).status).toBe(400);
        expect(await stockOf(p.id)).toBe(124);
        const { movements } = await history('?type=RECEIPT');
        expect(movements).toHaveLength(1);
        expect(movements[0].lines[0]).toMatchObject({ change: 120, before: 4, after: 124, packs: { count: 5, size: 24 }, effect: 'APPLIED' });
        const bad = await api('post', '/purchase-orders', { supplierId: supplier.id, items: [{ ...line, quantity: 5, unitsPerPack: 1 }] });
        expect([bad.status, bad.body.code]).toEqual([400, 'INVALID_PO_PACK']);
    });

    const outletFor = biz => db.businessLocation.create({ data: {
        businessProfileId: biz.id, label: 'Osu', address: 'Main Street',
    } });

    test('serials use unpacked units, retain their receipt and cannot be looked up by another shop', async () => {
        const outlet = await outletFor(A.biz);
        const product = await addProduct(A.biz, A.owner, 0);
        await db.businessProduct.update({ where: { id: product.id }, data: { locationId: outlet.id } });
        const po = await makePO([{ productId: product.id, productName: product.name, unitCostGhs: '10.00', quantity: 2, unitsPerPack: 2 }]);
        const item = po.items[0].id;
        const receive = serialNumbers => api('patch', `/purchase-orders/${po.id}`, {
            status: 'RECEIVED', came: { [item]: 1 }, receiptTrace: { [item]: { locationId: outlet.id, serialNumbers } },
        });
        await receive(['AA']).expect(400);
        await receive(['AA', 'aa']).expect(400);
        expect(await stockOf(product.id)).toBe(0);
        const saved = await receive([' Z-2 ', 'A 01']).expect(200);
        expect(saved.body.receiptTrace[item]).toEqual({ locationId: outlet.id, serialNumbers: ['Z-2', 'A 01'] });
        expect(await stockOf(product.id)).toBe(2);
        await db.businessLocation.update({ where: { id: outlet.id }, data: { label: 'Moved' } });
        const read = serialNumber => api('post', '/serials/lookup', { serialNumber });
        const found = await read(' z-2 ').expect(200);
        expect(found.headers['cache-control']).toContain('no-store');
        expect(found.body).toEqual({ success: true, businessProfileId: A.biz.id, receipt: {
            serialNumber: 'Z-2', poNumber: po.poNumber, productId: product.id, productName: product.name,
            locationId: outlet.id, locationName: 'Osu', receivedAt: saved.body.purchaseOrder.receivedDate,
        } });
        expect((await history('?type=RECEIPT')).movements[0].lines[0].receiptTrace.serialNumbers).toEqual(['Z-2', 'A 01']);
        const audit = await db.auditLog.findFirst({ where: { targetId: po.id, action: 'RETAIL_STOCK_RECEIVED' } });
        expect(audit.metadata.lines[0].receiptTrace.serialCount).toBe(2);
        expect(JSON.stringify(audit.metadata)).not.toContain('Z-2');
        const staffOnly = await require('../services/businessOS/stockMovementService').listStockMovements(db, {
            businessProfileId: A.biz.id, type: 'RECEIPT', allowSerials: false,
        });
        expect(JSON.stringify(staffOnly)).not.toContain('Z-2');
        await read('z').expect(404);
        await read(' ').expect(400);
        as(B.owner);
        await read('Z-2').expect(404);
        await api('post', '/serials/lookup', { serialNumber: 'Z-2', businessProfileId: A.biz.id }).expect(400);
    });

    test('serials on shared or untracked stock and repeated units across lines cannot create evidence', async () => {
        const outlet = await outletFor(A.biz);
        const products = await Promise.all([addProduct(A.biz, A.owner, 1), addProduct(A.biz, A.owner, null)]);
        const ids = products.map(p => p.id);
        const po = await makePO(products.map(p => ({ productId: p.id, productName: p.name, unitCostGhs: '1.00', quantity: 1 })));
        const trace = Object.fromEntries(po.items.map(i => [i.id, { locationId: outlet.id, serialNumbers: ['Shared-1'] }]));
        const save = () => api('patch', `/purchase-orders/${po.id}`, { status: 'RECEIVED', receiptTrace: trace });
        await save().expect(409);
        await db.businessProduct.updateMany({ where: { id: { in: ids } }, data: { locationId: outlet.id } });
        const list = (await api('get', '/purchase-orders')).body.purchaseOrders[0].items;
        expect(list.find(i => i.productId === ids[1]).receiptTrace.serialsAllowed).toBeUndefined();
        await save().expect(409);
        await db.businessProduct.update({ where: { id: ids[1] }, data: { stockQty: 1 } });
        expect((await save().expect(400)).body.code).toBe('INVALID_RECEIPT_TRACE');
        expect(await Promise.all(ids.map(stockOf))).toEqual([1, 1]);
        await api('post', '/serials/lookup', { serialNumber: 'Shared-1' }).expect(404);
    });

    test('two deliveries competing for a serial credit only one and do not hold any serial from the losing order', async () => {
        const outlet = await outletFor(A.biz);
        const orders = [];
        for (let i = 0; i < 2; i++) {
            const p = await addProduct(A.biz, A.owner, 1);
            await db.businessProduct.update({ where: { id: p.id }, data: { locationId: outlet.id } });
            const po = await makePO([{ productId: p.id, productName: p.name, unitCostGhs: '9.00', quantity: 2 }]);
            orders.push({ p, po });
        }
        const receive = (i, code) => {
            const { po } = orders[i];
            const trace = { locationId: outlet.id, serialNumbers: ['item-' + i, code], batches: [{ quantity: 2, batch: 'B' }] };
            return api('patch', `/purchase-orders/${po.id}`, { status: 'RECEIVED', receiptTrace: { [po.items[0].id]: trace } });
        };
        const replies = await Promise.all([receive(0, 'Same'), receive(1, 'same')]);
        expect(replies.map(r => r.status).sort()).toEqual([200, 409]);
        const lost = replies.findIndex(r => r.status === 409);
        expect(replies[lost].body.code).toBe('SERIAL_ALREADY_RECEIVED');
        expect(await stockOf(orders[lost].p.id)).toBe(1);
        expect(await stockOf(orders[1 - lost].p.id)).toBe(3);
        expect((await history('?type=RECEIPT')).movements).toHaveLength(1);
        await api('post', '/serials/lookup', { serialNumber: 'item-' + lost }).expect(404);
        await receive(lost, 'Replacement').expect(200);
        expect(await stockOf(orders[lost].p.id)).toBe(3);
    });

    test('a partial pack receipt keeps its original outlet and splits without rewriting old history', async () => {
        const p = await addProduct(A.biz, A.owner, 4);
        const outlet = await outletFor(A.biz);
        await db.businessProduct.update({ where: { id: p.id }, data: { locationId: outlet.id } });
        const po = await makePO([{ productId: p.id, productName: p.name, unitCostGhs: '10.00', quantity: 4, unitsPerPack: 6 }]);
        const item = po.items[0].id;
        const listed = await api('get', '/purchase-orders');
        expect(listed.body.purchaseOrders[0].items[0].receiptTrace).toEqual({ locationId: outlet.id, locationName: outlet.label, serialsAllowed: true });
        const trace = { locationId: outlet.id, batches: [
            { quantity: 5, batch: 'A-123', bestBefore: '2028-01-02' },
            { quantity: 7, batch: 'B-456' },
        ] };
        const body = { status: 'RECEIVED', came: { [item]: 2 }, receiptTrace: { [item]: trace } };
        const path = `/purchase-orders/${po.id}`;
        const saved = await api('patch', path, body);
        expect([saved.status, saved.body.receiptTrace]).toEqual([200, body.receiptTrace]);
        expect((await api('patch', path, body)).status).toBe(400);
        expect(await stockOf(p.id)).toBe(16);
        await db.businessLocation.update({ where: { id: outlet.id }, data: { label: 'Renamed' } });
        const { movements } = await history('?type=RECEIPT');
        expect(movements[0].lines[0]).toMatchObject({
            change: 12, receiptTrace: { ...trace, locationName: 'Osu', supplierId: supplier.id },
        });
    });

    test('an outlet assignment cannot use legacy grants for business-wide receipts even with default scoping off', async () => {
        const businessProfileId = A.biz.id;
        const product = await addProduct(A.biz, A.owner, 4);
        const items = [{ productId: product.id, productName: product.name, quantity: 3, unitCostGhs: '2.00' }];
        const pending = await makePO(items);
        const { stockCount } = (await api('post', '/stock-counts', {})).body;
        const line = stockCount.items.find(i => i.productId === product.id);
        const edit = () => api('patch', `/stock-counts/${stockCount.id}/items/${line.id}`, { countedQty: 4 });
        const close = () => api('post', `/stock-counts/${stockCount.id}/reconcile`);
        const outlet = await outletFor(A.biz);
        const clerk = await seedUser(db);
        const permissions = ['retail.view', 'retail.manage'];
        const employee = await db.businessEmployee.create({ data: {
            userId: clerk.id, businessProfileId, role: 'STAFF', status: 'ACTIVE', permissions,
        } });
        const role = await db.businessRole.create({ data: {
            businessProfileId, key: 'GOODS', label: 'Goods received', permissions,
        } });
        const previous = process.env.ACCESS_OUTLET_SCOPING;
        try {
            process.env.ACCESS_OUTLET_SCOPING = 'off';
            const grant = await db.employeeRoleAssignment.create({ data: {
                businessProfileId, employeeId: employee.id, roleId: role.id, locationId: outlet.id,
            } });
            as(clerk);
            await api('post', '/serials/lookup', { serialNumber: 'branch-only' }).expect(403);
            expect((await api('get', '/stock-movements')).status).toBe(403);
            expect((await api('get', '/purchase-orders')).status).toBe(403);
            expect((await api('get', '/stock-counts')).status).toBe(403);
            expect((await api('post', '/stock-counts', {})).status).toBe(403);
            expect((await edit()).status).toBe(403);
            expect((await close()).status).toBe(403);
            expect((await api('post', '/purchase-orders', { supplierId: supplier.id, items })).status).toBe(403);
            expect((await setPO(pending.id, 'RECEIVED')).status).toBe(403);
            expect(await db.purchaseOrder.count({ where: { businessProfileId } })).toBe(1);
            expect(await stockOf(product.id)).toBe(4);

            await db.employeeRoleAssignment.update({ where: { id: grant.id }, data: { locationId: null } });
            expect((await api('get', '/purchase-orders')).body.purchaseOrders).toMatchObject([{ id: pending.id }]);
            expect((await makePO(items)).id).not.toBe(pending.id);
            expect((await api('get', '/stock-counts')).status).toBe(200);
            expect((await edit()).status).toBe(200);
            expect((await close()).status).toBe(200);
            expect((await setPO(pending.id, 'RECEIVED')).status).toBe(200);
            expect(await stockOf(product.id)).toBe(7);
            expect((await history('?type=RECEIPT')).movements).toMatchObject([{ ref: pending.poNumber, by: clerk.username }]);
        } finally {
            if (previous === undefined) delete process.env.ACCESS_OUTLET_SCOPING;
            else process.env.ACCESS_OUTLET_SCOPING = previous;
            await db.businessEmployee.delete({ where: { id: employee.id } });
            await db.businessRole.delete({ where: { id: role.id } });
        }
    });

    test('the last batch survives receipt paging, missing goods and a product filter', async () => {
        const p = await addProduct(A.biz, A.owner, 0);
        const missing = await addProduct(A.biz, A.owner, 5);
        const outlet = await outletFor(A.biz);
        await db.businessProduct.update({ where: { id: p.id }, data: { locationId: outlet.id } });
        const older = await db.purchaseOrder.create({ data: {
            businessProfileId: A.biz.id, supplierId: supplier.id, createdById: A.owner.id,
            poNumber: 'old-' + (++seq), status: 'RECEIVED', receivedDate: new Date('2025-06-01'),
            items: { create: { productId: p.id, productName: p.name, quantity: 7 } },
        } });
        const line = product => ({ productId: product.id, productName: product.name, unitCostGhs: '1.00', quantity: 1 });
        const po = await makePO([...Array.from({ length: 51 }, () => line(p)), line(missing), line(missing)]);
        const omitted = po.items.filter(i => i.productId === missing.id);
        const last = po.items.find(i => i.productId === p.id);
        // A missing line both before and after the first 50, with the marked
        // delivery immediately before the last missing line.
        await db.purchaseOrderItem.update({ where: { id: omitted[0].id }, data: { createdAt: new Date('2025-01-01') } });
        await db.purchaseOrderItem.update({ where: { id: last.id }, data: { createdAt: new Date('2099-01-01') } });
        await db.purchaseOrderItem.update({ where: { id: omitted[1].id }, data: { createdAt: new Date('2099-01-02') } });
        const trace = { locationId: outlet.id, batches: [{ batch: 'Last box', quantity: 1 }] };
        const response = await api('patch', `/purchase-orders/${po.id}`, {
            status: 'RECEIVED', came: { [omitted[0].id]: 0, [omitted[1].id]: 0 }, receiptTrace: { [last.id]: trace },
        });
        expect([response.status, response.body.message]).toEqual([200, undefined]);
        expect(await stockOf(p.id)).toBe(51);
        expect(await stockOf(missing.id)).toBe(5);
        expect(await history(`?type=RECEIPT&productId=${missing.id}`)).toMatchObject({ movements: [], hasMore: false });
        for (const query of ['?type=RECEIPT', `?type=RECEIPT&productId=${p.id}`]) {
            const first = await history(query);
            expect(first.hasMore).toBe(true);
            expect(first.movements).toHaveLength(1);
            expect(first.movements[0]).toMatchObject({ ref: po.poNumber, lineCount: 51 });
            expect(first.movements[0].lines).toHaveLength(50);
            expect(first.movements[0].lines.every(l => l.productId === p.id && l.change === 1 && !l.receiptTrace)).toBe(true);
            const second = await history(query + '&cursor=' + first.nextCursor);
            expect(second.movements).toHaveLength(2);
            expect(second.movements[0].id).not.toBe(first.movements[0].id);
            expect(second.movements[0]).toMatchObject({
                ref: po.poNumber, lineCount: 1, documentLineCount: 51, lineOffset: 50,
                lines: [{ change: 1, productId: p.id, receiptTrace: trace }],
            });
            expect(second.movements[1]).toMatchObject({ ref: older.poNumber, lines: [{ change: 7 }] });
            expect(second.nextCursor).toBeNull();
            as(B.owner);
            expect((await history(query + '&cursor=' + first.nextCursor)).movements).toEqual([]);
            as(A.owner);
        }
    });

    test('size splits must match the exact physical units, even when the grand total matches', async () => {
        const p = await addProduct(A.biz, A.owner, 4);
        const outlet = await outletFor(A.biz);
        await db.businessProduct.update({ where: { id: p.id }, data: {
            locationId: outlet.id, variants: [{ name: 'S' }, { name: 'M' }],
            sizeStock: { group: 'Size', left: { S: 3, M: 1 } },
        } });
        const po = await makePO([{ productId: p.id, productName: p.name, unitCostGhs: '10.00', quantity: 3 }]);
        const item = po.items[0].id;
        const receive = small => api('patch', `/purchase-orders/${po.id}`, {
            status: 'RECEIVED', sizes: { [item]: { S: 2, M: 1 } },
            receiptTrace: { [item]: { locationId: outlet.id, batches: [
                { size: 'S', quantity: small, batch: 'S-1' },
                { size: 'M', quantity: 3 - small, batch: 'M-1' },
            ] } },
        });
        expect((await receive(1)).status).toBe(400);
        expect(await stockOf(p.id)).toBe(4);
        expect((await receive(2)).status).toBe(200);
        const saved = await db.businessProduct.findUnique({ where: { id: p.id } });
        expect(saved.sizeStock.left).toEqual({ S: 5, M: 2 });
        expect(saved.stockQty).toBe(7);
    });

    test('unmatched quantities, foreign outlets and reassigned lines roll back the entire receipt', async () => {
        const p = await addProduct(A.biz, A.owner, 5);
        const outlet = await outletFor(A.biz);
        const foreign = await outletFor(B.biz);
        const po = await makePO([{ productId: p.id, productName: p.name, unitCostGhs: '10.00', quantity: 2 }]);
        const item = po.items[0].id;
        const path = `/purchase-orders/${po.id}`;
        const receive = (locationId, quantity, line = item) => api('patch', path, {
            status: 'RECEIVED', receiptTrace: { [line]: { locationId, batches: [{ quantity, batch: 'AA' }] } },
        });
        expect((await receive(outlet.id, 2)).status).toBe(409);
        await db.businessProduct.update({ where: { id: p.id }, data: { locationId: outlet.id } });
        expect((await receive(outlet.id, 1)).status).toBe(400);
        expect((await receive(outlet.id, 2, 'unknown')).status).toBe(400);
        expect((await receive(foreign.id, 2)).status).toBe(409);
        await db.businessLocation.update({ where: { id: outlet.id }, data: { isActive: false } });
        expect((await receive(outlet.id, 2)).status).toBe(409);
        expect(await stockOf(p.id)).toBe(5);
        expect((await history('?type=RECEIPT')).movements).toHaveLength(0);
        expect((await setPO(po.id, 'RECEIVED')).status).toBe(200);
        expect(await stockOf(p.id)).toBe(7);
    });

    test('4. cancelled stays cancelled and received stays received', async () => {
        const p = await addProduct(A.biz, A.owner, 1);
        const line = { productId: p.id, productName: p.name, quantity: 5, unitCostGhs: '1.00' };
        const po = await makePO([line]);
        // The race itself: both read SUBMITTED; the cancellation lands first.
        const real = db.purchaseOrder.findFirst.bind(db.purchaseOrder);
        const late = async (id, status, first) => {
            const spy = jest.spyOn(db.purchaseOrder, 'findFirst').mockImplementationOnce(async (args) => {
                const seen = await real(args);
                await db.purchaseOrder.update({ where: { id }, data: { status: first } });
                return seen;
            });
            const res = await setPO(id, status);
            spy.mockRestore();
            return res;
        };
        const received = await late(po.id, 'RECEIVED', 'CANCELLED');
        expect([received.status, received.body.message]).toEqual([400, 'Purchase order was cancelled. No stock was added.']);
        const other = await makePO([line]);
        expect((await late(other.id, 'CANCELLED', 'RECEIVED')).status).toBe(400);
        expect((await db.purchaseOrder.findUnique({ where: { id: other.id } })).status).toBe('RECEIVED');
        expect(await stockOf(p.id)).toBe(1);
    });

    test('stock changes while counting require a fresh count and preserve the intervening movement', async () => {
        const p = await addProduct(A.biz, A.owner, 10);
        const { stockCount } = (await api('post', '/stock-counts', {})).body;
        const item = stockCount.items.find((i) => i.productId === p.id);
        await api('patch', `/stock-counts/${stockCount.id}/items/${item.id}`, { countedQty: 8 });
        await api('patch', `/products/${p.id}/barcode`, { stockQty: 9 });
        const attempt = await api('post', `/stock-counts/${stockCount.id}/reconcile`);
        expect(attempt.status).toBe(409);
        expect(attempt.body.code).toBe('STOCK_COUNT_CHANGED');
        expect(await stockOf(p.id)).toBe(9);
        expect((await db.stockCount.findUnique({ where: { id: stockCount.id } })).status).toBe('OPEN');
    });

    test('a line whose stock moved is counted again on its own, then the count is applied once', async () => {
        const [moved, still] = [await addProduct(A.biz, A.owner, 10), await addProduct(A.biz, A.owner, 5)];
        const { stockCount } = (await api('post', '/stock-counts', {})).body;
        const line = (p, body) => api('patch', `/stock-counts/${stockCount.id}/items/${stockCount.items.find((i) => i.productId === p.id).id}`, body);
        expect((await line(moved, { countedQty: 9 })).status).toBe(200);
        expect((await line(still, { countedQty: 4 })).status).toBe(200);
        const po = await makePO([{ productId: moved.id, productName: moved.name, quantity: 24, unitCostGhs: '10.00' }]);
        expect((await setPO(po.id, 'RECEIVED')).status).toBe(200);
        expect((await api('post', `/stock-counts/${stockCount.id}/reconcile`)).body.code).toBe('STOCK_COUNT_CHANGED');
        expect([await stockOf(moved.id), await stockOf(still.id)]).toEqual([34, 5]);

        // The old figure is refused; the current one is taken and recorded.
        expect((await line(moved, { countedQty: 33 })).status).toBe(409);
        expect((await line(moved, { countedQty: 33, systemQty: 34 })).body.item).toMatchObject({ systemQty: 34, countedQty: 33, discrepancy: -1 });
        expect(await db.auditLog.count({ where: { targetId: stockCount.id, action: 'RETAIL_STOCK_LINE_RECOUNTED' } })).toBe(1);
        const twice = await Promise.all([1, 2].map(() => api('post', `/stock-counts/${stockCount.id}/reconcile`)));
        expect(twice.map((r) => r.status).sort()).toEqual([200, 400]);
        expect([await stockOf(moved.id), await stockOf(still.id)]).toEqual([33, 4]);
        expect(await db.auditLog.count({ where: { targetId: stockCount.id, action: 'RETAIL_STOCK_COUNTED' } })).toBe(1);
    });

    test('5. a count and a correction are recorded; the same figure again is not', async () => {
        const p = await addProduct(A.biz, A.owner, 10);
        const set = (stockQty) => api('patch', `/products/${p.id}/barcode`, { stockQty });
        expect((await set(8)).body.product.stockQty).toBe(8);
        expect((await set(8)).status).toBe(200);
        const { stockCount } = (await api('post', '/stock-counts', {})).body;
        const item = stockCount.items.find((i) => i.productId === p.id);
        await api('patch', `/stock-counts/${stockCount.id}/items/${item.id}`, { countedQty: 5 });
        expect((await api('post', `/stock-counts/${stockCount.id}/reconcile`)).status).toBe(200);
        expect((await api('post', `/stock-counts/${stockCount.id}/reconcile`)).status).toBe(400);
        expect(await stockOf(p.id)).toBe(5);
        const { movements } = await history(`?type=COUNT&productId=${p.id}`);
        expect(movements.map((m) => [m.kind, m.by, m.lines[0].before, m.lines[0].after, m.lines[0].change])).toEqual([
            ['COUNT', A.owner.username, 8, 5, -3], ['ADJUST', A.owner.username, 10, 8, -2],
        ]);
    });

    test('6. one business, with the right, page by page', async () => {
        const p = await addProduct(A.biz, A.owner, 0);
        for (let n = 1; n <= 5; n += 1) await api('patch', `/products/${p.id}/barcode`, { stockQty: n });
        const buyer = await seedUser(db);
        await appOrder(buyer, p, 2);
        const whole = (await history()).movements.map((m) => m.id);
        expect(whole).toHaveLength(6);
        const seen = [];
        let cursor = '';
        do {
            const page = await history(`?limit=2${cursor && `&cursor=${cursor}`}`);
            seen.push(...page.movements.map((m) => m.id));
            cursor = page.nextCursor;
        } while (cursor);
        expect(seen).toEqual(whole);

        as(B.owner);
        expect((await history()).movements).toEqual([]);
        expect((await history(`?productId=${p.id}`)).movements).toEqual([]);

        const cashier = await seedUser(db);
        const job = await db.businessEmployee.create({ data: { businessProfileId: A.biz.id, userId: cashier.id, role: 'STAFF', permissions: ['orders.view'], status: 'ACTIVE' } });
        as(cashier);
        expect((await api('get', '/stock-movements')).status).toBe(403);
        await db.businessEmployee.update({ where: { id: job.id }, data: { permissions: ['retail.view'] } });
        expect((await history()).movements).toHaveLength(6);
        expect((await api('patch', `/products/${p.id}/barcode`, { stockQty: 99 })).status).toBe(403);
        await db.businessEmployee.delete({ where: { id: job.id } });
    });
});
