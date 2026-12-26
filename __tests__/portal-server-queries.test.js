// =============================================================================
// Business portal reads that asked the database for models, fields or enum
// values the schema does not have, and so failed for everyone.
//
// Each route runs its own handler here against a stub client that refuses
// what Prisma refuses (helpers/schemaCheckedPrisma.js checks every model,
// field and enum value against the generated schema), so a guessed name
// fails here as it fails on the database. portal-server-queries.pg.test.js
// runs the same queries on PostgreSQL in CI.
//
//   GET  /finance/escrow-held        prisma.escrow, statuses HELD/HOLDING/PENDING_RELEASE
//   GET  /finance/payroll-position   prisma.eWARequest, netPayUsdc, status APPROVED
//   (GET /dashboard/employee-stats is in employee-stats-real-figures.test.js)
//   GET  /booking/dashboard          BusinessOrder status PENDING / CONFIRMED
//   GET  /invoices/recurring         User.full_name
//   POST /invoices/process-recurring tax line label/amount; USDC-only copy
//   GET  /availability/slots-preview day-number list compared with a day name
//   POST /hotel/housekeeping         undefined businessProfileId
//   swap approve/reject, /employees/shifts/open   ShiftSwap status OPEN
//   GET  /api/storefront/me/analytics             req.user.businessProfileId
//   marketing broadcast history/send BizNotifType BROADCAST, BusinessFollower.userId
// =============================================================================

process.env.JWT_SECRET = process.env.JWT_SECRET || 'test-only-secret-for-portal-queries';
jest.mock('../src/config/logger', () => ({ info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() }));

const { Prisma } = require('@prisma/client');
const { schemaCheckedPrisma } = require('./helpers/schemaCheckedPrisma');
const router = require('../routes/businessOSRoutes');

const BIZ = 'biz-1';
const OWNER = 1;
const owner = { businessProfile: { findFirst: async () => ({ id: BIZ, userId: OWNER }) } };

const handlerOf = (r, method, path) => {
    const layer = r.stack.find((l) => l.route && l.route.path === path && l.route.methods[method]);
    if (!layer) throw new Error(`no ${method} ${path}`);
    return layer.route.stack[layer.route.stack.length - 1].handle;
};

async function call(method, path, prisma, { body = {}, query = {}, params = {}, r = router, appGets = {} } = {}) {
    let status = 200; let json;
    await handlerOf(r, method, path)({
        method: method.toUpperCase(), body, query, params, ip: '127.0.0.1',
        user: { id: OWNER, username: 'owner', role: 'USER' },
        businessProfileId: BIZ,
        resolvedPermissions: ['*'],
        app: { get: (k) => (k === 'prisma' ? prisma : appGets[k]) },
    }, { status(c) { status = c; return this; }, json(b) { json = b; return this; }, setHeader() {} });
    return { status, json };
}

describe('GET /finance/escrow-held', () => {
    test('sums this business\'s SmartEscrows that still hold money, in USDC', async () => {
        const prisma = schemaCheckedPrisma({
            smartEscrow: {
                findMany: async () => [
                    { id: 'e1', amountUsdc: new Prisma.Decimal('120.50000000'), status: 'FUNDED' },
                    { id: 'e2', amountUsdc: new Prisma.Decimal('30.25'), status: 'DISPUTED' },
                ],
            },
        });
        const out = await call('get', '/finance/escrow-held', prisma);
        expect(out.status).toBe(200);
        expect(out.json.success).toBe(true);
        expect(out.json.data.totalHeld.toFixed(2)).toBe('150.75');
        expect(out.json.data.escrowCount).toBe(2);
        const { where } = prisma.calls.find((c) => c.model === 'smartEscrow').args;
        expect(where.status.in).toEqual(['FUNDED', 'IN_PROGRESS', 'PENDING_SETTLEMENT', 'DISPUTED', 'ADMIN_REVIEW']);
        // Only escrows tied to this business's orders, stays, bookings or tabs.
        expect(where.OR).toEqual([
            { businessOrder: { is: { businessProfileId: BIZ } } },
            { reservation: { is: { businessProfileId: BIZ } } },
            { transitBooking: { is: { businessProfileId: BIZ } } },
            { dineInTab: { is: { businessProfileId: BIZ } } },
        ]);
    });
});

describe('GET /finance/payroll-position', () => {
    test('pending payroll is owed; early wages drawn are the float, already paid', async () => {
        const prisma = schemaCheckedPrisma({
            payrollRecord: { findMany: async () => [{ netAmount: new Prisma.Decimal('800') }, { netAmount: new Prisma.Decimal('450.5') }] },
            businessEmployee: { findMany: async () => [{ withdrawnEarly: new Prisma.Decimal('60') }, { withdrawnEarly: new Prisma.Decimal('15') }] },
        });
        const out = await call('get', '/finance/payroll-position', prisma);
        expect(out.status).toBe(200);
        expect(Number(out.json.data.pendingPayroll)).toBe(1250.5);
        expect(Number(out.json.data.approvedPayroll)).toBe(0);
        expect(Number(out.json.data.ewaFloat)).toBe(75);
        expect(Number(out.json.data.totalLiability)).toBe(1250.5);
        expect(prisma.calls.find((c) => c.model === 'payrollRecord').args.where).toEqual({ businessProfileId: BIZ, status: 'PENDING' });
    });
});

describe('GET /booking/dashboard', () => {
    test('counts waiting (AWAITING_PAYMENT) and accepted (PAID) orders', async () => {
        const counts = { AWAITING_PAYMENT: 4, PAID: 6, COMPLETED: 9, CANCELLED: 1 };
        const prisma = schemaCheckedPrisma({
            ...owner,
            businessOrder: {
                count: async ({ where }) => (where.status ? counts[where.status] : 20),
                // Cedi orders carry no USDC amount: their revenue is asked for
                // on its own (currency GHS, amountGhs), never added to USDC.
                aggregate: async ({ where, _sum }) => (_sum.amountGhs
                    ? { _sum: { amountGhs: where.currency === 'GHS' ? new Prisma.Decimal('130.5') : null } }
                    : { _sum: { amountUsdc: new Prisma.Decimal('512.5') } }),
            },
            businessProfile: { findFirst: async (args) => (args.select && args.select.allowOverbooking ? { allowOverbooking: true } : { id: BIZ, userId: OWNER }) },
        });
        const out = await call('get', '/booking/dashboard', prisma);
        expect(out.status).toBe(200);
        expect(out.json.stats).toEqual(expect.objectContaining({ totalOrders: 20, pending: 4, confirmed: 6, completed: 9, cancelled: 1 }));
        expect(out.json.stats.revenueUsdc).toBe('512.5');
        expect(out.json.stats.revenueGhs).toBe('130.50');
        expect(out.json.overbookingAllowed).toBe(true);
    });
});

describe('recurring invoices', () => {
    test('GET /invoices/recurring names the customer by username and email', async () => {
        const prisma = schemaCheckedPrisma({
            ...owner,
            businessInvoice: { findMany: async () => [{ id: 'i1', customer: { id: 9, email: 'a@b.c', username: 'ama' }, lineItems: [] }] },
        });
        const out = await call('get', '/invoices/recurring', prisma);
        expect(out.status).toBe(200);
        expect(out.json.invoices[0].customer.username).toBe('ama');
    });

    test('POST /invoices/process-recurring copies tax lines and a cedi template\'s cedi figures', async () => {
        const template = {
            id: 'tpl', businessProfileId: BIZ, locationId: null, customerId: 9, recurringInterval: 'MONTHLY', businessNote: null,
            recurringNextDate: new Date('2026-12-01T09:00:00.000Z'), createdAt: new Date('2026-11-01T09:00:00.000Z'), dueDate: null,
            currency: 'GHS', subtotalGhs: new Prisma.Decimal('100.00'), taxTotalGhs: new Prisma.Decimal('15.00'), billTotalGhs: new Prisma.Decimal('115.00'),
            subtotalUsdc: new Prisma.Decimal(0), taxTotalUsdc: new Prisma.Decimal(0), billTotalUsdc: new Prisma.Decimal(0),
            lineItems: [{ description: 'Room', quantity: 1, unitPrice: 0, lineTotal: 0, unitPriceGhs: new Prisma.Decimal('100.00'), lineTotalGhs: new Prisma.Decimal('100.00') }],
            taxLines: [{ name: 'VAT', type: 'PERCENTAGE', value: new Prisma.Decimal('15'), computedAmount: 0, computedAmountGhs: new Prisma.Decimal('15.00') }],
        };
        const created = [];
        const claims = [];
        const prisma = schemaCheckedPrisma({
            ...owner,
            businessInvoice: {
                findMany: async () => [template],
                create: async ({ data }) => { created.push(data); return { id: 'new' }; },
                updateMany: async (args) => { claims.push(args); return { count: 1 }; },
            },
        });
        const out = await call('post', '/invoices/process-recurring', prisma);
        expect(out.status).toBe(200);
        expect(out.json.generated).toBe(1);
        // The date is moved on once, and only from the date that was read.
        expect(claims).toHaveLength(1);
        expect(claims[0].where.recurringNextDate).toBe(template.recurringNextDate);
        expect(claims[0].data.recurringNextDate.getTime()).toBeGreaterThan(Date.now());
        expect(created[0]).toEqual(expect.objectContaining({ currency: 'GHS', billTotalGhs: template.billTotalGhs, status: 'DRAFT' }));
        expect(created[0].taxLines.create).toEqual([{ name: 'VAT', type: 'PERCENTAGE', value: template.taxLines[0].value, computedAmountGhs: template.taxLines[0].computedAmountGhs, computedAmount: 0 }]);
        expect(created[0].lineItems.create[0].lineTotalGhs).toBe(template.lineItems[0].lineTotalGhs);
    });
});

describe('GET /availability/slots-preview', () => {
    test('a day is open when a rule lists its day number, or lists none', async () => {
        const today = new Date().getDay();
        const prisma = schemaCheckedPrisma({
            ...owner,
            availabilityRule: {
                findMany: async () => [
                    { id: 'r1', dayOfWeek: [today], startTime: '09:00', endTime: '17:00' },
                    { id: 'r2', dayOfWeek: [], startTime: '18:00', endTime: '20:00' },
                ],
            },
        });
        const out = await call('get', '/availability/slots-preview', prisma, { query: { days: '7' } });
        expect(out.status).toBe(200);
        expect(out.json.slots).toHaveLength(7);
        expect(out.json.slots.every((d) => d.open)).toBe(true);
        expect(out.json.slots[0].windows).toHaveLength(2);
        expect(out.json.slots[1].windows).toHaveLength(1);
    });
});

describe('POST /hotel/housekeeping', () => {
    test('creates the task for a room of this business', async () => {
        const prisma = schemaCheckedPrisma({
            ...owner,
            hotelRoom: { findFirst: async ({ where }) => (where.businessProfileId === BIZ ? { id: 'room-1' } : null) },
            hotelHousekeepingTask: { create: async ({ data }) => ({ id: 't1', ...data }) },
        });
        const out = await call('post', '/hotel/housekeeping', prisma, { body: { roomId: 'room-1', notes: 'Spill' } });
        expect(out.status).toBe(200);
        expect(out.json.data).toEqual(expect.objectContaining({ businessProfileId: BIZ, roomId: 'room-1', status: 'PENDING' }));
    });
});

describe('shift swaps', () => {
    const { ShiftService } = require('../services/businessOS/shiftService');
    const { runWithBusinessRequestContext } = require('../src/lib/businessRequestContext');
    const ctx = { businessProfileId: BIZ, userId: OWNER, isBusinessOwner: true };
    const upcoming = { status: 'SCHEDULED', startTime: new Date(Date.now() + 864e5), endTime: new Date(Date.now() + 864e5 + 288e5) };

    test('a pending swap can be rejected', async () => {
        const prisma = schemaCheckedPrisma({ shiftSwap: { updateMany: async () => ({ count: 1 }), findUnique: async () => ({ id: 'sw', status: 'REJECTED' }) } });
        const out = await runWithBusinessRequestContext(ctx, () => new ShiftService(prisma).rejectShiftSwap('sw', 'no cover'));
        expect(out.status).toBe('REJECTED');
    });

    test('a pending, claimed swap can be approved', async () => {
        const prisma = schemaCheckedPrisma({
            shiftSwap: {
                findFirst: async () => ({ id: 'sw', status: 'PENDING', claimingEmployeeId: 'e2', requestingEmployeeId: 'e1',
                    requestingShift: { id: 's1', businessProfileId: BIZ, employeeId: 'e1', ...upcoming }, claimingShift: null }),
                updateMany: async () => ({ count: 1 }),
                findUnique: async () => ({ id: 'sw', status: 'APPROVED' }),
            },
            businessEmployee: { findFirst: async ({ where }) => ({ id: where.id, userId: where.id === 'e1' ? 5 : 6, status: 'ACTIVE' }) },
        }, { $queryRawUnsafe: async () => [{ locked: true }] });
        const out = await runWithBusinessRequestContext(ctx, () => new ShiftService(prisma).approveShiftSwap('sw', 'ok'));
        expect(out.status).toBe('APPROVED');
    });

    test('GET /employees/shifts/open lists pending swaps nobody has claimed', async () => {
        // A claimed swap stays PENDING until a manager decides; it is not open.
        const prisma = schemaCheckedPrisma({
            businessEmployee: { findFirst: async () => ({ id: 'e1', businessProfileId: BIZ }) },
            shiftSwap: { findMany: async (args) => (args.include ? [{ id: 'sw', requestingEmployeeId: 'e2', requestingEmployee: { status: 'ACTIVE' }, requestingShift: { id: 's1', employeeId: 'e2', ...upcoming } }] : []) },
        });
        const out = await call('get', '/employees/shifts/open', prisma);
        expect(out.status).toBe(200);
        expect(out.json.swaps).toHaveLength(1);
        expect(prisma.calls.find((c) => c.model === 'shiftSwap').args.where).toEqual({ businessProfileId: BIZ, status: 'PENDING', claimingEmployeeId: null });
    });

    describe('claiming a swap', () => {
        const claimCtx = { businessProfileId: BIZ, userId: 6, isBusinessOwner: false, isAdmin: false };
        function db(swap) {
            const row = { id: 'sw', businessProfileId: BIZ, status: 'PENDING', claimingEmployeeId: null, requestingEmployeeId: 'e1', requestingEmployee: { id: 'e1', status: 'ACTIVE' },
                requestingShift: { id: 's1', employeeId: 'e1', ...upcoming }, ...swap };
            return schemaCheckedPrisma({
                shiftSwap: {
                    findFirst: async () => ({ ...row }),
                    updateMany: async ({ where, data }) => {
                        if (row.status !== where.status || (where.claimingEmployeeId === null && row.claimingEmployeeId !== null)) return { count: 0 };
                        Object.assign(row, data);
                        return { count: 1 };
                    },
                    findUnique: async () => ({ ...row }),
                },
                businessEmployee: { findFirst: async ({ where }) => ({ id: where.id, userId: 6, businessProfileId: BIZ }) },
            }, { row, $queryRawUnsafe: async () => [{ locked: 1 }] });
        }
        const claim = (prisma, employeeId) => runWithBusinessRequestContext(claimCtx, () => new ShiftService(prisma).claimShiftSwap({ swapId: 'sw', claimingEmployeeId: employeeId }));

        test('a swap someone has claimed is refused, and the first claimer stays', async () => {
            const prisma = db({ claimingEmployeeId: 'e2', claimingUserId: 5 });
            await expect(claim(prisma, 'e3')).rejects.toThrow('already been claimed');
            expect(prisma.row.claimingEmployeeId).toBe('e2');
            expect(prisma.calls.some((c) => c.method === 'updateMany')).toBe(false);
        });

        test('the claim is a write conditional on nobody having claimed it', async () => {
            const prisma = db();
            await claim(prisma, 'e3');
            expect(prisma.calls.find((c) => c.method === 'updateMany').args.where).toEqual({ id: 'sw', businessProfileId: BIZ, status: 'PENDING', claimingEmployeeId: null });
            expect(prisma.row.claimingEmployeeId).toBe('e3');
        });

        test('of two claims at once, the second is refused', async () => {
            const prisma = db();
            const results = await Promise.allSettled([claim(prisma, 'e3'), claim(prisma, 'e4')]);
            expect(results.map((r) => r.status).sort()).toEqual(['fulfilled', 'rejected']);
            expect(['e3', 'e4']).toContain(prisma.row.claimingEmployeeId);
            expect(results.find((r) => r.status === 'rejected').reason.message).toMatch(/already been claimed/);
        });
    });
});

describe('GET /api/storefront/me/analytics', () => {
    test('reads the business the permission check resolved', async () => {
        const storefrontService = require('../services/storefrontService');
        const spy = jest.spyOn(storefrontService, 'getAnalytics').mockResolvedValue({ views: 12 });
        const storefront = require('../routes/storefrontRoutes');
        const out = await call('get', '/me/analytics', schemaCheckedPrisma(), { r: storefront, query: { days: '7' } });
        expect(out.status).toBe(200);
        expect(out.json.data).toEqual({ views: 12 });
        expect(spy).toHaveBeenCalledWith(expect.anything(), BIZ, { days: 7 });
        spy.mockRestore();
    });
});

describe('followers broadcast', () => {
    // The business row lock (SELECT ... FOR UPDATE) as PostgreSQL holds it:
    // taken by $executeRaw inside a transaction, held until that transaction
    // ends, so a second transaction taking it waits for the first.
    function broadcastDb(log = []) {
        const locks = [];
        let held = Promise.resolve();
        let stub;
        const handlers = {
            businessFollower: { findMany: async () => [{ customerId: 21 }, { customerId: 22 }] },
            businessProfile: { findUnique: async () => ({ id: BIZ, userId: OWNER, businessName: 'Volta Foods', isSuspended: false, isPausedByOwner: false }) },
            userBlock: { findMany: async () => [] },
            notification: { createManyAndReturn: async ({ data }) => data.map((row, i) => ({ id: `n${i}`, ...row })) },
            auditLog: {
                count: async ({ where }) => log.filter((r) => !where.createdAt || r.createdAt >= where.createdAt.gte).length,
                create: async ({ data }) => { const row = { id: `a${log.length + 1}`, createdAt: new Date(), ...data }; log.push(row); return row; },
                findMany: async () => [...log].reverse(),
            },
        };
        stub = schemaCheckedPrisma(handlers, {
            log,
            locks,
            $transaction: async (fn) => {
                let release = () => {};
                const tx = new Proxy(stub, {
                    get(target, prop) {
                        if (prop !== '$executeRaw') return target[prop];
                        return async (strings, ...values) => {
                            locks.push({ sql: strings.join('?'), values });
                            const before = held;
                            held = new Promise((resolve) => { release = resolve; });
                            await before;
                            return 1;
                        };
                    },
                });
                try { return await fn(tx); } finally { release(); }
            },
        });
        return stub;
    }

    // Who was told, by the one service every notice goes through.
    const teller = () => {
        const sent = [];
        return { sent, notificationService: { announce: async (notice) => { sent.push(notice); } } };
    };

    test('send records the broadcast, reaches each follower, and history lists it', async () => {
        const prisma = broadcastDb();
        const { log } = prisma;
        const { sent, notificationService } = teller();
        const send = await call('post', '/marketing/broadcast', prisma, { body: { title: 'New menu', message: 'Jollof Fridays' }, appGets: { notificationService } });
        expect(send.status).toBe(200);
        expect(send.json).toEqual({ ok: true, sentTo: 2 });
        expect(sent.map((s) => [s.userId, s.title, s.body])).toEqual([[21, 'Volta Foods: New menu', 'Jollof Fridays'], [22, 'Volta Foods: New menu', 'Jollof Fridays']]);
        expect(log[0]).toEqual(expect.objectContaining({ action: 'FOLLOWERS_BROADCAST', targetType: 'BUSINESS', targetId: BIZ }));

        const history = await call('get', '/marketing/broadcast/history', prisma);
        expect(history.status).toBe(200);
        expect(history.json.total).toBe(1);
        expect(history.json.broadcasts[0]).toEqual(expect.objectContaining({ title: 'New menu', message: 'Jollof Fridays', recipientCount: 2 }));
    });

    test.each([
        ['a title over 120 characters', { title: 't'.repeat(121), message: 'Open late' }],
        ['a message over 1000 characters', { title: 'Hi', message: 'm'.repeat(1001) }],
        ['a title that is not text', { title: { x: 1 }, message: 'Open late' }],
        ['a message that is not text', { title: 'Hi', message: ['Open late'] }],
    ])('%s is refused with 400 and nothing is recorded or sent', async (_w, body) => {
        const prisma = broadcastDb();
        const { sent, notificationService } = teller();
        const out = await call('post', '/marketing/broadcast', prisma, { body, appGets: { notificationService } });
        expect(out.status).toBe(400);
        expect(prisma.log).toEqual([]);
        expect(sent).toEqual([]);
    });

    test('the longest allowed title and message go out', async () => {
        const prisma = broadcastDb();
        const out = await call('post', '/marketing/broadcast', prisma, { body: { title: 't'.repeat(120), message: 'm'.repeat(1000) }, appGets: teller() });
        expect(out.status).toBe(200);
    });

    test('three a week holds under parallel requests: counted and recorded under the business row lock', async () => {
        // Two this week already; two sent at the same moment: one goes out.
        const now = new Date();
        const prisma = broadcastDb([
            { id: 'a1', createdAt: now, action: 'FOLLOWERS_BROADCAST' },
            { id: 'a2', createdAt: now, action: 'FOLLOWERS_BROADCAST' },
        ]);
        const { sent, notificationService } = teller();
        const results = await Promise.all([
            call('post', '/marketing/broadcast', prisma, { body: { message: 'one' }, appGets: { notificationService } }),
            call('post', '/marketing/broadcast', prisma, { body: { message: 'two' }, appGets: { notificationService } }),
        ]);
        expect(results.map((r) => r.status).sort()).toEqual([200, 429]);
        expect(prisma.log).toHaveLength(3);
        expect(sent).toHaveLength(2); // one broadcast, two followers
        expect(prisma.locks.length).toBeGreaterThan(0);
        expect(prisma.locks[0].sql).toMatch(/FROM "BusinessProfile" WHERE "id" = \? FOR UPDATE/);
        expect(prisma.locks[0].values).toEqual([BIZ]);
    });

    test('with none sent, history is honestly empty', async () => {
        const prisma = schemaCheckedPrisma({ auditLog: { findMany: async () => [], count: async () => 0 } });
        const out = await call('get', '/marketing/broadcast/history', prisma);
        expect(out.status).toBe(200);
        expect(out.json).toEqual(expect.objectContaining({ broadcasts: [], total: 0 }));
    });
});

describe('room rack', () => {
    const { HotelOpsService } = require('../services/businessOS/hotelOpsService');
    test('guest name from the customer, tomorrow\'s arrival not counted today, pending not occupied', async () => {
        const day = new Date('2027-03-10T00:00:00.000Z');
        const prisma = schemaCheckedPrisma({
            hotelRoom: { findMany: async () => [{ id: 'r1', roomNumber: '101' }, { id: 'r2', roomNumber: '102' }, { id: 'r3', roomNumber: '103' }] },
            reservation: {
                findMany: async () => [
                    { id: 'a', serviceItemId: 'r1', status: 'CHECKED_IN', customer: { username: 'kofi' } },
                    { id: 'b', serviceItemId: 'r2', status: 'PENDING', customer: { username: 'efua' } },
                    { id: 'c', serviceItemId: 'r1', status: 'CONFIRMED', customer: { username: 'next' } },
                ],
            },
        });
        const rack = await new HotelOpsService(prisma).getRoomRack('biz', day.toISOString());
        const where = prisma.calls.find((c) => c.model === 'reservation').args.where;
        expect(where.startDatetime).toEqual({ lt: new Date('2027-03-11T00:00:00.000Z') });
        expect(where.endDatetime).toEqual({ gt: day });
        const byId = Object.fromEntries(rack.map((r) => [r.id, r]));
        expect(byId.r1).toEqual(expect.objectContaining({ isOccupied: true, guestName: 'kofi' }));
        expect(byId.r2).toEqual(expect.objectContaining({ isOccupied: false, guestName: 'efua' }));
        expect(byId.r3).toEqual(expect.objectContaining({ isOccupied: false, reservation: null, guestName: null }));
    });
});
