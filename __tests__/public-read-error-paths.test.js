// =============================================================================
// The public product, menu and marketplace reads never send database text.
//
// GET /api/business/products/:id, /:bizId/products, /:bizId/menu and
// /api/marketplace/business/:bizId are open to anyone. When the database
// failed they answered with err.message (or, for the marketplace detail, let
// the global error handler add it outside production): Prisma's text, with
// table and column names, went to whoever asked. Each now logs the real error
// and answers a generic message.
//
// Driven through the real routers against a database that fails on every call.
// =============================================================================

jest.mock('../src/config/logger', () => ({ info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() }));

const express = require('express');
const request = require('supertest');
const logger = require('../src/config/logger');

const DB_TEXT = 'Invalid `prisma.businessProduct.findUnique()` invocation: column "BusinessProduct"."costPrice" does not exist';

function build() {
    const fail = async () => { throw new Error(DB_TEXT); };
    const model = new Proxy({}, { get: () => fail });
    const prisma = new Proxy({}, {
        get: (target, key) => {
            if (key === '$transaction') return fail;
            if (typeof key !== 'string' || key === 'then') return undefined;
            return model;
        },
    });
    const app = express();
    app.set('prisma', prisma);
    app.use('/api/business', require('../routes/businessRoutes'));
    app.use('/api/marketplace', require('../routes/marketplaceRoutes'));
    // As src/middleware/errorHandler does outside production: whatever reaches
    // it would go out with its message.
    app.use((err, req, res, next) => res.status(500).json({ success: false, error: 'Internal Server Error', details: err.message }));
    return app;
}

beforeEach(() => logger.error.mockClear());

describe('GET /api/business/:bizId/products: a bad cursor is the caller\'s mistake (400)', () => {
    const { Prisma } = require('@prisma/client');
    const BAD_PAGE = 'That page of products could not be found. Check the cursor and try again.';
    const URL = '/api/business/BIZ-000000001/products';

    // The business exists; the product query does what `products` says.
    function shop(products) {
        const calls = [];
        const prisma = {
            businessProfile: { findFirst: async () => ({ id: 'biz-1', isSuspended: false }) },
            businessProduct: { findMany: async (args) => { calls.push(args); return products(args); } },
            businessPrice: { findMany: async () => [] },
        };
        const app = express();
        app.set('prisma', prisma);
        app.use('/api/business', require('../routes/businessRoutes'));
        return { app, calls };
    }

    test('a repeated ?cursor= (an array) is answered 400 before any product query', async () => {
        const { app, calls } = shop(async () => []);
        const res = await request(app).get(`${URL}?cursor=a&cursor=b`);
        expect(res.status).toBe(400);
        expect(res.body).toEqual({ success: false, message: BAD_PAGE });
        expect(calls).toHaveLength(0);
    });

    test.each([
        ['a cursor Prisma cannot use (validation error)', () => new Prisma.PrismaClientValidationError(
            'Invalid `prisma.businessProduct.findMany()` invocation: Argument `cursor` ...', { clientVersion: '6' })],
        ['a cursor for no record (P2025)', () => new Prisma.PrismaClientKnownRequestError(
            'No record found for cursor in table "BusinessProduct"', { code: 'P2025', clientVersion: '6' })],
    ])('%s is answered 400 with a generic message, as before', async (_case, error) => {
        const { app } = shop(async () => { throw error(); });
        const res = await request(app).get(`${URL}?cursor=no-such-product`);
        expect(res.status).toBe(400);
        expect(res.body).toEqual({ success: false, message: BAD_PAGE });
        expect(JSON.stringify(res.body)).not.toMatch(/prisma|BusinessProduct|invocation/i);
        expect(logger.error).toHaveBeenCalled();
    });

    test('any other database failure is still a generic 500', async () => {
        const { app } = shop(async () => {
            throw new Prisma.PrismaClientKnownRequestError('The column `BusinessProduct.media` does not exist', { code: 'P2022', clientVersion: '6' });
        });
        const res = await request(app).get(`${URL}?cursor=p1`);
        expect(res.status).toBe(500);
        expect(res.body).toEqual({ success: false, message: 'We could not load these products. Try again.' });
    });

    test('a good cursor still pages', async () => {
        const { app, calls } = shop(async () => [{ id: 'p2', name: 'Waakye', businessProfileId: 'biz-1', costPrice: '1' }]);
        const res = await request(app).get(`${URL}?cursor=p1&limit=5`);
        expect(res.status).toBe(200);
        expect(calls[0]).toMatchObject({ cursor: { id: 'p1' }, skip: 1, take: 6 });
        expect(res.body.products).toEqual([{
            id: 'p2', name: 'Waakye', businessProfileId: 'biz-1', priceGhs: null, soldOut: false,
            stockState: 'UNTRACKED', stockLeft: null, restockExpected: null, restockEta: null,
            offer: null, stockBySize: null,
        }]);
    });
});

test.each([
    ['/api/business/products/p1', 'We could not load this product. Try again.', '[getProduct] error'],
    ['/api/business/BIZ-000000001/products', 'We could not load these products. Try again.', '[listProductsByBizId] error'],
    ['/api/business/BIZ-000000001/menu', 'We could not load this menu. Try again.', '[getPublicMenu]'],
    ['/api/marketplace/business/BIZ-000000001', 'We could not load this business. Try again.', '[getBusinessDetail] error'],
])('GET %s answers a generic 500 and logs the real error', async (url, message, tag) => {
    const res = await request(build()).get(url);
    expect(res.status).toBe(500);
    expect(res.body).toEqual({ success: false, message });
    expect(JSON.stringify(res.body)).not.toMatch(/prisma|BusinessProduct|costPrice|does not exist/i);
    expect(logger.error).toHaveBeenCalledWith({ err: expect.objectContaining({ message: DB_TEXT }) }, tag);
});
