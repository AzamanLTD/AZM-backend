'use strict';

/**
 * THE ROOM BILL, without a database (services/stayFolioService):
 *   • the admin switch reads and saves as a real boolean, audited;
 *   • the rights exist, sit in the hotel templates, and the restaurant till
 *     can charge a table to a room;
 *   • checkout is held while the bill is open (ROOM_BILL_OPEN, 409 with the
 *     bill), an empty bill is closed, a settled bill lets the stay go;
 *   • the switch off refuses a posting before anything is read.
 * The whole stay against PostgreSQL is __tests__/stay-folio.pg.test.js.
 */

const folio = require('../services/stayFolioService');

const resOf = () => ({
    statusCode: 200,
    body: null,
    status(c) { this.statusCode = c; return this; },
    json(b) { this.body = b; return this; },
});

describe('the admin switch', () => {
    const ctrl = require('../controllers/adminSettingsController');
    const prismaWith = (settings) => {
        const writes = [];
        const prisma = {
            globalSettings: {
                findUnique: async () => settings,
                create: async () => settings,
                update: async (args) => { writes.push(args.data); return { ...settings, ...args.data }; },
            },
            adminSettingsAuditLog: { create: async (args) => { writes.push({ audit: args.data }); return args.data; } },
            $transaction: async (ops) => Promise.all(ops),
        };
        return { prisma, writes };
    };
    const req = (prisma, body = {}) => ({ app: { get: () => prisma }, user: { id: 7, username: 'admin' }, body });

    test('GET reports it, off unless turned on', async () => {
        for (const [stored, shown] of [[undefined, false], [false, false], [true, true]]) {
            const { prisma } = prismaWith({ id: 1, stayFolioEnabled: stored, smartEscrowFeePct: 0.02 });
            const res = resOf();
            await ctrl.getSettings(req(prisma), res);
            expect(res.statusCode).toBe(200);
            expect(res.body.settings.stayFolioEnabled).toBe(shown);
        }
    });

    test('PUT saves a real boolean only, with an audit row', async () => {
        const { prisma, writes } = prismaWith({ id: 1, stayFolioEnabled: false });
        const bad = resOf();
        await ctrl.updateSettings(req(prisma, { stayFolioEnabled: 'true' }), bad);
        expect(bad.statusCode).toBe(400);
        expect(writes).toHaveLength(0);

        const ok = resOf();
        await ctrl.updateSettings(req(prisma, { stayFolioEnabled: true }), ok);
        expect(ok.statusCode).toBe(200);
        expect(writes[0]).toEqual({ stayFolioEnabled: true });
        expect(writes[1].audit.changes).toEqual({ stayFolioEnabled: { old: false, new: true } });
    });
});

describe('the rights', () => {
    const { PERMISSION_KEYS, ROLE_TEMPLATES, EMPLOYEE_ROLE_TEMPLATES, ALL_PERMISSION_KEYS } = require('../config/permissionTemplates');
    const KEYS = ['hotel.folio.view', 'hotel.folio.post', 'hotel.folio.settle'];

    test('are in the catalogue under Hotels', () => {
        for (const k of KEYS) expect(ALL_PERMISSION_KEYS).toContain(k);
        expect(PERMISSION_KEYS.hotels.map((p) => p.key)).toEqual(expect.arrayContaining(KEYS));
    });

    test('the front desk and managers hold all three; the till can charge to a room', () => {
        for (const role of ['GENERAL_MANAGER', 'BRANCH_MANAGER', 'FRONT_DESK']) {
            expect(ROLE_TEMPLATES[role].permissions).toEqual(expect.arrayContaining(KEYS));
        }
        expect(EMPLOYEE_ROLE_TEMPLATES.RECEPTIONIST.permissions).toEqual(expect.arrayContaining(KEYS));
        expect(EMPLOYEE_ROLE_TEMPLATES.CASHIER.permissions).toContain('hotel.folio.post');
        expect(EMPLOYEE_ROLE_TEMPLATES.CASHIER.permissions).not.toContain('hotel.folio.settle');
        expect(EMPLOYEE_ROLE_TEMPLATES.HOUSEKEEPER.permissions).not.toContain('hotel.folio.view');
    });
});

describe('checkout and the room bill', () => {
    const txWith = ({ tab, items = 0 }) => {
        const updates = [];
        return {
            updates,
            dineInTab: {
                findUnique: async () => tab,
                update: async (args) => { updates.push(args.data); return { ...tab, ...args.data }; },
            },
            dineInTabItem: { count: async () => items },
        };
    };

    test('no bill, or a settled one: the stay may check out', async () => {
        await expect(folio.assertSettledForCheckout(txWith({ tab: null }), 'r1')).resolves.toBeUndefined();
        for (const status of ['CLOSED', 'PAID']) {
            const tx = txWith({ tab: { id: 't1', status }, items: 3 });
            await expect(folio.assertSettledForCheckout(tx, 'r1')).resolves.toBeUndefined();
            expect(tx.updates).toHaveLength(0);
        }
    });

    test('an empty open bill is closed; a bill with lines holds checkout', async () => {
        const empty = txWith({ tab: { id: 't1', status: 'OPEN' }, items: 0 });
        await folio.assertSettledForCheckout(empty, 'r1');
        expect(empty.updates[0]).toMatchObject({ status: 'CLOSED' });

        for (const status of ['OPEN', 'FINALIZED']) {
            await expect(folio.assertSettledForCheckout(txWith({ tab: { id: 't2', status }, items: 2 }), 'r1'))
                .rejects.toMatchObject({ code: 'ROOM_BILL_OPEN', httpStatus: 409, tabId: 't2', billStatus: status });
        }
    });

    test('the checkout route answers 409 with the bill', async () => {
        jest.resetModules();
        jest.doMock('../services/businessActor', () => ({ resolveBusinessActor: async () => ({ businessProfileId: 'biz-1' }) }));
        jest.doMock('../services/reservationLifecycleService', () => ({
            checkOutReservation: async () => {
                throw Object.assign(new Error('The room bill is not settled yet.'), { code: 'ROOM_BILL_OPEN', tabId: 't9', billStatus: 'FINALIZED' });
            },
        }));
        const ctrl = require('../controllers/reservationController');
        const res = resOf();
        await ctrl.checkOutReservation({ app: { get: () => ({}) }, user: { id: 7 }, params: { reservationId: 'r1' }, body: {} }, res);
        jest.dontMock('../services/businessActor');
        jest.dontMock('../services/reservationLifecycleService');
        expect(res.statusCode).toBe(409);
        expect(res.body).toMatchObject({ success: false, code: 'ROOM_BILL_OPEN', tabId: 't9', billStatus: 'FINALIZED' });
    });
});

describe('the switch off', () => {
    test('a posting is refused before anything is read', async () => {
        const prisma = {
            globalSettings: { findUnique: async () => ({ stayFolioEnabled: false }) },
            $transaction: jest.fn(),
        };
        await expect(folio.postCharge(prisma, { reservationId: 'r1', businessProfileId: 'b1', actorId: 1, name: 'Minibar', priceGhs: '5.00' }))
            .rejects.toMatchObject({ code: 'STAY_FOLIO_DISABLED', httpStatus: 403 });
        await expect(folio.chargeTableToRoom(prisma, { reservationId: 'r1', businessProfileId: 'b1', actorId: 1, tabId: 't1' }))
            .rejects.toMatchObject({ code: 'STAY_FOLIO_DISABLED' });
        expect(prisma.$transaction).not.toHaveBeenCalled();
        expect(await folio.isEnabled({})).toBe(false);
    });
});

describe('reviewed desk charges', () => {
    const charge = {
        reservationId: 'r1', businessProfileId: 'b1', actorId: 7, name: 'Laundry', priceGhs: '7.10', quantity: 3,
        review: { expectedRoomId: 'room1', expectedTabId: 'tab1', expectedItemIds: [], expectedTotalGhs: null },
        financialOperation: { id: 'op1' },
    };

    function desk() {
        const tx = {
            $queryRaw: jest.fn(),
            $queryRawUnsafe: jest.fn(),
            reservation: { findUnique: async () => ({ id: 'r1', businessProfileId: 'b1', status: 'CHECKED_IN', serviceItemId: 'room1' }) },
            hotelRoom: { findFirst: async () => ({ id: 'room1' }) },
            dineInTab: { findUnique: async () => ({ id: 'tab1', reservationId: 'r1', businessProfileId: 'b1', currency: 'GHS', status: 'OPEN' }) },
            dineInTabItem: {
                findMany: async () => [],
                create: jest.fn(async ({ data }) => ({ ...data, id: 'line1' })),
            },
            financialOperation: { updateMany: jest.fn(async () => ({ count: 1 })) },
        };
        const prisma = {
            globalSettings: { findUnique: async () => ({ stayFolioEnabled: true }) },
            $transaction: (run) => run(tx),
        };
        return { prisma, tx };
    }

    test('an empty, open bill commits one exact line with its non-private receipt', async () => {
        const { prisma, tx } = desk();
        const result = await folio.postCharge(prisma, charge);
        expect(result.item).toMatchObject({ name: 'Laundry', quantity: 3, unitPriceGhs: '7.10', lineTotalGhs: '21.30' });
        expect(result.receipt).toEqual({
            success: true, charge: { reservationId: 'r1', roomId: 'room1', tabId: 'tab1', itemId: 'line1' },
        });
        expect(tx.financialOperation.updateMany).toHaveBeenCalledWith({
            where: { id: 'op1', status: 'IN_PROGRESS' },
            data: { status: 'COMMITTED', statusCode: 201, responseBody: JSON.stringify(result.receipt) },
        });
    });

    test('a missing claim, stale bill or invalid amount never posts', async () => {
        const { prisma, tx } = desk();
        for (const [patch, code] of [
            [{ financialOperation: null }, 'IDEMPOTENCY_UNAVAILABLE'],
            [{ priceGhs: '7.101' }, 'INVALID_INPUT'],
            [{ quantity: 100 }, 'INVALID_INPUT'],
            [{ review: { ...charge.review, expectedItemIds: ['removed'] } }, 'BILL_TOTAL_CHANGED'],
            [{ review: { ...charge.review, expectedRoomId: 'room2' } }, 'STAY_CHANGED'],
        ]) {
            await expect(folio.postCharge(prisma, { ...charge, ...patch })).rejects.toMatchObject({ code });
        }
        expect(tx.dineInTabItem.create).not.toHaveBeenCalled();
    });

    test('losing the claim aborts the item transaction', async () => {
        const { prisma, tx } = desk();
        tx.financialOperation.updateMany.mockResolvedValue({ count: 0 });
        await expect(folio.postCharge(prisma, charge)).rejects.toMatchObject({ code: 'IDEMPOTENCY_STATE_CONFLICT' });
    });
});
