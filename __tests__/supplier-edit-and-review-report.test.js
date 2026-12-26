// =============================================================================
// Supplier edits write only supplier details; review reports only for the
// business's own reviews.
//
//  - PATCH /api/business-os/retail/suppliers/:id wrote the request body to
//    the database as it came: it could move a supplier to another business
//    (businessProfileId) or attach products and purchase orders through
//    nested writes. Now only name, contactName, email, phone, address, notes
//    and isActive are written.
//  - POST /api/business-os/marketing/reviews/:id/flag accepted any review id,
//    so a business could file reports against other businesses' reviews. Now
//    the review must belong to the business (404 otherwise, nothing recorded).
// =============================================================================

process.env.JWT_SECRET = process.env.JWT_SECRET || 'test-only-secret-for-suppliers';
jest.mock('../src/config/logger', () => ({ info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() }));

const { schemaCheckedPrisma } = require('./helpers/schemaCheckedPrisma');
const router = require('../routes/businessOSRoutes');

const handlerOf = (method, path) => {
    const layer = router.stack.find((l) => l.route && l.route.path === path && l.route.methods[method]);
    return layer.route.stack[layer.route.stack.length - 1].handle;
};
const call = async (method, path, prisma, { body = {}, params = {} } = {}) => {
    let status = 200; let json;
    await handlerOf(method, path)({ body, params, ip: '127.0.0.1', user: { id: 1, username: 'owner' }, businessProfileId: 'bp-1', app: { get: () => prisma } },
        { status(c) { status = c; return this; }, json(b) { json = b; return this; } });
    return { status, json };
};
const owner = { businessProfile: { findFirst: async () => ({ id: 'bp-1', userId: 1 }) } };

describe('PATCH /retail/suppliers/:id', () => {
    test('only supplier details are written, whatever else the body carries', async () => {
        const prisma = schemaCheckedPrisma({ ...owner, supplier: { update: async ({ data }) => ({ id: 's1', ...data }) } });
        const out = await call('patch', '/retail/suppliers/:id', prisma, {
            params: { id: 's1' },
            body: { phone: '0244000000', businessProfileId: 'bp-other', products: { connect: [{ id: 'p-foreign' }] }, id: 'x' },
        });
        expect(out.status).toBe(200);
        const update = prisma.calls.find((c) => c.model === 'supplier').args;
        expect(update).toEqual({ where: { id: 's1', businessProfileId: 'bp-1' }, data: { phone: '0244000000' } });
    });

    test('the name cannot be blanked', async () => {
        const prisma = schemaCheckedPrisma({ ...owner });
        const out = await call('patch', '/retail/suppliers/:id', prisma, { params: { id: 's1' }, body: { name: '  ' } });
        expect(out.status).toBe(400);
        expect(prisma.calls.some((c) => c.model === 'supplier')).toBe(false);
    });
});

describe('POST /marketing/reviews/:id/flag', () => {
    test('another business\'s review cannot be reported, and nothing is recorded', async () => {
        const prisma = schemaCheckedPrisma({ businessReview: { findFirst: async () => null } });
        const out = await call('post', '/marketing/reviews/:id/flag', prisma, { params: { id: 'rev-other' }, body: { reason: 'spam' } });
        expect(out.status).toBe(404);
        expect(prisma.calls.some((c) => c.model === 'auditLog')).toBe(false);
    });

    test('the business\'s own review is reported', async () => {
        const review = { id: 'rev-1', businessProfileId: 'bp-1', reviewerId: 7, rating: 1, comment: 'Not true', hiddenAt: null };
        const prisma = schemaCheckedPrisma({
            businessReview: {
                findFirst: async ({ where }) => (where.businessProfileId === 'bp-1' ? { id: 'rev-1' } : null),
                findUnique: async () => review,
            },
            businessProfile: { findFirst: async () => ({ id: 'bp-1', userId: 1, businessName: 'Shop', isSuspended: false }) },
            contentReport: { create: async () => ({ id: 'rep-1', status: 'OPEN' }) },
        });
        const out = await call('post', '/marketing/reviews/:id/flag', prisma, { params: { id: 'rev-1' }, body: { reason: 'spam' } });
        expect(out.status).toBe(200);
        expect(prisma.calls.find((c) => c.model === 'auditLog').args.data).toEqual(expect.objectContaining({ action: 'REVIEW_FLAGGED', targetId: 'rev-1' }));
        // It joins the reports Azaman staff answer.
        expect(prisma.calls.find((c) => c.model === 'contentReport' && c.method === 'create').args.data)
            .toEqual(expect.objectContaining({ targetType: 'REVIEW', targetId: 'rev-1', reporterId: 1, targetUserId: 7 }));
    });
});
