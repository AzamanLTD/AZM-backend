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
