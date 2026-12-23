// One person may work at several businesses (owner decision, 13 Dec 2026).
jest.mock('../src/config/logger', () => ({ info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() }));

const fs = require('fs');
const path = require('path');
const { EmployeeService } = require('../services/businessOS/employeeService');
const {
    findActiveEmployment, findCurrentEmployment, resolveSelectedBusiness, employmentOrder,
} = require('../services/businessSelection');

const OWNER = { id: 1, permissions: ['*'] };

describe('addEmployee', () => {
    function prismaWith({ existingHere = null, elsewhere = true } = {}) {
        const created = [];
        const prisma = {
            user: { findUnique: jest.fn(async ({ where }) => ({ id: where.id })) },
            businessProfile: { findUnique: jest.fn(async ({ where }) => ({ id: where.id, userId: 1 })) },
            businessEmployee: {
                findUnique: jest.fn(async () => existingHere),
                findFirst: jest.fn(async () => (elsewhere ? { id: 'emp-b', businessProfileId: 'biz-b' } : null)),
                create: jest.fn(async ({ data }) => { created.push(data); return { id: 'emp-a', ...data }; }),
            },
        };
        return { prisma, created };
    }

    test('a person already employed at another business can be added here', async () => {
        const { prisma, created } = prismaWith();
        const svc = new EmployeeService(prisma);
        const out = await svc.addEmployee({ businessProfileId: 'biz-a', userId: 7, role: 'STAFF' }, { actor: OWNER });
        expect(out.businessProfileId).toBe('biz-a');
        expect(created).toHaveLength(1);
        // No lookup of the person's employment elsewhere is made any more.
        expect(prisma.businessEmployee.findFirst).not.toHaveBeenCalled();
    });

    test('the same business still refuses a second employment of one person', async () => {
        const { prisma, created } = prismaWith({ existingHere: { id: 'emp-a' } });
        const svc = new EmployeeService(prisma);
        await expect(svc.addEmployee({ businessProfileId: 'biz-a', userId: 7, role: 'STAFF' }, { actor: OWNER }))
            .rejects.toThrow('User is already an employee of this business.');
        expect(created).toEqual([]);
    });

    test('the old refusal text is gone from the service', () => {
        const src = fs.readFileSync(require.resolve('../services/businessOS/employeeService'), 'utf8');
        expect(src).not.toMatch(/already employed at another business/);
    });
});

describe('looking up "the" employee of a user', () => {
    const stub = (rows) => ({
        businessEmployee: {
            findFirst: jest.fn(async ({ where }) => rows.find((r) => r.userId === where.userId && r.status === where.status
                && (!where.businessProfileId || r.businessProfileId === where.businessProfileId)) || null),
        },
        businessProfile: { findFirst: jest.fn(async () => null) },
    });
    const rows = [
        { id: 'e1', userId: 5, status: 'ACTIVE', businessProfileId: 'biz-a' },
        { id: 'e2', userId: 5, status: 'ACTIVE', businessProfileId: 'biz-b' },
    ];

    test('without a named business: the oldest, ordered the same way every time', async () => {
        const prisma = stub(rows);
        const out = await findActiveEmployment(prisma, 5, { select: { id: true } });
        expect(out.id).toBe('e1');
        expect(prisma.businessEmployee.findFirst.mock.calls[0][0]).toMatchObject({ select: { id: true }, orderBy: employmentOrder() });
    });

    test('with a named business: only that business answers; another one is not a fallback', async () => {
        const prisma = stub(rows);
        expect((await findCurrentEmployment(prisma, { user: { id: 5 }, headers: { 'x-azaman-business': 'biz-b' } })).id).toBe('e2');
        expect(await findCurrentEmployment(prisma, { user: { id: 5 }, headers: { 'x-azaman-business': 'biz-zzz' } })).toBeNull();
    });

    test('a single-business user sees no difference with or without the header', async () => {
        const prisma = stub([rows[0]]);
        expect((await findCurrentEmployment(prisma, { user: { id: 5 }, headers: {} })).id).toBe('e1');
        expect((await findCurrentEmployment(prisma, { user: { id: 5 }, headers: { 'x-azaman-business': 'biz-a' } })).id).toBe('e1');
    });

    test('resolveSelectedBusiness: owner, employee or nothing', async () => {
        const prisma = stub(rows);
        prisma.businessProfile.findFirst = jest.fn(async ({ where }) => (where.id === 'biz-own' && where.userId === 5 ? { id: 'biz-own' } : null));
        expect(await resolveSelectedBusiness(prisma, 5, 'biz-own')).toMatchObject({ isBusinessOwner: true });
        expect(await resolveSelectedBusiness(prisma, 5, 'biz-b')).toMatchObject({ isEmployee: true, businessProfileId: 'biz-b' });
        expect(await resolveSelectedBusiness(prisma, 5, 'biz-nope')).toBeNull();
        expect(await resolveSelectedBusiness(prisma, 5, null)).toBeNull();
    });
});

describe('no code still assumes one employment per user', () => {
    // Every lookup that asked "the user's active employment" with only the user
    // id must go through services/businessSelection, which orders and honours
    // the named business.
    const FILES = [
        'routes/businessOSRoutes.js',
        'services/businessOS/employeeService.js',
        'services/businessOS/payrollService.js',
        'middleware/banGuardMiddleware.js',
        'middleware/requirePermission.js',
    ];
    test.each(FILES)('%s has no bare findFirst on (userId, ACTIVE)', (file) => {
        const src = fs.readFileSync(path.join(__dirname, '..', file), 'utf8');
        expect(src).not.toMatch(/businessEmployee\.findFirst\(\{\s*where:\s*\{\s*userId(:\s*[\w.]+)?,\s*status:\s*'ACTIVE'\s*\}/);
    });
});

describe('every resolver of "the business" honours the same named business', () => {
    // The right is checked for the business requirePermission resolved; the
    // handler must then act on that SAME business, or a person at two
    // businesses could pass the check for one and act on the other.
    test.each([
        ['routes/businessOSRoutes.js', /async function getBusinessProfileId[\s\S]*?requestedBusinessId: req\.adminBusinessScope \? null : requestedBusinessIdOf\(req\)/],
        ['controllers/dineInController.js', /getEffectiveBusinessProfileId[\s\S]*?requestedBusinessId: req\.adminBusinessScope \? null : requestedBusinessIdOf\(req\)/],
        ['middleware/kybGateMiddleware.js', /requestedBusinessId: req\.adminBusinessScope \? null : requestedBusinessIdOf\(req\)/],
        ['middleware/requirePermission.js', /requestedBusinessId: req\.adminBusinessScope \? null : requestedBusinessIdOf\(req\)/],
    ])('%s passes the named business', (file, pattern) => {
        const src = fs.readFileSync(path.join(__dirname, '..', file), 'utf8');
        expect(src).toMatch(pattern);
    });

    test('businessActor resolves the named business for a request and the default for a bare user', async () => {
        const { resolveBusinessActor } = require('../services/businessActor');
        const prisma = {
            businessProfile: {
                findFirst: jest.fn(async ({ where }) => (where.userId === undefined ? { userId: 1 } : null)),
                findUnique: jest.fn(async ({ where }) => ({ id: where.id, userId: 1 })),
            },
            businessEmployee: {
                findFirst: jest.fn(async ({ where }) => ((!where.businessProfileId || where.businessProfileId === 'biz-b')
                    ? { businessProfileId: 'biz-b', businessProfile: { id: 'biz-b' } } : null)),
                findUnique: jest.fn(async () => ({ permissions: ['orders.view'], status: 'ACTIVE', role: 'STAFF' })),
            },
        };
        const req = { user: { id: 5 }, headers: { 'x-azaman-business': 'biz-b' }, method: 'GET' };
        const actor = await resolveBusinessActor(prisma, req);
        expect(actor).toMatchObject({ businessProfileId: 'biz-b', isOwner: false, permissions: ['orders.view'] });
        const other = await resolveBusinessActor(prisma, { ...req, headers: { 'x-azaman-business': 'biz-zzz' } });
        expect(other).toBeNull();
    });
});

describe('addEmployee: the actor must belong to the business', () => {
    const build = ({ ownerId = 1, actorRow = null } = {}) => {
        const prisma = {
            user: { findUnique: jest.fn(async ({ where }) => ({ id: where.id })) },
            businessProfile: { findUnique: jest.fn(async ({ where }) => ({ id: where.id, userId: ownerId })) },
            businessEmployee: {
                findUnique: jest.fn(async ({ where }) => (where.businessProfileId_userId.userId === 9 ? actorRow : null)),
                create: jest.fn(async ({ data }) => ({ id: 'emp-new', ...data })),
            },
        };
        return { prisma, svc: new EmployeeService(prisma) };
    };
    const add = (svc, actor) => svc.addEmployee({ businessProfileId: 'biz-a', userId: 7, role: 'STAFF' }, { actor });

    test('someone with no tie to the business is refused', async () => {
        const { prisma, svc } = build({ ownerId: 2 });
        await expect(add(svc, { id: 1, permissions: ['*'] })).rejects.toMatchObject({ code: 'BUSINESS_NOT_ALLOWED' });
        expect(prisma.businessEmployee.create).not.toHaveBeenCalled();
    });

    test('a suspended member of staff is refused', async () => {
        const { svc } = build({ ownerId: 2, actorRow: { status: 'SUSPENDED' } });
        await expect(add(svc, { id: 9, permissions: ['*'] })).rejects.toMatchObject({ code: 'BUSINESS_NOT_ALLOWED' });
    });

    test('an active member of staff and the owner are allowed', async () => {
        const staff = build({ ownerId: 2, actorRow: { status: 'ACTIVE' } });
        await expect(add(staff.svc, { id: 9, permissions: ['*'] })).resolves.toBeTruthy();
        const owner = build({ ownerId: 1 });
        await expect(add(owner.svc, { id: 1, permissions: ['*'] })).resolves.toBeTruthy();
    });

    test('an admin looking in on that business is allowed', async () => {
        const { svc } = build({ ownerId: 2 });
        await expect(add(svc, { id: 500, permissions: ['*'], adminScoped: true })).resolves.toBeTruthy();
    });
});

test('worker picker uses active jobs in dashboard order and returns only display fields', async () => {
    const findMany = jest.fn(async () => ['A', 'B'].map(id => ({
        role: 'STAFF', title: id === 'A' ? 'Cook' : null, salaryAmount: '100',
        businessProfile: { id, businessName: 'Shop ' + id, category: 'RETAIL' },
    })));
    const workplaces = await require('../services/businessSelection')
        .listWorkplaces({ businessEmployee: { findMany } }, 7);
    expect(findMany).toHaveBeenCalledWith(expect.objectContaining({
        where: { userId: 7, status: 'ACTIVE' }, orderBy: employmentOrder(),
    }));
    expect(workplaces).toEqual([
        { id: 'A', businessName: 'Shop A', roleLabel: 'Cook', vertical: 'Shop', highestRole: false },
        { id: 'B', businessName: 'Shop B', roleLabel: 'Staff', vertical: 'Shop', highestRole: false },
    ]);
});
