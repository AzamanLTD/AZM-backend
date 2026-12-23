// =============================================================================
// Trade answers name the buyer and vendor as { id, username } only.
//
// POST /api/trades/accept (and /initiate) read both parties with fcmToken for
// push notifications and sent the rows back, so the vendor received the
// buyer's device push token (and the buyer the vendor's). The rows are still
// read with the token; the answer carries { id, username }.
// =============================================================================

jest.mock('../src/config/logger', () => ({ info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() }));
jest.mock('../utils/firebaseService', () => ({ sendPushNotification: jest.fn(async () => {}) }));
jest.mock('../middleware/requireActionStepUp', () => ({
    requireConsumedStepUp: jest.fn(async () => {}),
    isStepUpRejection: () => false,
    respondStepUpRejected: jest.fn(),
}));
jest.mock('../services/ledgerService', () => ({ post: jest.fn(async () => ({})) }));

const ctrl = require('../controllers/tradeController');

const BUYER = { id: 11, username: 'buyer', fcmToken: 'buyer-device-token' };
const VENDOR = { id: 12, username: 'vendor', fcmToken: 'vendor-device-token' };

function prismaStub() {
    const trade = { id: 7, userId: 11, vendorId: 12, status: 'PENDING', type: 'BUY', amountCrypto: 10, selectedTimeframe: 15 };
    const tx = {
        trade: {
            findUnique: jest.fn(async () => ({ ...trade, user: BUYER, vendor: VENDOR })),
            update: jest.fn(async ({ data }) => ({ ...trade, ...data, user: BUYER, vendor: VENDOR })),
        },
        user: {
            findUnique: jest.fn(async () => ({ id: 11, availableBalance: 100 })),
            updateMany: jest.fn(async () => ({ count: 1 })),
        },
    };
    return { ...tx, $transaction: jest.fn(async (fn) => fn(tx)) };
}

test('accepting a trade does not send the buyer\'s push token to the vendor', async () => {
    const prisma = prismaStub();
    const io = { to: () => ({ emit: () => {} }) };
    let status = null; let body = null;
    await ctrl.acceptTrade({
        app: { get: (k) => ({ prisma, socketio: io }[k]) },
        user: { id: 12 },
        body: { tradeId: 7 },
        headers: {},
    }, { status(c) { status = c; return this; }, json(b) { body = b; return this; } });

    expect(status).toBe(200);
    expect(JSON.stringify(body)).not.toMatch(/fcmToken|device-token/);
    expect(body.trade.user).toEqual({ id: 11, username: 'buyer' });
    expect(body.trade.vendor).toEqual({ id: 12, username: 'vendor' });
    expect(body.trade.status).toBe('PENDING_PAYMENT');
});
