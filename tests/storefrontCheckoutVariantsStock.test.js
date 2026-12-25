'use strict';

// Online storefront orders: chosen options are priced on the server, exactly,
// recorded on the order line; tracked stock is checked and held.
// routes/storefrontRoutes.js (POST /:id/checkout and /:id/order) with
// services/storefrontCheckoutLines.js. The database-side hold (reservation
// trigger) is proven on PostgreSQL in
// __tests__/storefront-checkout-variants-stock.pg.test.js.

jest.mock('uuid', () => ({ v4: () => 'abcdef12-0000-0000-0000-000000000000' }));
jest.mock('../middleware/authMiddleware', () => ({
  protect: (req, _res, next) => { req.user = { id: 7 }; next(); },
}));
jest.mock('../middleware/banGuardMiddleware', () => ({
  protectActive: (_req, _res, next) => next(),
}));

const express = require('express');
const request = require('supertest');
const { Prisma } = require('@prisma/client');
const priceService = require('../services/businessPriceService');
const router = require('../routes/storefrontRoutes');
const { orderFingerprint } = require('../utils/storefrontOrderIdentity');

// Portal shapes: a flat size list (one required "Size" group) and add-on groups.
const TEE = {
  id: 'product-1',
  name: 'Tee',
  priceUsdc: new Prisma.Decimal('10.10'),
  variants: [{ name: 'Small', priceDelta: 0 }, { name: 'Large', priceDelta: 0.2 }],
  modifierGroups: [{ name: 'Extras', maxSelection: 2, options: [{ name: 'Gift wrap', priceDelta: 0.1 }, { name: 'Card', priceDelta: 0 }] }],
  stockQty: null,
};

function makePrisma({ products = [TEE], createImpl } = {}) {
  let seq = 0;
  const tx = {
    globalSettings: { findUnique: jest.fn().mockResolvedValue(null) },
    ticket: { create: jest.fn().mockResolvedValue({ id: 'ticket-1' }) },
    // No price offer runs at this shop (services/promotionService).
    businessPromotion: { findMany: jest.fn().mockResolvedValue([]) },
    smartEscrow: { create: jest.fn().mockResolvedValue({ id: 'escrow-1' }) },
    // findMany and the row lock answer the sold-out check inside the order's
    // transaction (__tests__/sold-out-after-menu-load.unit.test.js).
    businessProduct: { update: jest.fn().mockResolvedValue({}), findMany: jest.fn().mockResolvedValue(products) },
    $queryRawUnsafe: jest.fn().mockResolvedValue([]),
    // No unpaid order holds units others may take (services/itemHold).
    $queryRaw: jest.fn().mockResolvedValue([]),
    $executeRaw: jest.fn().mockResolvedValue(1),
    businessOrder: {
      create: jest.fn(createImpl || (async ({ data }) => ({
        id: 'order-1',
        ...data,
        items: (data.items?.create || []).map(item => ({ id: `line-${++seq}`, ...item })),
        escrow: null,
      }))),
    },
  };
  const prisma = {
    businessOrder: { findUnique: jest.fn().mockResolvedValue(null), findFirst: jest.fn().mockResolvedValue(null) },
    businessProfile: {
      findUnique: jest.fn().mockResolvedValue({ id: 'business-1', businessName: 'Shop', userId: 99, isSuspended: false, isPausedByOwner: false, businessMeta: {} }),
    },
    businessProduct: {
      findMany: jest.fn().mockResolvedValue(products),
      findFirst: jest.fn().mockResolvedValue(products[0] ? { ...products[0], isActive: true, isAvailable: true } : null),
    },
    // This shop has no branches, so no order asks for one.
    businessLocation: { findMany: jest.fn().mockResolvedValue([]) },
    storefrontAnalyticsEvent: { create: jest.fn().mockResolvedValue({}) },
    user: { findUnique: jest.fn().mockResolvedValue({ displayName: 'Ama' }) },
    businessNotification: { create: jest.fn().mockResolvedValue({}) },
    $queryRaw: jest.fn().mockResolvedValue([]),
    $transaction: jest.fn(async callback => callback(tx)),
  };
  return { prisma, tx };
}

function makeApp(prisma) {
  const app = express();
  app.use(express.json());
  app.set('prisma', prisma);
  app.use('/api/storefront', router);
  return app;
}

const createdData = tx => tx.businessOrder.create.mock.calls[0][0].data;

describe('POST /:id/checkout — options', () => {
  test('prices base + chosen options exactly on the server and records them on the line', async () => {
    const { prisma, tx } = makePrisma();
    const res = await request(makeApp(prisma))
      .post('/api/storefront/business-1/checkout')
      .send({
        items: [{
          productId: 'product-1', quantity: 3,
          variants: { Size: 'Large', Extras: ['Gift wrap'] },
          // A client price is never read.
          unitPrice: 0.01, price: 0.01,
        }],
      });

    expect(res.status).toBe(201);
    const data = createdData(tx);
    const line = data.items.create[0];
    // 10.10 + 0.20 + 0.10 = 10.40 exactly (a JS float sum gives 10.399999…).
    expect(line.unitPrice).toBeInstanceOf(Prisma.Decimal);
    expect(line.unitPrice.toString()).toBe('10.4');
    expect(line.lineTotal.toString()).toBe('31.2');
    expect(data.amountUsdc.toString()).toBe('31.2');
    expect(line.name).toBe('Tee — Size: Large · Extras: Gift wrap');

    // The selection snapshot is written WITH the line, no longer by a second
    // statement after it: the size stock trigger reads it when the line is added.
    expect(line.variants).toEqual({ Size: 'Large', Extras: ['Gift wrap'] });
    expect(tx.$executeRaw).not.toHaveBeenCalled();
    expect(res.body.data.order.items[0].variants).toEqual({ Size: 'Large', Extras: ['Gift wrap'] });

    expect(tx.businessProduct.update).toHaveBeenCalledWith(expect.objectContaining({
      data: { totalOrders: { increment: 3 }, totalRevenue: { increment: line.lineTotal } },
    }));
  });

  test('one product on two lines with different options keeps each line its own price and options', async () => {
    const { prisma, tx } = makePrisma();
    const res = await request(makeApp(prisma))
      .post('/api/storefront/business-1/checkout')
      .send({
        items: [
          { productId: 'product-1', quantity: 1, variants: { Size: 'Small' } },
          { productId: 'product-1', quantity: 2, variants: { Size: 'Large', Extras: ['Card', 'Gift wrap'] } },
        ],
      });

    expect(res.status).toBe(201);
    const lines = createdData(tx).items.create;
    expect(lines.map(l => l.unitPrice.toString())).toEqual(['10.1', '10.4']);
    expect(createdData(tx).amountUsdc.toString()).toBe('30.9');
    expect(lines.map(l => l.variants)).toEqual([
      { Size: 'Small' },
      { Size: 'Large', Extras: ['Card', 'Gift wrap'] },
    ]);
  });

  test('refuses an option the product does not offer, and a missing required size', async () => {
    const { prisma } = makePrisma();
    const app = makeApp(prisma);

    const unknown = await request(app).post('/api/storefront/business-1/checkout')
      .send({ items: [{ productId: 'product-1', quantity: 1, variants: { Size: 'XXL' } }] });
    expect(unknown.status).toBe(400);
    expect(unknown.body.code).toBe('INVALID_PRODUCT_OPTIONS');

    const missing = await request(app).post('/api/storefront/business-1/checkout')
      .send({ items: [{ productId: 'product-1', quantity: 1 }] });
    expect(missing.status).toBe(400);
    expect(missing.body.message).toMatch(/Size must be selected/);

    expect(prisma.$transaction).not.toHaveBeenCalled();
  });

  test('a product without options is priced at its own price, as before', async () => {
    const plain = { id: 'product-2', name: 'Mug', priceUsdc: new Prisma.Decimal('4.99'), variants: null, modifierGroups: null, stockQty: null };
    const { prisma, tx } = makePrisma({ products: [plain] });
    const res = await request(makeApp(prisma)).post('/api/storefront/business-1/checkout')
      .send({ items: [{ productId: 'product-2', quantity: 2 }] });
    expect(res.status).toBe(201);
    expect(createdData(tx).items.create[0]).toMatchObject({ name: 'Mug', quantity: 2 });
    expect(createdData(tx).amountUsdc.toString()).toBe('9.98');
    expect(tx.$executeRaw).not.toHaveBeenCalled();
  });
});

describe('POST /:id/checkout — stock', () => {
  const tracked = (stockQty) => ({ ...TEE, stockQty });

  test('refuses with 409 INSUFFICIENT_STOCK when the cart wants more than is on hand, summed across lines', async () => {
    const { prisma } = makePrisma({ products: [tracked(2)] });
    const res = await request(makeApp(prisma)).post('/api/storefront/business-1/checkout')
      .send({
        items: [
          { productId: 'product-1', quantity: 1, variants: { Size: 'Small' } },
          { productId: 'product-1', quantity: 2, variants: { Size: 'Large' } },
        ],
      });
    expect(res.status).toBe(409);
    expect(res.body.code).toBe('INSUFFICIENT_STOCK');
    expect(res.body.items).toEqual([{ productId: 'product-1', name: 'Tee', requested: 3, available: 2 }]);
    expect(prisma.$transaction).not.toHaveBeenCalled();
  });

  test('stock 0 is tracked and sold out; NULL is untracked and never refused', async () => {
    const soldOut = makePrisma({ products: [tracked(0)] });
    const refused = await request(makeApp(soldOut.prisma)).post('/api/storefront/business-1/checkout')
      .send({ items: [{ productId: 'product-1', quantity: 1, variants: { Size: 'Small' } }] });
    expect(refused.status).toBe(409);

    const untracked = makePrisma({ products: [tracked(null)] });
    const ok = await request(makeApp(untracked.prisma)).post('/api/storefront/business-1/checkout')
      .send({ items: [{ productId: 'product-1', quantity: 500, variants: { Size: 'Small' } }] });
    expect(ok.status).toBe(201);

    const exact = makePrisma({ products: [tracked(3)] });
    const lastUnits = await request(makeApp(exact.prisma)).post('/api/storefront/business-1/checkout')
      .send({ items: [{ productId: 'product-1', quantity: 3, variants: { Size: 'Small' } }] });
    expect(lastUnits.status).toBe(201);
  });

  test('a race lost at the database (reservation trigger) is the same 409, not a 400/500', async () => {
    const { prisma } = makePrisma({
      products: [tracked(5)],
      createImpl: async () => {
        throw new Error('Invalid `tx.businessOrder.create()` invocation: db error: ERROR: INSUFFICIENT_STOCK:product-1:1');
      },
    });
    const res = await request(makeApp(prisma)).post('/api/storefront/business-1/checkout')
      .send({ items: [{ productId: 'product-1', quantity: 2, variants: { Size: 'Small' } }] });
    expect(res.status).toBe(409);
    expect(res.body.code).toBe('INSUFFICIENT_STOCK');
    expect(res.body.items).toEqual([{ productId: 'product-1', name: 'Tee', requested: 2, available: 1 }]);
  });
});

describe('POST /:id/order — options, currency and stock', () => {
  afterEach(() => jest.restoreAllMocks());

  test('USDC: prices the options, writes one line with them, and the order total matches', async () => {
    const { prisma, tx } = makePrisma();
    const res = await request(makeApp(prisma)).post('/api/storefront/business-1/order')
      .send({ productId: 'product-1', quantity: 2, currency: 'USDC', variants: { Size: 'Large', Extras: ['Gift wrap'] } });

    expect(res.status).toBe(201);
    const data = createdData(tx);
    expect(data.currency).toBe('USDC');
    expect(data.amountUsdc.toString()).toBe('20.8');
    expect(data.title).toBe('Tee — Size: Large · Extras: Gift wrap x2');
    const [line] = data.items.create;
    expect(line).toMatchObject({ productId: 'product-1', name: 'Tee — Size: Large · Extras: Gift wrap', quantity: 2 });
    expect(line.unitPrice.toString()).toBe('10.4');
    expect(line.lineTotal.toString()).toBe('20.8');
    expect(line.variants).toEqual({ Size: 'Large', Extras: ['Gift wrap'] });
  });

  test('GHS: refuses options that change the price, takes ones that do not', async () => {
    jest.spyOn(priceService, 'resolveEffectiveGhsPrice').mockResolvedValue({ amountExact: '45.50' });
    const { prisma, tx } = makePrisma();
    const app = makeApp(prisma);

    const priced = await request(app).post('/api/storefront/business-1/order')
      .send({ productId: 'product-1', quantity: 1, currency: 'GHS', variants: { Size: 'Large' } });
    expect(priced.status).toBe(422);
    expect(priced.body.code).toBe('GHS_OPTION_PRICE_UNAVAILABLE');
    expect(prisma.$transaction).not.toHaveBeenCalled();

    const free = await request(app).post('/api/storefront/business-1/order')
      .send({ productId: 'product-1', quantity: 2, currency: 'GHS', variants: { Size: 'Small', Extras: ['Card'] } });
    expect(free.status).toBe(201);
    const data = createdData(tx);
    expect(data.amountGhs.toString()).toBe('91');
    const [line] = data.items.create;
    expect(line.unitPrice).toBeNull();
    expect(line.lineTotal).toBeNull();
    expect(line.unitPriceGhs.toString()).toBe('45.5');
    expect(line.lineTotalGhs.toString()).toBe('91');
    expect(line.name).toBe('Tee — Size: Small · Extras: Card');
  });

  test('GHS: an option carrying a cedi price change is refused too', async () => {
    jest.spyOn(priceService, 'resolveEffectiveGhsPrice').mockResolvedValue({ amountExact: '45.50' });
    const cedi = { ...TEE, variants: [{ name: 'Small', priceDelta: 0, priceDeltaGhs: '5.00' }] };
    const { prisma } = makePrisma({ products: [cedi] });
    const res = await request(makeApp(prisma)).post('/api/storefront/business-1/order')
      .send({ productId: 'product-1', quantity: 1, currency: 'GHS', variants: { Size: 'Small' } });
    expect(res.status).toBe(422);
    expect(res.body.code).toBe('GHS_OPTION_PRICE_UNAVAILABLE');
  });

  test('refuses quantities above tracked stock with 409, and maps a lost race to 409', async () => {
    const short = makePrisma({ products: [{ ...TEE, stockQty: 1 }] });
    const refused = await request(makeApp(short.prisma)).post('/api/storefront/business-1/order')
      .send({ productId: 'product-1', quantity: 2, variants: { Size: 'Small' } });
    expect(refused.status).toBe(409);
    expect(refused.body).toMatchObject({ code: 'INSUFFICIENT_STOCK', items: [{ productId: 'product-1', requested: 2, available: 1 }] });
    expect(short.prisma.$transaction).not.toHaveBeenCalled();

    const raced = makePrisma({
      products: [{ ...TEE, stockQty: 4 }],
      createImpl: async () => { throw new Error('ERROR: INSUFFICIENT_STOCK:product-1:0'); },
    });
    const lost = await request(makeApp(raced.prisma)).post('/api/storefront/business-1/order')
      .send({ productId: 'product-1', quantity: 2, variants: { Size: 'Small' } });
    expect(lost.status).toBe(409);
    expect(lost.body.items).toEqual([{ productId: 'product-1', name: 'Tee', requested: 2, available: 0 }]);
  });

  test('an invalid option is refused before anything is written', async () => {
    const { prisma } = makePrisma();
    const res = await request(makeApp(prisma)).post('/api/storefront/business-1/order')
      .send({ productId: 'product-1', quantity: 1, variants: { Size: 'Huge' } });
    expect(res.status).toBe(400);
    expect(res.body.code).toBe('INVALID_PRODUCT_OPTIONS');
    expect(prisma.$transaction).not.toHaveBeenCalled();
  });
});

describe('order fingerprint', () => {
  test('options are part of the /order identity; a request without them keeps its earlier hash', () => {
    const base = { productId: 'p', quantity: 1 };
    expect(orderFingerprint({ ...base, variants: {} })).toBe(orderFingerprint(base));
    expect(orderFingerprint({ ...base, variants: { Size: 'Large' } })).not.toBe(orderFingerprint({ ...base, variants: { Size: 'Small' } }));
  });
});
