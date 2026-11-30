'use strict';

// =============================================================================
// The business-portal reads fixed in portal-server-queries.test.js, run on
// real PostgreSQL (CI installs the schema overlays). Each used a model, field
// or enum value the schema does not have; Prisma refuses those only against a
// database, so this suite runs the real queries end to end.
// =============================================================================

process.env.JWT_SECRET = process.env.JWT_SECRET || 'test-only-secret-for-portal-queries-pg';
const { Prisma } = require('@prisma/client');
const { seedUser, seedBusiness } = require('./helpers/factories');

const url = process.env.TEST_DATABASE_URL;
const run = url ? describe : describe.skip;

run('business portal queries (PostgreSQL)', () => {
    let prisma;
    let router;

    beforeAll(() => {
        process.env.DATABASE_URL = url;
        process.env.NODE_ENV = 'test';
        const { PrismaClient } = require('@prisma/client');
        prisma = new PrismaClient();
        router = require('../routes/businessOSRoutes');
    });
    afterAll(async () => { await prisma?.$disconnect(); });
    afterEach(async () => {
        await prisma.$executeRawUnsafe('TRUNCATE TABLE "User", "AuditLog", "SystemProfitFees", "AdminProfitLog" RESTART IDENTITY CASCADE');
    }, 20000);

    const handlerOf = (method, path) => {
        const layer = router.stack.find((l) => l.route && l.route.path === path && l.route.methods[method]);
        return layer.route.stack[layer.route.stack.length - 1].handle;
    };
    const call = async (method, path, owner, biz, { body = {}, query = {}, appGets = {} } = {}) => {
        let status = 200; let json;
        await handlerOf(method, path)({
            body, query, params: {}, ip: '127.0.0.1',
            user: { id: owner.id, username: owner.username, role: 'USER' },
            businessProfileId: biz.id, resolvedPermissions: ['*'],
            app: { get: (k) => (k === 'prisma' ? prisma : appGets[k]) },
        }, { status(c) { status = c; return this; }, json(b) { json = b; return this; }, setHeader() {} });
        return { status, json };
    };

    let seq = 0;
    const ref = (p) => `${p}-${Date.now()}-${++seq}`;

    async function escrowFor(payer, payee, status, amountUsdc) {
        // One friendship per pair (@@unique requesterId, addresseeId): reused for
        // each escrow between the same two people.
        const friendship = await prisma.friendship.upsert({
            where: { requesterId_addresseeId: { requesterId: payer.id, addresseeId: payee.id } },
            update: {},
            create: { requesterId: payer.id, addresseeId: payee.id, status: 'ACCEPTED' },
        });
        const ticket = await prisma.ticket.create({ data: {
            friendshipId: friendship.id, creatorId: payer.id, counterpartyId: payee.id, name: 'Order', type: 'ESCROW',
            targetAmount: amountUsdc, targetCurrency: 'USDC', status: 'OPEN', lastActivityAt: new Date(),
        } });
        return prisma.smartEscrow.create({ data: { ticketId: ticket.id, payerId: payer.id, payeeId: payee.id, amountUsdc, status } });
    }

    test('GET /finance/escrow-held sums the business\'s held SmartEscrows', async () => {
        const { owner, biz } = await seedBusiness(prisma);
        const other = await seedBusiness(prisma);
        const customer = await seedUser(prisma);
        const held = await escrowFor(customer, owner, 'FUNDED', 40);
        const disputed = await escrowFor(customer, owner, 'DISPUTED', 10.5);
        const settled = await escrowFor(customer, owner, 'SETTLED', 99);
        const elsewhere = await escrowFor(customer, other.owner, 'FUNDED', 500);
        for (const [e, b] of [[held, biz], [disputed, biz], [settled, biz], [elsewhere, other.biz]]) {
            await prisma.businessOrder.create({ data: {
                businessProfileId: b.id, customerId: customer.id, escrowId: e.id, status: 'PAID', orderRef: ref('ORD'), title: 'x', amountUsdc: e.amountUsdc,
            } });
        }
        const out = await call('get', '/finance/escrow-held', owner, biz);
        expect(out.status).toBe(200);
        expect(new Prisma.Decimal(out.json.data.totalHeld).toFixed(2)).toBe('50.50');
        expect(out.json.data.escrowCount).toBe(2);
    });

    test('GET /finance/payroll-position reads pending payroll and early wages drawn', async () => {
        const { owner, biz } = await seedBusiness(prisma);
        const worker = await seedUser(prisma);
        const emp = await prisma.businessEmployee.create({ data: { businessProfileId: biz.id, userId: worker.id, withdrawnEarly: 25 } });
        await prisma.payrollRecord.create({ data: {
            businessProfileId: biz.id, employeeId: emp.id, userId: worker.id, period: '2026-11', payrollType: 'SALARY',
            grossAmount: 500, netAmount: 475, baseAmount: 500, status: 'PENDING',
        } });
        const out = await call('get', '/finance/payroll-position', owner, biz);
        expect(out.status).toBe(200);
        expect(Number(out.json.data.pendingPayroll)).toBe(475);
        expect(Number(out.json.data.ewaFloat)).toBe(25);
    });

    test('GET /booking/dashboard counts waiting and accepted orders', async () => {
        const { owner, biz } = await seedBusiness(prisma);
        const customer = await seedUser(prisma);
        for (const status of ['AWAITING_PAYMENT', 'PAID', 'PAID', 'COMPLETED']) {
            await prisma.businessOrder.create({ data: { businessProfileId: biz.id, customerId: customer.id, status, orderRef: ref('ORD'), title: 'x', amountUsdc: 5 } });
        }
        const out = await call('get', '/booking/dashboard', owner, biz);
        expect(out.status).toBe(200);
        expect(out.json.stats).toEqual(expect.objectContaining({ totalOrders: 4, pending: 1, confirmed: 2, completed: 1 }));
    });

    test('recurring invoices: listed with the customer, processed with tax lines', async () => {
        const { owner, biz } = await seedBusiness(prisma);
        const customer = await seedUser(prisma);
        await prisma.businessInvoice.create({ data: {
            businessProfileId: biz.id, customerId: customer.id, invoiceRef: ref('INV'), status: 'SENT',
            subtotalUsdc: 100, taxTotalUsdc: 15, billTotalUsdc: 115,
            isRecurring: true, recurringInterval: 'MONTHLY', recurringNextDate: new Date(Date.now() - 864e5),
            lineItems: { create: [{ description: 'Retainer', quantity: 1, unitPrice: 100, lineTotal: 100 }] },
            taxLines: { create: [{ name: 'VAT', type: 'PERCENTAGE', value: 15, computedAmount: 15 }] },
        } });
        const list = await call('get', '/invoices/recurring', owner, biz);
        expect(list.status).toBe(200);
        expect(list.json.invoices[0].customer.username).toBe(customer.username);

        const processed = await call('post', '/invoices/process-recurring', owner, biz);
        expect(processed.status).toBe(200);
        expect(processed.json.generated).toBe(1);
        const copy = await prisma.businessInvoice.findFirst({ where: { recurringParentId: { not: null } }, include: { taxLines: true, lineItems: true } });
        expect(copy.status).toBe('DRAFT');
        expect(copy.taxLines).toEqual([expect.objectContaining({ name: 'VAT', type: 'PERCENTAGE' })]);
        expect(copy.lineItems).toHaveLength(1);
    });

    test('GET /availability/slots-preview opens the days a rule lists', async () => {
        const { owner, biz } = await seedBusiness(prisma);
        await prisma.availabilityRule.create({ data: { businessProfileId: biz.id, dayOfWeek: [new Date().getDay()], startTime: '09:00', endTime: '17:00' } });
        const out = await call('get', '/availability/slots-preview', owner, biz, { query: { days: '7' } });
        expect(out.status).toBe(200);
        expect(out.json.slots[0].open).toBe(true);
        expect(out.json.slots.filter((d) => d.open)).toHaveLength(1);
    });

    test('POST /hotel/housekeeping creates the task', async () => {
        const { owner, biz } = await seedBusiness(prisma);
        const room = await prisma.hotelRoom.create({ data: { businessProfileId: biz.id, roomNumber: '101', roomType: 'STANDARD', basePriceUsdc: 50 } });
        const out = await call('post', '/hotel/housekeeping', owner, biz, { body: { roomId: room.id } });
        expect(out.status).toBe(200);
        expect(await prisma.hotelHousekeepingTask.count({ where: { roomId: room.id, status: 'PENDING' } })).toBe(1);
    });

    test('shift swaps: open list, approve and reject use the real statuses', async () => {
        const { owner, biz } = await seedBusiness(prisma);
        const [u1, u2] = [await seedUser(prisma), await seedUser(prisma)];
        const e1 = await prisma.businessEmployee.create({ data: { businessProfileId: biz.id, userId: u1.id } });
        const e2 = await prisma.businessEmployee.create({ data: { businessProfileId: biz.id, userId: u2.id } });
        const day = new Date(Date.now() + 3 * 864e5);
        const shift = await prisma.shift.create({ data: { businessProfileId: biz.id, employeeId: e1.id, userId: u1.id, shiftDate: day, startTime: day, endTime: new Date(day.getTime() + 8 * 36e5) } });
        const mk = () => prisma.shiftSwap.create({ data: { businessProfileId: biz.id, requestingShiftId: shift.id, requestingEmployeeId: e1.id, requestingUserId: u1.id, claimingEmployeeId: e2.id, claimingUserId: u2.id } });
        const toReject = await mk();
        // A swap nobody has claimed yet is the only open one: a claimed swap
        // stays PENDING until a manager decides.
        const unclaimed = await prisma.shiftSwap.create({ data: { businessProfileId: biz.id, requestingShiftId: shift.id, requestingEmployeeId: e1.id, requestingUserId: u1.id } });

        const open = await call('get', '/employees/shifts/open', u1, biz);
        expect(open.status).toBe(200);
        expect(open.json.swaps.map((s) => s.id)).toEqual([unclaimed.id]);

        const { ShiftService } = require('../services/businessOS/shiftService');
        const { runWithBusinessRequestContext } = require('../src/lib/businessRequestContext');
        const ctx = { businessProfileId: biz.id, userId: owner.id, isBusinessOwner: true };
        // Claiming a swap someone has claimed is refused; the first claimer stays.
        await expect(runWithBusinessRequestContext(ctx, () => new ShiftService(prisma).claimShiftSwap({ swapId: toReject.id, claimingEmployeeId: e1.id })))
            .rejects.toThrow(/already been claimed/);
        expect((await prisma.shiftSwap.findUnique({ where: { id: toReject.id } })).claimingEmployeeId).toBe(e2.id);
        const rejected = await runWithBusinessRequestContext(ctx, () => new ShiftService(prisma).rejectShiftSwap(toReject.id, 'no'));
        expect(rejected.status).toBe('REJECTED');
        const toApprove = await mk();
        const approved = await runWithBusinessRequestContext(ctx, () => new ShiftService(prisma).approveShiftSwap(toApprove.id, 'ok'));
        expect(approved.status).toBe('APPROVED');
        expect((await prisma.shift.findUnique({ where: { id: shift.id } })).employeeId).toBe(e2.id);
    });

    test('followers broadcast: sent, recorded and listed', async () => {
        const { owner, biz } = await seedBusiness(prisma);
        const fan = await seedUser(prisma);
        await prisma.businessFollower.create({ data: { businessProfileId: biz.id, customerId: fan.id } });
        const sent = [];
        const io = { to: (room) => ({ emit: (event) => sent.push({ room, event }) }) };
        const send = await call('post', '/marketing/broadcast', owner, biz, { body: { title: 'Hi', message: 'Open late tonight' }, appGets: { socketio: io } });
        expect(send.status).toBe(200);
        expect(send.json.sentTo).toBe(1);
        expect(sent).toEqual([{ room: `user_${fan.id}`, event: 'business_broadcast' }]);
        const history = await call('get', '/marketing/broadcast/history', owner, biz);
        expect(history.json.total).toBe(1);
        expect(history.json.broadcasts[0]).toEqual(expect.objectContaining({ message: 'Open late tonight', recipientCount: 1 }));
    });

    test('followers broadcast: three a week holds when four are sent at once', async () => {
        const { owner, biz } = await seedBusiness(prisma);
        const io = { to: () => ({ emit: () => {} }) };
        const results = await Promise.all([1, 2, 3, 4].map((n) => call('post', '/marketing/broadcast', owner, biz, { body: { message: `news ${n}` }, appGets: { socketio: io } })));
        expect(results.map((r) => r.status).sort()).toEqual([200, 200, 200, 429]);
        const history = await call('get', '/marketing/broadcast/history', owner, biz);
        expect(history.json.total).toBe(3);
    });

    test('room rack: guest name, half-open date window, pending not occupying', async () => {
        const { biz } = await seedBusiness(prisma);
        const guest = await seedUser(prisma);
        const [r1, r2] = [
            await prisma.hotelRoom.create({ data: { businessProfileId: biz.id, roomNumber: '201', roomType: 'STANDARD', basePriceUsdc: 50 } }),
            await prisma.hotelRoom.create({ data: { businessProfileId: biz.id, roomNumber: '202', roomType: 'STANDARD', basePriceUsdc: 50 } }),
        ];
        const day = new Date('2031-04-10T00:00:00.000Z');
        const next = new Date('2031-04-11T00:00:00.000Z');
        await prisma.reservation.create({ data: { reservationRef: ref('RES'), businessProfileId: biz.id, customerId: guest.id, serviceItemId: r1.id, status: 'CHECKED_IN', startDatetime: new Date('2031-04-09T00:00:00.000Z'), endDatetime: next, amountUsdc: 50 } });
        // Arrives tomorrow at midnight: not in today's rack.
        await prisma.reservation.create({ data: { reservationRef: ref('RES'), businessProfileId: biz.id, customerId: guest.id, serviceItemId: r2.id, status: 'CONFIRMED', startDatetime: next, endDatetime: new Date('2031-04-12T00:00:00.000Z'), amountUsdc: 50 } });
        const { HotelOpsService } = require('../services/businessOS/hotelOpsService');
        const rack = await new HotelOpsService(prisma).getRoomRack(biz.id, day.toISOString());
        const byId = Object.fromEntries(rack.map((r) => [r.id, r]));
        expect(byId[r1.id]).toEqual(expect.objectContaining({ isOccupied: true, guestName: guest.username }));
        expect(byId[r2.id]).toEqual(expect.objectContaining({ isOccupied: false, reservation: null }));
    });
});
