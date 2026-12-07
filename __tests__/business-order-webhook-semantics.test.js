jest.mock('../services/webhookEmitter', () => ({
    emitWebhookEvent: jest.fn(),
}));

const { emitWebhookEvent } = require('../services/webhookEmitter');
const {
    markDelivered,
    updateOrderStatusFromEscrow,
} = require('../services/businessOrderService');

const makeOrder = (overrides = {}) => ({
    id: 'order-1',
    orderRef: 'ORD-TEST-01',
    businessProfileId: 'business-1',
    customerId: 'customer-1',
    amountUsdc: 25,
    status: 'DELIVERED',
    completedAt: null,
    cancelledAt: null,
    ...overrides,
});

const exactKeys = (value) => Object.keys(value).sort();

describe('business order webhook semantics', () => {
    beforeEach(() => {
        jest.clearAllMocks();
    });

    test('markDelivered emits order.delivered with the exact committed payload', async () => {
        const order = makeOrder();
        let deliveryCommitted = false;
        emitWebhookEvent.mockImplementation((businessProfileId, event, payload) => {
            expect(deliveryCommitted).toBe(true);
            expect(businessProfileId).toBe('business-1');
            expect(event).toBe('order.delivered');
            expect(exactKeys(payload)).toEqual([
                'amount',
                'currency',
                'orderId',
                'orderRef',
                'status',
            ]);
        });
        const prisma = {
            businessOrder: {
                updateMany: jest.fn(async () => {
                    deliveryCommitted = true;
                    return { count: 1 };
                }),
                findUnique: jest.fn().mockResolvedValue(order),
            },
        };

        await markDelivered(prisma, {
            orderId: order.id,
            businessProfileId: order.businessProfileId,
            deliveryNotes: 'left with customer',
        });

        expect(emitWebhookEvent).toHaveBeenCalledTimes(1);
        expect(emitWebhookEvent).toHaveBeenCalledWith(
            'business-1',
            'order.delivered',
            {
                orderId: 'order-1',
                orderRef: 'ORD-TEST-01',
                amount: 25,
                currency: 'USDC',
                status: 'DELIVERED',
            },
        );
    });

    test('markDelivered does not emit when the PAID claim fails', async () => {
        const prisma = {
            businessOrder: {
                updateMany: jest.fn().mockResolvedValue({ count: 0 }),
                findUnique: jest.fn().mockResolvedValue({
                    businessProfileId: 'business-1',
                    status: 'DELIVERED',
                }),
            },
        };

        await expect(markDelivered(prisma, {
            orderId: 'order-1',
            businessProfileId: 'business-1',
        })).rejects.toThrow('PAID status');

        expect(emitWebhookEvent).not.toHaveBeenCalled();
    });

    test('escrow-driven completion emits order.completed with the exact committed payload', async () => {
        const order = makeOrder({ status: 'DELIVERED', amountUsdc: 40 });
        const updated = makeOrder({ status: 'COMPLETED', amountUsdc: 40, completedAt: new Date() });
        let completionCommitted = false;
        emitWebhookEvent.mockImplementation((businessProfileId, event, payload) => {
            expect(completionCommitted).toBe(true);
            expect(businessProfileId).toBe('business-1');
            expect(event).toBe('order.completed');
            expect(exactKeys(payload)).toEqual([
                'amount',
                'currency',
                'orderId',
                'orderRef',
                'status',
            ]);
        });
        const prisma = {
            businessOrder: {
                findFirst: jest.fn().mockResolvedValue(order),
                updateMany: jest.fn(async () => {
                    completionCommitted = true;
                    return { count: 1 };
                }),
                findUnique: jest.fn().mockResolvedValue(updated),
            },
        };

        await updateOrderStatusFromEscrow(prisma, 'escrow-1', 'SETTLED');

        expect(emitWebhookEvent).toHaveBeenCalledTimes(1);
        expect(emitWebhookEvent).toHaveBeenCalledWith(
            'business-1',
            'order.completed',
            {
                orderId: 'order-1',
                orderRef: 'ORD-TEST-01',
                amount: 40,
                currency: 'USDC',
                status: 'COMPLETED',
            },
        );
    });

    test('escrow-driven completion does not emit when another transition wins the conditional claim', async () => {
        const order = makeOrder({ status: 'DELIVERED' });
        const prisma = {
            businessOrder: {
                findFirst: jest.fn().mockResolvedValue(order),
                updateMany: jest.fn().mockResolvedValue({ count: 0 }),
                findUnique: jest.fn().mockResolvedValue({
                    id: 'order-1',
                    status: 'COMPLETED',
                    completedAt: new Date(),
                    cancelledAt: null,
                }),
            },
        };

        await updateOrderStatusFromEscrow(prisma, 'escrow-1', 'SETTLED');

        expect(emitWebhookEvent).not.toHaveBeenCalled();
    });
    describe("the money fields follow the order's own currency", () => {
        // Earlier tests install assertion implementations; start clean.
        beforeEach(() => emitWebhookEvent.mockReset());

        const deliveredPrisma = (order) => ({
            businessOrder: {
                updateMany: jest.fn().mockResolvedValue({ count: 1 }),
                findUnique: jest.fn().mockResolvedValue(order),
            },
        });
        const deliver = (order) => markDelivered(deliveredPrisma(order), {
            orderId: order.id,
            businessProfileId: order.businessProfileId,
        });

        test('a GHS order reports its cedi amount, never the 0 of its empty USDC column', async () => {
            await deliver(makeOrder({ currency: 'GHS', amountUsdc: null, amountGhs: '120.50' }));

            expect(emitWebhookEvent).toHaveBeenCalledWith('business-1', 'order.delivered', {
                orderId: 'order-1',
                orderRef: 'ORD-TEST-01',
                currency: 'GHS',
                amount: 120.5,
                amountGhs: '120.50',
                status: 'DELIVERED',
            });
        });

        test('a GHS amount held as a Prisma Decimal is reported at its exact 2dp', async () => {
            const { Prisma } = require('@prisma/client');
            await deliver(makeOrder({ currency: 'GHS', amountUsdc: null, amountGhs: new Prisma.Decimal('7') }));

            const payload = emitWebhookEvent.mock.calls[0][2];
            expect(payload).toMatchObject({ currency: 'GHS', amount: 7, amountGhs: '7.00' });
        });

        test('an explicitly tagged USDC order keeps the historical payload plus its currency', async () => {
            await deliver(makeOrder({ currency: 'USDC', amountUsdc: 12.5, amountGhs: null }));

            expect(emitWebhookEvent.mock.calls[0][2]).toEqual({
                orderId: 'order-1',
                orderRef: 'ORD-TEST-01',
                amount: 12.5,
                currency: 'USDC',
                status: 'DELIVERED',
            });
        });

        test('a legacy untagged order is reported as USDC', async () => {
            await deliver(makeOrder({ currency: null, amountUsdc: 3, amountGhs: null }));

            expect(emitWebhookEvent.mock.calls[0][2]).toMatchObject({ amount: 3, currency: 'USDC' });
        });

        test('an order whose money cannot be read reports no amount rather than 0', async () => {
            await deliver(makeOrder({ currency: 'GHS', amountUsdc: null, amountGhs: null }));

            const payload = emitWebhookEvent.mock.calls[0][2];
            expect(payload.amount).toBeNull();
            expect(payload.currency).toBe('GHS');
        });

        test('escrow-driven completion of a GHS order reports its cedi amount', async () => {
            const ghs = { currency: 'GHS', amountUsdc: null, amountGhs: '64.00' };
            const prisma = {
                businessOrder: {
                    findFirst: jest.fn().mockResolvedValue(makeOrder({ status: 'DELIVERED', ...ghs })),
                    updateMany: jest.fn().mockResolvedValue({ count: 1 }),
                    findUnique: jest.fn().mockResolvedValue(makeOrder({ status: 'COMPLETED', completedAt: new Date(), ...ghs })),
                },
            };

            await updateOrderStatusFromEscrow(prisma, 'escrow-1', 'SETTLED');

            expect(prisma.businessOrder.findFirst.mock.calls[0][0].select).toMatchObject({ currency: true, amountGhs: true });
            expect(emitWebhookEvent).toHaveBeenCalledWith('business-1', 'order.completed', {
                orderId: 'order-1',
                orderRef: 'ORD-TEST-01',
                currency: 'GHS',
                amount: 64,
                amountGhs: '64.00',
                status: 'COMPLETED',
            });
        });
    });
});
