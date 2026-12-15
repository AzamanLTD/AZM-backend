// services/accountDeletion/blockers.js
// =============================================================================
// What stops an account from being deleted. Money first: an account that holds
// money, is owed money, or is part of something unsettled is never erased,
// because erasing it would strand a balance or leave another person waiting on
// someone who no longer exists.
//
// computeBlockers(db, userId) reads only, and returns a list of
//   { code, message, count?, detail? }
// where code is one of constants.BLOCKER. An empty list means nothing stops the
// deletion. It is called twice: when the person asks (so they hear it at once),
// and again inside the erasure transaction (so a balance that arrived during the
// grace period stops it).
//
// RULES
//   - A status is listed by what is FINISHED, never by what is open. A status
//     added to the schema later therefore blocks until someone decides it is
//     finished, instead of letting the account through.
//   - A check that cannot run throws. The caller treats a throw as "blocked",
//     never as "clear".
//   - Amounts are exact decimal strings, never numbers.
// =============================================================================
'use strict';

const { BLOCKER } = require('./constants');

// What each status list below means: the states in which NOTHING is owed, held
// or waiting on anyone. Everything else blocks.
const FINISHED = Object.freeze({
    trade: ['COMPLETED', 'CANCELLED', 'AUTO_CANCELLED'],
    // DRAFT holds no money (nothing has been funded); the rest of these are settled.
    escrow: ['DRAFT', 'SETTLED', 'RELEASED', 'REFUNDED', 'EXPIRED'],
    order: ['COMPLETED', 'REFUNDED', 'CANCELLED'],
    tab: ['CLOSED', 'PAID', 'CANCELLED', 'VOID', 'VOIDED', 'SETTLED'],
    reservation: ['CHECKED_OUT', 'COMPLETED', 'CANCELLED_CUSTOMER', 'CANCELLED_BUSINESS', 'NO_SHOW'],
    transit: ['COMPLETED', 'CANCELLED', 'NO_SHOW'],
    withdrawal: ['COMPLETED', 'FAILED', 'REJECTED', 'CANCELLED'],
    susuMember: ['DEFAULTED', 'REMOVED'],
    susuCycle: ['PAID_OUT', 'DEFAULTED'],
    peerTransfer: ['COMPLETED', 'DECLINED', 'FAILED', 'INSUFFICIENT_FUNDS'],
    payroll: ['PROCESSED', 'FAILED'],
    payoutRequest: ['COMPLETED', 'FAILED'],
    stake: ['COMPLETED', 'SLASHED'],
    exchangeOrder: ['FILLED', 'CANCELLED'],
    vault: ['COMPLETED', 'BROKEN_EARLY', 'CANCELLED'],
    savingsGoal: ['COMPLETED', 'CANCELLED'],
    invoice: ['DRAFT', 'PAID', 'VOIDED'],
});

// Exact, never scientific: a Decimal prints 0.00000001 as 1e-8 with toString().
const text = (v) => (v === null || v === undefined ? null : (typeof v.toFixed === 'function' && typeof v !== 'number' ? v.toFixed() : String(v)));
const positive = (v) => v !== null && v !== undefined && Number(text(v)) > 0;

const notFinished = (finished) => ({ notIn: finished });

async function computeBlockers(db, userId) {
    const out = [];
    const add = (code, message, extra = {}) => out.push({ code, message, ...extra });

    const user = await db.user.findUnique({
        where: { id: userId },
        select: {
            role: true, banStatus: true,
            availableBalance: true, vendorUnallocatedBalance: true, escrowLockedBalance: true,
            disputeEscrowBalance: true, nativeGhsBalance: true,
        },
    });
    if (!user) throw new Error('ACCOUNT_NOT_FOUND');

    if (user.role === 'ADMIN') {
        add(BLOCKER.STAFF_ACCOUNT, 'Staff accounts are closed by an administrator, not from the app.');
    }
    if (user.banStatus && user.banStatus !== 'ACTIVE') {
        add(BLOCKER.ACCOUNT_RESTRICTED, 'An account that is restricted cannot be deleted until the restriction ends.');
    }

    // ── Money held ──────────────────────────────────────────────────────────
    const detail = {};
    if (positive(user.availableBalance)) detail.usdcAvailable = text(user.availableBalance);
    if (positive(user.vendorUnallocatedBalance)) detail.usdcUnallocated = text(user.vendorUnallocatedBalance);
    if (positive(user.nativeGhsBalance)) detail.cedis = text(user.nativeGhsBalance);
    const walletCount = await db.currencyWallet.count({ where: { userId, balance: { gt: 0 } } });
    if (walletCount > 0) detail.otherCurrencyWallets = walletCount;
    if (Object.keys(detail).length) {
        add(BLOCKER.WALLET_BALANCE, 'Your wallet still holds money. Withdraw or spend it first.', { detail });
    }

    const heldDetail = {};
    if (positive(user.escrowLockedBalance)) heldDetail.inEscrow = text(user.escrowLockedBalance);
    if (positive(user.disputeEscrowBalance)) heldDetail.inDispute = text(user.disputeEscrowBalance);
    const openEscrows = await db.smartEscrow.count({
        where: { status: notFinished(FINISHED.escrow), OR: [{ payerId: userId }, { payeeId: userId }] },
    });
    if (Object.keys(heldDetail).length || openEscrows > 0) {
        add(BLOCKER.ESCROW_HELD, 'Money is held in an escrow that is not finished.', { count: openEscrows, detail: heldDetail });
    }

    const count = async (model, where, code, message) => {
        const n = await db[model].count({ where });
        if (n > 0) add(code, message, { count: n });
    };

    // ── Open things the person is part of ───────────────────────────────────
    await count('trade', { status: notFinished(FINISHED.trade), OR: [{ userId }, { vendorId: userId }] },
        BLOCKER.OPEN_TRADES, 'You have a trade that is not finished.');
    await count('businessOrder', { customerId: userId, status: notFinished(FINISHED.order) },
        BLOCKER.OPEN_ORDERS, 'You have an order that is not finished.');
    await count('dineInTab', { customerId: userId, status: notFinished(FINISHED.tab) },
        BLOCKER.OPEN_TABS, 'You have a restaurant tab that is still open.');

    const reservations = await db.reservation.count({ where: { customerId: userId, status: notFinished(FINISHED.reservation) } });
    const rides = await db.transitBooking.count({ where: { customerId: userId, status: notFinished(FINISHED.transit) } });
    if (reservations + rides > 0) {
        add(BLOCKER.ACTIVE_BOOKINGS, 'You have a booking that is not finished.', { count: reservations + rides, detail: { stays: reservations, rides } });
    }

    await count('withdrawal', { userId, status: notFinished(FINISHED.withdrawal) },
        BLOCKER.PENDING_WITHDRAWALS, 'You have a withdrawal that is not finished.');

    const cycles = await db.susuCycle.count({ where: { payoutUserId: userId, status: notFinished(FINISHED.susuCycle) } });
    const payroll = await db.payrollRecord.count({ where: { userId, status: notFinished(FINISHED.payroll) } });
    if (cycles + payroll > 0) {
        add(BLOCKER.UNSETTLED_PAYOUTS, 'A payout to you has not been settled.', { count: cycles + payroll, detail: { susuPayouts: cycles, payroll } });
    }

    await count('susuMember', { userId, status: notFinished(FINISHED.susuMember) },
        BLOCKER.ACTIVE_SUSU, 'You are still in a Susu group. Leave it first.');
    await count('peerTransfer', { status: notFinished(FINISHED.peerTransfer), OR: [{ senderId: userId }, { receiverId: userId }] },
        BLOCKER.PENDING_TRANSFERS, 'You have a transfer that is not finished.');
    await count('businessInvoice', { customerId: userId, status: notFinished(FINISHED.invoice) },
        BLOCKER.UNPAID_INVOICES, 'You have an invoice that is not paid.');

    const vaults = await db.vault.count({ where: { userId, status: notFinished(FINISHED.vault) } });
    const goals = await db.savingsGoal.count({ where: { userId, status: notFinished(FINISHED.savingsGoal), currentAmountGhs: { gt: 0 } } });
    if (vaults + goals > 0) {
        add(BLOCKER.SAVINGS_BALANCE, 'You have savings that are not paid out.', { count: vaults + goals, detail: { vaults, goals } });
    }

    await count('azmStake', { userId, status: notFinished(FINISHED.stake) },
        BLOCKER.AZM_STAKED, 'You have points staked. Unstake them first.');
    await count('orderBookOrder', { userId, status: notFinished(FINISHED.exchangeOrder) },
        BLOCKER.OPEN_EXCHANGE_ORDERS, 'You have an exchange order that is open.');

    // ── A business the person owns ──────────────────────────────────────────
    // The business is not deleted: it is paused. But nothing it owes or is owed
    // may be open, and no money may sit in its stake.
    const owned = await db.businessProfile.findMany({ where: { userId }, select: { id: true, stakeBalance: true } });
    if (owned.length) {
        const ids = owned.map((b) => b.id);
        const inBusiness = { businessProfileId: { in: ids } };
        const detailB = {
            orders: await db.businessOrder.count({ where: { ...inBusiness, status: notFinished(FINISHED.order) } }),
            stays: await db.reservation.count({ where: { ...inBusiness, status: notFinished(FINISHED.reservation) } }),
            rides: await db.transitBooking.count({ where: { ...inBusiness, status: notFinished(FINISHED.transit) } }),
            tabs: await db.dineInTab.count({ where: { ...inBusiness, status: notFinished(FINISHED.tab) } }),
            payouts: await db.businessPayoutRequest.count({ where: { ...inBusiness, status: notFinished(FINISHED.payoutRequest) } }),
            stakeHeld: owned.filter((b) => positive(b.stakeBalance)).length,
        };
        const total = Object.values(detailB).reduce((a, b) => a + b, 0);
        if (total > 0) add(BLOCKER.BUSINESS_OBLIGATIONS, 'A business you own still has open orders, bookings, payouts or a stake.', { count: total, detail: detailB });
    }

    return out;
}

module.exports = { computeBlockers, FINISHED };
