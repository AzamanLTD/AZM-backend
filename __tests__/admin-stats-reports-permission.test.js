// =============================================================================
// GET /api/admin/stats needs reports.view.
//
// routes/adminStatsRoutes.js is mounted ahead of the legacy admin router, so
// it is the one that answers GET /api/admin/stats, and it checked only the
// token's ADMIN claim (which every specialized admin carries). The legacy
// route it replaces requires reports.view. Now this one does too, resolved
// from the admin's authoritative role; the payload is unchanged.
// =============================================================================

process.env.JWT_SECRET = process.env.JWT_SECRET || 'test-only-secret-for-admin-stats';
jest.mock('../src/config/logger', () => ({ info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() }));
jest.mock('../middleware/authMiddleware', () => ({
    protect: (req, res, next) => { req.user = { id: Number(req.get('x-user')), role: 'ADMIN' }; next(); },
    adminOnly: (req, res, next) => next(),
}));
jest.mock('../controllers/adminStatsController', () => ({ getPlatformStats: (req, res) => res.json({ success: true, stats: { users: 3 } }) }));

const express = require('express');
const request = require('supertest');

const ROLES = { 1: 'FINANCE_ADMIN', 2: 'READ_ONLY_ADMIN', 3: 'COMPLIANCE_ADMIN' };
const prisma = {
    adminRoleAssignment: { findUnique: jest.fn(async ({ where }) => (ROLES[where.userId] ? { userId: where.userId, role: ROLES[where.userId], assignedAt: new Date('2026-02-01') } : null)) },
    user: { findUnique: jest.fn(async () => ({ role: 'ADMIN', isDeleted: false, banStatus: 'ACTIVE', createdAt: new Date('2026-01-01') })) },
};
const app = express();
app.set('prisma', prisma);
app.use('/api/admin', require('../routes/adminStatsRoutes'));

test('an admin without reports.view (finance) is refused', async () => {
    const res = await request(app).get('/api/admin/stats').set('x-user', '1');
    expect(res.status).toBe(403);
    expect(res.body.requiredPermissions).toEqual(['reports.view']);
});

test.each([['read-only', 2], ['compliance', 3], ['legacy full admin', 4]])('a %s admin (holds reports.view) gets the same payload', async (_who, id) => {
    const res = await request(app).get('/api/admin/stats').set('x-user', String(id));
    expect(res.status).toBe(200);
    expect(res.body).toEqual({ success: true, stats: { users: 3 } });
});
