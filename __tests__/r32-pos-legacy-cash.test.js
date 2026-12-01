// __tests__/r32-pos-legacy-cash.test.js
// =============================================================================
// r32 audit item I — LEGACY POS CASH ROUTES (real PostgreSQL, real HTTP,
// real middleware chain; both routers mounted in src/routes/index.js order).
//
// Historical defects in the legacy inline /pos/order and /pos/cash-sale:
//   • idempotency lookup was NOT scoped to the business — ANY business's key
//     returned that business's order to a caller;
//   • AZM debit was a non-atomic read-modify-write (concurrent orders
//     double-spent the balance);
//   • order + ledger were written outside a transaction, with the ledger
//     failure swallowed (silent ledger drift);
//   • cash-sale took the tax from the client-supplied taxTotal ratio;
//   • the legacy /pos/order inline copy drifted from the canonical
//     PosOrderService while being unreachable (shadowed by the unified route).
//
// Fixed contract:
//   • the dead inline /pos/order is REMOVED; POST /pos/order is served only
//     by routes/businessOSPosRoutes.js (canonical service);
//   • /pos/cash-sale delegates to the canonical PosOrderService (CASH path)
//     keeping the legacy request/response envelope;
//   • every settlement is one serializable transaction: inventory, order,
//     lines and ledger commit or roll back together.
// =============================================================================
const request = require('supertest');
const express = require('express');

jest.mock('../middleware/authMiddleware', () => ({
    protect: (req, _res, next) => { req.user = global.__R32_USER__; next(); },
    adminOnly: (_req, _res, next) => next(),
}));

jest.mock('../middleware/banGuardMiddleware', () => {
    const actual = jest.requireActual('../middleware/banGuardMiddleware');
    return { ...actual, protectActive: (_req, _res, next) => next() };
});

const { PrismaClient, Prisma } = require('@prisma/client');
const businessOSRoutes = require('../routes/businessOSRoutes');      // legacy + everything else
const businessOSPosRoutes = require('../routes/businessOSPosRoutes'); // canonical /pos/order (mounted FIRST)
const priceService = require('../services/businessPriceService');
const { seedBusiness } = require('./helpers/factories');

const url = process.env.TEST_DATABASE_URL;
const run = url ? describe : describe.skip;

// =============================================================================
// The till sells again, in cedis. The route-level contract this suite proves:
//   • the legacy alias records a truthful cedi cash sale through the canonical
//     service, with the tax decided by the server, never by the client;
//   • a sale committed before the cedi contract still replays, including
//     through the legacy alias;
//   • the business-scoped key and the intent fingerprint still guard replay;
//   • validation answers 400 with its pinned messages, and a refusal writes
//     nothing;
//   • AZM stays refused and spends nobody's balance.
// =============================================================================

run('r32 I — legacy POS cash routes over the canonical service', () => {
    let db;
    let app;
    let A, B;
    let seq = 0;

    const buildApp = () => {
        const a = express();
        a.use(express.json());
        a.set('prisma', db);
        a.set('logger', { error: () => {}, warn: () => {} });
        // Mirror src/routes/index.js mount order: unified POS router first.
        a.use('/api/business-os', businessOSPosRoutes);
        a.use('/api/business-os', businessOSRoutes);
        return a;
    };

    const asUser = (user) => { global.__R32_USER__ = user ? { id: user.id } : null; };

    const cashSale = (body) => request(app).post('/api/business-os/pos/cash-sale').send(body);
    const unifiedOrder = (body) => request(app).post('/api/business-os/pos/order').send(body);

    const saleBody = (product, extra = {}) => ({
        items: [{ productId: product.id, quantity: 2 }],
        cashReceived: 1000,
        idempotencyKey: `key-${++seq}`,
        ...extra,
    });

    /** The merchant confirms a cedi price: the only thing the till will charge. */
    const confirmGhsPrice = (seeded, amountGhs) => db.$transaction((tx) => priceService.setPrice(tx, {
        businessProductId: seeded.product.id, amountGhs, confirmedByType: 'BUSINESS', confirmedById: String(seeded.owner.id),
    }));

    const scope = () => ({ businessProfileId: { in: [A.biz.id, B.biz.id] } });
    const stockOf = async (product) => Number((await db.businessProduct.findUnique({ where: { id: product.id }, select: { stockQty: true } })).stockQty);

    /** An order committed in USDC before the cedi contract, seeded directly. */
    const seedCommitted = async ({ idempotencyKey, amount = 103.5, storedFingerprint = undefined } = {}) => {
        const orderRef = `POS-SEED-${++seq}`;
        const order = await db.businessOrder.create({
            data: {
                businessProfileId: A.biz.id,
                customerId: A.owner.id,
                status: 'COMPLETED',
                orderRef,
                title: 'POS Sale (CASH)',
                amountUsdc: new Prisma.Decimal(amount),
                paymentMethod: 'CASH',
                idempotencyKey,
                cashReceived: new Prisma.Decimal(1000),
                cashChange: new Prisma.Decimal(1000 - amount),
                completedAt: new Date(),
            },
        });
        await db.businessLedgerEntry.create({
            data: {
                businessProfileId: A.biz.id,
                type: 'INCOME',
                category: 'SALES',
                description: `POS Sale (${orderRef})`,
                amount: new Prisma.Decimal(amount),
                sourceType: 'POS_SALE',
                sourceId: order.id,
                metadata: { orderRef, paymentMethod: 'CASH', tipAmount: '1.00000000', ...(storedFingerprint ? { posIdempotencyFingerprint: storedFingerprint } : {}) },
            },
        });
        return order;
    };

    beforeAll(() => {
        process.env.DATABASE_URL = url;
        db = new PrismaClient();
        app = buildApp();
    });
    afterAll(async () => { await db.$disconnect(); });
    // The till takes a sale only when the owner's switch is on (off by
    // default): open it for these suites, and close it again after.
    beforeAll(async () => { await db.$executeRawUnsafe('INSERT INTO "GlobalSettings" ("id", "updatedAt", "posCashTillEnabled") VALUES (1, now(), true) ON CONFLICT ("id") DO UPDATE SET "posCashTillEnabled" = true'); });
    afterAll(async () => { await db.$executeRawUnsafe('UPDATE "GlobalSettings" SET "posCashTillEnabled" = false WHERE id = 1'); });
    afterEach(async () => {
        global.__R32_USER__ = null;
        await db.$executeRawUnsafe('TRUNCATE TABLE "BusinessLedgerEntry", "BusinessOrderItem", "BusinessOrder", "AzmSpendLog", "BusinessTaxPreset", "RecipeIngredient", "InventoryItem", "BusinessProduct", "BusinessProfile", "User" RESTART IDENTITY CASCADE');
    });

    beforeEach(async () => {
        A = await seedBusiness(db);
        B = await seedBusiness(db);
        asUser(A.owner);
        // The canonical service enforces stock — give the seeds inventory.
        await db.businessProduct.update({ where: { id: A.product.id }, data: { stockQty: 100 } });
        await db.businessProduct.update({ where: { id: B.product.id }, data: { stockQty: 100 } });
        // Each product is sold at its merchant's confirmed cedi price. The
        // factory's USDC price (50) is never what the till charges.
        await confirmGhsPrice(A, '51.75');
        await confirmGhsPrice(B, '8.00');

        // Authoritative 2.5% tax preset for business A.
        await db.businessTaxPreset.create({
            data: { businessProfileId: A.biz.id, name: 'VAT', type: 'PERCENTAGE', value: 2.5, isDefault: true },
        });
    });

    test('1. the legacy cash-sale alias records a cedi sale with server-computed tax', async () => {
        // The client's own subtotal and tax are ignored: nothing here is theirs to decide.
        const res = await cashSale(saleBody(A.product, { subtotal: 9999, taxTotal: 9999 }));

        // 2 x 51.75 = 103.50. 2.5% = 2.5875 -> 2.59 (HALF_UP to the pesewa).
        // 103.50 + 2.59 = 106.09. Cash 1000.00 -> change 893.91.
        expect(res.status).toBe(201);
        expect(res.body).toMatchObject({
            success: true,
            duplicate: false,
            currency: 'GHS',
            computedSubtotal: '103.50',
            computedTax: '2.59',
            computedGrand: '106.09',
            change: '893.91',
        });
        expect(res.body.message).toBeUndefined();

        const [order] = await db.$queryRawUnsafe(
            `SELECT "currency", "amountGhs"::text AS ghs, "amountUsdc", "paymentMethod" FROM "BusinessOrder" WHERE id = $1`,
            res.body.order.id);
        expect(order).toEqual({ currency: 'GHS', ghs: '106.09', amountUsdc: null, paymentMethod: 'CASH' });

        // Order and income row were written together, and stock moved once.
        expect(await db.businessOrder.count({ where: scope() })).toBe(1);
        const entries = await db.businessLedgerEntry.findMany({ where: scope() });
        expect(entries).toHaveLength(1);
        expect(entries[0].currency).toBe('GHS');
        expect(entries[0].amount).toBeNull();
        expect(new Prisma.Decimal(entries[0].amountGhs).equals('106.09')).toBe(true);
        expect(await stockOf(A.product)).toBe(98);
        expect(await stockOf(B.product)).toBe(100);
    });

    test('1b. a tip is refused before any economic write', async () => {
        const res = await cashSale(saleBody(A.product, { tipAmount: 1 }));

        expect(res.status).toBe(422);
        expect(res.body.success).toBe(false);
        expect(res.body.code).toBe('POS_TIP_UNSUPPORTED');
        expect(res.body.order).toBeUndefined();

        expect(await db.businessOrder.count({ where: scope() })).toBe(0);
        expect(await db.businessLedgerEntry.count({ where: scope() })).toBe(0);
        expect(await stockOf(A.product)).toBe(100);
    });

    test('2. idempotency: a committed order replays through the legacy alias', async () => {
        const key = `replay-${++seq}`;
        const committed = await seedCommitted({ idempotencyKey: key });

        const replay = await cashSale({ items: [{ productId: A.product.id, quantity: 2 }], cashReceived: 1000, idempotencyKey: key });
        expect(replay.status).toBe(200);
        expect(replay.body.message).toBe('Duplicate (idempotent)');
        expect(replay.body.order.id).toBe(committed.id);
        expect(replay.body.order.orderRef).toBe(committed.orderRef);
        // The old sale was in USDC and is reported as USDC, not as cedis.
        expect(replay.body.currency).toBe('USDC');
        expect(replay.body.computedGrand).toBe('103.50000000');

        // A replay creates nothing new.
        expect(await db.businessOrder.count({ where: { idempotencyKey: key } })).toBe(1);
        expect(await db.businessLedgerEntry.count({ where: scope() })).toBe(1);
        expect(await stockOf(A.product)).toBe(100);
    });

    test("3. another business's idempotency key is neither replayed nor a refusal: it is that business's own", async () => {
        const key = `foreign-${++seq}`;
        const committed = await seedCommitted({ idempotencyKey: key });

        // The key used to be looked up across every business, so B's sale was
        // refused for good because A had once used the same key.
        asUser(B.owner);
        const own = await cashSale({ items: [{ productId: B.product.id, quantity: 1 }], cashReceived: 1000, idempotencyKey: key });
        expect(own.status).toBe(201);
        expect(own.body.duplicate).toBe(false);
        expect(own.body.order.id).not.toBe(committed.id);
        expect(own.body.order.businessProfileId).toBe(B.biz.id);
        expect(own.body.computedGrand).toBe('8.00');

        // A's committed sale is untouched, and still replays for A.
        expect(await db.businessOrder.count({ where: { businessProfileId: A.biz.id, idempotencyKey: key } })).toBe(1);
        asUser(A.owner);
        const replay = await cashSale({ items: [{ productId: A.product.id, quantity: 2 }], cashReceived: 1000, idempotencyKey: key });
        expect(replay.status).toBe(200);
        expect(replay.body.order.id).toBe(committed.id);
    });

    test('4. one key cannot be replayed with a different tip (fingerprint binding)', async () => {
        const key = `fingerprint-${++seq}`;
        await seedCommitted({ idempotencyKey: key, storedFingerprint: 'a-fingerprint-from-a-different-intent' });

        const altered = await cashSale({ items: [{ productId: A.product.id, quantity: 2 }], cashReceived: 1000, idempotencyKey: key, tipAmount: 50 });
        expect(altered.status).toBe(400);
        expect(altered.body.message).toContain('different POS request');

        expect(await db.businessOrder.count({ where: { idempotencyKey: key } })).toBe(1);
    });

    test('5. validation answers 400 with its pinned messages, and writes nothing', async () => {
        const badTip = await cashSale(saleBody(A.product, { tipAmount: -5 }));
        expect(badTip.status).toBe(400);
        expect(badTip.body.message).toBe('Invalid tip amount.');
        expect(badTip.body.code).toBe('POS_VALIDATION_ERROR');

        const padded = await cashSale(saleBody(A.product, { cashReceived: ' 100 ' }));
        expect(padded.status).toBe(400);
        expect(padded.body.code).toBe('POS_VALIDATION_ERROR');

        // Cash that does not cover the total: the exact shortfall, in cedis.
        const short = await cashSale(saleBody(A.product, { cashReceived: 1 }));
        expect(short.status).toBe(400);
        expect(short.body).toMatchObject({
            code: 'POS_INSUFFICIENT_CASH', message: 'Insufficient cash received.',
            currency: 'GHS', required: '106.09', received: '1.00', shortBy: '105.09',
        });

        // Another business's product is not in this business's catalogue.
        const foreignProduct = await cashSale(saleBody(B.product));
        expect(foreignProduct.status).toBe(400);
        expect(foreignProduct.body.code).toBe('POS_VALIDATION_ERROR');
        expect(foreignProduct.body.message).toContain('Invalid or unavailable');

        expect(await db.businessOrder.count({ where: scope() })).toBe(0);
        expect(await db.businessLedgerEntry.count({ where: scope() })).toBe(0);
        expect(await stockOf(A.product)).toBe(100);
        expect(await stockOf(B.product)).toBe(100);
    });

    test('6. the unified /pos/order route refuses AZM instead of spending the cashier balance', async () => {
        await db.user.update({ where: { id: A.owner.id }, data: { azmBalance: 200 } });

        const res = await unifiedOrder({
            items: [{ productId: A.product.id, quantity: 2 }],
            paymentMethod: 'AZM',
            azmAmount: 102.5,
            idempotencyKey: `azm-${++seq}`,
        });
        expect(res.status).toBe(422);
        expect(res.body.code).toBe('POS_PAYMENT_METHOD_UNSUPPORTED');
        expect(res.body.message).toContain('AZM is loyalty value');

        const after = await db.user.findUnique({ where: { id: A.owner.id }, select: { azmBalance: true } });
        expect(Number(after.azmBalance)).toBe(200); // the cashier paid nothing
        expect(await db.azmSpendLog.count({ where: { source: 'POS_SALE' } })).toBe(0);
        expect(await db.businessLedgerEntry.count({ where: scope() })).toBe(0);
        expect(await db.businessOrder.count({ where: scope() })).toBe(0);
    });

    test('7. an AZM order that cannot be covered is refused with no partial writes', async () => {
        await db.user.update({ where: { id: A.owner.id }, data: { azmBalance: 1 } });
        const res = await unifiedOrder({
            items: [{ productId: A.product.id, quantity: 1 }],
            paymentMethod: 'AZM',
            azmAmount: 1,
            idempotencyKey: `azm-${++seq}`,
        });
        expect(res.status).toBe(422);
        expect(res.body.code).toBe('POS_PAYMENT_METHOD_UNSUPPORTED');

        expect(await db.businessOrder.count({ where: scope() })).toBe(0);
        expect(await db.businessLedgerEntry.count({ where: { sourceType: 'POS_SALE' } })).toBe(0);
        expect(await db.azmSpendLog.count({ where: { source: 'POS_SALE' } })).toBe(0);
        const after = await db.user.findUnique({ where: { id: A.owner.id }, select: { azmBalance: true } });
        expect(Number(after.azmBalance)).toBe(1);
    });
});
