/**
 * What stops a deletion. Each money or obligation that is open must block, each
 * that is finished must not, and a status the code has never heard of must block
 * (a status is listed by what is finished, never by what is open).
 */
const { person, createStore } = require('../test-support/accountDeletionFixtures');
const { computeBlockers, FINISHED } = require('../services/accountDeletion/blockers');

const U = 10;
const codes = async (seed, user = person(U)) => (await computeBlockers(createStore({ user: [user, person(11)], ...seed }), U)).map((b) => b.code);

describe('a clean account', () => {
    test('has no blockers', async () => {
        expect(await codes({})).toEqual([]);
    });
});

describe('money held blocks, with exact amounts', () => {
    test.each([
        ['availableBalance', '0.00000001'],
        ['vendorUnallocatedBalance', '5'],
        ['nativeGhsBalance', '12.50'],
    ])('%s above zero is a WALLET_BALANCE blocker', async (col, amount) => {
        const prisma = createStore({ user: [person(U, { [col]: amount })] });
        const list = await computeBlockers(prisma, U);
        expect(list.map((b) => b.code)).toEqual(['WALLET_BALANCE']);
        expect(Object.values(list[0].detail)).toContain(String(amount));
    });

    test('a balance in another currency wallet blocks', async () => {
        expect(await codes({ currencyWallet: [{ id: 'w', userId: U, currency: 'NGN', balance: '1' }] })).toEqual(['WALLET_BALANCE']);
        expect(await codes({ currencyWallet: [{ id: 'w', userId: U, currency: 'NGN', balance: '0' }] })).toEqual([]);
    });

    test('money locked in escrow, or an escrow that is not finished, blocks; a draft and a settled escrow do not', async () => {
        expect(await codes({}, person(U, { escrowLockedBalance: '2' }))).toEqual(['ESCROW_HELD']);
        expect(await codes({}, person(U, { disputeEscrowBalance: '2' }))).toEqual(['ESCROW_HELD']);
        expect(await codes({ smartEscrow: [{ id: 'e', payerId: 11, payeeId: U, status: 'FUNDED' }] })).toEqual(['ESCROW_HELD']);
        expect(await codes({ smartEscrow: [{ id: 'e', payerId: U, payeeId: 11, status: 'DISPUTED' }] })).toEqual(['ESCROW_HELD']);
        for (const status of FINISHED.escrow) expect(await codes({ smartEscrow: [{ id: 'e', payerId: U, payeeId: 11, status }] })).toEqual([]);
    });
});

describe('open things block, finished things do not', () => {
    const cases = [
        ['OPEN_TRADES', 'trade', (status) => ({ id: 1, userId: 11, vendorId: U, status }), 'trade', 'PAID'],
        ['OPEN_ORDERS', 'businessOrder', (status) => ({ id: 'o', customerId: U, businessProfileId: 'b', status }), 'order', 'AWAITING_PAYMENT'],
        ['OPEN_TABS', 'dineInTab', (status) => ({ id: 't', customerId: U, businessProfileId: 'b', status }), 'tab', 'OPEN'],
        ['ACTIVE_BOOKINGS', 'reservation', (status) => ({ id: 'r', customerId: U, businessProfileId: 'b', status }), 'reservation', 'CONFIRMED'],
        ['ACTIVE_BOOKINGS', 'transitBooking', (status) => ({ id: 'r', customerId: U, businessProfileId: 'b', status }), 'transit', 'IN_PROGRESS'],
        ['PENDING_WITHDRAWALS', 'withdrawal', (status) => ({ id: 1, userId: U, status }), 'withdrawal', 'PENDING'],
        ['UNSETTLED_PAYOUTS', 'susuCycle', (status) => ({ id: 'c', payoutUserId: U, status }), 'susuCycle', 'COLLECTING'],
        ['UNSETTLED_PAYOUTS', 'payrollRecord', (status) => ({ id: 'p', userId: U, status }), 'payroll', 'PENDING'],
        ['ACTIVE_SUSU', 'susuMember', (status) => ({ id: 'm', userId: U, status }), 'susuMember', 'ACTIVE'],
        ['PENDING_TRANSFERS', 'peerTransfer', (status) => ({ id: 'x', senderId: 11, receiverId: U, status }), 'peerTransfer', 'PENDING'],
        ['UNPAID_INVOICES', 'businessInvoice', (status) => ({ id: 'i', customerId: U, status }), 'invoice', 'SENT'],
        ['SAVINGS_BALANCE', 'vault', (status) => ({ id: 'v', userId: U, status }), 'vault', 'ACTIVE'],
        ['AZM_STAKED', 'azmStake', (status) => ({ id: 's', userId: U, status }), 'stake', 'UNSTAKING'],
        ['OPEN_EXCHANGE_ORDERS', 'orderBookOrder', (status) => ({ id: 'q', userId: U, status }), 'exchangeOrder', 'PARTIALLY_FILLED'],
    ];

    test.each(cases)('%s: %s', async (code, table, row, finishedKey, openStatus) => {
        expect(await codes({ [table]: [row(openStatus)] })).toEqual([code]);
        expect(await codes({ [table]: [row('A_STATUS_ADDED_NEXT_YEAR')] })).toEqual([code]); // unknown means not finished
        for (const status of FINISHED[finishedKey]) expect(await codes({ [table]: [row(status)] })).toEqual([]);
    });

    test('someone else\'s open items never block this person', async () => {
        expect(await codes({
            trade: [{ id: 1, userId: 11, vendorId: 11, status: 'PAID' }],
            withdrawal: [{ id: 1, userId: 11, status: 'PENDING' }],
            businessOrder: [{ id: 'o', customerId: 11, businessProfileId: 'b', status: 'PAID' }],
        })).toEqual([]);
    });

    test('a savings goal blocks only while it holds money', async () => {
        expect(await codes({ savingsGoal: [{ id: 'g', userId: U, status: 'ACTIVE', currentAmountGhs: '10' }] })).toEqual(['SAVINGS_BALANCE']);
        expect(await codes({ savingsGoal: [{ id: 'g', userId: U, status: 'ACTIVE', currentAmountGhs: '0' }] })).toEqual([]);
    });
});

describe('who may use this route', () => {
    test('a staff account and a restricted account are blocked', async () => {
        expect(await codes({}, person(U, { role: 'ADMIN' }))).toEqual(['STAFF_ACCOUNT']);
        expect(await codes({}, person(U, { banStatus: 'BANNED_1W' }))).toEqual(['ACCOUNT_RESTRICTED']);
    });
});

describe('a business the person owns', () => {
    const owned = (extra = {}) => ({ businessProfile: [{ id: 'b1', userId: U, stakeBalance: '0', ...extra }] });

    test('an owner with nothing open is not blocked', async () => {
        expect(await codes(owned())).toEqual([]);
    });

    test.each([
        ['an open order', { businessOrder: [{ id: 'o', customerId: 11, businessProfileId: 'b1', status: 'PAID' }] }, 'orders'],
        ['an open stay', { reservation: [{ id: 'r', customerId: 11, businessProfileId: 'b1', status: 'CONFIRMED' }] }, 'stays'],
        ['an open ride', { transitBooking: [{ id: 'r', customerId: 11, businessProfileId: 'b1', status: 'PENDING' }] }, 'rides'],
        ['an open tab', { dineInTab: [{ id: 't', customerId: 11, businessProfileId: 'b1', status: 'OPEN' }] }, 'tabs'],
        ['an unfinished payout', { businessPayoutRequest: [{ id: 'p', businessProfileId: 'b1', status: 'REQUESTED' }] }, 'payouts'],
    ])('%s blocks', async (_label, rows, key) => {
        const list = await computeBlockers(createStore({ user: [person(U), person(11)], ...owned(), ...rows }), U);
        expect(list.map((b) => b.code)).toEqual(['BUSINESS_OBLIGATIONS']);
        expect(list[0].detail[key]).toBe(1);
    });

    test('money held in the business stake blocks', async () => {
        expect(await codes(owned({ stakeBalance: '100' }))).toEqual(['BUSINESS_OBLIGATIONS']);
    });

    test('another business\'s open orders do not', async () => {
        expect(await codes({ ...owned(), businessOrder: [{ id: 'o', customerId: 11, businessProfileId: 'other', status: 'PAID' }] })).toEqual([]);
    });
});

describe('failing closed', () => {
    test('a check that cannot run throws, so the caller never reads it as clear', async () => {
        const prisma = createStore({ user: [person(U)] });
        prisma.withdrawal.count = async () => { throw new Error('database down'); };
        await expect(computeBlockers(prisma, U)).rejects.toThrow('database down');
    });

    test('an account that does not exist throws', async () => {
        await expect(computeBlockers(createStore({ user: [] }), U)).rejects.toThrow('ACCOUNT_NOT_FOUND');
    });

    test('every blocker has a stable code and a message a person can read', async () => {
        const prisma = createStore({ user: [person(U, { availableBalance: '1', role: 'ADMIN' })], withdrawal: [{ id: 1, userId: U, status: 'PENDING' }] });
        for (const b of await computeBlockers(prisma, U)) {
            expect(b.code).toMatch(/^[A-Z_]+$/);
            expect(b.message.length).toBeGreaterThan(10);
        }
    });
});
