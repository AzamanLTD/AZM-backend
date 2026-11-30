// =============================================================================
// Staff activity answers with events, not a 500.
//
// StaffActivityEvent.id is a BIGSERIAL, so a raw query returns it as a
// BigInt and res.json cannot serialise it: GET /api/admin/control-plane/
// activity and /staff/:id/activity answered 500 whenever there were events.
// The ids are now selected as text. The fake client below answers as
// PostgreSQL does: a BigInt unless the query casts the id to text.
// =============================================================================

jest.mock('../middleware/authMiddleware', () => ({
    protect: (req, _res, next) => { req.user = { id: 7, role: 'ADMIN' }; next(); },
}));
jest.mock('../services/controlPlaneService', () => ({ hasPermission: jest.fn(async () => true), getStaffProfile: jest.fn(), recordActivity: jest.fn() }));

const express = require('express');
const request = require('supertest');

const prisma = {
    $queryRawUnsafe: jest.fn(async (sql) => {
        const asText = /\bid::text AS id\b/.test(sql);
        return [{ id: asText ? '9007199254740993' : 9007199254740993n, staffProfileId: 3, eventType: 'LOGIN', metadata: {}, createdAt: new Date('2026-11-30T10:00:00Z') }];
    }),
};
const app = express();
app.set('prisma', prisma);
app.set('logger', { error: jest.fn() });
app.use('/api/admin/control-plane', require('../routes/adminControlPlaneRoutes'));

test.each(['/activity', '/staff/3/activity'])('GET %s answers the events with string ids', async (path) => {
    const res = await request(app).get(`/api/admin/control-plane${path}`);
    expect(res.status).toBe(200);
    expect(res.body.events[0].id).toBe('9007199254740993');
});
