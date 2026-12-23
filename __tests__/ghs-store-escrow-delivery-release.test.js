// =============================================================================
// Cedi store checkout, phase 1 — the 72-hour release after hand-over pays a
// cedi order's escrow to the merchant's cedi wallet, through the REAL
// businessOrderService sweep and the REAL escrow and ledger services (the same
// path a USDC order takes; only the money leg differs).
// =============================================================================
'use strict';

jest.mock('../src/config/logger', () => ({ info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() }));
jest.mock('../services/webhookEmitter', () => ({ emitWebhookEvent: jest.fn(async () => undefined) }));
jest.mock('../services/bizNotificationService', () => ({ notifyOrderEvent: jest.fn(async () => ({})) }));

const { makeDb, D } = require('./helpers/ghsEscrowPrismaFake');
const ledger = require('../services/ledgerService');
const escrowService = require('../services/escrowService');
const businessOrderService = require('../services/businessOrderService');
const { ghsWalletReconciliation, ghsEscrowHoldReconciliation, GHS_WALLET_CODE } = require('../src/services/nativeGhsWalletService');

// Let the post-commit hooks (setImmediate) finish before the next test and
// before the environment is torn down.
afterEach(async () => { for (let i = 0; i < 5; i += 1) await new Promise((r) => setImmediate(r)); });

const BUYER = 10;
const MERCHANT = 20;
const HOUR = 60 * 60 * 1000;

async function world() {
    const db = makeDb({
        user: [
            { id: BUYER, nativeGhsBalance: D(0), availableBalance: D(0), banStatus: 'ACTIVE' },
            { id: MERCHANT, nativeGhsBalance: D(0), availableBalance: D(0), banStatus: 'ACTIVE' },
        ],
        globalSettings: [{ id: 1, nativeGhsPurchaseEnabled: true, smartEscrowFeePct: D('0.005'), escrowDraftExpiryHours: 24, escrowFundedExpiryDays: 30 }],
        ticket: [{ id: 'tk-1', creatorId: BUYER, counterpartyId: MERCHANT }],
        businessProfile: [{ id: 'bp-1', userId: MERCHANT, isSuspended: false }],
    });
    await db.$transaction(async (tx) => {
        await tx.user.update({ where: { id: BUYER }, data: { nativeGhsBalance: { increment: D('50.00') } } });
        await ledger.post(tx, {
            idempotencyKey: 'test:seed', entryType: 'DEPOSIT', description: 'seed', userId: BUYER,
            lines: [{ account: 'fiat:momo:ghs', debit: '50.00' }, { account: GHS_WALLET_CODE(BUYER), credit: '50.00' }],
        });
    });
    const escrow = await escrowService.createGhsEscrow(db, { ticketId: 'tk-1', payerId: BUYER, payeeId: MERCHANT, amountGhs: '25.00' });
    await escrowService.fundEscrow(db, { escrowId: escrow.id, payerId: BUYER });
    const deliveredAt = new Date(Date.now() - 73 * HOUR);
    escrow.fundedAt = deliveredAt;
    db.smartEscrow.rows[0].fundedAt = new Date(Date.now() - 74 * HOUR);
    db.businessOrder.rows.push({
        id: 'o-1', orderRef: 'ORD-1', status: 'DELIVERED', deliveredAt, escrowId: escrow.id, businessProfileId: 'bp-1',
        currency: 'GHS', amountGhs: D('25.00'), amountUsdc: null, customerId: BUYER,
    });
    return { db, escrow };
}

test('a delivered cedi order is released to the merchant cedi wallet after 72 hours', async () => {
    const { db, escrow } = await world();
    const out = await businessOrderService.releaseDeliveredOrders(db, { now: Date.now() });
    expect(out).toEqual(expect.objectContaining({ released: 1, failed: 0 }));
    expect(db.smartEscrow.rows[0].status).toBe('SETTLED');
    expect(db.businessOrder.rows[0].status).toBe('COMPLETED');
    expect(D(db.user.rows[1].nativeGhsBalance).toFixed(2)).toBe('25.00');
    expect(D(db.user.rows[1].availableBalance).toFixed(2)).toBe('0.00'); // no USDC to the merchant
    expect(D((await ledger.accountBalance(db, `ghs:escrow:escrow-${escrow.id}:locked`)).balance).toFixed(2)).toBe('0.00');
    for (const id of [BUYER, MERCHANT]) expect((await ghsWalletReconciliation({ db, userId: id })).reconciled).toBe(true);
    expect((await ghsEscrowHoldReconciliation({ db })).reconciled).toBe(true);
});

test('inside the 72 hours nothing is released', async () => {
    const { db } = await world();
    db.businessOrder.rows[0].deliveredAt = new Date(Date.now() - 10 * HOUR);
    const out = await businessOrderService.releaseDeliveredOrders(db, { now: Date.now() });
    expect(out.released).toBe(0);
    expect(db.smartEscrow.rows[0].status).toBe('FUNDED');
    expect(D(db.user.rows[1].nativeGhsBalance).toFixed(2)).toBe('0.00');
});
