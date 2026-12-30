'use strict';

jest.mock('../src/config/logger', () => ({ warn: jest.fn() }));
const live = require('../src/sockets/liveChannels');
const { announce, holdCourse } = require('../services/businessOS/kitchenRoutingService');

afterEach(() => live.setLiveIO(null));

test.each([true, false])('a waiter cannot hide an unread change by holding the course (pending at read = %s)', async pending => {
    const db = {
        $transaction: run => run(db),
        $queryRawUnsafe: async () => [{ id: 'tab' }],
        kitchenOrder: {
            findFirst: jest.fn(async () => ({
                id: 'k', status: 'NEW', needsInstructionReview: pending, items: [{ dineInTabItemId: 'line' }],
            })),
            updateMany: jest.fn(async () => ({ count: 0 })),
        },
        kitchenOrderItem: { updateMany: jest.fn() },
    };
    await expect(holdCourse(db, 'eat', { tabId: 'tab', lineId: 'line', actorId: 7 }))
        .rejects.toMatchObject({ statusCode: 409, code: pending ? 'INSTRUCTION_REVIEW_REQUIRED' : 'COOKING' });
    expect(db.kitchenOrder.findFirst.mock.calls[0][0].select.needsInstructionReview).toBe(true);
    if (pending) expect(db.kitchenOrder.updateMany).not.toHaveBeenCalled();
    else expect(db.kitchenOrder.updateMany.mock.calls[0][0].where).toMatchObject({
        id: 'k', businessProfileId: 'eat', needsInstructionReview: false,
    });
    expect(db.kitchenOrderItem.updateMany).not.toHaveBeenCalled();
});

test.each([
    ['NEW', true],
    ['PREPARING', true],
    ['READY', false],
    ['SERVED', false],
])('the %s refresh omits amended text and staff audit data from every room', async (status, pending) => {
    const sent = [];
    const target = { to: () => target, emit: (event, payload) => sent.push({ event, payload }) };
    live.setLiveIO(target);
    const order = {
        id: 'k', businessProfileId: 'eat', locationId: 'north', dineInTabId: 'tab', status, items: [],
        needsInstructionReview: pending, specialInstructions: 'Private preparation change',
        instructionChangedAt: new Date(), instructionChangedById: 123,
        instructionAcknowledgedAt: pending ? null : new Date(), instructionAcknowledgedById: pending ? null : 345,
    };
    const db = {
        kitchenOrder: { findMany: async () => [order] },
        dineInTab: { findUnique: async () => ({ id: 'tab', items: [], kitchenOrders: [] }) },
    };
    await announce(db, ['k']);
    expect(sent.map(({ event }) => event)).toEqual([
        'kitchen_board_changed', live.EVENTS.KDS_ORDER_UPDATED,
        ...(status === 'READY' ? [live.EVENTS.KDS_PASS_READY] : []),
        live.EVENTS.TAB_KITCHEN_UPDATED,
    ]);
    expect(sent[0].payload).toEqual({ businessProfileId: 'eat' });
    expect(sent[1].payload.order).toEqual({
        id: 'k', businessProfileId: 'eat', locationId: 'north', dineInTabId: 'tab', status, items: [],
        needsInstructionReview: pending,
    });
    expect(JSON.stringify(sent)).not.toMatch(/Private preparation|specialInstructions|instructionChanged|instructionAcknowledged/);
    expect(order.specialInstructions).toBe('Private preparation change');
});
