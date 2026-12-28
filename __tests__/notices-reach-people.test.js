// Notices that were stored, or not even stored, but never reached the person:
// an order's progress, a trip leaving soon, a new review. And the owner check
// that refused every business its own story numbers. No database.

const NotificationService = require('../services/notificationService');
const tracking = require('../controllers/orderTrackingController');
const { sweepTransitReminders } = require('../workers/transitReminderWorker');
const { getBusinessStoryAnalytics } = require('../services/storyHighlightService');

const reply = () => ({ status: jest.fn().mockReturnThis(), json: jest.fn().mockReturnThis() });

describe('an order update', () => {
    const update = async (notificationService, body = { status: 'OUT_FOR_DELIVERY' }) => {
        const orderTracking = {
            upsert: jest.fn().mockResolvedValue({ timeline: [] }),
            update: jest.fn(({ data }) => Promise.resolve(data)),
        };
        const tx = {
            $queryRaw: jest.fn().mockResolvedValue([{}]),
            $queryRawUnsafe: jest.fn().mockResolvedValue([{ locked: 1 }]),
            orderTracking,
        };
        const owner = { id: 'biz-1', userId: 1 };
        const prisma = {
            $transaction: jest.fn((run) => run(tx)),
            businessOrder: {
                findUnique: jest.fn().mockResolvedValue({
                    businessProfileId: 'biz-1', customerId: 40, status: 'PAID', orderRef: 'ORD-9F2A1B',
                }),
            },
            businessProfile: {
                findUnique: jest.fn().mockResolvedValue(owner),
                findFirst: jest.fn().mockResolvedValue(owner),
            },
            businessEmployee: { findFirst: jest.fn().mockResolvedValue(null) },
            orderTracking,
        };
        const res = reply();
        await tracking.updateStatus({
            params: { orderId: 'order-1' }, user: { id: 1 }, body,
            app: { get: (key) => ({ prisma, notificationService })[key] },
        }, res);
        return res;
    };

    // The real service, so a method it does not have fails here.
    const realService = () => {
        const service = new NotificationService({}, null);
        service.sendNotification = jest.spyOn(service, 'sendNotification').mockResolvedValue({ id: 'n1' });
        return service;
    };

    test('tells the customer in words and opens that order', async () => {
        const service = realService();
        const res = await update(service);
        expect(res.status).not.toHaveBeenCalled();
        expect(res.json).toHaveBeenCalledWith(expect.objectContaining({ success: true }));
        expect(service.sendNotification).toHaveBeenCalledWith(expect.objectContaining({
            userId: 40,
            body: 'Your order is on its way.',
            actionPayload: expect.objectContaining({ action: 'OPEN_ORDER', orderId: 'order-1', orderRef: 'ORD-9F2A1B' }),
        }));
    });

    test('uses the note of the business when there is one, and never shows a raw code', async () => {
        const service = realService();
        await update(service, { status: 'READY', note: 'Come to the side door.' });
        await update(service, { status: 'SOMETHING_NEW' });
        const bodies = service.sendNotification.mock.calls.map(([n]) => n.body);
        expect(bodies).toEqual(['Come to the side door.', 'There is news about your order.']);
    });

    test('is still a success when the notice fails', async () => {
        const service = realService();
        service.sendNotification.mockRejectedValue(new Error('down'));
        const res = await update(service);
        expect(res.json).toHaveBeenCalledWith(expect.objectContaining({ success: true }));
    });
});

describe('a trip leaving soon', () => {
    const booking = {
        id: 'b1', tripId: 't1', customerId: 40, seats: [{ seatId: '3A' }],
        trip: { routeName: 'Accra to Kumasi', origin: 'Accra', destination: 'Kumasi', departureAt: new Date(), vehicle: { type: 'BUS' } },
    };
    const db = (claims) => {
        const tx = {
            transitBooking: { updateMany: jest.fn().mockResolvedValue({ count: claims }) },
            notification: { create: jest.fn(({ data }) => Promise.resolve({ id: 'n1', ...data })) },
        };
        return { transitBooking: { findMany: jest.fn().mockResolvedValue([booking]) }, $transaction: (run) => run(tx) };
    };

    test('is sent to the phone once it is stored', async () => {
        const announce = jest.fn().mockResolvedValue();
        const result = await sweepTransitReminders(db(1), { notificationService: { announce } });
        expect(result).toEqual({ processed: 1, sent: 1, errors: 0 });
        expect(announce).toHaveBeenCalledWith(expect.objectContaining({ id: 'n1', userId: 40 }));
    });

    test('is not sent by the sweep that lost the claim', async () => {
        const announce = jest.fn();
        const result = await sweepTransitReminders(db(0), { notificationService: { announce } });
        expect(result.sent).toBe(0);
        expect(announce).not.toHaveBeenCalled();
    });

    test('counts as sent when only the push failed', async () => {
        const announce = jest.fn().mockRejectedValue(new Error('down'));
        const result = await sweepTransitReminders(db(1), { notificationService: { announce } });
        expect(result).toEqual({ processed: 1, sent: 1, errors: 0 });
    });
});

test('a stored notice is announced live to its own member', async () => {
    const emit = jest.fn();
    const io = { to: jest.fn(() => ({ emit })), in: () => ({ allSockets: async () => new Set(['s1']) }) };
    await new NotificationService({}, io).announce({
        id: 'n1', userId: 40, title: 'New review', body: '5★ review from a customer.', actionPayload: {},
    });
    expect(io.to).toHaveBeenCalledWith('user_40');
    expect(emit).toHaveBeenCalledWith('new_notification', expect.objectContaining({ id: 'n1', userId: 40 }));
});

describe('the story numbers of a business', () => {
    const prisma = () => ({
        businessProfile: {
            // As the real client does: a column that does not exist is refused.
            findUnique: jest.fn(async ({ select }) => {
                if ('ownerId' in select) throw new Error('Unknown field ownerId');
                return { userId: 1 };
            }),
        },
        storyAnalytics: { findMany: jest.fn().mockResolvedValue([]) },
    });

    test('open for its owner', async () => {
        await expect(getBusinessStoryAnalytics(prisma(), { businessProfileId: 'biz-1', userId: 1 })).resolves.toBeDefined();
    });
    test('and for nobody else', async () => {
        await expect(getBusinessStoryAnalytics(prisma(), { businessProfileId: 'biz-1', userId: 2 })).rejects.toThrow('Not authorized');
    });
});
