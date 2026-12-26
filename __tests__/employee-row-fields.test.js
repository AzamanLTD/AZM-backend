// =============================================================================
// Employee rows carry no kiosk PIN hash, and pay only for payroll staff.
//
// Whole BusinessEmployee rows (pinCode, salary, hourly rate, accrued and
// early-withdrawn wages, emergency contact, notes) were sent beside shifts,
// swaps, the team on duty, time off, feedback, housekeeping tasks, driver
// assignments and payroll records, so any coworker could read them: the
// widest, GET /employees/my-team and /employees/shifts/open, need only to be
// employed there. GET /employees and /employees/:id and the answers to
// creating or changing an employee sent pinCode and pay to anyone with
// employees.view. GET /shifts/swaps had no permission check at all.
//
// Now an employee shown beside something else is
//   { id, role, title, department, status, userId, user: { id, username } };
// the team list, the employee page and the create/update answers never carry
// pinCode and carry pay only for holders of payroll.view or payroll.process
// (the rule GET /export already follows); the caller's own record is all of
// it but pinCode. Prisma is stubbed by a fake that returns exactly what the
// query's select / omit / include ask for, as Prisma does.
// =============================================================================

jest.mock('../src/config/logger', () => ({ info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() }));

const { EmployeeService } = require('../services/businessOS/employeeService');
const { ShiftService } = require('../services/businessOS/shiftService');
const { PayrollService } = require('../services/businessOS/payrollService');
const { TimeOffService } = require('../services/businessOS/timeOffService');
const { EmployeeFeedbackService } = require('../services/businessOS/employeeFeedbackService');
const { HotelOpsService } = require('../services/businessOS/hotelOpsService');
const { TransitOpsService } = require('../services/businessOS/transitOpsService');
const { employeeOmit, EMPLOYEE_PEER_SELECT } = require('../services/businessOS/employeeFields');

const SECRET = ['pinCode'];
const PAY = ['salaryAmount', 'hourlyRate', 'salaryAmountGhs', 'hourlyRateGhs', 'accruedWages', 'withdrawnEarly', 'payrollType', 'paymentPreference', 'ewaEligible'];
const PRIVATE = ['emergencyContact', 'notes', 'smartRouteId', 'permissions'];

const USER = { id: 40, username: 'kwame', azamanId: 'AZM-000000040', email: 'kwame@x.com', phoneNumber: '+233200000000', password: '$2a$10$pw', twoFactorSecret: 'SEED', pinHash: '$2a$10$userpin' };
const EMPLOYEE = {
    id: 'emp-1', businessProfileId: 'biz', userId: 40, role: 'WAITER', status: 'ACTIVE', title: 'Waiter', department: 'Floor',
    payrollType: 'HOURLY', salaryAmount: 0, hourlyRate: 12.5, salaryAmountGhs: null, hourlyRateGhs: 190, paymentPreference: 'AZAMAN_BALANCE', smartRouteId: 'sr-1',
    permissions: ['shifts.view'], totalShifts: 3, totalHours: 24, lateCount: 0, noShowCount: 0, rating: 5, ratingCount: 1,
    accruedWages: 300, withdrawnEarly: 50, ewaEligible: true, hireDate: new Date(0), terminationDate: null,
    emergencyContact: { name: 'Ama', phone: '+233200000000' }, notes: 'late twice in May', pinCode: '$2a$10$kioskpin',
    createdAt: new Date(0), updatedAt: new Date(0),
    user: USER,
    businessProfile: { id: 'biz', businessName: 'Volta Lodge', logoUrl: null, category: 'HOSPITALITY' },
    shifts: [{ id: 's1' }],
    payrollRecords: [{ id: 'p1', grossAmount: 300, netAmount: 250 }],
};
const RELATIONS = new Set([
    'employee', 'user', 'requestingEmployee', 'claimingEmployee', 'giverEmployee', 'receiverEmployee', 'businessProfile',
    'room', 'trip', 'vehicle', 'shifts', 'payrollRecords', 'requestingShift', 'claimingShift',
]);

// What Prisma returns for `args` from a full row.
function project(row, args = {}) {
    if (row == null) return row;
    if (Array.isArray(row)) return row.map((r) => project(r, args));
    if (args === true) args = {};
    if (args.select) {
        return Object.fromEntries(Object.entries(args.select).filter(([, v]) => v).map(([k, v]) => [k, v === true ? (RELATIONS.has(k) ? project(row[k], {}) : row[k]) : project(row[k], v)]));
    }
    const out = {};
    for (const [k, v] of Object.entries(row)) if (!RELATIONS.has(k) && !(args.omit && args.omit[k])) out[k] = v;
    for (const [k, v] of Object.entries(args.include || {})) if (v) out[k] = project(row[k], v);
    return out;
}

const withEmployee = (base, keys) => Object.fromEntries([...Object.entries(base), ...keys.map((k) => [k, EMPLOYEE])]);
const SHIFT = withEmployee({ id: 's1', businessProfileId: 'biz', employeeId: 'emp-1', userId: 40, status: 'CLOCKED_IN', startTime: new Date(), endTime: new Date() }, ['employee']);
const SWAP = withEmployee({ id: 'sw1', businessProfileId: 'biz', status: 'PENDING', requestingShift: SHIFT, claimingShift: null }, ['requestingEmployee', 'claimingEmployee']);
const FEEDBACK = withEmployee({ id: 'f1', rating: 4, tags: [], isAnonymous: false }, ['giverEmployee', 'receiverEmployee']);
const TASK = withEmployee({ id: 't1', status: 'IN_PROGRESS', room: { id: 'r1', roomNumber: '101' } }, ['employee']);
const ASSIGNMENT = withEmployee({ id: 'a1', employeeId: 'emp-1', trip: { id: 'trip-1' }, vehicle: { id: 'v1' } }, ['employee']);
const TIME_OFF = withEmployee({ id: 'to1', status: 'PENDING' }, ['employee']);
const PAYROLL = withEmployee({ id: 'p1', period: '2026-11', netAmount: 250 }, ['employee']);

function fakePrisma() {
    const calls = [];
    const model = (row) => {
        const answer = (method) => jest.fn(async (args = {}) => { calls.push({ method, args }); return project(method === 'findMany' ? [row] : row, args); });
        return {
            findMany: answer('findMany'), findFirst: answer('findFirst'), findUnique: answer('findUnique'),
            update: answer('update'), create: answer('create'), count: jest.fn(async () => 0),
        };
    };
    const prisma = {
        calls,
        businessEmployee: model(EMPLOYEE),
        user: { findUnique: jest.fn(async () => ({ id: 40 })) },
        shift: model(SHIFT),
        shiftSwap: model(SWAP),
        employeeFeedback: model(FEEDBACK),
        hotelHousekeepingTask: model(TASK),
        driverAssignment: model(ASSIGNMENT),
        timeOffRequest: model(TIME_OFF),
        payrollRecord: model(PAYROLL),
        transitTrip: { findFirst: jest.fn(async () => ({ id: 'trip-1', vehicleId: 'v1' })) },
        transitVehicle: { findFirst: jest.fn(async () => ({ id: 'v1' })) },
        $queryRawUnsafe: jest.fn(async () => [{ locked: 1 }]),
    };
    prisma.businessEmployee.findUnique = jest.fn(async (args = {}) => (args.where && args.where.businessProfileId_userId ? null : project(EMPLOYEE, args)));
    prisma.$transaction = jest.fn(async (fn) => fn(prisma));
    return prisma;
}

const keysIn = (value) => {
    const found = new Set();
    const walk = (v) => {
        if (Array.isArray(v)) return v.forEach(walk);
        if (v && typeof v === 'object' && !(v instanceof Date)) Object.entries(v).forEach(([k, x]) => { found.add(k); walk(x); });
    };
    walk(value);
    return found;
};
const expectNone = (value, columns) => {
    const found = keysIn(value);
    for (const c of columns) expect([c, found.has(c)]).toEqual([c, false]);
};
const expectAll = (value, columns) => {
    const found = keysIn(value);
    for (const c of columns) expect([c, found.has(c)]).toEqual([c, true]);
};

const MANAGER = { id: 7, permissions: ['employees.view', 'employees.update', 'employees.permissions', 'employees.create', 'employees.terminate', 'shifts.view'] };
const PAYROLL_CLERK = { id: 8, permissions: ['employees.view', 'payroll.view'] };
const OWNER = { id: 1, permissions: ['*'] };

describe('employee shown beside something else: the narrow select', () => {
    const PEER = { id: true, role: true, title: true, department: true, status: true, userId: true, user: { select: { id: true, username: true, displayName: true, profilePictureUrl: true } } };
    test('the select is exactly what the portal and the app read', () => {
        expect(EMPLOYEE_PEER_SELECT).toEqual(PEER);
    });

    const everything = [...SECRET, ...PAY, ...PRIVATE, 'email', 'password', 'twoFactorSecret', 'pinHash'];
    const cases = [
        ['GET /employees/my-team, /shifts/team/on-duty', (p) => new ShiftService(p).getTeamOnDuty('biz')],
        ['GET /employees/my-team, /shifts/team/upcoming', (p) => new ShiftService(p).getUpcomingTeam('biz')],
        ['GET /shifts', (p) => new ShiftService(p).getShifts('biz')],
        ['GET /employees/shifts/open, /shifts/swaps', (p) => new ShiftService(p).getShiftSwaps('biz')],
        ['GET /time-off', (p) => new TimeOffService(p).getTimeOffRequests('biz')],
        ['GET /feedback/for/:id, /employees/my-feedback', (p) => new EmployeeFeedbackService(p).getFeedbackForEmployee('emp-1', 'biz')],
        ['GET /feedback/by/:id', (p) => new EmployeeFeedbackService(p).getFeedbackByEmployee('emp-1', 'biz')],
        ['GET /hotel/housekeeping', (p) => new HotelOpsService(p).getHousekeepingBoard('biz')],
        ['GET /transit/drivers', (p) => new TransitOpsService(p).getDriverRoster('biz')],
        ['GET /payroll, /employees/my-payroll', (p) => new PayrollService(p).getPayrollRecords('biz')],
    ];
    test.each(cases)('%s: no PIN hash, pay, contacts, notes or account secrets', async (_route, run) => {
        const out = await run(fakePrisma());
        expectNone(out, everything);
        expect(keysIn(out).has('username')).toBe(true);
    });

    test('POST /shifts answers with the narrow employee', async () => {
        const p = fakePrisma();
        const { runWithBusinessRequestContext } = require('../src/lib/businessRequestContext');
        const run = () => new ShiftService(p).createShift({
            businessProfileId: 'biz', employeeId: 'emp-1', shiftDate: '2026-12-01', startTime: '2026-12-01T08:00:00Z', endTime: '2026-12-01T16:00:00Z',
        });
        p.shift.findFirst = jest.fn(async () => null);
        p.timeOffRequest.findFirst = jest.fn(async () => null); // no day off then
        const out = runWithBusinessRequestContext ? await runWithBusinessRequestContext({ businessProfileId: 'biz' }, run) : await run();
        expectNone(out, everything);
    });

    test('POST /transit/drivers/assign answers with the narrow employee', async () => {
        const p = fakePrisma();
        p.businessEmployee.findUnique = jest.fn(async () => ({ ...EMPLOYEE, role: 'DRIVER' }));
        p.driverAssignment.findFirst = jest.fn(async () => null);
        const out = await new TransitOpsService(p).assignDriver({ businessProfileId: 'biz', employeeId: 'emp-1', tripId: 'trip-1', vehicleId: 'v1', assignmentDate: '2026-12-01', role: 'DRIVER' });
        expectNone(out, everything);
    });

    test('the worker dashboard shows feedback givers narrowly and the worker\'s own record without the PIN hash', async () => {
        const p = fakePrisma();
        p.shift.findFirst = jest.fn(async () => null);
        const out = await new EmployeeService(p).getWorkerDashboard(40);
        expectNone(out.recentFeedback, everything);
        expect(out.employee.pinCode).toBeUndefined();
        // Their own pay is theirs to see.
        expect(out.employee.hourlyRate).toBe(12.5);
    });
});

describe('the team list, the employee page and create/update answers', () => {
    test('never the PIN hash; pay only for payroll staff', () => {
        expect(employeeOmit(MANAGER.permissions)).toEqual({ pinCode: true, ...Object.fromEntries(PAY.map((f) => [f, true])) });
        expect(employeeOmit(PAYROLL_CLERK.permissions)).toEqual({ pinCode: true });
        expect(employeeOmit(OWNER.permissions)).toEqual({ pinCode: true });
        expect(employeeOmit(undefined)).toEqual(expect.objectContaining({ pinCode: true, salaryAmount: true }));
    });

    test('GET /employees: a manager without a payroll right gets no PIN hash and no pay, but notes', async () => {
        const out = await new EmployeeService(fakePrisma()).listEmployees('biz', {}, { viewerPermissions: MANAGER.permissions });
        expectNone(out, [...SECRET, ...PAY]);
        expect(out[0].notes).toBe('late twice in May');
        expect(out[0].user.username).toBe('kwame');
    });

    test('a person is their name and Azaman number to the business, never their email, whoever asks', async () => {
        for (const viewer of [MANAGER, OWNER]) {
            const people = new EmployeeService(fakePrisma());
            const out = [
                ...await people.listEmployees('biz', {}, { viewerPermissions: viewer.permissions }),
                await people.getEmployee('emp-1', 'biz', { viewerPermissions: viewer.permissions }),
            ];
            expectNone(out, ['email', 'phoneNumber']);
            expect(out.every((row) => row.user.azamanId === 'AZM-000000040')).toBe(true);
        }
    });

    test('GET /employees says who is at work now, and not which shift', async () => {
        const p = fakePrisma();
        p.businessEmployee.findMany = jest.fn(async () => [{ ...EMPLOYEE, shifts: [{ id: 's1' }] }, { ...EMPLOYEE, id: 'emp-2', shifts: [] }]);
        const out = await new EmployeeService(p).listEmployees('biz', {}, { viewerPermissions: MANAGER.permissions });
        expect(out.map((row) => row.atWork)).toEqual([true, false]);
        expect(out[0].shifts).toBeUndefined();
        expect(p.businessEmployee.findMany.mock.calls[0][0].include.user.select.profilePictureUrl).toBe(true);
    });

    test('GET /employees: payroll staff and the owner get pay, never the PIN hash', async () => {
        for (const viewer of [PAYROLL_CLERK, OWNER]) {
            const out = await new EmployeeService(fakePrisma()).listEmployees('biz', {}, { viewerPermissions: viewer.permissions });
            expectNone(out, SECRET);
            expectAll(out, ['salaryAmount', 'hourlyRate']);
        }
    });

    test('GET /employees/:id: payroll records only for payroll staff', async () => {
        const manager = await new EmployeeService(fakePrisma()).getEmployee('emp-1', 'biz', { viewerPermissions: MANAGER.permissions });
        expectNone(manager, [...SECRET, ...PAY, 'payrollRecords']);
        const clerk = await new EmployeeService(fakePrisma()).getEmployee('emp-1', 'biz', { viewerPermissions: PAYROLL_CLERK.permissions });
        expectNone(clerk, SECRET);
        expect(clerk.payrollRecords).toHaveLength(1);
    });

    test('create, update, role, permissions, status and terminate answers carry no PIN hash', async () => {
        const svc = () => new EmployeeService(fakePrisma());
        const fresh = fakePrisma();
        // Not yet employed anywhere.
        fresh.businessEmployee.findFirst = jest.fn(async () => null);
        fresh.businessProfile = { findUnique: jest.fn(async () => ({ id: 'biz', userId: OWNER.id })) };
        const answers = [
            await new EmployeeService(fresh).addEmployee({ businessProfileId: 'biz', userId: 40, role: 'WAITER', permissions: ['shifts.view'] }, { actor: OWNER }),
            await svc().updateEmployee('emp-1', 'biz', { title: 'Head waiter' }, { actor: MANAGER }),
            await svc().updateRole('emp-1', 'biz', 'WAITER', { actor: OWNER }),
            await svc().updatePermissions('emp-1', 'biz', ['shifts.view'], { actor: OWNER }),
            await svc().updateStatus('emp-1', 'biz', 'SUSPENDED', { actor: OWNER }),
            await svc().terminateEmployee('emp-1', 'biz', null, { actor: OWNER }),
            await svc().reactivateEmployee('emp-1', 'biz'),
        ];
        for (const a of answers) expectNone(a, SECRET);
        // A manager without a payroll right is not answered with pay.
        expectNone(answers[1], PAY);
    });
});

describe('GET /api/business-os/shifts/swaps', () => {
    test('is guarded by shifts.view like the other shift lists', () => {
        const router = require('../routes/businessOSRoutes');
        const layer = router.stack.find((l) => l.route && l.route.path === '/shifts/swaps' && l.route.methods.get);
        const siblings = router.stack.find((l) => l.route && l.route.path === '/shifts' && l.route.methods.get);
        expect(layer.route.stack.length).toBe(siblings.route.stack.length);
        expect(layer.route.stack.length).toBeGreaterThan(1);
    });
});

describe('the answer to a change', () => {
    const { answerOmit } = require('../services/businessOS/employeeFields');

    test('for a person, pay only with a payroll right, and never the PIN hash', () => {
        expect(answerOmit({ permissions: ['employees.update'] })).toMatchObject({ pinCode: true, salaryAmount: true, hourlyRate: true });
        expect(answerOmit({ permissions: ['employees.update', 'payroll.view'] })).toEqual({ pinCode: true });
    });

    test('for a trusted server-side caller (no person acting), the row without the PIN hash', () => {
        expect(answerOmit(null)).toEqual({ pinCode: true });
        expect(answerOmit(undefined)).toEqual({ pinCode: true });
    });
});
