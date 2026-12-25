'use strict';

// What a configured Shop or Eat item really costs in cedis, and whether the
// base price can be advertised as "From GH₵ x". No database: the real writer,
// pricing, promotion and checkout route run against in-memory stand-ins.
// uuid ships as an ES module, which Jest does not load here.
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
const { priceConfiguredGhsLine } = require('../services/storefrontCheckoutLines');
const { computeDiscount } = require('../services/promotionService');
const businessProductService = require('../services/businessProductService');

const BASE = '50.00';
const item = (over = {}) => ({ id: 'p1', name: 'Jollof', priceUsdc: null, variants: [], modifierGroups: [], stockQty: null, ...over });
const opt = (name, priceDeltaGhs, priceDelta = 0) => ({ name, priceDelta, ...(priceDeltaGhs === undefined ? {} : { priceDeltaGhs }) });
const price = (product, selected, quantity = 1, base = BASE) => priceConfiguredGhsLine(product, selected, quantity, base);
const unit = (product, selected) => {
  const line = price(product, selected);
  if (line.error) throw new Error(`${line.code}: ${line.error}`);
  return line.unitPriceGhs.toFixed(2);
};

describe('the cedi price of the chosen options', () => {
  const dish = item({
    variants: [opt('Regular', '0.00'), opt('Large', '15.10')],
    modifierGroups: [
      { name: 'Protein', required: true, maxSelection: 1, options: [opt('Fish', '12.20'), opt('Egg', '4.00')] },
      { name: 'Extras', maxSelection: 2, options: [opt('Plantain', '0.10'), opt('No oil', '-1.50'), opt('Salad', '3.00')] },
    ],
  });

  test('adds the size, the required choice and every add-on exactly, then multiplies', () => {
    const line = price(dish, { size: 'Large', Protein: 'Fish', Extras: 'Plantain, No oil' }, 3);
    expect(line.error).toBeNull();
    expect(line.unitPriceGhs.toFixed(2)).toBe('75.90');
    expect(line.lineTotalGhs.toFixed(2)).toBe('227.70');
    expect(line.unitPrice).toBeNull();
  });

  test.each([
    ['no size', { Protein: 'Egg' }],
    ['no required choice', { Size: 'Regular' }],
    ['a choice that does not exist', { Size: 'Regular', Protein: 'Goat' }],
    ['an unknown group', { Size: 'Regular', Protein: 'Egg', Drink: 'Malt' }],
    ['too many add-ons', { Size: 'Regular', Protein: 'Egg', Extras: ['Plantain', 'No oil', 'Salad'] }],
  ])('refuses %s', (_label, selected) => {
    expect(price(dish, selected).code).toBe('INVALID_PRODUCT_OPTIONS');
  });

  test('an option priced only in USDC is refused, not converted and not free', () => {
    const p = item({ variants: [opt('Large', undefined, 3)] });
    expect(price(p, { Size: 'Large' }).code).toBe('GHS_OPTION_PRICE_UNAVAILABLE');
  });

  test('no confirmed base, or a total at or below zero, is refused', () => {
    expect(price(dish, { Size: 'Regular', Protein: 'Egg' }, 1, null).code).toBe('GHS_PRICE_UNAVAILABLE');
    expect(price(item({ variants: [opt('Free', '-50.00')] }), { Size: 'Free' }).code).toBe('INVALID_PRODUCT_OPTIONS');
  });
});

describe('"From" the base price is not the lowest price', () => {
  test('a discounted size costs less than the base', () => {
    const p = item({ variants: [opt('Small', '-10.00'), opt('Large', '20.00')] });
    expect(unit(p, { Size: 'Small' })).toBe('40.00');
  });

  test('when every required choice costs extra, nobody can pay the base', () => {
    const p = item({ variants: [opt('M', '10.00'), opt('L', '20.00')] });
    expect(['M', 'L'].map(Size => unit(p, { Size }))).toEqual(['60.00', '70.00']);
    expect(price(p, {}).code).toBe('INVALID_PRODUCT_OPTIONS');
  });

  test('optional discounts lower the price only up to the group maximum', () => {
    const p = item({ modifierGroups: [{ name: 'Leave out', maxSelection: 1, options: [opt('No egg', '-4.00'), opt('No meat', '-9.00')] }] });
    expect(unit(p, {})).toBe('50.00');
    expect(unit(p, { 'Leave out': 'No meat' })).toBe('41.00');
    expect(price(p, { 'Leave out': ['No egg', 'No meat'] }).code).toBe('INVALID_PRODUCT_OPTIONS');
  });

  test('when no required choice has a cedi price, the item cannot be bought in cedis at all', () => {
    const p = item({ variants: [opt('M', undefined, 1), opt('L', undefined, 2)] });
    for (const Size of ['M', 'L']) expect(price(p, { Size }).code).toBe('GHS_OPTION_PRICE_UNAVAILABLE');
  });
});

describe('promotions on configured cedi lines', () => {
  const lines = [
    { productId: 'p1', quantity: 1, unitPrice: new Prisma.Decimal('40.05') },
    { productId: 'p1', quantity: 2, unitPrice: new Prisma.Decimal('70.00') },
  ];
  const promotion = over => ({ discountType: 'PERCENT', discountValue: '10', applicableProductIds: [], minSpendUsdc: null, ...over });

  test('a percentage is taken off the configured total, half-up to the pesewa', () => {
    const { subtotal, discount, total } = computeDiscount(promotion(), lines, { currency: 'GHS' });
    expect([subtotal, discount, total].map(v => v.toFixed(2))).toEqual(['180.05', '18.01', '162.04']);
  });

  test('buy two get one gives the cheapest configured unit', () => {
    const { discount } = computeDiscount(promotion({ discountType: 'BUY_X_GET_Y', buyQuantity: 2, getQuantity: 1 }), lines, { currency: 'GHS' });
    expect(discount.toFixed(2)).toBe('40.05');
  });

  test.each([[{ discountType: 'FLAT' }], [{ minSpendUsdc: '1' }]])('refuses a USDC amount on a cedi cart: %j', over => {
    expect(() => computeDiscount(promotion(over), lines, { currency: 'GHS' }))
      .toThrow(expect.objectContaining({ code: 'PROMOTION_CURRENCY_UNSUPPORTED' }));
  });
});

describe('a stored cedi option price that is not a price', () => {
  // The product writer refuses these; a seed, an import or an old row may hold them.
  test.each(['abc', '', '5,00', 'NaN', 'Infinity'])('%j is refused, not charged as free', bad => {
    expect(price(item({ variants: [opt('Large', bad)] }), { Size: 'Large' }).error).toBeTruthy();
  });

  test.each(['5.005', '1e1'])('%j is refused, not rounded or expanded', bad => {
    expect(price(item({ variants: [opt('Large', bad)] }), { Size: 'Large' }).error).toBeTruthy();
  });
});

describe('what the product writer keeps', () => {
  async function save(fields) {
    const prisma = {
      businessProfile: { findUnique: async () => ({ id: 'b1', businessName: 'Shop' }) },
      businessProduct: { findUnique: async () => null, create: async ({ data }) => ({ id: 'p1', ...data }) },
    };
    return businessProductService.createProduct(prisma, { businessProfileId: 'b1', name: 'Jollof', category: 'FOOD_BEVERAGE', priceUsdc: 5, ...fields });
  }

  test('a required add-on group stays required', async () => {
    const saved = await save({ modifierGroups: [{ name: 'Protein', required: true, maxSelection: 1, options: [opt('Egg')] }] });
    expect(price(saved, {}).code).toBe('INVALID_PRODUCT_OPTIONS');
  });

  test('a grouped variant keeps its choices', async () => {
    const saved = await save({ variants: [{ name: 'Colour', options: [opt('Black'), opt('White')] }] });
    expect(price(saved, { Colour: 'Black' }).error).toBeNull();
  });

  test('an option whose name holds a comma can be ordered', async () => {
    const saved = await save({ variants: [opt('Large, spicy')] });
    expect(price(saved, { Size: 'Large, spicy' }).error).toBeNull();
  });
});

describe('POST /:id/checkout in cedis', () => {
  const product = item({ variants: [opt('Small', '-10.00'), opt('Large', '20.00')] });

  const checkoutRoutes = require('../routes/storefrontRoutes');
  function appWith() {
    const create = jest.fn(async ({ data }) => ({ id: 'o1', ...data, items: data.items.create.map((l, i) => ({ id: `l${i}`, ...l })), escrow: null }));
    const tx = {
      businessProduct: { update: async () => ({}), findMany: async () => [product] },
      $queryRawUnsafe: async () => [],
      $executeRaw: async () => 1,
      businessOrder: { create },
    };
    const prisma = {
      businessOrder: { findUnique: async () => null, findFirst: async () => null },
      businessProfile: { findUnique: async () => ({ id: 'b1', businessName: 'Shop', userId: 99, isSuspended: false, isPausedByOwner: false, businessMeta: {} }) },
      businessProduct: { findMany: async () => [product] },
      businessPrice: {
        findMany: async () => [{
          businessProductId: 'p1', amountExact: new Prisma.Decimal(BASE), confirmedByType: 'BUSINESS', confirmedAt: new Date(0), effectiveFrom: new Date(0),
        }],
      },
      // This shop has no branches, so no order asks for one.
      businessLocation: { findMany: async () => [] },
      storefrontAnalyticsEvent: { create: async () => ({}) },
      user: { findUnique: async () => ({ displayName: 'Ama' }) },
      businessNotification: { create: async () => ({}) },
      $transaction: async fn => fn(tx),
    };
    const app = express();
    app.use(express.json());
    app.set('prisma', prisma);
    app.use('/api/storefront', checkoutRoutes);
    return { app, create };
  }

  const send = (app, items) => request(app).post('/api/storefront/b1/checkout').send({ currency: 'GHS', items });

  test('writes the configured cedi total and ignores a price sent by the client', async () => {
    const { app, create } = appWith();
    const res = await send(app, [
      { productId: 'p1', quantity: 2, variants: { Size: 'Small' }, unitPriceGhs: '0.01' },
      { productId: 'p1', quantity: 1, variants: { Size: 'Large' } },
    ]);
    expect(res.status).toBe(201);
    const { data } = create.mock.calls[0][0];
    expect(data.currency).toBe('GHS');
    expect(data.amountUsdc).toBeNull();
    expect(data.amountGhs.toFixed(2)).toBe('150.00');
    expect(data.items.create.map(l => l.unitPriceGhs.toFixed(2))).toEqual(['40.00', '70.00']);
  });

  test('refuses a missing size before writing an order', async () => {
    const { app, create } = appWith();
    const res = await send(app, [{ productId: 'p1', quantity: 1 }]);
    expect(res.status).toBe(400);
    expect(res.body.code).toBe('INVALID_PRODUCT_OPTIONS');
    expect(create).not.toHaveBeenCalled();
  });
});

describe('the production readiness gate', () => {
  const saved = process.env.NODE_ENV;
  afterEach(() => { process.env.NODE_ENV = saved; });

  async function status(path) {
    const app = express();
    app.set('retailCheckoutIntegrityReady', false);
    app.set('prisma', { businessProfile: { findUnique: async () => ({}) } });
    app.use('/api/storefront', require('../routes/storefrontCheckoutReadinessRoutes'));
    app.use((_req, res) => res.status(299).end());
    process.env.NODE_ENV = 'production';
    return (await request(app).post(`/api/storefront/b1/${path}`)).status;
  }

  test('holds the cart checkout until the database is ready', async () => {
    expect(await status('checkout')).toBe(503);
  });

  test('holds the single-item order until the database is ready', async () => {
    expect(await status('order')).toBe(503);
  });
});
