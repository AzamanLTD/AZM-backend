'use strict';

// GET /api/business/:bizId/menu carries the same priceGhs contract as every
// other product read: the shared resolver (businessPriceService
// .resolveEffectiveGhsPrices) and serialization; an exact 2dp string when an
// eligible current GHS price exists, null otherwise (never 0, never a
// conversion of priceUsdc).

jest.mock('../src/config/logger', () => ({ error: jest.fn(), warn: jest.fn(), info: jest.fn(), debug: jest.fn() }));

const { Prisma } = require('@prisma/client');
const controller = require('../controllers/catalogSectionController');

const past = new Date(Date.now() - 86400000);

function priceRow(businessProductId, amount, extra = {}) {
    return {
        id: `price-${businessProductId}`,
        businessProductId,
        currency: 'GHS',
        amountExact: new Prisma.Decimal(amount),
        scope: 'DEFAULT',
        locationId: null,
        status: 'ACTIVE',
        confirmedByType: 'BUSINESS',
        confirmedAt: past,
        effectiveFrom: past,
        effectiveTo: null,
        ...extra,
    };
}

function makePrisma({ prices = [], withPriceModel = true } = {}) {
    const prisma = {
        businessProfile: { findUnique: jest.fn().mockResolvedValue({ id: 'biz-1', isSuspended: false }) },
        businessLocation: { findFirst: jest.fn().mockResolvedValue({ id: 'loc-1', label: 'Airport' }) },
        catalogSection: {
            findMany: jest.fn().mockResolvedValue([{
                id: 'section-1',
                name: 'Mains',
                products: [
                    {
                        id: 'p-jollof', name: 'Jollof', priceUsdc: '4.50',
                        modifierGroups: [{ name: 'Extras', options: [{ name: 'Egg', priceDelta: 0.5, priceDeltaGhs: '6.00' }] }],
                        costPrice: '1.00',
                    },
                    { id: 'p-waakye', name: 'Waakye', priceUsdc: '3.00' },
                ],
            }]),
        },
        businessProduct: {
            findMany: jest.fn().mockResolvedValue([{ id: 'p-sobolo', name: 'Sobolo', priceUsdc: '1.00' }]),
        },
    };
    if (withPriceModel) {
        prisma.businessPrice = { findMany: jest.fn().mockResolvedValue(prices) };
    }
    return prisma;
}

async function call(prisma, query = {}) {
    const res = { status: jest.fn().mockReturnThis(), json: jest.fn() };
    await controller.getPublicMenu({ app: { get: () => prisma }, params: { bizId: 'BIZ-1' }, query }, res);
    return { status: res.status.mock.calls[0][0], body: res.json.mock.calls[0][0] };
}

describe('public menu priceGhs', () => {
    test('items with a confirmed GHS price get an exact 2dp string; the rest get null', async () => {
        const prisma = makePrisma({ prices: [priceRow('p-jollof', '55.5'), priceRow('p-sobolo', '12')] });
        const { status, body } = await call(prisma);

        expect(status).toBe(200);
        const [jollof, waakye] = body.sections[0].products;
        expect(jollof.priceGhs).toBe('55.50');
        expect(waakye.priceGhs).toBeNull();
        expect(body.uncategorised[0].priceGhs).toBe('12.00');
        // USDC price untouched; never a conversion source.
        expect(jollof.priceUsdc).toBe('4.50');
        expect(waakye.priceUsdc).toBe('3.00');
        // One batched lookup covering every item, through the resolver's
        // eligibility predicate (global DEFAULT, confirmed, current).
        expect(prisma.businessPrice.findMany).toHaveBeenCalledTimes(1);
        const where = prisma.businessPrice.findMany.mock.calls[0][0].where;
        expect(where.businessProductId.in.sort()).toEqual(['p-jollof', 'p-sobolo', 'p-waakye']);
        expect(where).toEqual(expect.objectContaining({ currency: 'GHS', scope: 'DEFAULT', locationId: null, status: 'ACTIVE', effectiveTo: null }));
    });

    test('option cedi deltas pass through as the business stored them; public view still hides cost', async () => {
        const { body } = await call(makePrisma());
        const jollof = body.sections[0].products[0];
        expect(jollof.modifierGroups[0].options[0].priceDeltaGhs).toBe('6.00');
        expect(jollof).not.toHaveProperty('costPrice');
    });

    test('an unconfirmed (migration) price row never resolves: null, not 0', async () => {
        const prisma = makePrisma({ prices: [priceRow('p-jollof', '55.50', { confirmedByType: 'MIGRATION', confirmedAt: null })] });
        const { body } = await call(prisma);
        expect(body.sections[0].products[0].priceGhs).toBeNull();
    });

    test('two eligible current prices for one item: ambiguous, so null', async () => {
        const prisma = makePrisma({ prices: [priceRow('p-jollof', '55.50'), { ...priceRow('p-jollof', '60.00'), id: 'dup' }] });
        const { body } = await call(prisma);
        expect(body.sections[0].products[0].priceGhs).toBeNull();
    });

    test('a client with no price model resolves every item to null and still answers 200', async () => {
        const { status, body } = await call(makePrisma({ withPriceModel: false }));
        expect(status).toBe(200);
        expect(body.sections[0].products.map((p) => p.priceGhs)).toEqual([null, null]);
        expect(body.uncategorised[0].priceGhs).toBeNull();
    });

    test('an empty menu makes no price lookup', async () => {
        const prisma = makePrisma();
        prisma.catalogSection.findMany.mockResolvedValue([]);
        prisma.businessProduct.findMany.mockResolvedValue([]);
        const { status, body } = await call(prisma);
        expect(status).toBe(200);
        expect(body).toEqual({ success: true, locationId: null, sections: [], uncategorised: [] });
        expect(prisma.businessPrice.findMany).not.toHaveBeenCalled();
    });

    test('a location-scoped menu carries the same global priceGhs', async () => {
        const prisma = makePrisma({ prices: [priceRow('p-jollof', '55.50')] });
        const { body } = await call(prisma, { locationId: 'loc-1' });
        expect(body.locationId).toBe('loc-1');
        expect(body.sections[0].products[0].priceGhs).toBe('55.50');
    });

    test('a price lookup failure is the generic 500, no database text', async () => {
        const prisma = makePrisma();
        prisma.businessPrice.findMany.mockRejectedValue(new Error('relation "BusinessPrice" does not exist'));
        const { status, body } = await call(prisma);
        expect(status).toBe(500);
        expect(body).toEqual({ success: false, message: 'We could not load this menu. Try again.' });
    });
});
