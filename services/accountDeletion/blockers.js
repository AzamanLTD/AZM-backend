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

const { BLOCKER, RULES } = require('./constants');

const DAY = 24 * 60 * 60 * 1000;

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
    sharedVault: ['COMPLETED', 'CANCELLED'],
    splitBill: ['PAID'],
    payRequest: ['PAID', 'DECLINED', 'CANCELLED', 'EXPIRED'],
    moneyTicket: ['COMPLETED', 'DECLINED', 'ACCEPTED', 'ESCROW_RELEASED', 'CANCELLED', 'EXPIRED'],
    tradeQueue: ['PROCESSED', 'CANCELLED'],
});

// Exact, never scientific: a Decimal prints 0.00000001 as 1e-8 with toString().
const text = (v) => (v === null || v === undefined ? null : (typeof v.toFixed === 'function' && typeof v !== 'number' ? v.toFixed() : String(v)));
const positive = (v) => v !== null && v !== undefined && Number(text(v)) > 0;

const notFinished = (finished) => ({ notIn: finished });

// An order is open unless finished, EXCEPT a DELIVERED one the customer never confirmed for
// RULES.DELIVERED_AUTO_CONFIRM_DAYS, which counts as finished (fail-closed when deliveredAt is unknown).
const openOrderWhere = (now) => ({
    OR: [
        { status: notFinished([...FINISHED.order, 'DELIVERED']) },
        { status: 'DELIVERED', deliveredAt: null },
        { status: 'DELIVERED', deliveredAt: { gt: new Date(now.getTime() - RULES.DELIVERED_AUTO_CONFIRM_DAYS * DAY) } },
    ],
});

/**
 * Loyalty value that is lost with the account and must be acknowledged: points and
 * discount credit are not withdrawable, so they do not block, they are forfeited.
 * Returns null when there is nothing to forfeit.
 */
/**
 * True when the loyalty value held now is MORE than the person agreed to lose. Anything earned after
 * the acknowledgement needs a fresh one. A missing snapshot counts as nothing agreed.
 */
function forfeitsIncreased(current, snapshot) {
    if (!current) return false;
    const seen = snapshot && typeof snapshot === 'object' ? snapshot : {};
    return ['azmPoints', 'discountCredit'].some((k) => Number(current[k] || 0) > Number(seen[k] || 0));
}

async function computeForfeits(db, userId) {
    const u = await db.user.findUnique({ where: { id: userId }, select: { azmBalance: true, activeDiscountCredit: true } });
    if (!u) throw new Error('ACCOUNT_NOT_FOUND');
    const out = {};
    if (positive(u.azmBalance)) out.azmPoints = text(u.azmBalance);
    if (positive(u.activeDiscountCredit)) out.discountCredit = text(u.activeDiscountCredit);
    return Object.keys(out).length ? out : null;
}

async function computeBlockers(db, userId, { now = new Date() } = {}) {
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
    await count('businessOrder', { customerId: userId, ...openOrderWhere(now) },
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
    // PARTIAL is neither finished nor failed: it blocks only while recent (RULES.PARTIAL_PAYROLL_DAYS);
    // after that the unpaid remainder stays owed on the retained record and no longer holds the account.
    const payroll = await db.payrollRecord.count({
        where: {
            userId,
            OR: [
                { status: notFinished([...FINISHED.payroll, 'PARTIAL']) },
                { status: 'PARTIAL', updatedAt: { gt: new Date(now.getTime() - RULES.PARTIAL_PAYROLL_DAYS * DAY) } },
            ],
        },
    });
    // A payout the person requested for a business (the vendor side), not only for themselves.
    const businessPayouts = await db.businessPayoutRequest.count({ where: { requestedById: userId, status: notFinished(FINISHED.payoutRequest) } });
    if (cycles + payroll + businessPayouts > 0) {
        add(BLOCKER.UNSETTLED_PAYOUTS, 'A payout to you has not been settled.', { count: cycles + payroll + businessPayouts, detail: { susuPayouts: cycles, payroll, businessPayouts } });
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

    // ── Shared vaults, split bills, money in chat, queues, deposits on the way ──
    const memberships = await db.sharedVaultMember.findMany({ where: { userId, contributedUsdc: { gt: 0 } }, select: { sharedVaultId: true } });
    const createdVaults = await db.sharedVault.count({ where: { creatorId: userId, status: notFinished(FINISHED.sharedVault) } });
    const fundedVaults = memberships.length
        ? await db.sharedVault.count({ where: { id: { in: memberships.map((m) => m.sharedVaultId) }, status: notFinished(FINISHED.sharedVault) } })
        : 0;
    if (createdVaults + fundedVaults > 0) {
        add(BLOCKER.OPEN_SHARED_VAULTS, 'You created, or put money into, a shared vault that is not finished.', { count: createdVaults + fundedVaults, detail: { created: createdVaults, contributedTo: fundedVaults } });
    }

    const bills = await db.sharedBill.count({ where: { ownerId: userId, status: notFinished(FINISHED.splitBill) } });
    const shares = await db.sharedBillShare.count({ where: { userId, status: 'UNPAID' } });
    const asked = await db.sharedBillPayRequest.count({ where: { requesterId: userId, status: notFinished(FINISHED.payRequest) } });
    const owed = await db.sharedBillPayRequest.count({ where: { payerId: userId, status: notFinished(FINISHED.payRequest) } });
    if (bills + shares + asked + owed > 0) {
        add(BLOCKER.OPEN_SPLIT_BILLS, 'A bill you own or share in is not settled.', { count: bills + shares + asked + owed, detail: { bills, unpaidShares: shares, requestsYouSent: asked, requestsToYou: owed } });
    }

    // A money request in chat that nobody answered for STALE_MONEY_REQUEST_DAYS no longer holds
    // the account; an escrow ticket always does until it is released or declined.
    const staleBefore = new Date(now.getTime() - RULES.STALE_MONEY_REQUEST_DAYS * DAY);
    const ticketWhere = (party) => ({ [party]: userId, status: notFinished(FINISHED.moneyTicket) });
    let tickets = 0;
    for (const party of ['requesterId', 'counterpartyId']) {
        tickets += await db.conversationMoneyTicket.count({ where: { ...ticketWhere(party), kind: 'ESCROW_TICKET' } });
        tickets += await db.conversationMoneyTicket.count({ where: { ...ticketWhere(party), kind: 'MONEY_REQUEST', createdAt: { gt: staleBefore } } });
    }
    if (tickets > 0) add(BLOCKER.OPEN_MONEY_TICKETS, 'You have a money request or escrow in a chat that is not finished.', { count: tickets });

    await count('tradeQueue', { buyerId: userId, status: notFinished(FINISHED.tradeQueue) },
        BLOCKER.OPEN_TRADE_QUEUE, 'You are waiting in a trade queue. Leave it first.');

    await count('transactionHistory', { userId, status: 'PENDING', createdAt: { gt: new Date(now.getTime() - RULES.PENDING_DEPOSIT_DAYS * DAY) } },
        BLOCKER.PENDING_DEPOSITS, 'A deposit or payment of yours is still on its way.');

    // A transaction frozen for a dispute is not finished until staff decide it, however old it is.
    await count('transactionHistory', { userId, status: 'FROZEN_DISPUTE' },
        BLOCKER.DISPUTED_TRANSACTIONS, 'A payment of yours is frozen while a dispute is decided.');

    // ── A business the person owns ──────────────────────────────────────────
    // The business is not deleted: it is paused. But nothing it owes or is owed
    // may be open, and no money may sit in its stake.
    const owned = await db.businessProfile.findMany({ where: { userId }, select: { id: true, stakeBalance: true } });
    if (owned.length) {
        const ids = owned.map((b) => b.id);
        const inBusiness = { businessProfileId: { in: ids } };
        const detailB = {
            orders: await db.businessOrder.count({ where: { ...inBusiness, ...openOrderWhere(now) } }),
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

module.exports = { computeBlockers, computeForfeits, forfeitsIncreased, FINISHED };
