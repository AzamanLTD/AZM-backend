// =============================================================================
// requirePermission(['broad.key', 'precise.key']) lets through anyone holding
// ANY of the keys, so the owner can hand out one job (reply to reviews,
// export reports, run promotions) without the broad right that covers it.
// A single key works exactly as before.
// =============================================================================

jest.mock('../src/config/logger', () => ({ error: jest.fn(), warn: jest.fn(), info: jest.fn(), debug: jest.fn() }));

const { requirePermission } = require('../middleware/requirePermission');

const employeeWith = (permissions) => ({
    businessProfile: {
        findFirst: jest.fn(async ({ where }) => (where.userId ? null : { id: where.id, userId: 999 })),
    },
    businessEmployee: {
        findFirst: jest.fn(async () => ({ businessProfileId: 'biz-a', businessProfile: { id: 'biz-a' } })),
        findUnique: jest.fn(async () => ({ permissions, status: 'ACTIVE', role: 'STAFF' })),
    },
});

const run = (key, prisma) => new Promise((resolve) => {
    const res = { status: jest.fn().mockReturnThis(), json: jest.fn((body) => resolve({ allowed: false, res, body })) };
    requirePermission(key)({ user: { id: 202, role: 'USER' }, app: { get: () => prisma } }, res, () => resolve({ allowed: true, res }));
});

test('a holder of the precise key alone passes a list guard', async () => {
    const out = await run(['marketing.publish', 'reviews.respond'], employeeWith(['reviews.respond']));
    expect(out.allowed).toBe(true);
});

test('a holder of the broad key passes too', async () => {
    const out = await run(['marketing.publish', 'reviews.respond'], employeeWith(['marketing.publish']));
    expect(out.allowed).toBe(true);
});

test('holding neither is refused, naming both', async () => {
    const out = await run(['marketing.publish', 'reviews.respond'], employeeWith(['marketing.view']));
    expect(out.allowed).toBe(false);
    expect(out.res.status).toHaveBeenCalledWith(403);
    expect(out.body.message).toBe('You do not have permission to perform this action. Required: marketing.publish or reviews.respond');
    expect(out.body.requiredPermission).toEqual(['marketing.publish', 'reviews.respond']);
});

test('a single key keeps its old contract', async () => {
    const out = await run('settings.manage', employeeWith(['marketing.view']));
    expect(out.body.message).toBe('You do not have permission to perform this action. Required: settings.manage');
    expect(out.body.requiredPermission).toBe('settings.manage');
});

test('a guard with no key is a programming error, caught when the route is built', () => {
    expect(() => requirePermission([])).toThrow();
    expect(() => requirePermission(['ok.key', ''])).toThrow();
    expect(() => requirePermission(undefined)).toThrow();
});
