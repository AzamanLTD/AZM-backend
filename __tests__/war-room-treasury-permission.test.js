// =============================================================================
// War-room treasury routes need fees.manage, not just any admin.
//
// POST /api/war-room/corporate-purchase(/api) credits the master crypto pool,
// /liquidate-profits moves profit and /cold-storage logs treasury custody.
// They were behind adminOnly alone, so a READ_ONLY_ADMIN (whose token says
// ADMIN) could credit the treasury. They now need fees.manage, the permission
// that governs treasury money movements on the admin and finance routes,
// resolved from the admin's authoritative role; the check runs before the
// idempotency claim.
// =============================================================================

process.env.JWT_SECRET = process.env.JWT_SECRET || 'test-only-secret-for-war-room-permission';
jest.mock('../src/config/logger', () => ({ info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() }));
jest.mock('../middleware/authMiddleware', () => ({
    protect: (req, res, next) => { req.user = { id: Number(req.get('x-user')), role: 'ADMIN' }; next(); },
    adminOnly: (req, res, next) => (req.user.role === 'ADMIN' ? next() : res.status(403).json({})),
}));
const mockClaims = [];
jest.mock('../middleware/idempotency', () => ({
    idempotency: () => (req, res, next) => { mockClaims.push(req.path); next(); },
}));
jest.mock('../controllers/warRoomController', () => {
    const ok = (name) => (req, res) => res.status(200).json({ handled: name });
    return {
        logCorporatePurchase: ok('logCorporatePurchase'),
        purchaseCorporateViaApi: ok('purchaseCorporateViaApi'),
        liquidateProfits: ok('liquidateProfits'),
        logColdStorage: ok('logColdStorage'),
    };
});

const express = require('express');
const request = require('supertest');

const READ_ONLY = 1;
const FINANCE = 2;
const LEGACY = 3;

const prisma = {
    adminRoleAssignment: {
        findUnique: jest.fn(async ({ where }) => ({
            [READ_ONLY]: { userId: READ_ONLY, role: 'READ_ONLY_ADMIN', assignedAt: new Date('2026-01-02') },
            [FINANCE]: { userId: FINANCE, role: 'FINANCE_ADMIN', assignedAt: new Date('2026-01-02') },
        }[where.userId] || null)),
    },
    user: { findUnique: jest.fn(async () => ({ role: 'ADMIN', isDeleted: false, banStatus: 'ACTIVE', createdAt: new Date('2026-01-01') })) },
};

const app = express();
app.set('prisma', prisma);
app.use(express.json());
app.use('/api/war-room', require('../routes/warRoomRoutes'));

const ROUTES = ['/corporate-purchase', '/corporate-purchase/api', '/liquidate-profits', '/cold-storage'];

describe('war-room treasury routes', () => {
    beforeEach(() => { mockClaims.length = 0; });

    test.each(ROUTES)('POST %s: a read-only admin is refused before any claim', async (path) => {
        const res = await request(app).post(`/api/war-room${path}`).set('x-user', String(READ_ONLY)).send({ amountUsdc: 1000 });
        expect(res.status).toBe(403);
        expect(res.body.requiredPermissions).toEqual(['fees.manage']);
        expect(res.body.handled).toBeUndefined();
        expect(mockClaims).toEqual([]);
    });

    test.each(ROUTES)('POST %s: a finance admin and a legacy full admin are let through', async (path) => {
        for (const who of [FINANCE, LEGACY]) {
            const res = await request(app).post(`/api/war-room${path}`).set('x-user', String(who)).send({});
            expect(res.status).toBe(200);
            expect(res.body.handled).toBeDefined();
        }
    });
});
