// =============================================================================
// Admin business lists: every admin role lists them; owner contacts need
// users.view. Vendor applicants need users.view.
//
// GET /api/admin/businesses, /api/admin/marketplace-businesses and
// /api/admin/marketplace-businesses/:bizId list businesses with each owner's
// account. They needed only an admin account, so every admin role read the
// owner's email; they were then put behind users.view, which a finance admin
// lacks, and the business portal loads this list for an admin to choose a
// business to look in on, so a finance admin could no longer look in on any.
//
// Now every verified admin role may list businesses and open one; the
// owner's contact details (account email) go only to a role holding
// users.view. Without it they are left out (no email key at all, and the
// email is not even read) and the answer says contactsHidden: true. An
// admin whose role cannot be verified is refused before anything is read.
//
// GET /api/vendor/applications lists vendor applicants with their personal
// documents and identity: it stays behind users.view.
//
// The real routers run here with the real effective-role gates; the admin's
// role comes from a stand-in AdminRoleAssignment row.
// =============================================================================

jest.mock('../src/config/logger', () => ({ info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() }));

const express = require('express');
const jwt = require('jsonwebtoken');
const request = require('supertest');

const ADMIN = 7100;
const OWNER = { id: 7200, username: 'kofi', email: 'kofi@example.com', role: 'USER' };
const BUSINESS = {
    id: 'biz-1', bizId: 'BIZ-000000001', businessName: 'Kofi Chop Bar', category: 'RESTAURANT',
    kybStatus: 'VERIFIED', isVerified: true, isSuspended: false, suspendReason: null,
    totalEscrows: 3, completedEscrows: 2, totalVolume: '10', createdAt: new Date('2026-01-01'),
};

// The owner row as Prisma would answer a nested `user: { select }`.
const ownerAs = (args) => {
    const select = args && ((args.select && args.select.user) || (args.include && args.include.user));
    const fields = (select && select.select) || {};
    return Object.fromEntries(Object.keys(fields).filter((k) => fields[k]).map((k) => [k, OWNER[k]]));
};
const businessAs = (args) => ({ ...BUSINESS, user: ownerAs(args), locations: [], _count: {} });

function app(role, { storedRole = 'ADMIN' } = {}) {
    const prisma = {
        user: { findUnique: jest.fn(async () => ({ id: ADMIN, role: storedRole, tokenVersion: 0, banStatus: 'ACTIVE', isDeleted: false, createdAt: new Date('2026-01-01') })) },
        adminRoleAssignment: { findUnique: jest.fn(async () => (role ? { userId: ADMIN, role, assignedAt: new Date('2026-02-01') } : null)) },
        businessProfile: {
            findMany: jest.fn(async (args) => [businessAs(args)]),
            count: jest.fn(async () => 1),
            findUnique: jest.fn(async (args) => (args.where.id === BUSINESS.id ? businessAs(args) : null)),
            findFirst: jest.fn(async () => null),
        },
        vendorApplication: { findMany: jest.fn(async () => []), count: jest.fn(async () => 0) },
    };
    const a = express();
    a.set('prisma', prisma);
    a.use(express.json());
    a.use('/api/admin', require('../routes/adminRoutes'));
    a.use('/api/vendor', require('../routes/vendorStatsRoutes'));
    return { a, prisma };
}

const auth = `Bearer ${jwt.sign({ id: ADMIN, role: 'ADMIN', tokenVersion: 0 }, process.env.JWT_SECRET)}`;
const owners = (body) => (body.businesses || [body.business]).map((b) => b.owner || b.user);

const BUSINESS_READS = [
    '/api/admin/businesses',
    '/api/admin/marketplace-businesses',
    `/api/admin/marketplace-businesses/${BUSINESS.id}`,
];

describe.each(BUSINESS_READS)('GET %s', (url) => {
    test('a finance admin (no users.view) gets the businesses, without the owner contact details', async () => {
        const { a, prisma } = app('FINANCE_ADMIN');
        const res = await request(a).get(url).set('Authorization', auth);
        expect(res.status).toBe(200);
        expect(res.body.contactsHidden).toBe(true);
        const [business] = res.body.businesses || [res.body.business];
        expect(business).toEqual(expect.objectContaining({ id: BUSINESS.id, businessName: BUSINESS.businessName, category: BUSINESS.category, kybStatus: 'VERIFIED' }));
        for (const owner of owners(res.body)) {
            expect(owner.username).toBe('kofi');
            expect(owner).not.toHaveProperty('email');
        }
        // Not read at all, so it cannot leak through another field.
        const calls = [...prisma.businessProfile.findMany.mock.calls, ...prisma.businessProfile.findUnique.mock.calls];
        expect(JSON.stringify(calls)).not.toContain('email');
    });

    test.each(['SUPPORT_ADMIN', 'COMPLIANCE_ADMIN', 'READ_ONLY_ADMIN', 'SUPER_ADMIN', null])('%s (users.view) gets the owner contact details too', async (role) => {
        const { a } = app(role);
        const res = await request(a).get(url).set('Authorization', auth);
        expect(res.status).toBe(200);
        expect(res.body.contactsHidden).toBe(false);
        for (const owner of owners(res.body)) expect(owner.email).toBe('kofi@example.com');
    });

    test('an admin whose role cannot be verified is refused, and nothing is read', async () => {
        const { a, prisma } = app(null, { storedRole: 'USER' });
        const res = await request(a).get(url).set('Authorization', auth);
        expect(res.status).toBe(403);
        expect(prisma.businessProfile.findMany).not.toHaveBeenCalled();
        expect(prisma.businessProfile.findUnique).not.toHaveBeenCalled();
    });
});

describe('GET /api/vendor/applications', () => {
    const url = '/api/vendor/applications';

    test('a finance admin (no users.view) is refused, and nothing is read', async () => {
        const { a, prisma } = app('FINANCE_ADMIN');
        const res = await request(a).get(url).set('Authorization', auth);
        expect(res.status).toBe(403);
        expect(prisma.vendorApplication.findMany).not.toHaveBeenCalled();
    });

    test.each(['SUPPORT_ADMIN', 'COMPLIANCE_ADMIN', 'READ_ONLY_ADMIN', 'SUPER_ADMIN', null])('%s (users.view) reads it', async (role) => {
        const { a } = app(role);
        const res = await request(a).get(url).set('Authorization', auth);
        expect(res.status).toBe(200);
    });
});
