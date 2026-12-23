// =============================================================================
// Every caller of the cedi funding transactions answers a KYC_LIMIT_EXCEEDED
// (or a hard KYC refusal) raised inside the transaction as a 4xx with its code,
// never as a 500: nothing moved, and a 4xx lets the idempotency claim be
// released for a retry after verification. Callers of fundGhsEscrowTx / the
// booking funding / settleShare: escrow fund, wallet-paid reservation (stay),
// wallet-paid transit booking, shared-bill pay; store orders and counter sales
// fund only through escrow fund and bookSeats, so they are the same callers.
// =============================================================================
'use strict';

jest.mock('../src/config/logger', () => ({ info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() }));

const { KycLimitError } = require('../services/kycLimitService');

const limitError = () => new KycLimitError('KYC_LIMIT_EXCEEDED', 'Over the limit.', {
    detail: { kycStatus: 'UNVERIFIED', requiredFor: 'pay', currency: 'GHS', reason: 'ROLLING_30_DAY', cap: '1000.00', used: '900.00', remaining: '100.00', kycUrl: 'azaman://kyc' },
});
const mkRes = () => ({ statusCode: 200, locals: {}, status(c) { this.statusCode = c; return this; }, json(b) { this.body = b; return this; } });
const expectRefusal = (res, code = 'KYC_LIMIT_EXCEEDED') => {
    expect(res.statusCode).toBe(403);
    expect(res.body).toMatchObject({ success: false, code });
};

test('POST /escrow/fund', async () => {
    const escrowService = require('../services/escrowService');
    jest.spyOn(escrowService, 'fundEscrow').mockRejectedValue(limitError());
    const { fundEscrow } = require('../controllers/escrowController');
    const prisma = { smartEscrow: { findUnique: async () => ({ id: 'e1', payerId: 7, payeeId: 8, ticket: {} }) } };
    const res = mkRes();
    await fundEscrow({ body: { escrowId: 'e1' }, user: { id: 7 }, app: { get: (k) => (k === 'prisma' ? prisma : null) } }, res);
    expectRefusal(res);
    expect(res.body).toMatchObject({ cap: '1000.00', remaining: '100.00', kycUrl: expect.any(String) });
    escrowService.fundEscrow.mockRestore();
});

test('POST /marketplace/transit/trips/:id/book (wallet pay)', async () => {
    const transit = require('../services/transitBookingService');
    jest.spyOn(transit, 'bookSeats').mockRejectedValue(limitError());
    const { bookTripSeats } = require('../controllers/marketplaceController');
    const res = mkRes();
    await bookTripSeats({ params: { id: 't1' }, body: { seatIds: ['1A'], payWith: 'WALLET' }, user: { id: 7 }, app: { get: () => ({}) } }, res);
    expectRefusal(res);
    expect(res.body.remaining).toBe('100.00');
    transit.bookSeats.mockRestore();
});

test('POST /marketplace/business/:bizId/reservations (wallet-paid stay)', async () => {
    const stay = require('../services/stayPaymentService');
    jest.spyOn(stay, 'bookPaidStay').mockRejectedValue(limitError());
    const { createHotelReservation } = require('../controllers/hotelMarketplaceController');
    const res = mkRes();
    await createHotelReservation({ params: { bizId: 'b1' }, body: { payWith: 'WALLET', roomId: 'r1' }, user: { id: 7 }, app: { get: () => ({}) }, headers: {}, get: () => undefined }, res);
    expectRefusal(res);
    expect(res.body.remaining).toBe('100.00');
    stay.bookPaidStay.mockRestore();
});

test('shared-bill pay and pay-the-rest', async () => {
    const bills = require('../services/sharedBillService');
    jest.spyOn(bills, 'payMyShare').mockRejectedValue(limitError());
    jest.spyOn(bills, 'payRest').mockRejectedValue(limitError());
    const ctrl = require('../controllers/sharedBillController');
    for (const fn of [ctrl.payMyShare, ctrl.payRest]) {
        const res = mkRes();
        await fn({ params: { tabId: 't1' }, body: {}, user: { id: 7 }, app: { get: () => ({}) } }, res);
        expectRefusal(res);
        expect(res.body.used).toBe('900.00');
    }
});

test('a hard KYC refusal raised inside the transaction (USDC, rejected) is a 403 too', async () => {
    const bills = require('../services/sharedBillService');
    bills.payMyShare.mockRejectedValue(new KycLimitError('KYC_REJECTED', 'Rejected.', { detail: { kycStatus: 'REJECTED', requiredFor: 'pay' } }));
    const ctrl = require('../controllers/sharedBillController');
    const res = mkRes();
    await ctrl.payMyShare({ params: { tabId: 't1' }, body: {}, user: { id: 7 }, app: { get: () => ({}) } }, res);
    expectRefusal(res, 'KYC_REJECTED');
});
