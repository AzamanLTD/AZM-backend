// =============================================================================
// GET /api/trades/:id and POST /api/trades/dispute answer only the trade's
// buyer and vendor (and, for reading, an admin).
//
// Before: any signed-in user could read any trade by id, with the vendor's
// payout account details (vendorPaymentDetails), the whole chat and the
// buyer's payment proof, and could dispute (freeze) any trade.
// Now anyone else is answered 404 "Trade not found." and nothing changes.
// =============================================================================

jest.mock('../src/config/logger', () => ({ info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() }));
jest.mock('../utils/firebaseService', () => ({ sendPushNotification: jest.fn(async () => {}) }));

const ctrl = require('../controllers/tradeController');

const BUYER = 11;
const VENDOR = 12;
const STRANGER = 99;

const TRADE = {
    id: 7, userId: BUYER, vendorId: VENDOR, status: 'PAID', type: 'SELL',
    amountCrypto: 100, amountFiat: 1550, rate: 15.5, currency: 'GHS', crypto: 'USDT',
    paymentMethod: 'MoMo', proofUrl: 'https://cdn/proof.png', createdAt: new Date(), expiresAt: new Date(),
    vendorPaymentDetails: { momoNumber: '0244000000', accountName: 'Kofi' },
    vendor: { id: VENDOR, username: 'vendor', paymentDetails: null },
    user: { id: BUYER, username: 'buyer' },
};

function prismaStub() {
    return {
        trade: {
            findUnique: jest.fn(async ({ where }) => (where.id === 7 ? { ...TRADE } : null)),
            update: jest.fn(async () => ({ ...TRADE, status: 'DISPUTED', vendor: { fcmToken: null }, user: { fcmToken: null } })),
        },
        conversation: { findUnique: jest.fn(async () => ({ messages: [{ id: 'm1', content: 'number is 0244...' }] })) },
    };
}

const call = async (handler, { user, params = {}, body = {} }, prisma = prismaStub()) => {
    const io = { to: () => ({ emit: () => {} }), emit: jest.fn() };
    const app = { get: (k) => ({ prisma, socketio: io, io }[k]) };
    let status = null; let json = null;
    await handler({ app, user, params, body, query: {} }, {
        status(c) { status = c; return this; },
        json(b) { json = b; return this; },
    });
    return { status, json, prisma };
};

describe('GET /api/trades/:id', () => {
    test('a user who is not on the trade gets 404 and no payout details', async () => {
        const out = await call(ctrl.getTradeDetails, { user: { id: STRANGER, role: 'USER' }, params: { id: '7' } });
        expect(out.status).toBe(404);
        expect(JSON.stringify(out.json)).not.toMatch(/0244000000|proof\.png|vendorPaymentDetails/);
    });

    test.each([['buyer', BUYER, 'USER'], ['vendor', VENDOR, 'VENDOR'], ['admin', 1, 'ADMIN']])('the %s is answered', async (_who, id, role) => {
        const out = await call(ctrl.getTradeDetails, { user: { id, role }, params: { id: '7' } });
        expect(out.status).toBe(200);
        expect(out.json.id).toBe(7);
    });
});

describe('POST /api/trades/dispute', () => {
    test('a user who is not on the trade cannot dispute it, and the trade is not changed', async () => {
        const out = await call(ctrl.disputeTrade, { user: { id: STRANGER, role: 'USER' }, body: { tradeId: 7, reason: 'x' } });
        expect(out.status).toBe(404);
        expect(out.prisma.trade.update).not.toHaveBeenCalled();
    });

    test('an admin is not a party: disputes are raised by the buyer or vendor', async () => {
        const out = await call(ctrl.disputeTrade, { user: { id: 1, role: 'ADMIN' }, body: { tradeId: 7, reason: 'x' } });
        expect(out.status).toBe(404);
        expect(out.prisma.trade.update).not.toHaveBeenCalled();
    });

    test('the buyer can dispute', async () => {
        const out = await call(ctrl.disputeTrade, { user: { id: BUYER, role: 'USER' }, body: { tradeId: 7, reason: 'not paid' } });
        expect(out.prisma.trade.update).toHaveBeenCalledWith(expect.objectContaining({ where: { id: 7 }, data: { status: 'DISPUTED' } }));
        expect(out.status).not.toBe(404);
    });
});
