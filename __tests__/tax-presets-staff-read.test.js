// =============================================================================
// GET /api/business-os/tax-presets answers staff with invoice rights.
//
// The route had no permission check and looked the business up by the
// caller's ownership only, so staff who make invoices got 404 and could not
// apply the business's tax presets. It now runs requirePermission with the
// invoice rights (or settings.manage), which resolves the business for the
// owner and for staff holding one of them; anyone else is refused.
// Real router and requirePermission; Prisma is a schema-checked stub.
// =============================================================================

process.env.JWT_SECRET = process.env.JWT_SECRET || 'test-only-secret-for-tax-presets';
jest.mock('../src/config/logger', () => ({ info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() }));
jest.mock('../middleware/authMiddleware', () => ({ protect: (req, res, next) => { req.user = { id: Number(req.get('x-user')), role: 'USER' }; next(); } }));
jest.mock('../middleware/banGuardMiddleware', () => ({ protectActive: (req, res, next) => next() }));

const express = require('express');
const request = require('supertest');
const { schemaCheckedPrisma } = require('./helpers/schemaCheckedPrisma');

const OWNER = 1;
const CASHIER = 2;   // invoices.view
const COOK = 3;      // no invoice right
const STAFF = { [CASHIER]: ['invoices.view'], [COOK]: ['restaurant.kitchen.view'] };

const prisma = schemaCheckedPrisma({
    businessProfile: {
        findFirst: async ({ where }) => {
            if (where.userId === OWNER || where.id === 'bp-1') return { id: 'bp-1', userId: OWNER };
            return null;
        },
        findUnique: async ({ where }) => (where.id === 'bp-1' ? { id: 'bp-1' } : null),
    },
    businessEmployee: {
        findFirst: async ({ where }) => (STAFF[where.userId] ? { businessProfileId: 'bp-1', businessProfile: { id: 'bp-1' } } : null),
        findUnique: async ({ where }) => {
            const userId = where.businessProfileId_userId.userId;
            return STAFF[userId] ? { permissions: STAFF[userId], status: 'ACTIVE', role: 'STAFF' } : null;
        },
    },
    businessTaxPreset: { findMany: async () => [{ id: 't1', name: 'VAT', type: 'PERCENTAGE', value: 15 }] },
});

const app = express();
app.set('prisma', prisma);
app.use(express.json());
app.use('/api/business-os', require('../routes/businessTaxPresetCanonicalRoutes'));

const get = (who) => request(app).get('/api/business-os/tax-presets').set('x-user', String(who));

test('staff with an invoice right read the business\'s presets', async () => {
    const res = await get(CASHIER);
    expect(res.status).toBe(200);
    expect(res.body.presets).toHaveLength(1);
});

test('the owner still reads them', async () => {
    expect((await get(OWNER)).status).toBe(200);
});

test('staff without an invoice right are refused', async () => {
    expect((await get(COOK)).status).toBe(403);
});
