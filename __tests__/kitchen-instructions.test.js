'use strict';

jest.mock('../src/config/logger', () => ({}));
jest.mock('../services/businessOS/kitchenRoutingService', () => ({ announce: jest.fn() }));
const { announce } = require('../services/businessOS/kitchenRoutingService');
const { RestaurantOpsService } = require('../services/businessOS/restaurantOpsService');

const reviewed = new Date('2026-12-29T18:00:00.000Z');
const input = { locationId: 'north', expectedUpdatedAt: reviewed.toISOString(), note: '  No onions  ' };
const authority = { actor: { id: 7 }, context: { businessProfileId: 'eat' } };
const waiting = { statusCode: 409, code: 'INSTRUCTION_REVIEW_REQUIRED' };
const stale = { statusCode: 409, code: 'TICKET_CHANGED' };

function kitchen(overrides = {}) {
    const ticket = {
        id: 'k', status: 'PREPARING', dineInTabId: 'tab', locationId: 'north',
        updatedAt: reviewed, needsInstructionReview: false, specialInstructions: ' No nuts ',
        ...overrides,
    };
    const line = { id: 'dish', status: 'PREPARING' };
    const db = {
        $transaction: jest.fn(async run => {
            const result = await run(db);
            expect(announce).not.toHaveBeenCalled();
            return result;
        }),
        $queryRaw: jest.fn(async parts => {
            const sql = parts.join('?');
            if (sql.includes('FROM "DineInTab"') && sql.includes('FOR UPDATE OF t, k')) return [{ id: 'k' }];
            if (sql.includes('FROM "KitchenOrder"')) return [ticket];
            if (sql.includes('FROM "BusinessLocation"')) return [{ id: 'north' }];
            if (sql.includes('FROM "BusinessProfile"')) return [{ userId: 7, isSuspended: false }];
            if (sql.includes('FROM "BusinessEmployee"')) return [{ id: 'chef' }];
            if (sql.includes('FROM "EmployeeRoleAssignment"')) return [];
            throw new Error('Unexpected lock');
        }),
        businessEmployee: {
            findFirst: jest.fn(async () => ({ id: 'chef', role: 'CHEF' })),
            findUnique: jest.fn(async () => null),
        },
        kitchenOrder: {
            findFirst: jest.fn(async () => ticket),
            findUnique: jest.fn(async () => ticket),
            updateMany: jest.fn(async () => ({ count: 1 })),
            update: jest.fn(),
        },
        kitchenOrderItem: {
            findFirst: jest.fn(async () => line),
            findMany: jest.fn(async () => [{ status: 'READY' }, { status: 'NEW' }]),
            update: jest.fn(),
        },
    };
    const service = new RestaurantOpsService(db);
    return {
        db, service,
        revise: (body = input, access = authority) => service.reviseInstructions('k', 'eat', body, access),
        acknowledge: (body = input, access = authority) => service.acknowledgeInstructions('k', 'eat', body, access),
    };
}

beforeEach(() => {
    announce.mockClear();
    jest.spyOn(Date, 'now').mockReturnValue(+reviewed);
});
afterEach(() => jest.restoreAllMocks());

test('appends once under a locked active branch, open tab and reviewed ticket, then announces the committed id', async () => {
    const { db, revise } = kitchen();
    const updatedAt = new Date(+reviewed + 1);
    const specialInstructions = 'No nuts\nNo onions';
    await expect(revise({ ...input, instructionChangedById: 99 })).resolves.toEqual({
        id: 'k', updatedAt, specialInstructions, needsInstructionReview: true,
    });
    const where = {
        id: 'k', businessProfileId: 'eat', locationId: 'north', updatedAt: reviewed,
        location: { is: { businessProfileId: 'eat', isActive: true } },
        businessOrderId: null, status: { in: ['NEW', 'PREPARING'] },
        dineInTab: { is: { businessProfileId: 'eat', locationId: 'north', status: 'OPEN', closedAt: null } },
        items: { some: { status: { in: ['NEW', 'PREPARING'] } }, none: { status: { in: ['READY', 'SERVED'] } } },
    };
    expect(db.kitchenOrder.findFirst).toHaveBeenCalledWith({
        where, select: { specialInstructions: true, needsInstructionReview: true },
    });
    expect(db.kitchenOrder.updateMany).toHaveBeenCalledWith({
        where: { ...where, needsInstructionReview: false },
        data: {
            updatedAt, specialInstructions, needsInstructionReview: true,
            instructionChangedById: 7, instructionChangedAt: updatedAt,
            instructionAcknowledgedAt: null, instructionAcknowledgedById: null,
        },
    });
    expect(announce).toHaveBeenCalledTimes(1);
    expect(announce).toHaveBeenCalledWith(db, ['k']);
});

test('acknowledgement does not alter any words or authors and binds to the latest review', async () => {
    const specialInstructions = 'No nuts\nNo onions';
    const { db, acknowledge } = kitchen({ needsInstructionReview: true, specialInstructions });
    const updatedAt = new Date(+reviewed + 1);
    await expect(acknowledge({ ...input, note: 'replacement', instructionAcknowledgedById: 33 })).resolves.toEqual({
        id: 'k', updatedAt, specialInstructions, needsInstructionReview: false,
    });
    expect(db.kitchenOrder.updateMany).toHaveBeenCalledWith({
        where: expect.objectContaining({ needsInstructionReview: true, updatedAt: reviewed }),
        data: { needsInstructionReview: false, updatedAt, instructionAcknowledgedAt: updatedAt, instructionAcknowledgedById: 7 },
    });
    expect(announce).toHaveBeenCalledTimes(1);
});

test.each([
    { note: '' }, { note: '   ' }, { note: 'A\nB' }, { note: 'A\r' }, { note: 'A\u0000B' },
    { note: 'A\u2028B' }, { note: ['onions'] }, { expectedUpdatedAt: '2026-12-29' },
    { expectedUpdatedAt: undefined }, { locationId: '' }, { locationId: undefined },
])('rejects invalid edits before locking %#', async fields => {
    const { db, revise } = kitchen();
    await expect(revise({ ...input, ...fields })).rejects.toMatchObject({ code: 'INVALID_INPUT', statusCode: 400 });
    expect(db.$transaction).not.toHaveBeenCalled();
});

test('the 500 unit bound includes the original, separator and both halves of an emoji', async () => {
    const { db, revise } = kitchen({ specialInstructions: 'x'.repeat(497) });
    await expect(revise({ ...input, note: '🥗!' })).rejects.toMatchObject({ code: 'INVALID_INPUT' });
    expect(db.kitchenOrder.updateMany).not.toHaveBeenCalled();
    await expect(revise({ ...input, note: '🥗' })).resolves.toMatchObject({ specialInstructions: 'x'.repeat(497) + '\n🥗' });
});

test('a ticket without a branch or prior instructions does not match every outlet or receive an empty first line', async () => {
    const { db, revise } = kitchen({ specialInstructions: null, locationId: null });
    await expect(revise({ ...input, locationId: null })).resolves.toMatchObject({ specialInstructions: 'No onions' });
    expect(db.kitchenOrder.updateMany.mock.calls[0][0].where).toMatchObject({
        locationId: null, dineInTab: { is: { locationId: null } },
    });
});

test.each(['revise', 'acknowledge'])('%s refuses a lost lock, stale read, revoked grant and lost write', async method => {
    const fixture = kitchen({ needsInstructionReview: method === 'acknowledge' });
    const { db } = fixture;
    db.$queryRaw.mockResolvedValueOnce([]);
    await expect(fixture[method]()).rejects.toMatchObject(stale);
    db.kitchenOrder.findFirst.mockResolvedValueOnce(null);
    await expect(fixture[method]()).rejects.toMatchObject(stale);
    await expect(fixture[method]({ ...input, actor: { id: 7 } }, { actor: { id: 11 } }))
        .rejects.toMatchObject({ code: 'WORK_ACCESS_CHANGED', statusCode: 403 });
    expect(db.kitchenOrder.updateMany).not.toHaveBeenCalled();
    db.kitchenOrder.updateMany.mockResolvedValueOnce({ count: 0 });
    await expect(fixture[method]()).rejects.toMatchObject(stale);
    expect(announce).not.toHaveBeenCalled();
});

test('acknowledging twice is a conflict', async () => {
    const { db, acknowledge } = kitchen();
    await expect(acknowledge()).rejects.toMatchObject(stale);
    expect(db.kitchenOrder.updateMany).not.toHaveBeenCalled();
    expect(announce).not.toHaveBeenCalled();
});

test('pending instructions pause further edits, estimates, assignment, bump and ticket or dish transitions', async () => {
    const { db, service, revise } = kitchen({ needsInstructionReview: true });
    await expect(revise()).rejects.toMatchObject(waiting);
    await expect(service.reviseEstimate('k', 'eat', { ...input, minutesFromNow: 5 }, authority)).rejects.toMatchObject(waiting);
    await expect(service.assignChef('k', 'chef', 'eat')).rejects.toMatchObject(waiting);
    await expect(service.bumpOrderStatus('k', 'eat')).rejects.toMatchObject(waiting);
    await expect(service.updateOrderStatus('k', 'READY', 'eat')).rejects.toMatchObject(waiting);
    await expect(service.updateItemStatus('k', 'dish', 'READY', 'eat')).rejects.toMatchObject(waiting);
    expect(db.kitchenOrder.updateMany).not.toHaveBeenCalled();
    expect(db.kitchenOrder.update).not.toHaveBeenCalled();
    expect(db.kitchenOrderItem.update).not.toHaveBeenCalled();
    expect(announce).not.toHaveBeenCalled();
});

test('a note that races a bump cannot be cooked through on the old review', async () => {
    const { db, service } = kitchen();
    db.kitchenOrder.updateMany.mockResolvedValueOnce({ count: 0 });
    await expect(service.bumpOrderStatus('k', 'eat')).rejects.toMatchObject(stale);
    expect(db.kitchenOrder.updateMany.mock.calls[0][0].where).toMatchObject({
        needsInstructionReview: false, updatedAt: reviewed,
    });
    expect(announce).not.toHaveBeenCalled();
});

test('when only one dish is ready, a racing note still conflicts with the reviewed parent version', async () => {
    const { db, service } = kitchen();
    db.kitchenOrder.update.mockRejectedValueOnce({ code: 'P2025' });
    await expect(service.updateItemStatus('k', 'dish', 'READY', 'eat')).rejects.toMatchObject(stale);
    expect(db.kitchenOrder.update).toHaveBeenCalledWith({
        where: { id: 'k', businessProfileId: 'eat', status: 'PREPARING', updatedAt: reviewed, needsInstructionReview: false },
        data: { updatedAt: new Date(+reviewed + 1) },
    });
    expect(announce).not.toHaveBeenCalled();
});

const workerReview = {
    locationId: 'north',
    authority: { actor: { id: 11 }, context: { businessProfileId: 'eat' }, method: 'PATCH', right: 'restaurant.kitchen.manage' },
};

test('a revoked worker cannot use a READY retry to reconcile a linked order', async () => {
    const { db, service } = kitchen({ status: 'READY', businessOrderId: 'sale' });
    const reconcile = jest.spyOn(service, '_orderIsCooked').mockResolvedValue();
    await expect(service.updateOrderStatus('k', 'READY', 'eat', workerReview))
        .rejects.toMatchObject({ statusCode: 403, code: 'WORK_ACCESS_CHANGED' });
    expect(db.kitchenOrder.updateMany).not.toHaveBeenCalled();
    expect(reconcile).not.toHaveBeenCalled();
    expect(announce).not.toHaveBeenCalled();
});

test('a moved ticket cannot be bumped, even by a worker who can cook at both branches', async () => {
    const { db, service } = kitchen();
    db.$queryRaw.mockResolvedValueOnce([{ locationId: 'south' }]);
    await expect(service.bumpOrderStatus('k', 'eat', { ...workerReview, authority }))
        .rejects.toMatchObject(stale);
    expect(db.kitchenOrder.updateMany).not.toHaveBeenCalled();
    expect(announce).not.toHaveBeenCalled();
});

test('a dish serialization retry checks the worker again before the next write', async () => {
    const { db, service } = kitchen();
    db.businessEmployee.findUnique.mockResolvedValueOnce({
        id: 'chef', businessProfileId: 'eat', status: 'ACTIVE', permissions: ['restaurant.kitchen.manage'], roleAssignments: [],
    });
    db.kitchenOrderItem.update.mockRejectedValueOnce({ code: 'P2034' });
    await expect(service.updateItemStatus('k', 'dish', 'READY', 'eat', workerReview))
        .rejects.toMatchObject({ statusCode: 403, code: 'WORK_ACCESS_CHANGED' });
    expect(db.businessEmployee.findUnique).toHaveBeenCalledTimes(2);
    expect(db.kitchenOrderItem.update).toHaveBeenCalledTimes(1);
    expect(db.kitchenOrder.update).not.toHaveBeenCalled();
    expect(announce).not.toHaveBeenCalled();
});

test('serving cannot combine a kitchen right stored on the employee with an unrelated outlet grant', async () => {
    const { db, service } = kitchen({ status: 'READY' });
    db.businessEmployee.findUnique.mockResolvedValue({
        id: 'chef', businessProfileId: 'eat', status: 'ACTIVE', permissions: ['restaurant.kitchen.manage'],
        roleAssignments: [{
            businessProfileId: 'eat', locationId: 'north',
            role: { businessProfileId: 'eat', permissions: ['restaurant.dinein.manage'] },
        }],
    });
    await expect(service.updateOrderStatus('k', 'SERVED', 'eat', {
        authority: {
            ...workerReview.authority, method: 'POST', requireStored: true,
            right: ['restaurant.dinein.manage', 'restaurant.kitchen.manage'],
        },
    })).rejects.toMatchObject({ statusCode: 403, code: 'WORK_ACCESS_CHANGED' });
    expect(db.kitchenOrder.updateMany).not.toHaveBeenCalled();
    expect(announce).not.toHaveBeenCalled();
});
