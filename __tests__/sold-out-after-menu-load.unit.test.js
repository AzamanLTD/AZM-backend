'use strict';

// A dish marked sold out AFTER the customer loaded the menu, or while their
// order was being processed, is refused by every customer order path, and
// nothing is written:
//   POST /api/storefront/:id/checkout and /:id/order
//   POST /api/dine-in/tabs/:tabId/customer-items (table and room orders)
//   POST /api/tickets, an ESCROW ticket for a product
//
// The race is played through the row lock: when the order's transaction asks
// for the lock, the kitchen's change has just committed (that is what the lock
// waits for on PostgreSQL), so only a read made after the lock can see it.

// Jest cannot parse the ESM build of uuid.
jest.mock('uuid', () => ({ v4: () => 'abcdef12-0000-0000-0000-000000000000' }));
jest.mock('../middleware/authMiddleware', () => ({
    protect: (req, _res, next) => { req.user = { id: 7, role: 'USER', username: 'ama' }; next(); },
}));
jest.mock('../middleware/banGuardMiddleware', () => ({
    protectActive: (_req, _res, next) => next(),
}));
jest.mock('../services/webhookEmitter', () => ({ emitWebhookEvent: jest.fn() }));
jest.mock('../services/businessOS/kitchenRoutingService', () => ({
    ...jest.requireActual('../services/businessOS/kitchenRoutingService'),
    ticketForTabLine: jest.fn(async () => 'kitchen-ticket-1'),
    announce: jest.fn(async () => []),
}));

const express = require('express');
const request = require('supertest');
const { Prisma } = require('@prisma/client');
const kitchenRouting = require('../services/businessOS/kitchenRoutingService');
const dineInController = require('../controllers/dineInController');
const { addItem } = require('../services/dineInTabMutationService');
const { lockProductsForOrder } = require('../services/menuAvailabilityService');
const { orderFingerprint, checkoutFingerprint, scopedIdempotencyKey } = require('../utils/storefrontOrderIdentity');

const BIZ = 'biz-1';
const DISH = {
    id: 'dish-1', name: 'Jollof', businessProfileId: BIZ, locationId: null, isActive: true, isAvailable: true,
    priceUsdc: new Prisma.Decimal('4.00'), variants: null, modifierGroups: null, stockQty: null, catalogSection: null,
};

// One dish, and a record of every write in the order it happened.
// `atLock` runs when a transaction locks the dish; `locks` holds those queries.
function world({ dish = {}, atLock = null, orders = [], currency = null } = {}) {
    const state = { dish: { ...DISH, ...dish }, writes: [], locks: [] };
    const matches = (where = {}) => (where.isAvailable === undefined || where.isAvailable === state.dish.isAvailable)
        && (where.isActive === undefined || where.isActive === state.dish.isActive);
    const write = (name, row) => jest.fn(async ({ data }) => {
        state.writes.push(name);
        return { id: row, ...data, items: [], escrow: null };
    });
    const db = {
        businessProduct: {
            findMany: jest.fn(async ({ where }) => (matches(where) ? [{ ...state.dish }] : [])),
            findFirst: jest.fn(async ({ where }) => (matches(where) ? { ...state.dish } : null)),
            findUnique: jest.fn(async () => ({ ...state.dish })),
            update: jest.fn(async () => { state.writes.push('productCounts'); return {}; }),
        },
        businessProfile: {
            findUnique: jest.fn(async () => ({
                id: BIZ, businessName: 'Kitchen', userId: 99, isSuspended: false, isPausedByOwner: false, businessMeta: {},
            })),
        },
        businessOrder: {
            findFirst: jest.fn(async ({ where }) => orders.find((o) => o.visible() && o.idempotencyKey === where.idempotencyKey) || null),
            findUnique: jest.fn(async () => null),
            create: write('businessOrder', 'order-1'),
        },
        businessPromotion: { findMany: jest.fn(async () => []) },
        businessLocation: { findMany: jest.fn(async () => []) },
        globalSettings: { findUnique: jest.fn(async () => null) },
        ticket: {
            create: write('ticket', 'ticket-1'),
            delete: jest.fn(async () => { state.writes.push('ticketWithdrawn'); return {}; }),
        },
        smartEscrow: {
            findUnique: jest.fn(async () => (state.writes.includes('smartEscrow')
                ? { id: 'escrow-1', payerId: 7, payeeId: 99, amountUsdc: 4 } : null)),
            create: write('smartEscrow', 'escrow-1'),
            delete: jest.fn(async () => { state.writes.push('escrowWithdrawn'); return {}; }),
        },
        dineInTabItem: { create: write('dineInTabItem', 'line-1') },
        storefrontAnalyticsEvent: { create: jest.fn(async () => ({})) },
        businessNotification: { create: jest.fn(async () => ({})) },
        user: { findUnique: jest.fn(async () => ({ displayName: 'Ama' })) },
        $executeRaw: jest.fn(async () => 1),
        $queryRaw: jest.fn(async () => []),
        $queryRawUnsafe: jest.fn(async (sql, ...params) => {
            if (sql.includes('"BusinessProduct"')) {
                state.locks.push({ sql, params });
                if (atLock) atLock(state);
                return [{ id: state.dish.id }];
            }
            if (sql.includes('"DineInTab"')) {
                return [{ id: 'tab-1', businessProfileId: BIZ, locationId: null, tableId: 'table-4', customerId: 7, status: 'OPEN', currency }];
            }
            return [];
        }),
    };
    db.$transaction = jest.fn(async (work) => (typeof work === 'function' ? work(db) : Promise.all(work)));
    return { db, state };
}

const sellOut = (state) => { state.dish.isAvailable = false; };

function app(db) {
    const a = express();
    a.use(express.json());
    a.set('prisma', db);
    // As mounted in src/routes/index.js: the identity boundary, then the handler.
    a.use('/api/storefront', require('../routes/storefrontCheckoutIntegrityRoutes'));
    a.use('/api/storefront', require('../routes/storefrontRoutes'));
    a.post('/api/dine-in/tabs/:tabId/customer-items', (req, _res, next) => { req.user = { id: 7 }; next(); }, dineInController.addCustomerItem);
    a.use('/api/tickets', require('../routes/ticketRoutes'));
    a.use((err, _req, res, _next) => res.status(500).json({ message: err.message }));
    return a;
}

const storefront = [
    ['cart checkout', 'checkout', { items: [{ productId: 'dish-1', quantity: 1 }] }, checkoutFingerprint],
    ['single-item order', 'order', { productId: 'dish-1', quantity: 1 }, orderFingerprint],
];

describe.each(storefront)('storefront %s', (_name, path, body, fingerprint) => {
    const post = (db, extra = {}) => request(app(db)).post(`/api/storefront/${BIZ}/${path}`).send({ ...body, ...extra });

    test('an available dish is ordered, on a locked row', async () => {
        const { db, state } = world();
        const res = await post(db);
        expect(res.status).toBe(201);
        expect(state.writes).toContain('businessOrder');
        expect(state.locks).toHaveLength(1);
        expect(state.locks[0].sql).toMatch(/FOR UPDATE$/);
        expect(state.locks[0].params).toEqual([['dish-1'], BIZ]);
    });

    test('sold out after the menu loaded: refused', async () => {
        const { db, state } = world({ dish: { isAvailable: false } });
        const res = await post(db);
        expect(res.status).toBe(409);
        expect(res.body).toMatchObject({ code: 'ITEM_SOLD_OUT', productIds: ['dish-1'] });
        expect(state.writes).toEqual([]);
    });

    test('a dish deactivated just before writing cannot be ordered', async () => {
        const { db, state } = world({ atLock: (s) => { s.dish.isActive = false; } });
        const res = await post(db);
        expect(res.status).toBe(409);
        expect(res.body).toMatchObject({ code: 'ITEM_UNAVAILABLE', productIds: ['dish-1'] });
        expect(state.writes).toEqual([]);
    });

    test('sold out between the checks and the write: refused, nothing written', async () => {
        const { db, state } = world({ atLock: sellOut });
        const res = await post(db);
        expect(res.status).toBe(409);
        expect(res.body).toMatchObject({ success: false, code: 'ITEM_SOLD_OUT', productIds: ['dish-1'] });
        expect(state.writes).toEqual([]);
    });

    test('a retry whose twin was written just before the dish sold out gets that order', async () => {
        let written = false;
        const winner = (hash) => ({
            id: 'order-0', orderRef: 'ORD-0', status: 'AWAITING_PAYMENT',
            idempotencyKey: scopedIdempotencyKey(BIZ, 7, 'key-1'), idempotencyRequestHash: hash,
            visible: () => written,
        });
        const race = (state) => { written = true; sellOut(state); };
        // The handler fingerprints the body it receives, with the scoped key in it.
        const sent = { ...body, idempotencyKey: scopedIdempotencyKey(BIZ, 7, 'key-1') };

        const same = world({ atLock: race, orders: [winner(fingerprint(sent))] });
        const replay = await post(same.db, { idempotencyKey: 'key-1' });
        expect(replay.status).toBe(200);
        expect(replay.body.data.order.id).toBe('order-0');
        expect(same.state.writes).toEqual([]);

        written = false;
        const other = world({ atLock: race, orders: [winner('another-request')] });
        const conflict = await post(other.db, { idempotencyKey: 'key-1' });
        expect(conflict.status).toBe(409);
        expect(conflict.body.code).not.toBe('ITEM_SOLD_OUT');
        expect(other.state.writes).toEqual([]);
    });
});

test('an escrow checkout leaves no ticket or escrow behind when the dish sells out', async () => {
    const { db, state } = world({ atLock: sellOut });
    db.businessProfile.findUnique.mockResolvedValue({
        id: BIZ, businessName: 'Kitchen', userId: 99, isSuspended: false, isPausedByOwner: false,
        businessMeta: { escrowProtection: true, escrowEnabled: true },
    });
    const render = require('../services/storefrontRenderService');
    const spy = jest.spyOn(render, '_escrowProtectionAvailable').mockReturnValue(true);
    const res = await request(app(db)).post(`/api/storefront/${BIZ}/checkout`)
        .send({ items: [{ productId: 'dish-1', quantity: 1 }], paymentMode: 'ESCROW' });
    spy.mockRestore();
    expect(res.status).toBe(409);
    expect(res.body.code).toBe('ITEM_SOLD_OUT');
    expect(state.writes).toEqual([]);
});

describe('table order', () => {
    const post = (db) => request(app(db)).post('/api/dine-in/tabs/tab-1/customer-items').send({ productId: 'dish-1', quantity: 1 });
    beforeEach(() => kitchenRouting.ticketForTabLine.mockClear());

    test('an available dish goes on the tab, on a locked row', async () => {
        const { db, state } = world();
        const res = await post(db);
        expect(res.status).toBe(201);
        expect(state.writes).toEqual(['dineInTabItem']);
        expect(state.locks[0].sql).toMatch(/FOR SHARE$/);
    });

    test.each([
        ['marked sold out while the order was sent', { atLock: sellOut }, 'ITEM_SOLD_OUT'],
        ['tracked stock ran out (the menu shows it sold out)', { dish: { stockQty: 0 } }, 'INSUFFICIENT_STOCK'],
        ['the last portion went while the order was sent', { dish: { stockQty: 1 }, atLock: (s) => { s.dish.stockQty = 0; } }, 'INSUFFICIENT_STOCK'],
    ])('%s: 409, no line and no kitchen ticket', async (_name, setup, code) => {
        const { db, state } = world(setup);
        const res = await post(db);
        expect(res.status).toBe(409);
        expect(res.body).toMatchObject({ success: false, code });
        expect(state.writes).toEqual([]);
        expect(kitchenRouting.ticketForTabLine).not.toHaveBeenCalled();
    });

    test.each([['GHS'], [null]])('a waiter adding it for the table is refused too (tab currency %s)', async (currency) => {
        const { db, state } = world({ atLock: sellOut, currency });
        await expect(addItem(db, { tabId: 'tab-1', businessProfileId: BIZ, productId: 'dish-1', quantity: 1, addedBy: 5 }))
            .rejects.toThrow('Product is unavailable');
        expect(state.writes).toEqual([]);
    });
});

describe('ticket order', () => {
    const post = (db, type = 'ESCROW') => request(app(db)).post('/api/tickets').send({
        businessProfileId: BIZ, productId: 'dish-1', name: 'Jollof', type, targetAmount: 4, targetCurrency: 'USDC', escrowAmount: 4,
    });

    test.each([
        ['sold out', { isAvailable: false }, 'ITEM_SOLD_OUT'],
        ['out of stock', { stockQty: 0 }, 'INSUFFICIENT_STOCK'],
    ])('%s: refused before any ticket or escrow', async (_name, dish, code) => {
        const { db, state } = world({ dish });
        const res = await post(db);
        expect(res.status).toBe(409);
        expect(res.body.code).toBe(code);
        expect(state.writes).toEqual([]);
    });

    test('sold out after the escrow was drafted: no order, and escrow then ticket are withdrawn', async () => {
        const { db, state } = world({ atLock: sellOut });
        const res = await post(db);
        expect(res.status).toBe(409);
        expect(res.body.code).toBe('ITEM_SOLD_OUT');
        expect(state.writes).toEqual(['ticket', 'smartEscrow', 'escrowWithdrawn', 'ticketWithdrawn']);
        expect(db.smartEscrow.delete).toHaveBeenCalledWith({ where: { id: 'escrow-1', status: 'DRAFT' } });
    });

    test('a ticket that orders nothing may still be about a sold-out dish', async () => {
        const { db, state } = world({ dish: { isAvailable: false } });
        const res = await post(db, 'BUY');
        expect(res.status).toBeLessThan(300);
        expect(state.writes).toEqual(['ticket']);
    });
});

test('several dishes are locked once each, in id order', async () => {
    const { db, state } = world();
    await lockProductsForOrder(db, { businessProfileId: BIZ, productIds: ['c', 'a', 'c', 'b'], lock: 'UPDATE' });
    expect(state.locks[0].params[0]).toEqual(['a', 'b', 'c']);
    expect(state.locks[0].sql).toMatch(/ORDER BY "id" FOR UPDATE$/);
});
