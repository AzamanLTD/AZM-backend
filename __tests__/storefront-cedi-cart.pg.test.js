/**
 * Shop: the cart checkout in cedis, stock the customer can see, holiday
 * closures at checkout and a product's revenue after a discount — through the
 * real routes on PostgreSQL.
 *
 *  - currency 'GHS' on POST /:id/checkout prices every line from the
 *    merchant's confirmed cedi price plus the options' own cedi price changes,
 *    keeps the order in cedis, holds tracked stock, and under ESCROW creates a
 *    cedi escrow for the final (discounted) amount.
 *  - A line with no cedi figure is refused by name; nothing is written.
 *  - A promotion that needs no money amount (PERCENT) discounts a cedi cart; a
 *    FLAT one is refused for it.
 *  - Every branch closed for a holiday refuses checkout (STORE_CLOSED).
 *  - A USDC discount is taken back off the product's totalRevenue.
 *  - Public reads tell the customer "only N left", sold out and back soon.
 */
// uuid is ESM-only under Jest's CJS runtime; order refs only need uniqueness.
let mockUuidSeq = 0;
jest.mock('uuid', () => ({ v4: () => `cedicart-${Date.now()}-${(mockUuidSeq += 1)}` }));

const { PrismaClient, Prisma } = require('@prisma/client');
const { seedUser, seedBusiness } = require('./helpers/factories');
const priceSvc = require('../services/businessPriceService');

const url = process.env.TEST_DATABASE_URL;
const run = url ? describe : describe.skip;

run('Shop cedi cart, stock and closures (PostgreSQL)', () => {
    let prisma;
    let buyer;
    let biz;
    let phone;      // cedi-only, tracked stock, colour options with cedi deltas
    let charger;    // cedi-only, untracked
    let usdcOnly;   // no cedi price
    let previousSwitch;

    const integrityRouter = require('../routes/storefrontCheckoutIntegrityRoutes');
    const legacyRouter = require('../routes/storefrontRoutes');
    const handlerOf = (router, routePath, method = 'post') => {
        const layer = router.stack.find((l) => l.route && l.route.path === routePath && l.route.methods[method]);
        return layer.route.stack[layer.route.stack.length - 1].handle;
    };
    const checkoutBoundary = handlerOf(integrityRouter, '/:businessProfileId/checkout');
    const checkoutLegacy = handlerOf(legacyRouter, '/:businessProfileId/checkout');
    const productsRead = handlerOf(legacyRouter, '/:businessProfileId/products', 'get');

    const app = { settings: {}, get(k) { return this.settings[k]; }, set(k, v) { this.settings[k] = v; } };
    const mkRes = () => ({
        app, locals: {}, statusCode: 200, headersSent: false,
        status(c) { this.statusCode = c; return this; },
        json(b) { if (!this.headersSent) { this.headersSent = true; this.body = b; } return this; },
        setHeader() {}, end() { this.headersSent = true; return this; },
    });
    const call = (handlers, { userId, body = {}, method = 'POST' }) => new Promise((resolve, reject) => {
        const req = {
            method, headers: {}, params: { businessProfileId: biz.id }, query: {}, body,
            app, get: (k) => app.get(k), user: userId ? { id: userId } : undefined,
        };
        const res = mkRes();
        const originalJson = res.json.bind(res);
        res.json = (b) => { originalJson(b); resolve({ status: res.statusCode, body: res.body }); return res; };
        const [first, second] = handlers;
        Promise.resolve(first(req, res, (err) => {
            if (err) return reject(err);
            return Promise.resolve(second(req, res, (e) => (e ? reject(e) : undefined))).catch(reject);
        })).catch(reject);
    });
    const checkout = (body, userId = buyer.id) => call([checkoutBoundary, checkoutLegacy], { userId, body });

    const cediPrice = (productId, amountGhs) => prisma.$transaction((tx) => priceSvc.setPrice(tx, {
        businessProductId: productId, amountGhs, confirmedByType: 'BUSINESS', confirmedById: 'owner', confirm: true,
    }));

    beforeAll(async () => {
        process.env.DATABASE_URL = url;
        prisma = new PrismaClient();
        app.set('prisma', prisma);
        app.set('socketio', null);
        app.set('logger', { info() {}, warn() {}, error() {} });
        const gs = await prisma.globalSettings.upsert({ where: { id: 1 }, update: {}, create: { id: 1 } });
        previousSwitch = gs.nativeGhsPurchaseEnabled;
        await prisma.globalSettings.update({ where: { id: 1 }, data: { nativeGhsPurchaseEnabled: true } });

        buyer = await seedUser(prisma);
        const seeded = await seedBusiness(prisma);
        biz = await prisma.businessProfile.update({ where: { id: seeded.biz.id }, data: { category: 'RETAIL' } });
        const stamp = `${Date.now()}-${Math.floor(Math.random() * 1e6)}`;
        phone = await prisma.businessProduct.create({
            data: {
                businessProfileId: biz.id, name: 'Tecno Spark 20', slug: `cedi-cart-phone-${stamp}`,
                priceUsdc: null, isActive: true, isAvailable: true, stockQty: 3,
                variants: [{ name: 'Colour', options: [
                    { name: 'Black', priceDelta: 0, priceDeltaGhs: '0.00' },
                    { name: 'Gold', priceDelta: 0, priceDeltaGhs: '50.00' },
                ] }],
            },
        });
        charger = await prisma.businessProduct.create({
            data: { businessProfileId: biz.id, name: 'Charger', slug: `cedi-cart-chg-${stamp}`, priceUsdc: null, isActive: true, isAvailable: true },
        });
        usdcOnly = await prisma.businessProduct.create({
            data: { businessProfileId: biz.id, name: 'Imported case', slug: `cedi-cart-usd-${stamp}`, priceUsdc: '4.00', isActive: true, isAvailable: true },
        });
        await cediPrice(phone.id, '1800.00');
        await cediPrice(charger.id, '75.50');
    });

    afterAll(async () => {
        if (biz) {
            const orders = await prisma.businessOrder.findMany({ where: { businessProfileId: biz.id }, select: { id: true, escrowId: true, ticketId: true } });
            const ids = orders.map((o) => o.id);
            await prisma.businessOrderItem.deleteMany({ where: { orderId: { in: ids } } });
            await prisma.businessOrder.deleteMany({ where: { id: { in: ids } } });
            await prisma.smartEscrow.deleteMany({ where: { id: { in: orders.map((o) => o.escrowId).filter(Boolean) } } });
            await prisma.ticket.deleteMany({ where: { businessProfileId: biz.id } });
            await prisma.businessPromotion.deleteMany({ where: { businessProfileId: biz.id } });
            await prisma.businessLocationHoursException.deleteMany({ where: { location: { businessProfileId: biz.id } } });
            await prisma.businessLocation.deleteMany({ where: { businessProfileId: biz.id } });
            await prisma.businessPrice.deleteMany({ where: { businessProductId: { in: [phone.id, charger.id] } } });
            await prisma.businessProduct.deleteMany({ where: { businessProfileId: biz.id } });
            await prisma.businessProfile.deleteMany({ where: { id: biz.id } });
        }
        await prisma.globalSettings.update({ where: { id: 1 }, data: { nativeGhsPurchaseEnabled: previousSwitch } });
        await prisma?.$disconnect();
    });

    it('takes a cedi cart: options priced in cedis, order and lines in cedis, stock held, cedi escrow', async () => {
        const res = await checkout({
            currency: 'GHS', paymentMode: 'ESCROW', idempotencyKey: `cedi-cart-1-${Date.now()}`,
            items: [
                { productId: phone.id, quantity: 1, variants: { Colour: 'Gold' } },
                { productId: charger.id, quantity: 2 },
            ],
        });
        if (res.status !== 201) console.log("CHK", res.status, JSON.stringify(res.body));
        expect(res.status).toBe(201);
        const order = await prisma.businessOrder.findUnique({ where: { id: res.body.data.order.id }, include: { items: true, escrow: true } });
        expect(order.currency).toBe('GHS');
        expect(order.amountUsdc).toBeNull();
        expect(new Prisma.Decimal(order.amountGhs).toFixed(2)).toBe('2001.00'); // 1850 + 2 x 75.50
        const gold = order.items.find((i) => i.productId === phone.id);
        expect(new Prisma.Decimal(gold.unitPriceGhs).toFixed(2)).toBe('1850.00');
        expect(gold.unitPrice).toBeNull();
        expect(gold.name).toContain('Colour: Gold');
        expect(order.escrow).not.toBeNull();
        expect(new Prisma.Decimal(order.escrow.amountGhs).toFixed(2)).toBe('2001.00');
        expect(order.escrow.amountUsdc).toBeNull();
        expect((await prisma.businessProduct.findUnique({ where: { id: phone.id } })).stockQty).toBe(2);
        // The shop hears of it. It never did: the read of the customer asked for a column that is gone.
        // It is told after the answer went out, so give it a moment.
        const hear = () => prisma.businessNotification.findMany({ where: { businessProfileId: biz.id, type: 'NEW_ORDER' } });
        let heard = await hear();
        for (let i = 0; i < 100 && !heard.length; i += 1) { await new Promise((r) => { setTimeout(r, 30); }); heard = await hear(); }
        expect(heard).toHaveLength(1);
        expect(heard[0].title).toContain(order.orderRef);
        expect(heard[0].metadata).toMatchObject({ orderId: order.id, currency: 'GHS', amount: '2001.00' });
        // A cedi line does not add to the USDC revenue column.
        expect(new Prisma.Decimal((await prisma.businessProduct.findUnique({ where: { id: charger.id } })).totalRevenue).toFixed(2)).toBe('0.00');
    });

    it('refuses a cedi cart naming the product with no cedi price; nothing is written', async () => {
        const before = await prisma.businessOrder.count({ where: { businessProfileId: biz.id } });
        const res = await checkout({ currency: 'GHS', items: [{ productId: charger.id, quantity: 1 }, { productId: usdcOnly.id, quantity: 1 }] });
        expect(res.status).toBe(422);
        expect(res.body.code).toBe('GHS_PRICE_UNAVAILABLE');
        expect(res.body.productIds).toEqual([usdcOnly.id]);
        expect(await prisma.businessOrder.count({ where: { businessProfileId: biz.id } })).toBe(before);
    });

    it('still refuses the cedi-only product on a USDC cart', async () => {
        const res = await checkout({ items: [{ productId: charger.id, quantity: 1 }] });
        expect(res.status).toBe(422);
        expect(res.body.code).toBe('USDC_PRICE_UNAVAILABLE');
    });

    it('takes a percent promotion off a cedi cart, to the pesewa, and the escrow carries the discounted amount', async () => {
        await prisma.businessPromotion.create({
            data: {
                businessProfileId: biz.id, code: 'SHOPTEN', name: 'Ten off', discountType: 'PERCENT', discountValue: '10',
                scope: 'ORDER', applicableProductIds: [], startDate: new Date(Date.now() - 86400000), endDate: new Date(Date.now() + 86400000),
            },
        });
        const res = await checkout({ currency: 'GHS', paymentMode: 'ESCROW', promotionCode: 'SHOPTEN', items: [{ productId: charger.id, quantity: 1 }] });
        if (res.status !== 201) console.log("CHK", res.status, JSON.stringify(res.body));
        expect(res.status).toBe(201);
        const order = await prisma.businessOrder.findUnique({ where: { id: res.body.data.order.id }, include: { escrow: true } });
        expect(new Prisma.Decimal(order.amountGhs).toFixed(2)).toBe('67.95'); // 75.50 - 7.55
        expect(new Prisma.Decimal(order.discountAmount).toFixed(2)).toBe('7.55');
        expect(new Prisma.Decimal(order.escrow.amountGhs).toFixed(2)).toBe('67.95');
    });

    it('refuses a flat (USDC) promotion on a cedi cart and withdraws nothing it did not write', async () => {
        await prisma.businessPromotion.create({
            data: {
                businessProfileId: biz.id, code: 'FLATFIVE', name: 'Five off', discountType: 'FLAT', discountValue: '5',
                scope: 'ORDER', applicableProductIds: [], startDate: new Date(Date.now() - 86400000), endDate: new Date(Date.now() + 86400000),
            },
        });
        const res = await checkout({ currency: 'GHS', promotionCode: 'FLATFIVE', items: [{ productId: charger.id, quantity: 1 }] });
        expect(res.status).toBe(422);
        expect(res.body.code).toBe('PROMOTION_CURRENCY_UNSUPPORTED');
    });

    it('refuses a cedi escrow cart while the admin switch is off, before holding stock', async () => {
        await prisma.globalSettings.update({ where: { id: 1 }, data: { nativeGhsPurchaseEnabled: false } });
        try {
            const stock = (await prisma.businessProduct.findUnique({ where: { id: phone.id } })).stockQty;
            const res = await checkout({ currency: 'GHS', paymentMode: 'ESCROW', items: [{ productId: phone.id, quantity: 1, variants: { Colour: 'Black' } }] });
            expect(res.status).toBe(503);
            expect(res.body.code).toBe('NATIVE_GHS_PURCHASE_DISABLED');
            expect((await prisma.businessProduct.findUnique({ where: { id: phone.id } })).stockQty).toBe(stock);
        } finally {
            await prisma.globalSettings.update({ where: { id: 1 }, data: { nativeGhsPurchaseEnabled: true } });
        }
    });

    it('takes a USDC discount back off the product revenue', async () => {
        const before = new Prisma.Decimal((await prisma.businessProduct.findUnique({ where: { id: usdcOnly.id } })).totalRevenue);
        await prisma.businessPromotion.create({
            data: {
                businessProfileId: biz.id, code: 'CASEHALF', name: 'Half off', discountType: 'PERCENT', discountValue: '50',
                scope: 'ORDER', applicableProductIds: [], startDate: new Date(Date.now() - 86400000), endDate: new Date(Date.now() + 86400000),
            },
        });
        const res = await checkout({ promotionCode: 'CASEHALF', items: [{ productId: usdcOnly.id, quantity: 2 }] });
        if (res.status !== 201) console.log("CHK", res.status, JSON.stringify(res.body));
        expect(res.status).toBe(201);
        const after = new Prisma.Decimal((await prisma.businessProduct.findUnique({ where: { id: usdcOnly.id } })).totalRevenue);
        expect(after.minus(before).toFixed(2)).toBe('4.00'); // 8.00 charged at 50% off
    });

    it('tells customers only N left, sold out and back soon on the public product read', async () => {
        const supplier = await prisma.supplier.create({ data: { businessProfileId: biz.id, name: 'Accra Phones Ltd' } });
        const soldOut = await prisma.businessProduct.create({
            data: { businessProfileId: biz.id, name: 'Infinix Hot 40', slug: `cedi-cart-so-${Date.now()}`, isActive: true, isAvailable: true, stockQty: 0 },
        });
        const eta = new Date(Date.now() + 3 * 86400000);
        const po = await prisma.purchaseOrder.create({
            data: {
                businessProfileId: biz.id, poNumber: `PO-T-${Date.now()}`, supplierId: supplier.id, status: 'SUBMITTED',
                expectedDate: eta, createdById: buyer.id,
                items: { create: [{ productId: soldOut.id, productName: 'Infinix Hot 40', quantity: 10 }] },
            },
        });
        try {
            const res = await call([productsRead, () => {}], { method: 'GET' });
            expect(res.status).toBe(200);
            const byId = new Map(res.body.data.products.map((p) => [p.id, p]));
            const ph = byId.get(phone.id);
            expect(ph.stockState).toBe('LOW');
            expect(ph.stockLeft).toBeGreaterThan(0);
            expect(byId.get(charger.id).stockState).toBe('UNTRACKED');
            expect(byId.get(charger.id).stockLeft).toBeNull();
            const so = byId.get(soldOut.id);
            expect(so.soldOut).toBe(true);
            expect(so.stockState).toBe('SOLD_OUT');
            expect(so.restockExpected).toBe(true);
            expect(so.restockEta).toBe(eta.toISOString().slice(0, 10));
        } finally {
            await prisma.purchaseOrderItem.deleteMany({ where: { purchaseOrderId: po.id } });
            await prisma.purchaseOrder.delete({ where: { id: po.id } });
            await prisma.supplier.delete({ where: { id: supplier.id } });
        }
    });

    it('refuses checkout while every branch is closed for a holiday', async () => {
        const loc = await prisma.businessLocation.create({ data: { businessProfileId: biz.id, label: 'Osu shop', address: 'Oxford St', latitude: '5.5560', longitude: '-0.1820', isActive: true } });
        const today = new Date(`${new Date().toISOString().slice(0, 10)}T00:00:00.000Z`);
        await prisma.businessLocationHoursException.create({ data: { locationId: loc.id, date: today, isClosed: true } });
        const res = await checkout({ currency: 'GHS', items: [{ productId: charger.id, quantity: 1 }] });
        expect(res.status).toBe(409);
        expect(res.body.code).toBe('STORE_CLOSED');
        // A second branch open today lets the order through.
        await prisma.businessLocation.create({ data: { businessProfileId: biz.id, label: 'Madina shop', address: 'Madina Market', latitude: '5.6680', longitude: '-0.1650', isActive: true } });
        const ok = await checkout({ currency: 'GHS', items: [{ productId: charger.id, quantity: 1 }] });
        expect(ok).toMatchObject({ status: 201 });
    });
});
