// =============================================================================
// GET /api/business-os/dashboard/employee-stats answers real figures, or fails.
//
// totalEmployees was always 0 and monthlyPayroll always "0.00": the queries
// used BusinessEmployee.isActive, PayrollRecord.netAmountUsdc / periodStart
// and payroll status PAID, none of which exist, and each .catch turned the
// error into a zero. No business also answered zeros. Now: active staff
// (status ACTIVE), people on duty (clocked in or late), pending time off, and
// this month's paid payroll (PROCESSED, period YYYY-MM, netAmount); a failing
// count is a 500 with a message, and no business is a 404. The response keys
// are unchanged. The stub refuses fields and enum values the schema lacks.
// =============================================================================

process.env.JWT_SECRET = process.env.JWT_SECRET || 'test-only-secret-for-employee-stats';
jest.mock('../src/config/logger', () => ({ info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() }));

const { Prisma } = require('@prisma/client');
const { schemaCheckedPrisma } = require('./helpers/schemaCheckedPrisma');
const router = require('../routes/businessOSRoutes');

const layer = router.stack.find((l) => l.route && l.route.path === '/dashboard/employee-stats' && l.route.methods.get);
const handler = layer.route.stack[layer.route.stack.length - 1].handle;

async function call(prisma) {
    let status = 200; let json;
    await handler({ query: {}, user: { id: 1 }, app: { get: () => prisma } },
        { status(c) { status = c; return this; }, json(b) { json = b; return this; } });
    return { status, json };
}

const answers = {
    businessProfile: { findFirst: async () => ({ id: 'biz', userId: 1 }) },
    businessEmployee: { count: async () => 7 },
    shift: { findMany: async () => [{ id: 's1' }, { id: 's2' }] },
    timeOffRequest: { count: async () => 3 },
    payrollRecord: { findMany: async () => [{ netAmount: new Prisma.Decimal('1000.25') }, { netAmount: new Prisma.Decimal('99.75') }] },
};

test('counts active staff, people on duty, pending time off and this month\'s paid payroll', async () => {
    const prisma = schemaCheckedPrisma(answers);
    const out = await call(prisma);
    expect(out.status).toBe(200);
    expect(out.json).toEqual({ success: true, stats: {
        totalEmployees: 7, activeShifts: 2, pendingTimeOff: 3, monthlyPayroll: '1100.00',
        // Exact cedis are in wages-by-hand.pg; a row that names none is said to have none.
        wagesPaid: { currency: 'GHS', gross: null, net: null, overtime: null, takenEarly: null, approximate: false, withoutFigure: 2 },
    } });
    expect(prisma.calls.find((c) => c.model === 'businessEmployee' && c.method === 'count').args.where).toEqual({ businessProfileId: 'biz', status: 'ACTIVE' });
    const payroll = prisma.calls.find((c) => c.model === 'payrollRecord').args.where;
    expect(payroll.status).toBe('PROCESSED');
    const now = new Date();
    expect(payroll.period).toBe(`${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, '0')}`);
});

test('a count that fails makes the route fail, instead of answering 0', async () => {
    const out = await call(schemaCheckedPrisma({ ...answers, timeOffRequest: { count: async () => { throw new Error('connection reset'); } } }));
    expect(out.status).toBe(500);
    expect(out.json.success).toBe(false);
    expect(out.json.message).toMatch(/connection reset/);
});

test('no business is a 404, not a row of zeros', async () => {
    const out = await call(schemaCheckedPrisma({ ...answers, businessProfile: { findFirst: async () => null }, businessEmployee: { findFirst: async () => null } }));
    expect(out.status).toBe(404);
    expect(out.json.success).toBe(false);
});
