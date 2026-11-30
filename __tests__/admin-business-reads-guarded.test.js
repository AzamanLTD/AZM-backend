// =============================================================================
// Admin reads that carry account details need users.view.
//
// GET /api/admin/businesses, /api/admin/marketplace-businesses and
// /api/admin/marketplace-businesses/:bizId list businesses with their
// owner's username and email, and GET /api/vendor/applications lists vendor
// applicants with their email and KYC status. They needed only an admin
// account, so every admin role (finance included) could read them, while
// the KYB queue beside them needs users.view. They now need users.view
// (held by support, compliance and read-only admins, and full admins).
//
// The real routers run here with the real effective-permission gate; the
// admin's role comes from a stand-in AdminRoleAssignment row.
// =============================================================================

jest.mock('../src/config/logger', () => ({ info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() }));

const express = require('express');
const jwt = require('jsonwebtoken');
const request = require('supertest');

const ADMIN = 7100;

function app(role) {
    const empty = () => ({ findMany: jest.fn(async () => []), count: jest.fn(async () => 0), findUnique: jest.fn(async () => null), findFirst: jest.fn(async () => null) });
    const prisma = {
        user: { findUnique: jest.fn(async () => ({ id: ADMIN, role: 'ADMIN', tokenVersion: 0, banStatus: 'ACTIVE', isDeleted: false, createdAt: new Date('2026-01-01') })) },
        adminRoleAssignment: { findUnique: jest.fn(async () => (role ? { userId: ADMIN, role, assignedAt: new Date('2026-02-01') } : null)) },
        businessProfile: empty(),
        vendorApplication: empty(),
    };
    const a = express();
    a.set('prisma', prisma);
    a.use(express.json());
    a.use('/api/admin', require('../routes/adminRoutes'));
    a.use('/api/vendor', require('../routes/vendorStatsRoutes'));
    return { a, prisma };
}

const auth = `Bearer ${jwt.sign({ id: ADMIN, role: 'ADMIN', tokenVersion: 0 }, process.env.JWT_SECRET)}`;
const READS = [
    '/api/admin/businesses',
    '/api/admin/marketplace-businesses',
    '/api/admin/marketplace-businesses/biz-1',
    '/api/vendor/applications',
];

describe.each(READS)('GET %s', (url) => {
    test('a finance admin (no users.view) is refused, and nothing is read', async () => {
        const { a, prisma } = app('FINANCE_ADMIN');
        const res = await request(a).get(url).set('Authorization', auth);
        expect(res.status).toBe(403);
        expect(prisma.businessProfile.findMany).not.toHaveBeenCalled();
        expect(prisma.businessProfile.findUnique).not.toHaveBeenCalled();
        expect(prisma.vendorApplication.findMany).not.toHaveBeenCalled();
    });

    test.each(['SUPPORT_ADMIN', 'COMPLIANCE_ADMIN', 'READ_ONLY_ADMIN', 'SUPER_ADMIN', null])('%s (users.view) reads it', async (role) => {
        const { a } = app(role);
        const res = await request(a).get(url).set('Authorization', auth);
        // 404 only for the single business, which the stand-in does not have.
        expect([200, 404]).toContain(res.status);
        expect(res.status === 404 ? url.endsWith('/biz-1') : true).toBe(true);
    });
});
