// __tests__/retail-cost-ghs.pg.test.js
// =============================================================================
// RETAIL COST PRICES IN CEDIS (real PostgreSQL, real HTTP routes, real
// requirePermission chain).
//   G1. A product's cost is set and cleared in cedis (exact 2dp string); the
//       answer and the barcode lookup carry costPriceGhs; the USDC costPrice
//       is left as it was.
//   G2. A cedi cost that is a number, sub-pesewa or negative is refused and
//       nothing is written.
//   G3. A cedi purchase order keeps exact pesewas per line and in total; the
//       USDC columns stay 0; the list returns the cedi figures; receiving it
//       adds stock as before.
//   G4. A cedi order with a line missing its cedi cost, or a bad quantity, is
//       refused and no order is written.
//   G5. An older USDC order (no unitCostGhs) is still accepted unchanged, with
//       no cedi figures.
//   G6. The database refuses a negative cedi cost, a half-set cedi line, and
//       the DDL re-runs without change.
// =============================================================================
const request = require('supertest');
const express = require('express');

jest.mock('../middleware/authMiddleware', () => ({
    protect: (req, _res, next) => { req.user = global.__CEDI_COST_USER__; next(); },
    adminOnly: (_req, _res, next) => next(),
}));

jest.mock('../middleware/banGuardMiddleware', () => {
    const actual = jest.requireActual('../middleware/banGuardMiddleware');
    return { ...actual, protectActive: (_req, _res, next) => next() };
});

const { PrismaClient } = require('@prisma/client');
const businessOSRoutes = require('../routes/businessOSRoutes');
const { seedBusiness } = require('./helpers/factories');

const url = process.env.TEST_DATABASE_URL;
const run = url ? describe : describe.skip;

run('retail cost prices in cedis (PostgreSQL)', () => {
    jest.setTimeout(60000);
    let db;
    let app;
    let A;
    let supplier;
    let product;
    let seq = 0;

    const buildApp = () => {
        const a = express();
        a.use(express.json());
        a.set('prisma', db);
        a.set('logger', { error: () => {} });
        a.use('/api/business-os', businessOSRoutes);
        return a;
    };

    const patchProduct = (id, body) => request(app).patch(`/api/business-os/retail/products/${id}/barcode`).send(body);
    const createPO = (body) => request(app).post('/api/business-os/retail/purchase-orders').send(body);
    const listPOs = () => request(app).get('/api/business-os/retail/purchase-orders');
    const receive = (id) => request(app).patch(`/api/business-os/retail/purchase-orders/${id}`).send({ status: 'RECEIVED' });
    const row = (id) => db.businessProduct.findUnique({ where: { id }, select: { costPrice: true, costPriceGhs: true, stockQty: true } });
    const str = (d) => (d === null || d === undefined ? d : d.toFixed(2));

    beforeAll(() => {
        process.env.DATABASE_URL = url;
        db = new PrismaClient();
        app = buildApp();
    });
    afterAll(async () => { await db.$disconnect(); });
    afterEach(async () => {
        global.__CEDI_COST_USER__ = null;
        await db.$executeRawUnsafe('TRUNCATE TABLE "PurchaseOrderItem", "PurchaseOrder", "Supplier", "BusinessProduct", "BusinessLocation", "TransactionHistory", "BusinessProfile", "User" RESTART IDENTITY CASCADE');
    }, 60000);
    beforeEach(async () => {
        A = await seedBusiness(db);
        global.__CEDI_COST_USER__ = { id: A.owner.id };
        supplier = await db.supplier.create({ data: { businessProfileId: A.biz.id, name: 'Makola Wholesale' } });
        product = await db.businessProduct.create({
            data: {
                businessProfileId: A.biz.id, name: `Rice 5kg ${++seq}`, priceUsdc: 5, slug: `rice-${seq}`,
                stockQty: 10, costPrice: '1.25', barcode: `BC-${seq}`,
            },
        });
    }, 60000);

    test('G1. cost is set and cleared in cedis; the USDC cost is untouched', async () => {
        const set = await patchProduct(product.id, { costPriceGhs: '45.5' });
        expect(set.status).toBe(200);
        expect(set.body.product.costPriceGhs).toBe(45.5);
        let r = await row(product.id);
        expect(str(r.costPriceGhs)).toBe('45.50');
        expect(r.costPrice.toString()).toBe('1.25');

        const look = await request(app).get(`/api/business-os/retail/products/lookup?barcode=${product.barcode}`);
        expect(look.status).toBe(200);
        expect(look.body.costPriceGhs).toBe(45.5);

        const cleared = await patchProduct(product.id, { costPriceGhs: null });
        expect(cleared.status).toBe(200);
        r = await row(product.id);
        expect(r.costPriceGhs).toBeNull();
        expect(r.costPrice.toString()).toBe('1.25');
    });

    test('G2. a number, sub-pesewa or negative cedi cost is refused and nothing is written', async () => {
        await patchProduct(product.id, { costPriceGhs: '10.00' });
        for (const bad of [12.5, '12.345', '-1', 'twelve']) {
            const res = await patchProduct(product.id, { costPriceGhs: bad, stockQty: 99 });
            expect([bad, res.status, res.body.code]).toEqual([bad, 400, 'INVALID_COST_GHS']);
            expect(res.body.message).not.toMatch(/USDC/i);
        }
        const r = await row(product.id);
        expect(str(r.costPriceGhs)).toBe('10.00');
        expect(r.stockQty).toBe(10);
    });

    test('G3. a cedi purchase order is exact pesewas; receiving it adds stock', async () => {
        const res = await createPO({
            supplierId: supplier.id,
            items: [
                { productId: product.id, productName: product.name, quantity: 3, unitCostGhs: '0.10' },
                { productName: 'Cooking oil 1L', quantity: 7, unitCostGhs: '12.35' },
            ],
        });
        expect(res.status).toBe(200);
        const po = res.body.purchaseOrder;
        expect(po.totalCostGhs).toBe(86.75);
        expect(po.totalCost).toBe(0);
        expect(str((await db.purchaseOrder.findUnique({ where: { id: po.id } })).totalCostGhs)).toBe('86.75');
        const lines = [...po.items].sort((a, b) => a.productName.localeCompare(b.productName));
        expect(lines.map((l) => [l.productName, l.quantity, l.unitCostGhs, l.lineTotalGhs, l.unitCost, l.lineTotal])).toEqual([
            ['Cooking oil 1L', 7, 12.35, 86.45, 0, 0],
            [product.name, 3, 0.1, 0.3, 0, 0],
        ]);

        const listed = (await listPOs()).body.purchaseOrders;
        expect(listed).toHaveLength(1);
        expect(listed[0].totalCostGhs).toBe(86.75);

        expect((await receive(po.id)).status).toBe(200);
        expect((await row(product.id)).stockQty).toBe(13);
    });

    test('G4. a cedi order with a bad line is refused and no order is written', async () => {
        const cases = [
            [{ productName: 'A', quantity: 1, unitCostGhs: '1.00' }, { productName: 'B', quantity: 1, unitCost: 2 }],
            [{ productName: 'A', quantity: 0, unitCostGhs: '1.00' }],
            [{ productName: 'A', quantity: 1, unitCostGhs: '1.005' }],
            [{ productName: '', quantity: 1, unitCostGhs: '1.00' }],
        ];
        for (const items of cases) {
            const res = await createPO({ supplierId: supplier.id, items });
            expect(res.status).toBe(400);
            expect(['INVALID_COST_GHS', 'INVALID_PO_LINE']).toContain(res.body.code);
        }
        expect(await db.purchaseOrder.count()).toBe(0);
    });

    test('G5. an older USDC order is still accepted, with no cedi figures', async () => {
        const res = await createPO({
            supplierId: supplier.id,
            items: [{ productId: product.id, productName: product.name, quantity: 2, unitCost: 2 }],
        });
        expect(res.status).toBe(200);
        expect(res.body.purchaseOrder.totalCostGhs).toBeNull();
        expect(res.body.purchaseOrder.items[0]).toMatchObject({ unitCostGhs: null, lineTotalGhs: null, unitCost: 2, lineTotal: 4 });
    });

    test('G6. the database refuses a negative cedi cost and a half-set cedi line; the DDL re-runs', async () => {
        await expect(db.$executeRawUnsafe(
            `UPDATE "BusinessProduct" SET "costPriceGhs" = -1 WHERE "id" = '${product.id}'`,
        )).rejects.toThrow(/ck_businessproduct_cost_ghs/);

        const po = (await createPO({
            supplierId: supplier.id,
            items: [{ productName: 'A', quantity: 1, unitCostGhs: '1.00' }],
        })).body.purchaseOrder;
        await expect(db.$executeRawUnsafe(
            `UPDATE "PurchaseOrderItem" SET "lineTotalGhs" = NULL WHERE "purchaseOrderId" = '${po.id}'`,
        )).rejects.toThrow(/ck_purchaseorderitem_cost_ghs/);
        await expect(db.$executeRawUnsafe(
            `UPDATE "PurchaseOrder" SET "totalCostGhs" = -0.01 WHERE "id" = '${po.id}'`,
        )).rejects.toThrow(/ck_purchaseorder_total_ghs/);

        const { RETAIL_COST_GHS_DDL } = require('../infra/lib/retailCostGhsDdl');
        for (const step of RETAIL_COST_GHS_DDL) await db.$executeRawUnsafe(step);
        const cols = await db.$queryRawUnsafe(`SELECT table_name, column_name, numeric_scale, is_nullable
            FROM information_schema.columns WHERE table_schema = current_schema()
            AND table_name IN ('BusinessProduct', 'PurchaseOrder', 'PurchaseOrderItem')
            AND column_name IN ('costPriceGhs', 'totalCostGhs', 'unitCostGhs', 'lineTotalGhs') ORDER BY 1, 2`);
        expect(cols.map((c) => [c.table_name, c.column_name, Number(c.numeric_scale), c.is_nullable])).toEqual([
            ['BusinessProduct', 'costPriceGhs', 2, 'YES'],
            ['PurchaseOrder', 'totalCostGhs', 2, 'YES'],
            ['PurchaseOrderItem', 'lineTotalGhs', 2, 'YES'],
            ['PurchaseOrderItem', 'unitCostGhs', 2, 'YES'],
        ]);
    });
});
