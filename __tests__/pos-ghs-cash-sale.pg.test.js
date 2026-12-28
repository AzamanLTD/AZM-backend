/**
 * A till cash sale, in cedis, on real PostgreSQL, through the real routers.
 *
 * WHAT THIS PROVES: a walk-in cash sale is recorded as what it is. The order
 * says GHS and carries its total in the cedi column with no USDC amount; every
 * line carries the merchant's confirmed cedi price in the cedi line columns and
 * nothing in the USDC ones; the merchant's income is one native-GHS ledger row;
 * stock goes down once; and all of it commits together or not at all.
 *
 * Every product here is given a USDC price of 999 on purpose. Nothing may ever
 * read it: a total with 999 in it means the till fell back to another currency.
 *
 * The shape claims are checked with raw SQL, not through the Prisma client, so
 * the test reads what the database holds rather than what the client maps.
 */
const request = require('supertest');
const express = require('express');

jest.mock('../middleware/authMiddleware', () => ({
    protect: (req, _res, next) => { req.user = global.__TILL_USER__; next(); },
    adminOnly: (_req, _res, next) => next(),
}));

jest.mock('../middleware/banGuardMiddleware', () => {
    const actual = jest.requireActual('../middleware/banGuardMiddleware');
    return { ...actual, protectActive: (_req, _res, next) => next() };
});

const { PrismaClient, Prisma } = require('@prisma/client');
const businessOSRoutes = require('../routes/businessOSRoutes');
const businessOSPosRoutes = require('../routes/businessOSPosRoutes');
const { PosOrderService } = require('../services/businessOS/posOrderService');
const { BusinessLedgerService } = require('../services/businessOS/businessLedgerService');
const businessOrderService = require('../services/businessOrderService');
const priceService = require('../services/businessPriceService');

const url = process.env.TEST_DATABASE_URL;
if (!url) console.warn('[pos-ghs-cash-sale] TEST_DATABASE_URL not set — skipping.');
const run = url ? describe : describe.skip;

run('till cash sale in native GHS (real PostgreSQL)', () => {
    let db;
    let app;
    let seq = 0;

    const NAME = 'TillGhs Test';
    const USER = 'tillghs-user';

    const asUser = (user) => { global.__TILL_USER__ = user ? { id: user.id } : null; };

    beforeAll(() => {
        db = new PrismaClient();
        app = express();
        app.use(express.json());
        app.set('prisma', db);
        app.set('logger', { error: () => {}, warn: () => {} });
        // Mirror src/routes/index.js mount order: canonical POS router first.
        app.use('/api/business-os', businessOSPosRoutes);
        app.use('/api/business-os', businessOSRoutes);
    });
    afterAll(async () => { await db.$disconnect(); });
    // The till takes a sale only when the owner's switch is on (off by
    // default): open it for these suites, and close it again after.
    beforeAll(async () => { await db.$executeRawUnsafe('INSERT INTO "GlobalSettings" ("id", "updatedAt", "posCashTillEnabled") VALUES (1, now(), true) ON CONFLICT ("id") DO UPDATE SET "posCashTillEnabled" = true'); });
    afterAll(async () => { await db.$executeRawUnsafe('UPDATE "GlobalSettings" SET "posCashTillEnabled" = false WHERE id = 1'); });

    async function cleanup() {
        global.__TILL_USER__ = null;
        const profiles = await db.businessProfile.findMany({
            where: { businessName: { startsWith: NAME } }, select: { id: true },
        });
        const ids = profiles.map((p) => p.id);
        if (ids.length) {
            // Order rows first: lines cascade from the order, and a product
            // cannot go while a line still points at it.
            await db.businessOrder.deleteMany({ where: { businessProfileId: { in: ids } } });
            await db.businessLedgerEntry.deleteMany({ where: { businessProfileId: { in: ids } } });
            await db.businessTaxPreset.deleteMany({ where: { businessProfileId: { in: ids } } });
            await db.businessProduct.deleteMany({ where: { businessProfileId: { in: ids } } });
        }
        await db.businessProfile.deleteMany({ where: { businessName: { startsWith: NAME } } });
        await db.user.deleteMany({ where: { username: { startsWith: USER } } });
    }

    beforeEach(cleanup);
    afterAll(cleanup);

    async function seed({ taxPercent = null } = {}) {
        seq += 1;
        const stamp = `${Date.now()}-${seq}`;
        const owner = await db.user.create({
            data: { username: `${USER}-o${stamp}`, email: `tillghs-o${stamp}@t.test`, password: 'x' },
        });
        const profile = await db.businessProfile.create({
            data: {
                userId: owner.id,
                businessName: `${NAME} ${stamp}`,
                bizId: `BIZ-TG-${seq}-${String(Date.now()).slice(-6)}`,
                category: 'FOOD_BEVERAGE',
                kybStatus: 'VERIFIED',
                isVerified: true,
            },
        });
        if (taxPercent !== null) {
            await db.businessTaxPreset.create({
                data: { businessProfileId: profile.id, name: 'VAT', type: 'PERCENTAGE', value: new Prisma.Decimal(taxPercent), isDefault: true },
            });
        }
        asUser(owner);
        return { owner, profile };
    }

    /** The merchant confirms a cedi price, through the real price write path. */
    const confirmGhsPrice = (product, owner, amountGhs) => db.$transaction((tx) => priceService.setPrice(tx, {
        businessProductId: product.id, amountGhs, confirmedByType: 'BUSINESS', confirmedById: String(owner.id),
    }));

    async function seedProduct(profile, owner, { name, priceGhs = null, stockQty = null, barcode = null, sku = null }) {
        seq += 1;
        const product = await db.businessProduct.create({
            data: {
                businessProfileId: profile.id,
                name,
                // Never the till's price. See the note at the top of this file.
                priceUsdc: new Prisma.Decimal('999'),
                slug: `tillghs-${Date.now()}-${seq}`,
                stockQty,
                barcode,
                sku,
            },
        });
        if (priceGhs !== null) await confirmGhsPrice(product, owner, priceGhs);
        return product;
    }

    const posOrder = (body) => request(app).post('/api/business-os/pos/order').send(body);
    const cashSaleAlias = (body) => request(app).post('/api/business-os/pos/cash-sale').send(body);

    /** Everything a sale could write for one business, read as one snapshot. */
    async function snapshot(profile) {
        const [orders, lines, ledger, products] = await Promise.all([
            db.businessOrder.count({ where: { businessProfileId: profile.id } }),
            db.businessOrderItem.count({ where: { order: { businessProfileId: profile.id } } }),
            db.businessLedgerEntry.count({ where: { businessProfileId: profile.id } }),
            db.businessProduct.findMany({ where: { businessProfileId: profile.id }, select: { name: true, stockQty: true }, orderBy: { name: 'asc' } }),
        ]);
        return { orders, lines, ledger, stock: Object.fromEntries(products.map((p) => [p.name, p.stockQty])) };
    }

    const orderRow = async (orderId) => (await db.$queryRawUnsafe(
        `SELECT "currency", "amountGhs"::text AS ghs, "amountUsdc"::text AS usdc, "status"::text AS status,
                "paymentMethod", "cashReceived"::text AS cash, "cashChange"::text AS change, "customerId", "title"
         FROM "BusinessOrder" WHERE id = $1`, orderId))[0];

    const lineRows = (orderId) => db.$queryRawUnsafe(
        `SELECT "name", "quantity", "unitPrice"::text AS usdc_unit, "lineTotal"::text AS usdc_total,
                "unitPriceGhs"::text AS ghs_unit, "lineTotalGhs"::text AS ghs_total
         FROM "BusinessOrderItem" WHERE "orderId" = $1 ORDER BY "name"`, orderId);

    const ledgerRows = (profile) => db.$queryRawUnsafe(
        `SELECT "type"::text AS type, "category", "currency", "amount"::text AS amount, "amountGhs"::text AS ghs,
                "sourceType", "sourceId", "metadata"
         FROM "BusinessLedgerEntry" WHERE "businessProfileId" = $1 ORDER BY "createdAt"`, profile.id);

    // ── the sale itself ──────────────────────────────────────────────────────
    test('a sale writes the order, its lines and one income row in cedis, and takes stock once', async () => {
        const { owner, profile } = await seed({ taxPercent: '15' });
        // 3 x 0.10 is the classic float trap: 0.30000000000000004.
        const kelewele = await seedProduct(profile, owner, { name: 'Kelewele', priceGhs: '0.10', stockQty: 10 });
        const waakye = await seedProduct(profile, owner, { name: 'Waakye', priceGhs: '12.35' });

        const res = await posOrder({
            items: [{ productId: kelewele.id, qty: 3 }, { productId: waakye.id, quantity: 1 }],
            paymentMethod: 'CASH', cashGiven: 20, idempotencyKey: `till-${seq}-a`, source: 'POS',
        });

        // 0.30 + 12.35 = 12.65. 15% of 12.65 = 1.8975 -> 1.90 (HALF_UP to the
        // pesewa). 12.65 + 1.90 = 14.55. Cash 20.00 -> change 5.45.
        expect(res.status).toBe(201);
        expect(res.body).toMatchObject({
            success: true,
            duplicate: false,
            currency: 'GHS',
            computedSubtotal: '12.65',
            computedTax: '1.90',
            computedGrand: '14.55',
            change: '5.45',
            lines: [
                { productId: kelewele.id, name: 'Kelewele', quantity: 3, unitPrice: '0.10', lineTotal: '0.30' },
                { productId: waakye.id, name: 'Waakye', quantity: 1, unitPrice: '12.35', lineTotal: '12.35' },
            ],
        });
        const orderId = res.body.order.id;
        expect(res.body.order.orderRef).toMatch(/^POS-/);

        // The order: cedis in the cedi column, NO USDC amount, cash in cedis.
        expect(await orderRow(orderId)).toEqual({
            currency: 'GHS',
            ghs: '14.55',
            usdc: null,
            status: 'COMPLETED',
            paymentMethod: 'CASH',
            cash: '20.00000000',
            change: '5.45000000',
            customerId: null, // a walk-in sale belongs to no one, not the cashier
            title: 'POS Sale (CASH)',
        });

        // The lines: cedi columns filled, USDC columns empty. Not zero: empty.
        expect(await lineRows(orderId)).toEqual([
            { name: 'Kelewele', quantity: 3, usdc_unit: null, usdc_total: null, ghs_unit: '0.10', ghs_total: '0.30' },
            { name: 'Waakye', quantity: 1, usdc_unit: null, usdc_total: null, ghs_unit: '12.35', ghs_total: '12.35' },
        ]);

        // The merchant's income: one native-GHS row for the whole total.
        const ledger = await ledgerRows(profile);
        expect(ledger).toHaveLength(1);
        expect(ledger[0]).toMatchObject({
            type: 'INCOME', category: 'SALES', currency: 'GHS', amount: null, sourceType: 'POS_SALE', sourceId: orderId,
        });
        // A 14.55 GHS sale must not appear as 14.55 USDC of income.
        expect(new Prisma.Decimal(ledger[0].ghs).equals('14.55')).toBe(true);
        expect(ledger[0].metadata).toMatchObject({
            paymentMethod: 'CASH', currency: 'GHS', source: 'POS',
            subtotal: '12.65', tax: '1.90', cashReceived: '20.00', cashChange: '5.45', items: 2,
        });
        // The line as charged, to the pesewa (1.8975 -> 1.90).
        expect(ledger[0].metadata.taxLines).toEqual([
            { name: 'VAT', type: 'PERCENTAGE', value: '15', currency: null, computedAmount: '1.90000000' },
        ]);
        expect(res.body.taxLines).toEqual([
            { name: 'VAT', type: 'PERCENTAGE', value: '15', currency: null, applied: true, amount: '1.90' },
        ]);

        // Stock went down by exactly the quantity sold. The retail checkout
        // trigger also watches order lines; it must not take stock a second
        // time for a sale the till has already accounted for.
        expect((await snapshot(profile)).stock).toEqual({ Kelewele: 7, Waakye: null });
    });

    test('the legacy cash-sale alias records the same truthful cedi sale', async () => {
        const { owner, profile } = await seed();
        const jollof = await seedProduct(profile, owner, { name: 'Jollof', priceGhs: '25.50', stockQty: 4 });

        const res = await cashSaleAlias({
            items: [{ productId: jollof.id, quantity: 2 }], cashReceived: '60.00', idempotencyKey: `till-${seq}-alias`,
        });

        expect(res.status).toBe(201);
        expect(res.body).toMatchObject({
            success: true, duplicate: false, currency: 'GHS',
            computedSubtotal: '51.00', computedTax: '0.00', computedGrand: '51.00', change: '9.00',
        });
        expect(await orderRow(res.body.order.id)).toMatchObject({ currency: 'GHS', ghs: '51.00', usdc: null });
        expect((await snapshot(profile)).stock).toEqual({ Jollof: 2 });
    });

    // ── exact pesewa boundaries ──────────────────────────────────────────────
    test('cash one pesewa short is refused and writes nothing; exact cash gives zero change', async () => {
        const { owner, profile } = await seed();
        const waakye = await seedProduct(profile, owner, { name: 'Waakye', priceGhs: '12.35', stockQty: 3 });
        const before = await snapshot(profile);

        const short = await posOrder({ items: [{ productId: waakye.id, quantity: 1 }], cashGiven: '12.34', idempotencyKey: `till-${seq}-short` });
        expect(short.status).toBe(400);
        expect(short.body).toEqual({
            success: false,
            code: 'POS_INSUFFICIENT_CASH',
            message: 'Insufficient cash received.',
            currency: 'GHS',
            required: '12.35',
            received: '12.34',
            shortBy: '0.01',
        });
        expect(await snapshot(profile)).toEqual(before);

        const exact = await posOrder({ items: [{ productId: waakye.id, quantity: 1 }], cashGiven: '12.35', idempotencyKey: `till-${seq}-exact` });
        expect(exact.status).toBe(201);
        expect(exact.body.change).toBe('0.00');
        // Zero change is recorded as zero, not left empty.
        expect(await orderRow(exact.body.order.id)).toMatchObject({ ghs: '12.35', cash: '12.35000000', change: '0.00000000' });
    });

    test('sub-pesewa cash is refused before anything is written', async () => {
        const { owner, profile } = await seed();
        const waakye = await seedProduct(profile, owner, { name: 'Waakye', priceGhs: '12.35' });
        const before = await snapshot(profile);

        const res = await posOrder({ items: [{ productId: waakye.id, quantity: 1 }], cashGiven: '20.005' });
        expect(res.status).toBe(400);
        expect(res.body.code).toBe('POS_VALIDATION_ERROR');
        expect(res.body.message).toContain('at most 2 decimal places');
        expect(await snapshot(profile)).toEqual(before);
    });

    // ── no cedi price, no sale ───────────────────────────────────────────────
    test('a cart with one line that has no cedi price is refused whole and writes nothing', async () => {
        const { owner, profile } = await seed();
        const priced = await seedProduct(profile, owner, { name: 'Priced', priceGhs: '10.00', stockQty: 5 });
        const unpriced = await seedProduct(profile, owner, { name: 'Unpriced', stockQty: 5 });
        const before = await snapshot(profile);
        const key = `till-${seq}-mixed`;

        const res = await posOrder({
            items: [{ productId: priced.id, quantity: 1 }, { productId: unpriced.id, quantity: 2 }],
            cashGiven: '5000.00', idempotencyKey: key,
        });

        expect(res.status).toBe(422);
        expect(res.body.success).toBe(false);
        expect(res.body.code).toBe('GHS_PRICE_UNAVAILABLE');
        expect(res.body.currency).toBe('GHS');
        // The refusal names the product, so the cashier knows what to fix.
        expect(res.body.products).toEqual([{ productId: unpriced.id, name: 'Unpriced' }]);
        expect(res.body.message).toContain('Unpriced');
        expect(res.body.order).toBeUndefined();

        // Nothing at all: no order, no line, no income row, no stock move —
        // not even for the line that DID have a price — and no claim on the key.
        expect(await snapshot(profile)).toEqual(before);
        expect(await db.businessOrder.findFirst({ where: { idempotencyKey: key } })).toBeNull();

        // Once the merchant confirms a price, the SAME key sells: the refusal
        // left nothing behind that could look committed.
        await confirmGhsPrice(unpriced, owner, '2.50');
        const retry = await posOrder({
            items: [{ productId: priced.id, quantity: 1 }, { productId: unpriced.id, quantity: 2 }],
            cashGiven: '5000.00', idempotencyKey: key,
        });
        expect(retry.status).toBe(201);
        expect(retry.body.computedGrand).toBe('15.00');
        expect((await snapshot(profile)).stock).toEqual({ Priced: 4, Unpriced: 3 });
    });

    test('a migrated or future-dated price is not a price the till will charge', async () => {
        const { owner, profile } = await seed();
        const migrated = await seedProduct(profile, owner, { name: 'Migrated' });
        await db.businessPrice.create({
            data: {
                businessProductId: migrated.id, currency: 'GHS', amountExact: new Prisma.Decimal('77.77'),
                confirmedByType: 'MIGRATION', confirmedAt: new Date(), note: 'tillghs-migration',
            },
        });
        const future = await seedProduct(profile, owner, { name: 'Future' });
        await db.businessPrice.create({
            data: {
                businessProductId: future.id, currency: 'GHS', amountExact: new Prisma.Decimal('99.99'),
                confirmedByType: 'BUSINESS', confirmedById: String(owner.id), confirmedAt: new Date(),
                effectiveFrom: new Date(Date.now() + 24 * 60 * 60 * 1000), note: 'tillghs-future',
            },
        });
        const before = await snapshot(profile);

        const res = await posOrder({
            items: [{ productId: migrated.id, quantity: 1 }, { productId: future.id, quantity: 1 }], cashGiven: '5000.00',
            idempotencyKey: `till-${seq}-unpriced`,
        });
        expect(res.status).toBe(422);
        expect(res.body.code).toBe('GHS_PRICE_UNAVAILABLE');
        expect(res.body.products.map((p) => p.name).sort()).toEqual(['Future', 'Migrated']);
        expect(await snapshot(profile)).toEqual(before);
    });

    // ── what a cedi cash sale cannot carry ───────────────────────────────────
    test('a tip, or an option the product does not have, is refused on both routes and writes nothing', async () => {
        const { owner, profile } = await seed();
        const waakye = await seedProduct(profile, owner, { name: 'Waakye', priceGhs: '12.35', stockQty: 3 });
        const before = await snapshot(profile);

        const tipCanonical = await posOrder({ items: [{ productId: waakye.id, quantity: 1 }], cashGiven: '20.00', tipAmount: '1.00' });
        expect(tipCanonical.status).toBe(422);
        expect(tipCanonical.body.code).toBe('POS_TIP_UNSUPPORTED');

        const tipAlias = await cashSaleAlias({ items: [{ productId: waakye.id, quantity: 1 }], cashReceived: '20.00', tipAmount: 1 });
        expect(tipAlias.status).toBe(422);
        expect(tipAlias.body.code).toBe('POS_TIP_UNSUPPORTED');

        // A size the product does not have. A line names its size and is priced
        // like the basket's (till-sizes-undo.pg.test.js); this one has none.
        const unknown = await posOrder({
            items: [{ productId: waakye.id, quantity: 1, variants: { Size: 'Large' } }], cashGiven: '20.00', idempotencyKey: `till-${seq}-unknown`,
        });
        expect(unknown.status).toBe(400);
        expect(unknown.body.code).toBe('INVALID_PRODUCT_OPTIONS');
        expect(unknown.body.productId).toBe(waakye.id);

        // A size nobody priced in cedis (one with a cedi price is sold:
        // eat-kitchen-tickets.pg.test.js).
        await db.businessProduct.update({ where: { id: waakye.id }, data: { variants: [{ name: 'Size', options: [{ name: 'Large', priceDelta: 2 }] }] } });
        const optioned = await posOrder({
            items: [{ productId: waakye.id, quantity: 1, variants: { Size: 'Large' } }], cashGiven: '20.00', idempotencyKey: `till-${seq}-option`,
        });
        expect(optioned.status).toBe(422);
        expect(optioned.body.code).toBe('GHS_OPTION_PRICE_UNAVAILABLE');

        expect(await snapshot(profile)).toEqual(before);
    });

    // ── stock ────────────────────────────────────────────────────────────────
    test('a sale that stock cannot cover is refused with a typed answer and writes nothing', async () => {
        const { owner, profile } = await seed();
        const last = await seedProduct(profile, owner, { name: 'Last One', priceGhs: '5.00', stockQty: 1 });
        const before = await snapshot(profile);

        const res = await posOrder({ items: [{ productId: last.id, quantity: 2 }], cashGiven: '50.00', idempotencyKey: `till-${seq}-stock` });
        expect(res.status).toBe(409);
        expect(res.body).toEqual({
            success: false,
            code: 'POS_INSUFFICIENT_STOCK',
            message: 'Insufficient stock for product: Last One',
            productId: last.id,
            name: 'Last One',
        });
        expect(await snapshot(profile)).toEqual(before);
    });

    test('two tills racing for the last unit sell it exactly once', async () => {
        const { owner, profile } = await seed();
        const last = await seedProduct(profile, owner, { name: 'Last One', priceGhs: '5.00', stockQty: 1 });
        const svc = new PosOrderService(db);
        const sale = (key) => svc.createOrder({
            businessProfileId: profile.id, actorId: owner.id,
            items: [{ productId: last.id, quantity: 1 }], paymentMethod: 'CASH', cashGiven: '5.00', idempotencyKey: key,
        });

        // Different keys: these are two genuine sales, not a retry.
        const results = await Promise.allSettled([sale(`till-${seq}-race-a`), sale(`till-${seq}-race-b`)]);

        expect(results.filter((r) => r.status === 'fulfilled')).toHaveLength(1);
        const loser = results.find((r) => r.status === 'rejected');
        expect(loser.reason.code).toBe('POS_INSUFFICIENT_STOCK');
        expect(await snapshot(profile)).toEqual({ orders: 1, lines: 1, ledger: 1, stock: { 'Last One': 0 } });
    });

    // ── idempotency ──────────────────────────────────────────────────────────
    test('a storefront checkout and a till compete for the same last unit', async () => {
        const { owner, profile } = await seed();
        const buyer = await db.user.create({ data: {
            username: `${USER}-buyer${seq}`, email: `buyer-${seq}@t.test`, password: 'x',
        } });
        const product = await seedProduct(profile, owner, { name: 'Final unit', priceGhs: '5.00', stockQty: 1 });
        const shop = express();
        shop.use(express.json());
        shop.set('prisma', db);
        shop.set('logger', { error() {}, warn() {}, info() {} });
        shop.use((req, res, next) => { req.user = { id: buyer.id }; next(); });
        const path = '/:businessProfileId/checkout';
        // Use the real checkout boundary and reservation trigger with a local buyer.
        for (const router of [require('../routes/storefrontCheckoutIntegrityRoutes'), require('../routes/storefrontRoutes')]) {
            const layer = router.stack.find((l) => l.route?.path === path && l.route.methods.post);
            shop.post(path, layer.route.stack.at(-1).handle);
        }
        const items = [{ productId: product.id, quantity: 1 }];
        const till = new PosOrderService(db);
        const sale = () => till.createOrder({
            businessProfileId: profile.id, actorId: owner.id, items, paymentMethod: 'CASH',
            cashGiven: '5.00', idempotencyKey: `till-${seq}-online-race`,
        });
        const [online, counter] = await Promise.allSettled([
            request(shop).post(`/${profile.id}/checkout`).send({ items }), sale(),
        ]);
        expect(online.status).toBe('fulfilled');
        const soldAtTill = counter.status === 'fulfilled';
        if (!soldAtTill) expect(counter.reason.code).toBe('POS_INSUFFICIENT_STOCK');
        expect(online.value.status).toBe(soldAtTill ? 409 : 201);
        if (soldAtTill) {
            expect(online.value.body.code).toBe('INSUFFICIENT_STOCK');
            expect((await sale()).order.id).toBe(counter.value.order.id);
        }
        expect(await snapshot(profile)).toEqual({
            orders: 1, lines: 1, ledger: soldAtTill ? 1 : 0, stock: { 'Final unit': 0 },
        });
    });

    test('a repeat with the same key replays the committed sale in cedis and records nothing twice', async () => {
        const { owner, profile } = await seed({ taxPercent: '15' });
        const kelewele = await seedProduct(profile, owner, { name: 'Kelewele', priceGhs: '0.10', stockQty: 10 });
        const waakye = await seedProduct(profile, owner, { name: 'Waakye', priceGhs: '12.35' });
        const body = {
            items: [{ productId: kelewele.id, quantity: 3 }, { productId: waakye.id, quantity: 1 }],
            paymentMethod: 'CASH', cashGiven: 20, idempotencyKey: `till-${seq}-replay`, source: 'POS',
        };

        const first = await posOrder(body);
        expect(first.status).toBe(201);
        const after = await snapshot(profile);

        // The merchant changes a price afterwards. The committed sale must not.
        await confirmGhsPrice(waakye, owner, '99.00');

        const replay = await posOrder(body);
        expect(replay.status).toBe(200);
        expect(replay.body).toMatchObject({
            success: true,
            duplicate: true,
            currency: 'GHS',
            // This used to be 0: the replay read the USDC column of a cedi order.
            computedGrand: '14.55',
            computedSubtotal: '12.65',
            computedTax: '1.90',
            change: '5.45',
            lines: [
                { productId: kelewele.id, name: 'Kelewele', quantity: 3, unitPrice: '0.10', lineTotal: '0.30' },
                { productId: waakye.id, name: 'Waakye', quantity: 1, unitPrice: '12.35', lineTotal: '12.35' },
            ],
        });
        expect(replay.body.order.id).toBe(first.body.order.id);

        // The legacy alias replays the same durable sale. Its own default
        // `source` differs, so it is given the original one: the key is bound
        // to the whole request.
        const alias = await cashSaleAlias({ items: body.items, cashReceived: 20, idempotencyKey: body.idempotencyKey, source: 'POS' });
        expect(alias.status).toBe(200);
        expect(alias.body.order.id).toBe(first.body.order.id);
        expect(alias.body.message).toBe('Duplicate (idempotent)');
        expect(alias.body.computedGrand).toBe('14.55');

        // One order, one income row, stock taken once.
        expect(await snapshot(profile)).toEqual(after);

        // The same key with different money is a different request: refused.
        const altered = await posOrder({ ...body, cashGiven: 50 });
        expect(altered.status).toBe(400);
        expect(altered.body.message).toContain('different POS request');
        expect(await snapshot(profile)).toEqual(after);
    });

    test('concurrent requests with the same key commit one sale', async () => {
        const { owner, profile } = await seed();
        const waakye = await seedProduct(profile, owner, { name: 'Waakye', priceGhs: '12.35', stockQty: 9 });
        const svc = new PosOrderService(db);
        const args = {
            businessProfileId: profile.id, actorId: owner.id,
            items: [{ productId: waakye.id, quantity: 2 }], paymentMethod: 'CASH', cashGiven: '30.00',
            idempotencyKey: `till-${seq}-same-key`,
        };

        const results = await Promise.all([svc.createOrder(args), svc.createOrder(args), svc.createOrder(args)]);

        // Every caller gets the same sale; exactly one of them created it.
        expect(new Set(results.map((r) => r.order.id)).size).toBe(1);
        expect(results.filter((r) => r.duplicate === false)).toHaveLength(1);
        for (const r of results) {
            expect(r.currency).toBe('GHS');
            expect(r.computedGrand).toBe('24.70');
            expect(r.change).toBe('5.30');
        }
        expect(await snapshot(profile)).toEqual({ orders: 1, lines: 1, ledger: 1, stock: { Waakye: 7 } });
    });

    // ── who the money belongs to ─────────────────────────────────────────────
    test('cash taken at the till creates no platform fee, escrow or wallet movement', async () => {
        const { owner, profile } = await seed();
        const waakye = await seedProduct(profile, owner, { name: 'Waakye', priceGhs: '12.35' });
        const balances = async () => (await db.$queryRawUnsafe(
            `SELECT "availableBalance"::text AS usdc, "nativeGhsBalance"::text AS ghs, "azmBalance"::text AS azm
             FROM "User" WHERE id = $1`, owner.id))[0];
        const [beforeBalances, profitBefore] = await Promise.all([balances(), db.adminProfitLog.count()]);

        const res = await posOrder({ items: [{ productId: waakye.id, quantity: 2 }], cashGiven: '30.00', idempotencyKey: `till-${seq}-fee` });
        expect(res.status).toBe(201);

        // Azaman never held this cash and took nothing from it.
        expect(await db.adminProfitLog.count()).toBe(profitBefore);
        expect(await balances()).toEqual(beforeBalances);
        expect(await db.smartEscrow.count({ where: { OR: [{ payerId: owner.id }, { payeeId: owner.id }] } })).toBe(0);
        expect(await db.transactionHistory.count({ where: { userId: owner.id } })).toBe(0);
        expect(await db.azmSpendLog.count({ where: { userId: owner.id } })).toBe(0);

        // The merchant's own ledger is the only record, and it is the whole total.
        const ledger = await ledgerRows(profile);
        expect(ledger).toHaveLength(1);
        expect(new Prisma.Decimal(ledger[0].ghs).equals('24.70')).toBe(true);
    });

    // ── the readers ──────────────────────────────────────────────────────────
    test('revenue readers count the sale as cedis and never add it to USDC', async () => {
        const { owner, profile } = await seed();
        const waakye = await seedProduct(profile, owner, { name: 'Waakye', priceGhs: '12.35' });
        expect((await posOrder({ items: [{ productId: waakye.id, quantity: 2 }], cashGiven: '30.00', idempotencyKey: `till-${seq}-rev-a` })).status).toBe(201);
        expect((await posOrder({ items: [{ productId: waakye.id, quantity: 1 }], cashGiven: '12.35', idempotencyKey: `till-${seq}-rev-b` })).status).toBe(201);

        // A sale committed in USDC before the cedi contract, and its income row.
        const legacy = await db.businessOrder.create({
            data: {
                businessProfileId: profile.id, customerId: owner.id, status: 'COMPLETED', orderRef: `POS-LEGACY-${Date.now()}-${seq}`,
                title: 'POS Sale (CASH)', amountUsdc: new Prisma.Decimal('7.25'), paymentMethod: 'CASH', completedAt: new Date(),
            },
        });
        await db.businessLedgerEntry.create({
            data: {
                businessProfileId: profile.id, type: 'INCOME', category: 'SALES', description: 'legacy USDC sale',
                amount: new Prisma.Decimal('7.25'), sourceType: 'POS_SALE', sourceId: legacy.id,
            },
        });

        const stats = await businessOrderService.getBusinessStats(db, { businessProfileId: profile.id });
        // 24.70 + 12.35 cedis and 7.25 USDC, partitioned, never summed.
        expect(stats.revenue).toEqual({ GHS: '37.05', USDC: '7.25000000', counts: { GHS: 2, USDC: 1 } });
        expect(stats.headline).toEqual({ currency: 'GHS', amount: '37.05' });
        expect(stats.totalRevenue).toBe(7.25); // the legacy scalar means USDC only
        const today = stats.revenueByDay[stats.revenueByDay.length - 1];
        expect(today.byCurrency).toEqual({ GHS: '37.05', USDC: '7.25000000' });

        const pl = await new BusinessLedgerService(db).getProfitLoss(profile.id);
        expect(pl.totalIncome).toBe(7.25); // 37.05 GHS is NOT 37.05 USDC
        expect(pl.nativeGhs).toMatchObject({ currency: 'GHS', totalIncome: '37.05', totalExpenses: '0.00', netProfit: '37.05', expenseByCategory: {} });
        expect(pl.incomeByCategory).toEqual({ SALES: 7.25 });
    });

    // ── the database's own refusal ───────────────────────────────────────────
    test('the database refuses a line that mislabels its money', async () => {
        const { owner, profile } = await seed();
        const waakye = await seedProduct(profile, owner, { name: 'Waakye', priceGhs: '12.35' });
        const res = await posOrder({ items: [{ productId: waakye.id, quantity: 1 }], cashGiven: '12.35', idempotencyKey: `till-${seq}-db` });
        const orderId = res.body.order.id;
        const line = (data) => db.businessOrderItem.create({ data: { orderId, productId: waakye.id, name: 'x', quantity: 2, ...data } });
        const d = (v) => new Prisma.Decimal(v);

        // Cedi numbers in the USDC columns as well as the cedi ones.
        await expect(line({ unitPrice: d('12.35'), lineTotal: d('24.70'), unitPriceGhs: d('12.35'), lineTotalGhs: d('24.70') }))
            .rejects.toThrow(/ck_businessorderitem_currency_shape/);
        // No money at all.
        await expect(line({ unitPrice: null, lineTotal: null })).rejects.toThrow(/ck_businessorderitem_currency_shape/);
        // Half a cedi line.
        await expect(line({ unitPrice: null, lineTotal: null, unitPriceGhs: d('12.35') }))
            .rejects.toThrow(/ck_businessorderitem_currency_shape/);
        // A cedi line that does not multiply out.
        await expect(line({ unitPrice: null, lineTotal: null, unitPriceGhs: d('12.35'), lineTotalGhs: d('24.00') }))
            .rejects.toThrow(/ck_businessorderitem_ghs_line_exact/);
        // A free or negative cedi line.
        await expect(line({ unitPrice: null, lineTotal: null, unitPriceGhs: d('0'), lineTotalGhs: d('0') }))
            .rejects.toThrow(/ck_businessorderitem_ghs_line_exact/);
        // A line of nothing, or less than nothing, whatever its money says.
        await expect(line({ unitPrice: null, lineTotal: null, unitPriceGhs: d('12.35'), lineTotalGhs: d('0'), quantity: 0 }))
            .rejects.toThrow(/ck_businessorderitem_quantity_positive/);
        await expect(line({ unitPrice: d('5'), lineTotal: d('-5'), quantity: -1 }))
            .rejects.toThrow(/ck_businessorderitem_quantity_positive/);

        // Only the sale's own line is there.
        expect(await db.businessOrderItem.count({ where: { orderId } })).toBe(1);
    });

    // ── whose sale it is ─────────────────────────────────────────────────────
    test('a walk-in sale belongs to no one; a sale that names a customer is refused and writes nothing', async () => {
        const { owner, profile } = await seed();
        const waakye = await seedProduct(profile, owner, { name: 'Waakye', priceGhs: '12.35', stockQty: 5 });
        seq += 1;
        const shopper = await db.user.create({
            data: { username: `${USER}-c${Date.now()}-${seq}`, email: `tillghs-c${Date.now()}-${seq}@t.test`, password: 'x' },
        });
        const before = await snapshot(profile);

        // Naming a customer would put the purchase on their account without them.
        const named = await posOrder({ items: [{ productId: waakye.id, quantity: 1 }], cashGiven: '20.00', customerId: shopper.id, idempotencyKey: `till-${seq}-named` });
        expect(named.status).toBe(400);
        expect(named.body.code).toBe('POS_VALIDATION_ERROR');
        expect(await snapshot(profile)).toEqual(before);
        const aliasNamed = await cashSaleAlias({ items: [{ productId: waakye.id, quantity: 1 }], cashReceived: '20.00', customerId: shopper.id, idempotencyKey: `till-${seq}-named-alias` });
        expect(aliasNamed.status).toBe(400);
        expect(await snapshot(profile)).toEqual(before);

        const walkIn = await posOrder({ items: [{ productId: waakye.id, quantity: 1 }], cashGiven: '20.00', idempotencyKey: `till-${seq}-walk-in` });
        expect(walkIn.status).toBe(201);
        expect(walkIn.body.order.customerId).toBeNull();
        expect((await orderRow(walkIn.body.order.id)).customerId).toBeNull();

        // It is in no one's order history: not the cashier's, not the shopper's.
        for (const user of [owner, shopper]) {
            // eslint-disable-next-line no-await-in-loop
            const history = await businessOrderService.listOrdersForCustomer(db, { customerId: user.id });
            expect(history.orders.map((o) => o.id)).not.toContain(walkIn.body.order.id);
        }
        // And the business list shows it, with no customer and no invented name.
        const list = await businessOrderService.listOrdersForBusiness(db, { businessProfileId: profile.id });
        const listed = list.orders.find((o) => o.id === walkIn.body.order.id);
        expect(listed.customer).toBeNull();
        expect(listed.items[0]).toMatchObject({ unitPrice: null, lineTotal: null });
        expect(String(listed.items[0].lineTotalGhs)).toBe('12.35');
    });

    test('a sale with no idempotency key is refused and writes nothing', async () => {
        const { owner, profile } = await seed();
        const waakye = await seedProduct(profile, owner, { name: 'Waakye', priceGhs: '12.35', stockQty: 5 });
        const before = await snapshot(profile);
        const res = await posOrder({ items: [{ productId: waakye.id, quantity: 1 }], cashGiven: '20.00' });
        expect(res.status).toBe(400);
        expect(res.body.code).toBe('POS_VALIDATION_ERROR');
        expect(res.body.message).toContain('idempotencyKey is required');
        expect(await snapshot(profile)).toEqual(before);
    });

    test('the same key in two businesses is two sales: a key belongs to the business that used it', async () => {
        const a = await seed();
        const aProduct = await seedProduct(a.profile, a.owner, { name: 'Waakye', priceGhs: '12.35' });
        const b = await seed();
        const bProduct = await seedProduct(b.profile, b.owner, { name: 'Waakye', priceGhs: '8.00' });
        const key = `till-${seq}-shared`;

        asUser(a.owner);
        const first = await posOrder({ items: [{ productId: aProduct.id, quantity: 1 }], cashGiven: '20.00', idempotencyKey: key });
        asUser(b.owner);
        const second = await posOrder({ items: [{ productId: bProduct.id, quantity: 1 }], cashGiven: '20.00', idempotencyKey: key });

        // It was refused for good: the key was looked up across businesses.
        expect(first.status).toBe(201);
        expect(second.status).toBe(201);
        expect(second.body.order.id).not.toBe(first.body.order.id);
        expect(second.body.computedGrand).toBe('8.00');
    });

    test('an old till sale recorded against the cashier is not their purchase: not in their history, not reviewable', async () => {
        const { owner, profile } = await seed();
        // As the live till wrote every sale: against the cashier, 'POS-'.
        const old = await db.businessOrder.create({
            data: {
                businessProfileId: profile.id, customerId: owner.id, status: 'COMPLETED', orderRef: `POS-OLD-${Date.now()}-${seq}`,
                title: 'POS Sale (CASH)', amountUsdc: new Prisma.Decimal('7.25'), paymentMethod: 'CASH', completedAt: new Date(),
            },
        });
        const history = await businessOrderService.listOrdersForCustomer(db, { customerId: owner.id });
        expect(history.orders.map((o) => o.id)).not.toContain(old.id);
        const { createReview } = require('../services/businessReviewService');
        await expect(createReview(db, {
            businessProfileId: profile.id, reviewerId: owner.id, rating: 5, sourceType: 'ORDER', orderId: old.id,
        })).rejects.toThrow('A till sale cannot be reviewed.');
        expect(await db.businessReview.count({ where: { orderId: old.id } })).toBe(0);
    });

    test('a storefront order under the same key is not this sale: the till sells, it does not replay the shop order', async () => {
        const { owner, profile } = await seed();
        const waakye = await seedProduct(profile, owner, { name: 'Waakye', priceGhs: '12.35' });
        seq += 1;
        const shopper = await db.user.create({
            data: { username: `${USER}-k${Date.now()}-${seq}`, email: `tillghs-k${Date.now()}-${seq}@t.test`, password: 'x' },
        });
        const key = `till-${seq}-shop-key`;
        const shopOrder = await db.businessOrder.create({
            data: {
                businessProfileId: profile.id, customerId: shopper.id, status: 'AWAITING_PAYMENT', orderRef: `ORD-SHOP-${Date.now()}-${seq}`,
                title: 'Storefront order', amountUsdc: new Prisma.Decimal('9'), idempotencyKey: key,
            },
        });
        const res = await posOrder({ items: [{ productId: waakye.id, quantity: 1 }], cashGiven: '20.00', idempotencyKey: key });
        expect(res.status).toBe(201);
        expect(res.body.duplicate).toBe(false);
        expect(res.body.order.id).not.toBe(shopOrder.id);
        expect(res.body.order.orderRef).toMatch(/^POS-/);
    });

    test('the database holds a walk-in sale to one order per business and key', async () => {
        const { owner, profile } = await seed();
        const waakye = await seedProduct(profile, owner, { name: 'Waakye', priceGhs: '12.35' });
        const key = `till-${seq}-db-once`;
        const res = await posOrder({ items: [{ productId: waakye.id, quantity: 1 }], cashGiven: '20.00', idempotencyKey: key });
        expect(res.status).toBe(201);

        // A second walk-in order under the same key in the same business,
        // written around the service: the partial unique index refuses it.
        await expect(db.businessOrder.create({
            data: {
                businessProfileId: profile.id, customerId: null, status: 'COMPLETED', orderRef: `POS-DUP-${Date.now()}-${seq}`,
                title: 'POS Sale (CASH)', currency: 'GHS', amountGhs: new Prisma.Decimal('12.35'), amountUsdc: null, idempotencyKey: key,
            },
        })).rejects.toMatchObject({ code: 'P2002' });
        expect((await snapshot(profile)).orders).toBe(1);
    });

    // ── asking before selling ────────────────────────────────────────────────
    test('GET /pos/settlement says the till sells in cedis, for cash, to those who may ring up a sale', async () => {
        await seed();
        const res = await request(app).get('/api/business-os/pos/settlement');
        expect(res.status).toBe(200);
        expect(res.body).toEqual({ success: true, available: true, currency: 'GHS', methods: ['CASH'] });

        // Someone with no business is not told anything.
        seq += 1;
        const stranger = await db.user.create({
            data: { username: `${USER}-s${Date.now()}-${seq}`, email: `tillghs-s${Date.now()}-${seq}@t.test`, password: 'x' },
        });
        asUser(stranger);
        const refused = await request(app).get('/api/business-os/pos/settlement');
        expect(refused.status).toBe(403);
        expect(refused.body.available).toBeUndefined();
    });

    test('a barcode or SKU lookup returns the confirmed cedi price the till will charge', async () => {
        const { owner, profile } = await seed();
        const stamp = `${Date.now()}-${seq}`;
        await seedProduct(profile, owner, { name: 'Milo Tin', priceGhs: '48.50', stockQty: 12, barcode: `60310${stamp}`, sku: `TG-MILO-${stamp}` });
        await seedProduct(profile, owner, { name: 'No Price Yet', barcode: `60311${stamp}` });
        const lookup = (query) => request(app).get('/api/business-os/retail/products/lookup').query(query);

        const byBarcode = await lookup({ barcode: `60310${stamp}` });
        expect(byBarcode.status).toBe(200);
        expect(byBarcode.body).toMatchObject({ name: 'Milo Tin', priceGhs: '48.50', stockQty: 12, isLowStock: false });

        const bySku = await lookup({ sku: `TG-MILO-${stamp}` });
        expect(bySku.status).toBe(200);
        expect(bySku.body.priceGhs).toBe('48.50');

        // No eligible cedi price: null, never a number derived from the USDC price.
        const unpriced = await lookup({ barcode: `60311${stamp}` });
        expect(unpriced.status).toBe(200);
        expect(unpriced.body.priceGhs).toBeNull();
    });
});
