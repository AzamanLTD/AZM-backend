'use strict';

/**
 * A shop on real PostgreSQL behind the real routers, for the shop suites: an
 * owner, a shop with a branch, customers, products with cedi prices, and what
 * everybody was told (`notices`) and shown live (`emitted`).
 *
 * Needs the stock triggers of infra/install-retail-checkout-integrity.js.
 */
const express = require('express');
const jwt = require('jsonwebtoken');
const request = require('supertest');
const { PrismaClient } = require('@prisma/client');
const { seedUser, seedBusiness } = require('./factories');
const { installPaymentHistory, removePaymentHistory } = require('./paymentHistoryDatabase');

let counter = 0;
const unique = () => `${Date.now()}-${(counter += 1)}`;

async function openShopApp(mount) {
    const key = process.env.ENCRYPTION_KEY;
    process.env.ENCRYPTION_KEY = key || 'ab'.repeat(32);
    process.env.PICKUP_CODE_SECRET = process.env.PICKUP_CODE_SECRET || 'pg-test-pickup-secret';
    const db = new PrismaClient();
    await installPaymentHistory(db);
    const world = { db, notices: [], emitted: [] };
    const app = express();
    app.use(express.json());
    app.set('prisma', db);
    app.set('logger', { info() {}, warn() {}, error() {} });
    app.set('notificationService', { sendNotification: async (n) => { world.notices.push(n); return { id: 'n' }; } });
    const io = { to: (room) => ({ to: (more) => io.to(`${room},${more}`), emit: (event, payload) => world.emitted.push({ room, event, payload }) }) };
    app.set('socketio', io);
    require('../../src/sockets/liveChannels').setLiveIO(io);
    mount(app);
    world.app = app;

    const token = (user) => jwt.sign({ id: user.id, role: user.role, tokenVersion: user.tokenVersion ?? 0 }, process.env.JWT_SECRET, { expiresIn: '10m' });
    world.token = token;
    /** call(user, 'post', '/path', body) as that person; the answer has status and body. */
    world.call = (user, method, path, body) => {
        const req = request(app)[method](`/api${path}`).set('Authorization', `Bearer ${token(user)}`);
        return body === undefined ? req : req.send(body);
    };
    world.user = (data = {}) => seedUser(db, { availableBalance: 0, ...data });

    world.shop = async ({ category = 'RETAIL', branches = 1, pay = true } = {}) => {
        const seeded = await seedBusiness(db, { owner: { availableBalance: 0 } });
        const biz = await db.businessProfile.update({ where: { id: seeded.biz.id }, data: { category } });
        const places = [];
        for (let i = 0; i < branches; i += 1) {
            places.push(await db.businessLocation.create({ data: { businessProfileId: biz.id, label: `Branch ${i + 1}`, address: 'Accra' } }));
        }
        if (pay) {
            const shop = require('../../services/shopReceipts');
            const method = { channel: 'MOMO', provider: 'MTN MoMo', accountName: 'SHOP', accountNumber: '0240000001' };
            const { revision } = await db.$transaction((tx) => shop.configure(tx, seeded.owner.id, biz.id, { method }));
            await db.$transaction((tx) => shop.approve(tx, 0, biz.id, revision, true));
        }
        return { owner: seeded.owner, biz, places };
    };
    /** An active member of staff with these rights. */
    world.staff = async (biz, permissions) => {
        const user = await world.user();
        await db.businessEmployee.create({ data: { businessProfileId: biz.id, userId: user.id, role: 'STAFF', status: 'ACTIVE', permissions } });
        return user;
    };
    world.product = async (biz, { price = '45.00', name = 'Bag', ...data } = {}) => {
        const row = await db.businessProduct.create({
            data: { businessProfileId: biz.id, name, slug: `shop-${unique()}`, priceUsdc: null, isActive: true, isAvailable: true, stockQty: null, ...data },
        });
        if (price) {
            await db.$transaction((tx) => require('../../services/businessPriceService').setPrice(tx, {
                businessProductId: row.id, amountGhs: price, confirmedByType: 'BUSINESS', confirmedById: 'owner', confirm: true,
            }));
        }
        return row;
    };
    /** Through the real checkout, paid to the shop directly. */
    world.buy = async (user, biz, items, more = {}) => {
        const res = await world.call(user, 'post', `/storefront/${biz.id}/checkout`, {
            currency: 'GHS', paymentMode: 'DIRECT', idempotencyKey: unique(),
            items: items.map(([product, quantity = 1, variants]) => ({ productId: product.id, quantity, ...(variants ? { variants } : {}) })), ...more,
        });
        return { status: res.status, code: res.body.code, body: res.body, order: res.body.data?.order };
    };
    const bill = (order) => `/external-payments/bills/ORDER/${order.id}`;
    world.payment = async (user, order) => (await world.call(user, 'get', bill(order))).body.payment;
    /** Accept through the staff route before the customer sees payment details. */
    world.accept = async (owner, order) => {
        const res = await world.call(owner, 'post', `/business-os/shop/orders/${order.id}/stage`, { stage: 'ACCEPTED' });
        expect(res.status).toBe(200);
        expect(res.body.order.stage).toBe('ACCEPTED');
    };
    /** The customer sends proof and the owner says the money arrived. */
    world.pay = async (user, owner, order, amount) => {
        const now = await world.payment(user, order);
        const sent = await world.call(user, 'post', `${bill(order)}/proof/details`, {
            version: now.version, revision: now.details?.revision, amount, transactionId: `4001${Math.floor(Math.random() * 1e7)}`, readBy: 'TYPED',
        });
        if (sent.status >= 300) throw new Error(`proof refused: ${JSON.stringify(sent.body)}`);
        const seen = await world.payment(owner, order);
        const done = await world.call(owner, 'post', `${bill(order)}/review`, { version: seen.version, type: 'CONFIRM', received: amount, checkedExternally: true });
        if (done.status >= 300) throw new Error(`review refused: ${JSON.stringify(done.body)}`);
    };
    world.stock = async (product) => (await db.businessProduct.findUnique({ where: { id: product.id } })).stockQty;
    world.until = async (test) => { for (let i = 0; i < 100 && !test(); i += 1) await new Promise((r) => { setTimeout(r, 30); }); };
    /** Long enough for a notice that should not come to have come. */
    world.settle = () => new Promise((r) => { setTimeout(r, 250); });
    world.forget = () => { world.notices.length = 0; world.emitted.length = 0; };
    world.close = async () => {
        require('../../src/sockets/liveChannels').setLiveIO(null);
        // Nothing is left for suites that read every shop.
        await db.$executeRawUnsafe('TRUNCATE TABLE "User", "BusinessProfile" RESTART IDENTITY CASCADE');
        await removePaymentHistory(db);
        await db.$disconnect();
        if (key === undefined) delete process.env.ENCRYPTION_KEY;
    };
    return world;
}

module.exports = { openShopApp, unique };
