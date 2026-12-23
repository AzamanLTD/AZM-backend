// __tests__/pos-settlement-containment.test.js
// =============================================================================
// The till's settlement contract, proved through the real service and the real
// Express routers against real PostgreSQL.
//
// This suite used to prove that NO new POS sale could be created, because a
// cedi cash sale could not be recorded truthfully. It now can, and the claims
// are:
//   • a CASH sale is recorded in cedis from the merchant's confirmed cedi price
//     — and ONLY from it: with no cedi price there is no sale, whatever USDC
//     price the product carries;
//   • AZM and SPLIT stay refused, permanently, and debit nobody;
//   • a refusal or a failure writes nothing economic;
//   • a sale committed before the cedi contract still replays as what it was;
//   • a database failure is a 500, never dressed up as a contractual refusal.
//
// What each block proves is stated on the test itself. The full shape of a cedi
// sale is proved in pos-ghs-cash-sale.pg.test.js.
// =============================================================================

const request = require('supertest');
const express = require('express');

jest.mock('../middleware/authMiddleware', () => ({
    protect: (req, _res, next) => { req.user = global.__POS_USER__; next(); },
    adminOnly: (_req, _res, next) => next(),
}));

jest.mock('../middleware/banGuardMiddleware', () => {
    const actual = jest.requireActual('../middleware/banGuardMiddleware');
    return { ...actual, protectActive: (_req, _res, next) => next() };
});

const { PrismaClient, Prisma } = require('@prisma/client');
const businessOSRoutes = require('../routes/businessOSRoutes');
const businessOSPosRoutes = require('../routes/businessOSPosRoutes');
const {
    PosOrderService,
    POS_SETTLEMENT_CONTRACT,
    POS_SETTLEMENT_REFUSAL_CODE,
    POS_PAYMENT_METHOD_UNSUPPORTED_CODE,
    POS_VALIDATION_CODE,
    POS_INTERNAL_CODE,
    POS_GHS_PRICE_UNAVAILABLE_CODE,
} = require('../services/businessOS/posOrderService');
const priceService = require('../services/businessPriceService');
const { seedBusiness } = require('./helpers/factories');

const url = process.env.TEST_DATABASE_URL;
const IS_CI = Boolean(process.env.CI || process.env.GITHUB_ACTIONS);
const run = url ? describe : describe.skip;

if (!url) {
    console.warn('[pos-settlement-containment] TEST_DATABASE_URL not set — skipping.');
}

// Fail-closed: an unconfigured CI must FAIL, never skip to green.
if (!url && IS_CI) {
    test('POS settlement CI configuration: TEST_DATABASE_URL must be set', () => {
        throw new Error(
            'TEST_DATABASE_URL is not set in CI. The POS settlement proofs cannot run, and a '
            + 'skipped suite must not be reported as a passing build.',
        );
    });
}

run('POS settlement contract — cedi cash sales, and what stays refused', () => {
    let db;
    let app;
    let A;
    let seq = 0;

    const asUser = (user) => { global.__POS_USER__ = user ? { id: user.id } : null; };

    const buildApp = (prismaClient) => {
        const a = express();
        a.use(express.json());
        a.set('prisma', prismaClient || db);
        a.set('logger', { error: () => {}, warn: () => {} });
        // Mirror src/routes/index.js mount order: canonical POS router first.
        a.use('/api/business-os', businessOSPosRoutes);
        a.use('/api/business-os', businessOSRoutes);
        return a;
    };

    const posOrder = (body) => request(app).post('/api/business-os/pos/order').send(body);
    const cashSaleAlias = (body) => request(app).post('/api/business-os/pos/cash-sale').send(body);

    const saleBody = (extra = {}) => ({
        items: [{ productId: A.product.id, quantity: 2 }],
        cashGiven: 1000,
        idempotencyKey: `pos-c0-${++seq}`,
        ...extra,
    });

    /** The merchant confirms a cedi price for the seeded product. */
    const confirmGhsPrice = (amountGhs = '51.25') => db.$transaction((tx) => priceService.setPrice(tx, {
        businessProductId: A.product.id, amountGhs, confirmedByType: 'BUSINESS', confirmedById: String(A.owner.id),
    }));

    /** Every table a POS sale could write, read as one snapshot. */
    const snapshot = async () => {
        const [orders, lines, ledger, azmSpend, product, owner] = await Promise.all([
            db.businessOrder.count(),
            db.businessOrderItem.count(),
            db.businessLedgerEntry.count(),
            db.azmSpendLog.count(),
            db.businessProduct.findUnique({ where: { id: A.product.id }, select: { stockQty: true } }),
            db.user.findUnique({ where: { id: A.owner.id }, select: { azmBalance: true } }),
        ]);
        return {
            orders,
            lines,
            ledger,
            azmSpend,
            stock: product.stockQty === null ? null : Number(product.stockQty),
            azmBalance: owner.azmBalance === null ? null : String(owner.azmBalance),
        };
    };

    /** An order that was genuinely committed in USDC before the cedi contract: seeded directly. */
    const seedCommittedOrder = async ({ idempotencyKey, amount = 102.5, customerId } = {}) => {
        const orderRef = `POS-SEED-${++seq}`;
        const order = await db.businessOrder.create({
            data: {
                businessProfileId: A.biz.id,
                customerId: customerId || A.owner.id,
                status: 'COMPLETED',
                orderRef,
                title: 'POS Sale (CASH)',
                amountUsdc: new Prisma.Decimal(amount),
                paymentMethod: 'CASH',
                idempotencyKey: idempotencyKey || `seed-${seq}`,
                cashReceived: new Prisma.Decimal(200),
                cashChange: new Prisma.Decimal(200).minus(new Prisma.Decimal(amount)),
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
                metadata: { orderRef, paymentMethod: 'CASH' },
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
        global.__POS_USER__ = null;
        await db.$executeRawUnsafe('TRUNCATE TABLE "BusinessLedgerEntry", "BusinessOrderItem", "BusinessOrder", "AzmSpendLog", "BusinessTaxPreset", "RecipeIngredient", "InventoryItem", "BusinessProduct", "BusinessProfile", "User" RESTART IDENTITY CASCADE');
    });

    beforeEach(async () => {
        // The seeded product carries a USDC price (50) and NO cedi price. A test
        // that wants to sell it confirms one; a test that does not is proving
        // that the USDC price is never a way to sell.
        A = await seedBusiness(db);
        asUser(A.owner);
        await db.businessProduct.update({ where: { id: A.product.id }, data: { stockQty: 100 } });
        await db.businessTaxPreset.create({
            data: { businessProfileId: A.biz.id, name: 'VAT', type: 'PERCENTAGE', value: 2.5, isDefault: true },
        });
    });

    // ── the contract itself ────────────────────────────────────────────────
    test('the settlement contract is fixed in code and cannot be changed by configuration', () => {
        expect(POS_SETTLEMENT_CONTRACT).toEqual({ enabled: true, orderCurrency: 'GHS' });
        expect(Object.isFrozen(POS_SETTLEMENT_CONTRACT)).toBe(true);
        // No environment flag is consulted anywhere: no candidate variable can
        // close the till, move it to another currency or re-open a refused
        // method, because the contract object is the only input and it is frozen.
        const saved = { ...process.env };
        for (const k of ['POS_SETTLEMENT_ENABLED', 'POS_CASH_SETTLEMENT_ENABLED']) process.env[k] = 'false';
        process.env.POS_ORDER_CURRENCY = 'USDC';
        try {
            expect(POS_SETTLEMENT_CONTRACT).toEqual({ enabled: true, orderCurrency: 'GHS' });
        } finally {
            process.env = saved;
        }
    });

    // ── 1. CASH is a truthful cedi sale ────────────────────────────────────
    test('1. a new CASH order is recorded in cedis: order, line, income row, stock and exact change', async () => {
        await confirmGhsPrice('51.25');
        const res = await posOrder(saleBody({ paymentMethod: 'CASH' }));

        // 2 x 51.25 = 102.50. 2.5% = 2.5625 -> 2.56 (HALF_UP to the pesewa).
        // 102.50 + 2.56 = 105.06. Cash 1000.00 -> change 894.94.
        expect(res.status).toBe(201);
        expect(res.body).toMatchObject({
            success: true,
            duplicate: false,
            currency: 'GHS',
            computedSubtotal: '102.50',
            computedTax: '2.56',
            computedGrand: '105.06',
            change: '894.94',
        });

        const [order] = await db.$queryRawUnsafe(
            `SELECT "currency", "amountGhs"::text AS ghs, "amountUsdc", "status"::text AS status, "paymentMethod",
                    "cashReceived"::text AS cash, "cashChange"::text AS change, "customerId"
             FROM "BusinessOrder" WHERE id = $1`, res.body.order.id);
        expect(order).toEqual({
            currency: 'GHS', ghs: '105.06', amountUsdc: null, status: 'COMPLETED', paymentMethod: 'CASH',
            cash: '1000.00000000', change: '894.94000000',
            // A walk-in sale belongs to no one, not to the cashier who rang it up.
            customerId: null,
        });

        const lines = await db.$queryRawUnsafe(
            `SELECT "quantity", "unitPrice", "lineTotal", "unitPriceGhs"::text AS ghs_unit, "lineTotalGhs"::text AS ghs_total
             FROM "BusinessOrderItem" WHERE "orderId" = $1`, res.body.order.id);
        expect(lines).toEqual([{ quantity: 2, unitPrice: null, lineTotal: null, ghs_unit: '51.25', ghs_total: '102.50' }]);

        const [entry] = await db.$queryRawUnsafe(
            `SELECT "type"::text AS type, "currency", "amount", "amountGhs"::text AS ghs, "sourceType"
             FROM "BusinessLedgerEntry" WHERE "sourceId" = $1`, res.body.order.id);
        expect(entry).toMatchObject({ type: 'INCOME', currency: 'GHS', amount: null, sourceType: 'POS_SALE' });
        expect(new Prisma.Decimal(entry.ghs).equals('105.06')).toBe(true);

        expect(await snapshot()).toMatchObject({ orders: 1, lines: 1, ledger: 1, azmSpend: 0, stock: 98 });
    });

    test('1b. with no confirmed cedi price there is no sale: the USDC price is never a fallback', async () => {
        const before = await snapshot();
        const res = await posOrder(saleBody({ paymentMethod: 'CASH' }));

        expect(res.status).toBe(422);
        expect(res.body.success).toBe(false);
        expect(res.body.code).toBe(POS_GHS_PRICE_UNAVAILABLE_CODE);
        expect(res.body.products).toEqual([{ productId: A.product.id, name: 'Test Product' }]);
        // The response must not read as accepted/created/reserved.
        expect(res.body.order).toBeUndefined();
        expect(res.body.computedGrand).toBeUndefined();
        expect(JSON.stringify(res.body)).not.toMatch(/orderRef|computedGrand|"status":"COMPLETED"/);
        expect(await snapshot()).toEqual(before);
    });

    test('1c. a sale that names a customer is refused on both routes and writes nothing', async () => {
        await confirmGhsPrice('51.25');
        const before = await snapshot();
        // The cashier's own id included: naming anyone puts the sale on their account.
        for (const customerId of [A.owner.id, 999999]) {
            // eslint-disable-next-line no-await-in-loop
            const res = await posOrder(saleBody({ paymentMethod: 'CASH', customerId }));
            expect(res.status).toBe(400);
            expect(res.body.code).toBe(POS_VALIDATION_CODE);
            expect(res.body.order).toBeUndefined();
        }
        const alias = await cashSaleAlias({ items: saleBody().items, cashReceived: 1000, customerId: A.owner.id, idempotencyKey: `named-${++seq}` });
        expect(alias.status).toBe(400);
        expect(alias.body.code).toBe(POS_VALIDATION_CODE);
        expect(await snapshot()).toEqual(before);
    });

    // ── 2/3. AZM and SPLIT refused, and permanently so ─────────────────────
    test('2. a new AZM order is refused and debits nobody', async () => {
        await confirmGhsPrice();
        const before = await snapshot();
        const res = await posOrder(saleBody({ paymentMethod: 'AZM', azmAmount: 102.5 }));

        expect(res.status).toBe(422);
        expect(res.body.code).toBe(POS_PAYMENT_METHOD_UNSUPPORTED_CODE);
        expect(res.body.message).toContain('AZM is loyalty value');
        const after = await snapshot();
        expect(after).toEqual(before);
        // Specifically: the cashier's personal loyalty balance is untouched and
        // no AZM spend record exists.
        expect(after.azmBalance).toBe(before.azmBalance);
        expect(after.azmSpend).toBe(0);
    });

    test('3. a new SPLIT order is refused', async () => {
        await confirmGhsPrice();
        const before = await snapshot();
        const res = await posOrder(saleBody({ paymentMethod: 'SPLIT', azmAmount: 50, cashGiven: 500 }));
        expect(res.status).toBe(422);
        expect(res.body.code).toBe(POS_PAYMENT_METHOD_UNSUPPORTED_CODE);
        expect(await snapshot()).toEqual(before);
    });

    // ── 4. cash is the only way to pay ─────────────────────────────────────
    test('4. every payment method other than cash is refused, none slips through', async () => {
        // A sellable product, so a method that slipped through WOULD sell.
        await confirmGhsPrice();
        const methods = ['CARD', 'MOBILE_MONEY', 'MOMO', 'BANK', 'TRANSFER', 'USDC', 'GHS_CASH',
            'CASH_ON_DELIVERY', 'WALLET', 'azm', 'split', 'AZM', 'SPLIT'];
        const before = await snapshot();
        const seen = new Set();

        for (const paymentMethod of methods) {
            // eslint-disable-next-line no-await-in-loop
            const res = await posOrder(saleBody({ paymentMethod, azmAmount: 10 }));
            expect([400, 422]).toContain(res.status);
            expect(res.body.success).toBe(false);
            expect(res.body.order).toBeUndefined();
            // A refusal is always machine-readable, never a bare 201/200.
            expect([POS_PAYMENT_METHOD_UNSUPPORTED_CODE, POS_VALIDATION_CODE]).toContain(res.body.code);
            seen.add(res.body.code);
        }
        // AZM-shaped and unknown methods were refused through their intended
        // codes rather than one accidental path.
        expect(seen.has(POS_PAYMENT_METHOD_UNSUPPORTED_CODE)).toBe(true);
        expect(seen.has(POS_VALIDATION_CODE)).toBe(true);
        expect(await snapshot()).toEqual(before);

        // Cash is cash however it is spelled, and it is the default.
        for (const paymentMethod of ['cash', '', undefined]) {
            // eslint-disable-next-line no-await-in-loop
            const res = await posOrder(saleBody({ paymentMethod }));
            expect(res.status).toBe(201);
            expect(res.body.currency).toBe('GHS');
            expect(res.body.order.paymentMethod).toBe('CASH');
        }
        expect(await snapshot()).toMatchObject({ orders: 3, ledger: 3, stock: 94 });
    });

    // ── 5. a sale committed before the cedi contract still replays ──────────
    test('5. a sale committed in USDC replays with its original identity, labelled USDC', async () => {
        const key = 'committed-replay-key';
        const committed = await seedCommittedOrder({ idempotencyKey: key, amount: 102.5 });
        const before = await snapshot();

        const res = await posOrder(saleBody({ paymentMethod: 'CASH', idempotencyKey: key }));
        expect(res.status).toBe(200);
        expect(res.body.success).toBe(true);
        expect(res.body.duplicate).toBe(true);
        expect(res.body.order.id).toBe(committed.id);
        expect(res.body.order.orderRef).toBe(committed.orderRef);
        // Never relabelled as cedis: the currency says what the numbers are.
        expect(res.body.currency).toBe('USDC');
        expect(res.body.computedGrand).toBe('102.50000000');
        expect(res.body.change).toBe('97.50000000');

        // The legacy alias replays the same durable order.
        const alias = await cashSaleAlias({ items: saleBody().items, cashReceived: 1000, idempotencyKey: key });
        expect(alias.status).toBe(200);
        expect(alias.body.order.id).toBe(committed.id);
        expect(alias.body.message).toBe('Duplicate (idempotent)');
        expect(alias.body.currency).toBe('USDC');

        // Replay wrote nothing new.
        expect(await snapshot()).toEqual(before);
    });

    test('5b. the service sells a NEW order in cedis and still replays an old USDC one', async () => {
        await confirmGhsPrice('51.25');
        const key = 'service-level-replay';
        const committed = await seedCommittedOrder({ idempotencyKey: key });
        const service = new PosOrderService(db);

        // Direct service call: the contract is inside the service, not the route.
        const fresh = await service.createOrder({
            businessProfileId: A.biz.id, actorId: A.owner.id,
            items: [{ productId: A.product.id, quantity: 1 }],
            paymentMethod: 'CASH', cashGiven: 500, idempotencyKey: `fresh-${++seq}`,
        });
        expect(fresh).toMatchObject({ duplicate: false, currency: 'GHS', computedSubtotal: '51.25', computedTax: '1.28', computedGrand: '52.53', change: '447.47' });

        const replay = await service.createOrder({
            businessProfileId: A.biz.id, actorId: A.owner.id,
            items: [{ productId: A.product.id, quantity: 1 }],
            paymentMethod: 'CASH', cashGiven: 500, idempotencyKey: key,
        });
        expect(replay.duplicate).toBe(true);
        expect(replay.order.id).toBe(committed.id);
        expect(replay.currency).toBe('USDC');
    });

    // ── 6-10. a refusal writes nothing at all ──────────────────────────────
    test('6-10. a refusal creates no order, line, ledger row, stock move, or loyalty spend', async () => {
        const before = await snapshot();
        expect(before).toMatchObject({ orders: 0, lines: 0, ledger: 0, azmSpend: 0, stock: 100 });

        // No cedi price is confirmed, so every one of these is a refusal.
        await posOrder(saleBody({ paymentMethod: 'CASH' }));
        await posOrder(saleBody({ paymentMethod: 'AZM', azmAmount: 20 }));
        await posOrder(saleBody({ paymentMethod: 'SPLIT', azmAmount: 20, cashGiven: 500 }));
        await cashSaleAlias({ items: saleBody().items, cashReceived: 1000, idempotencyKey: `aliased-${++seq}` });

        const after = await snapshot();
        expect(after).toEqual(before);
        // No payment intent, provider dispatch, reservation or settlement row
        // exists in this deployment; assert the tables a sale would have to
        // touch are all still empty.
        expect(after.orders).toBe(0);
        expect(after.lines).toBe(0);
        expect(after.ledger).toBe(0);
        expect(after.azmSpend).toBe(0);
        expect(after.stock).toBe(100);
    });

    // ── 11. no phantom idempotency state ───────────────────────────────────
    test('11. a refused request leaves no phantom idempotency record', async () => {
        const key = `phantom-${++seq}`;
        const body = saleBody({ idempotencyKey: key });

        const first = await posOrder(body);
        expect(first.body.code).toBe(POS_GHS_PRICE_UNAVAILABLE_CODE);
        // Nothing durable carries the key, so nothing can look committed.
        expect(await db.businessOrder.findFirst({ where: { idempotencyKey: key } })).toBeNull();

        // Reusing the key with a DIFFERENT body must give the same refusal, not
        // a fingerprint conflict against a phantom order.
        const second = await posOrder(saleBody({ idempotencyKey: key, cashGiven: 2000 }));
        expect(second.status).toBe(422);
        expect(second.body.code).toBe(POS_GHS_PRICE_UNAVAILABLE_CODE);
        expect(second.body.message).not.toContain('different POS request');

        // And again, unchanged: still refused, still nothing stored.
        const third = await posOrder(body);
        expect(third.body.code).toBe(POS_GHS_PRICE_UNAVAILABLE_CODE);
        expect(await db.businessOrder.count()).toBe(0);
        expect(await db.businessLedgerEntry.count()).toBe(0);
    });

    // ── 12. infrastructure failure is not a contractual refusal ─────────────
    test('12. a simulated database failure answers 500, not a typed refusal', async () => {
        // The REAL client stays in place for auth/permission middleware; only the
        // service's first durable read fails, which is what an unreachable
        // database looks like from inside the settlement path.
        const outage = () => {
            const e = new Error('connect ECONNREFUSED 127.0.0.1:5432');
            e.code = 'P1001';
            return e;
        };
        const broken = new Proxy(db, {
            get(target, prop) {
                if (prop === 'businessOrder') {
                    return { findFirst: async () => { throw outage(); }, count: async () => 0 };
                }
                const value = target[prop];
                return typeof value === 'function' ? value.bind(target) : value;
            },
        });
        const brokenApp = buildApp(broken);
        const res = await request(brokenApp).post('/api/business-os/pos/order').send({
            items: [{ productId: 'anything', quantity: 1 }], paymentMethod: 'CASH', idempotencyKey: 'boom-1',
        });

        expect(res.status).toBe(500);
        expect(res.body.code).toBe(POS_INTERNAL_CODE);
        expect(res.body.code).not.toBe(POS_SETTLEMENT_REFUSAL_CODE);
        expect(res.body.message).toBe('POS order could not be processed.');
        // No driver text, host, port or stack reaches the client.
        expect(JSON.stringify(res.body)).not.toMatch(/ECONNREFUSED|5432|P1001|at .*\.js:/);
    });

    test('12b. a failure after the order is written rolls the whole sale back', async () => {
        await confirmGhsPrice('51.25');
        const before = await snapshot();
        // The income row cannot be written. Everything before it in the same
        // transaction — the stock decrement, the order, its line — must go too.
        const failingLedger = (tx) => new Proxy(tx, {
            get(target, prop) {
                if (prop === 'businessLedgerEntry') {
                    return {
                        findFirst: (args) => target.businessLedgerEntry.findFirst(args),
                        create: async () => { throw Object.assign(new Error('server closed the connection unexpectedly'), { code: 'P1017' }); },
                    };
                }
                const value = target[prop];
                return typeof value === 'function' ? value.bind(target) : value;
            },
        });
        const broken = new Proxy(db, {
            get(target, prop) {
                if (prop === '$transaction') return (fn, options) => target.$transaction((tx) => fn(failingLedger(tx)), options);
                const value = target[prop];
                return typeof value === 'function' ? value.bind(target) : value;
            },
        });

        const res = await request(buildApp(broken)).post('/api/business-os/pos/order').send(saleBody({ paymentMethod: 'CASH' }));

        expect(res.status).toBe(500);
        expect(res.body).toEqual({ success: false, code: POS_INTERNAL_CODE, message: 'POS order could not be processed.' });
        // Order and income row commit together or not at all.
        expect(await snapshot()).toEqual(before);
    });

    // ── 13. both endpoints share the one settlement authority ──────────────
    test('13. the canonical route and the legacy alias both sell through the same service', async () => {
        await confirmGhsPrice('51.25');
        const canonical = await posOrder(saleBody({ paymentMethod: 'CASH' }));
        const alias = await cashSaleAlias({ items: [{ productId: A.product.id, quantity: 1 }], cashReceived: 1000, idempotencyKey: `alias-${++seq}` });

        expect(canonical.status).toBe(201);
        expect(alias.status).toBe(201);
        for (const res of [canonical, alias]) {
            expect(res.body.success).toBe(true);
            expect(res.body.currency).toBe('GHS');
        }
        expect(alias.body.computedGrand).toBe('52.53');
        expect(await db.businessOrder.count({ where: { currency: 'GHS', amountUsdc: null } })).toBe(2);
        expect(await db.businessLedgerEntry.count({ where: { currency: 'GHS', amount: null } })).toBe(2);
    });

    // ── 14. unrelated reads still work ─────────────────────────────────────
    test('14. order-history reads still work, including a committed order', async () => {
        const committed = await seedCommittedOrder({ amount: 42 });
        const res = await request(app).get('/api/business-os/analytics/predictive');
        expect(res.status).toBe(200);
        expect(res.body.success).not.toBe(false);
        // The committed order is readable through the normal path.
        const stored = await db.businessOrder.findUnique({ where: { id: committed.id } });
        expect(stored.status).toBe('COMPLETED');
        expect(Number(stored.amountUsdc)).toBeCloseTo(42, 8);
    });
});
