// services/storeRewards/checkoutService.js
// =============================================================================
// A voucher applied to an unpaid cedi order at checkout (phase C).
//
//   apply     The customer names a voucher and one of their own unpaid orders
//             at the store the voucher is for. The server works the discount
//             out (voucherPricing, the same as the quote), reserves the
//             voucher for that order, takes the discount off the order's cedi
//             total and, if the order already has its cedi escrow (still
//             DRAFT, nothing paid), reprices that escrow and its ticket to
//             match, with the escrow fee on the new total. All in one
//             transaction; every step is a compare-and-set, so a lost race
//             rolls the whole thing back.
//   release   The customer lets it go while the order is still unpaid: the
//             total goes back, the voucher is free again.
//   settle    The order is paid: the reserved voucher becomes REDEEMED, with
//             the discount recorded. Called from the paid-order hook, and
//             again by the sweep if that call ever failed.
//   free      The order was cancelled, expired or refunded: the voucher is
//             released (a used one is given back, if it has not expired).
//
// Funding: merchant-funded (design note, section 4). The merchant is paid the
// discounted price from escrow; Azaman's fee is worked out on what the
// customer actually pays. Nothing is stored for the customer and nothing is
// credited: the voucher is an entitlement, never money. Cedi only: a USDC or
// unknown-currency order is refused, and no USDC figure appears here.
// =============================================================================
'use strict';

const { StoreRewardsError, getLimits } = require('./limits');
const engine = require('./engine');
const { PAID_STATUSES } = require('./progressService');
const { priceVoucher } = require('./voucherPricing');
const redemption = require('./redemptionService');

const DAY_MS = 86400000;
const KEY_PATTERN = /^[A-Za-z0-9._:-]{8,100}$/;
const DEAD_STATUSES = Object.freeze(['CANCELLED', 'REFUNDED']);
const RESTORE_WINDOW_DAYS = 45;
const MAX_SWEEP_PAGES = 40;

const text = (v) => (v === null || v === undefined ? null : String(v));
const pesewasOf = (v) => engine.toPesewas(text(v));

function lazyDecimal() {
    return require('@prisma/client').Prisma.Decimal;
}

/**
 * The escrow fee on a cedi price, exactly as escrowService.createGhsEscrow works it
 * out, with the percentage as it stands NOW. The escrow does not record the
 * percentage it was created with, so if an admin changes the cedi fee setting while
 * a voucher is held, applying or letting go re-prices the fee at the new setting
 * (the payer is only ever charged the fee of the escrow row they fund).
 */
async function escrowFeeFor(tx, totalPesewas) {
    const escrowService = require('../escrowService');
    const Decimal = lazyDecimal();
    const settings = await tx.globalSettings.findUnique({ where: { id: 1 } });
    const pct = escrowService.resolveGhsEscrowFeePct(settings);
    return new Decimal(engine.fromPesewas(totalPesewas)).times(pct).toDecimalPlaces(2, Decimal.ROUND_HALF_UP);
}

/**
 * Change an unpaid order's cedi total (and its DRAFT escrow and ticket) from
 * `fromPesewas` to `toPesewas`. Compare-and-set at every step: if anything has
 * moved since it was read (a payment, another discount, a concurrent apply),
 * a step matches no row and this throws, so the caller's transaction rolls back.
 */
async function reprice(tx, { order, userId, fromPesewas, toPesewas }) {
    const moved = await tx.businessOrder.updateMany({
        // escrowId is part of the claim: an escrow linked after this order was read (so
        // that "no escrow to reprice" is stale) makes the claim miss and rolls back.
        where: { id: order.id, customerId: userId, status: 'AWAITING_PAYMENT', currency: 'GHS', amountGhs: order.amountGhs, promotionId: null, escrowId: order.escrowId || null },
        data: { amountGhs: engine.fromPesewas(toPesewas) },
    });
    if (moved.count !== 1) throw new StoreRewardsError('ORDER_NOT_OPEN', 'The order changed while the voucher was being applied. Nothing was changed.', 409);
    if (!order.escrowId) return { feeCedi: null };

    const escrow = await tx.smartEscrow.findUnique({ where: { id: order.escrowId } });
    if (!escrow || escrow.status !== 'DRAFT' || escrow.currency !== 'GHS' || escrow.payerId !== userId || pesewasOf(escrow.amountGhs) !== fromPesewas) {
        throw new StoreRewardsError('ORDER_NOT_OPEN', 'This order\'s payment has already started, so a voucher can no longer be applied or let go.', 409);
    }
    const fee = await escrowFeeFor(tx, toPesewas);
    const repriced = await tx.smartEscrow.updateMany({
        where: { id: escrow.id, status: 'DRAFT', amountGhs: escrow.amountGhs, feeGhs: escrow.feeGhs },
        data: { amountGhs: engine.fromPesewas(toPesewas), feeGhs: fee.toFixed(2) },
    });
    if (repriced.count !== 1) throw new StoreRewardsError('ORDER_NOT_OPEN', 'This order\'s payment has already started, so a voucher can no longer be applied or let go.', 409);
    if (order.ticketId) {
        const t = await tx.ticket.updateMany({ where: { id: order.ticketId }, data: { targetAmount: engine.fromPesewas(toPesewas) } });
        if (t.count !== 1) throw new StoreRewardsError('ORDER_NOT_OPEN', 'The order\'s ticket could not be updated. Nothing was changed.', 409);
    }
    return { feeCedi: fee.toFixed(2) };
}

function presentApplied(grant, reward, order, { replayed, feeCedi = null }) {
    const off = pesewasOf(grant.reservedDiscountGhs);
    const total = pesewasOf(order.amountGhs);
    return {
        grantId: grant.id, orderId: order.id, orderRef: order.orderRef || null, applied: true, replayed, currency: 'GHS',
        discountCedi: engine.fromPesewas(off),
        orderTotalBeforeCedi: total === null || off === null ? null : engine.fromPesewas(total + off),
        orderTotalCedi: engine.fromPesewas(total),
        escrowFeeCedi: feeCedi,
        appliedAt: grant.reservedAt || null,
        status: grant.status === 'REDEEMED' ? 'USED' : 'RESERVED',
        reward: redemption.presentReward(reward),
    };
}

/**
 * Apply one of the caller's vouchers to one of the caller's unpaid cedi orders.
 * The same Idempotency-Key for the same voucher and order answers the same
 * result and changes nothing more.
 */
async function applyToOrder(prisma, { userId, grantId, orderId, idempotencyKey, now = new Date() }) {
    if (!orderId) throw new StoreRewardsError('INVALID_VALUE', 'orderId is required.', 400);
    if (typeof idempotencyKey !== 'string' || !KEY_PATTERN.test(idempotencyKey)) {
        throw new StoreRewardsError('IDEMPOTENCY_KEY_REQUIRED', 'An Idempotency-Key of 8 to 100 letters, digits or . _ : - is required.', 400);
    }
    const limits = await getLimits(prisma);
    if (limits.killSwitch) throw new StoreRewardsError('REWARDS_DISABLED', 'Rewards are switched off at the moment.', 409);

    const replay = async (grant) => {
        const [reward, order] = await Promise.all([
            prisma.storeReward.findUnique({ where: { id: grant.rewardId } }),
            prisma.businessOrder.findUnique({ where: { id: grant.reservedOrderId }, select: { id: true, orderRef: true, amountGhs: true } }),
        ]);
        return presentApplied(grant, reward, order, { replayed: true });
    };
    const prior = await prisma.storeRewardGrant.findFirst({ where: { userId, reservationKey: idempotencyKey } });
    if (prior) {
        if (prior.id === grantId && prior.reservedOrderId === orderId) return replay(prior);
        throw new StoreRewardsError('IDEMPOTENCY_KEY_REUSED', 'That Idempotency-Key was already used for a different voucher or order.', 409);
    }
    // A key is single-use: once it has applied a voucher, even one the customer then let
    // go, a late retry of it is refused, never a silent second apply. The APPLIED event
    // is the tombstone (it outlives the release, which clears the grant's own copy).
    const spent = await prisma.storeRewardEvent.findFirst({
        where: { actorUserId: userId, type: 'APPLIED', detail: { path: ['idempotencyKey'], equals: idempotencyKey } },
    });
    if (spent) throw new StoreRewardsError('IDEMPOTENCY_KEY_REUSED', 'That Idempotency-Key was already used. Send a new one to apply the voucher again.', 409);

    const grant0 = await prisma.storeRewardGrant.findFirst({ where: { id: grantId, userId } });
    if (!grant0) throw new StoreRewardsError('GRANT_NOT_FOUND', 'Voucher not found.', 404);
    if (grant0.reservedOrderId === orderId) return replay(grant0); // the same voucher on the same order, sent again with a new key
    const status = redemption.effectiveStatus(grant0, now);
    if (status !== 'AVAILABLE') throw new StoreRewardsError(`VOUCHER_${status}`, `This voucher is ${status.toLowerCase()}.`, 409);
    if (grant0.reservedOrderId) throw new StoreRewardsError('VOUCHER_IN_USE', 'This voucher is already applied to another order.', 409);

    // One reservation at a time counts toward the same daily limit the till uses.
    const held = await prisma.storeRewardGrant.count({
        where: { userId, businessProfileId: grant0.businessProfileId, status: 'AVAILABLE', reservedOrderId: { not: null } },
    });
    const usedToday = await prisma.storeRewardGrant.count({
        where: { userId, businessProfileId: grant0.businessProfileId, status: 'REDEEMED', redeemedAt: { gte: new Date(now.getTime() - DAY_MS) } },
    });
    if (held + usedToday >= limits.maxRedemptionsPerCustomerPerDay) {
        throw new StoreRewardsError('DAILY_LIMIT', 'You have reached the daily limit for vouchers at this store.', 429);
    }

    let result;
    try {
        result = await prisma.$transaction(async (tx) => {
            const order = await tx.businessOrder.findFirst({
                where: { id: orderId, customerId: userId, businessProfileId: grant0.businessProfileId },
                select: { id: true, status: true, currency: true, amountGhs: true, orderRef: true, escrowId: true, ticketId: true, promotionId: true, discountAmount: true },
            });
            if (!order) throw new StoreRewardsError('ORDER_MISMATCH', 'That order is not yours at the store this voucher is for.', 409);
            if (order.status !== 'AWAITING_PAYMENT') throw new StoreRewardsError('ORDER_NOT_OPEN', 'A voucher can only be applied to an order that is waiting for payment.', 409);
            const total = pesewasOf(order.amountGhs);
            if (order.currency !== 'GHS' || total === null) throw new StoreRewardsError('ORDER_NOT_CEDI', 'Vouchers apply to cedi orders only.', 409);
            if (order.promotionId || Number(order.discountAmount) > 0) throw new StoreRewardsError('DISCOUNT_ALREADY_ON_ORDER', 'This order already has a discount.', 409);
            if (await tx.storeRewardGrant.count({ where: { redeemedOrderId: order.id, status: 'REDEEMED' } })) {
                throw new StoreRewardsError('ORDER_HAS_VOUCHER', 'That order already has a voucher used on it.', 409);
            }
            const reward = await tx.storeReward.findUnique({ where: { id: grant0.rewardId } });
            if (!reward) throw new StoreRewardsError('GRANT_NOT_FOUND', 'Voucher not found.', 404);
            const priced = priceVoucher({ reward, grant: grant0, limits, totalPesewas: total });
            if (!priced.applicable) {
                const why = {
                    AT_THE_TILL: ['VOUCHER_AT_THE_TILL', 'This voucher is worked out at the till, not online.'],
                    BELOW_MINIMUM: ['BELOW_MINIMUM', 'This order is below the voucher\'s minimum spend.'],
                    ORDER_TOO_SMALL: ['ORDER_TOO_SMALL', 'This order is too small to take a voucher off.'],
                }[priced.reason];
                throw new StoreRewardsError(why[0], why[1], 409);
            }

            // Claim the voucher for this order. The unique order id is the last word on "one voucher per order".
            const claimed = await tx.storeRewardGrant.updateMany({
                where: { id: grant0.id, userId, status: 'AVAILABLE', expiresAt: { gt: now }, reservedOrderId: null },
                data: { reservedOrderId: order.id, reservedAt: now, reservedDiscountGhs: engine.fromPesewas(priced.off), reservationKey: idempotencyKey, codeHash: null, codeExpiresAt: null },
            });
            if (claimed.count !== 1) throw new StoreRewardsError('VOUCHER_UNAVAILABLE', 'This voucher can no longer be used.', 409);

            const after = total - priced.off;
            const { feeCedi } = await reprice(tx, { order, userId, fromPesewas: total, toPesewas: after });
            await tx.storeRewardEvent.create({
                data: {
                    businessProfileId: grant0.businessProfileId, userId, actorUserId: userId, type: 'APPLIED', grantId: grant0.id, createdAt: now,
                    detail: { orderId: order.id, discountCedi: engine.fromPesewas(priced.off), orderTotalBeforeCedi: engine.fromPesewas(total), orderTotalCedi: engine.fromPesewas(after), idempotencyKey },
                },
            });
            const fresh = await tx.storeRewardGrant.findUnique({ where: { id: grant0.id } });
            return presentApplied(fresh, reward, { ...order, amountGhs: engine.fromPesewas(after) }, { replayed: false, feeCedi });
        });
    } catch (err) {
        const target = err && err.meta && err.meta.target ? [].concat(err.meta.target).join(',') : '';
        const lostRace = err && (err.code === 'P2002' || err.code === 'VOUCHER_UNAVAILABLE');
        if (lostRace) {
            // A racing request with the same key may have won: then this is its replay.
            const again = await prisma.storeRewardGrant.findFirst({ where: { userId, reservationKey: idempotencyKey } });
            if (again && again.id === grantId && again.reservedOrderId === orderId) return replay(again);
            // Otherwise another voucher holds this order.
            if (err.code === 'P2002' && /reservationKey/.test(target)) throw new StoreRewardsError('IDEMPOTENCY_KEY_REUSED', 'That Idempotency-Key was already used for a different voucher or order.', 409);
            if (err.code === 'P2002') throw new StoreRewardsError('ORDER_HAS_VOUCHER', 'That order already has a voucher applied.', 409);
        }
        throw err;
    }
    return result;
}

/** The customer lets a voucher go from an order that is still unpaid: the total goes back up. */
async function releaseFromOrder(prisma, { userId, grantId, now = new Date() }) {
    const grant = await prisma.storeRewardGrant.findFirst({ where: { id: grantId, userId } });
    if (!grant) throw new StoreRewardsError('GRANT_NOT_FOUND', 'Voucher not found.', 404);
    if (!grant.reservedOrderId) throw new StoreRewardsError('NOT_APPLIED', 'This voucher is not applied to an order.', 409);
    if (grant.status === 'REDEEMED') throw new StoreRewardsError('VOUCHER_REDEEMED', 'This voucher has been used on a paid order.', 409);
    return prisma.$transaction(async (tx) => {
        const order = await tx.businessOrder.findFirst({
            where: { id: grant.reservedOrderId, customerId: userId },
            select: { id: true, status: true, amountGhs: true, orderRef: true, escrowId: true, ticketId: true, promotionId: true },
        });
        if (!order) throw new StoreRewardsError('ORDER_MISMATCH', 'That order is not yours.', 409);
        let feeCedi = null;
        // What the order's total is once this returns: restored if it was still open, as it stands if it is dead.
        let totalAfter = pesewasOf(order.amountGhs);
        if (order.status === 'AWAITING_PAYMENT') {
            const total = pesewasOf(order.amountGhs);
            const off = pesewasOf(grant.reservedDiscountGhs);
            if (total === null || off === null) throw new StoreRewardsError('ORDER_NOT_OPEN', 'The order could not be restored.', 409);
            ({ feeCedi } = await reprice(tx, { order: { ...order, promotionId: null }, userId, fromPesewas: total, toPesewas: total + off }));
            totalAfter = total + off;
        } else if (!DEAD_STATUSES.includes(order.status)) {
            // Paid or being paid: the paid-order hook will mark the voucher used. It cannot be let go now.
            throw new StoreRewardsError('ORDER_NOT_OPEN', 'This order is already paid, so the voucher cannot be let go.', 409);
        }
        const freed = await tx.storeRewardGrant.updateMany({
            where: { id: grant.id, userId, status: 'AVAILABLE', reservedOrderId: order.id },
            data: { reservedOrderId: null, reservedAt: null, reservedDiscountGhs: null, reservationKey: null },
        });
        if (freed.count !== 1) throw new StoreRewardsError('VOUCHER_UNAVAILABLE', 'This voucher can no longer be let go.', 409);
        await tx.storeRewardEvent.create({
            data: { businessProfileId: grant.businessProfileId, userId, actorUserId: userId, type: 'RELEASED', grantId: grant.id, createdAt: now, detail: { orderId: order.id, reason: 'CUSTOMER' } },
        });
        return { grantId: grant.id, orderId: order.id, applied: false, orderTotalCedi: engine.fromPesewas(totalAfter), escrowFeeCedi: feeCedi };
    });
}

/**
 * The order is paid: the voucher reserved for it is now used. Idempotent and
 * safe to call from every paid-order path; an unpaid, cancelled or refunded
 * order uses nothing up. Returns the grant ids it settled.
 */
async function settleForOrder(prisma, orderId, { now = new Date() } = {}) {
    const order = await prisma.businessOrder.findUnique({ where: { id: orderId }, select: { id: true, status: true } });
    if (!order || !PAID_STATUSES.includes(order.status)) return [];
    const grants = await prisma.storeRewardGrant.findMany({ where: { reservedOrderId: orderId, status: { in: ['AVAILABLE', 'EXPIRED'] } } });
    const settled = [];
    for (const g of grants) {
        const done = await prisma.$transaction(async (tx) => {
            // EXPIRED is accepted: the voucher was applied while it was valid, and the paid order keeps what it was given.
            const res = await tx.storeRewardGrant.updateMany({
                where: { id: g.id, reservedOrderId: orderId, status: { in: ['AVAILABLE', 'EXPIRED'] } },
                data: {
                    status: 'REDEEMED', redeemedAt: now, redeemedByUserId: g.userId, redeemedOrderId: orderId,
                    discountCedi: g.reservedDiscountGhs, codeHash: null, codeExpiresAt: null,
                },
            });
            if (res.count !== 1) return false;
            await tx.storeRewardEvent.create({
                data: {
                    businessProfileId: g.businessProfileId, userId: g.userId, actorUserId: g.userId, type: 'REDEEMED', grantId: g.id, createdAt: now,
                    detail: { rewardId: g.rewardId, orderId, discountCedi: engine.fromPesewas(pesewasOf(g.reservedDiscountGhs)), via: 'CHECKOUT' },
                },
            });
            return true;
        });
        if (done) settled.push(g.id);
    }
    return settled;
}

/**
 * The order was cancelled, expired or refunded: let its voucher go. One still
 * unused is simply freed. One that was used on the paid order is given back
 * (the customer got their money back, so they get the voucher back), as
 * available if it has not expired by its date, as expired if it has.
 * Returns the grant ids it freed.
 */
async function freeForReversedOrder(prisma, orderId, { now = new Date() } = {}) {
    const order = await prisma.businessOrder.findUnique({ where: { id: orderId }, select: { id: true, status: true } });
    if (!order || !DEAD_STATUSES.includes(order.status)) return [];
    const found = await prisma.storeRewardGrant.findMany({ where: { reservedOrderId: orderId, status: { in: ['AVAILABLE', 'EXPIRED', 'REDEEMED'] } } });
    // A voucher the till used on this order holds the order id too (so the unique index keeps
    // one discount per order) but carries no checkout discount: the till's use is not undone here.
    const grants = found.filter((g) => g.reservedDiscountGhs !== null && g.reservedDiscountGhs !== undefined);
    const freed = [];
    for (const g of grants) {
        const wasUsed = g.status === 'REDEEMED';
        const next = g.expiresAt <= now ? 'EXPIRED' : 'AVAILABLE';
        const done = await prisma.$transaction(async (tx) => {
            const res = await tx.storeRewardGrant.updateMany({
                where: { id: g.id, reservedOrderId: orderId, status: g.status },
                data: {
                    status: next, reservedOrderId: null, reservedAt: null, reservedDiscountGhs: null, reservationKey: null,
                    ...(wasUsed ? { redeemedAt: null, redeemedByUserId: null, redeemedOrderId: null, discountCedi: null } : {}),
                },
            });
            if (res.count !== 1) return false;
            await tx.storeRewardEvent.create({
                data: {
                    businessProfileId: g.businessProfileId, userId: g.userId, actorUserId: null, type: 'RELEASED', grantId: g.id, createdAt: now,
                    detail: { orderId, reason: order.status === 'REFUNDED' ? 'ORDER_REFUNDED' : 'ORDER_CANCELLED', wasUsed },
                },
            });
            return true;
        });
        if (done) freed.push(g.id);
    }
    return freed;
}

/**
 * The safety net for the hooks (a hook is fail-soft, so it can miss): settle
 * the vouchers whose order is paid and free the ones whose order is dead.
 * Bounded; run by the scheduler. Used vouchers are only looked at for
 * RESTORE_WINDOW_DAYS after use.
 */
async function reconcileReservations(prisma, { now = new Date(), limit = 500 } = {}) {
    // Every held voucher is visited, oldest first, a page at a time by id cursor, so a pile of
    // vouchers on live unpaid orders can never starve the ones behind them.
    const pages = async (where, fn) => {
        let after = null;
        for (let i = 0; i < MAX_SWEEP_PAGES; i += 1) {
            const rows = await prisma.storeRewardGrant.findMany({
                where: { ...where, ...(after ? { id: { gt: after } } : {}) }, select: { id: true, reservedOrderId: true }, orderBy: { id: 'asc' }, take: limit,
            });
            if (!rows.length) break;
            for (const orderId of new Set(rows.map((g) => g.reservedOrderId))) await fn(orderId);
            after = rows[rows.length - 1].id;
            if (rows.length < limit) break;
        }
    };
    let settled = 0;
    let freed = 0;
    await pages({ reservedOrderId: { not: null }, status: { in: ['AVAILABLE', 'EXPIRED'] } }, async (orderId) => {
        settled += (await settleForOrder(prisma, orderId, { now })).length;
        freed += (await freeForReversedOrder(prisma, orderId, { now })).length;
    });
    await pages(
        { reservedOrderId: { not: null }, status: 'REDEEMED', redeemedAt: { gte: new Date(now.getTime() - RESTORE_WINDOW_DAYS * DAY_MS) } },
        async (orderId) => { freed += (await freeForReversedOrder(prisma, orderId, { now })).length; },
    );
    return { settled, freed };
}

/** For the store: the voucher on one of its orders, if any. No customer detail beyond the order itself. */
async function rewardOnOrder(prisma, { businessProfileId, orderId }) {
    const order = await prisma.businessOrder.findFirst({ where: { id: orderId, businessProfileId }, select: { id: true, orderRef: true, amountGhs: true } });
    if (!order) throw new StoreRewardsError('ORDER_NOT_FOUND', 'Order not found.', 404);
    const grant = await prisma.storeRewardGrant.findFirst({ where: { businessProfileId, OR: [{ reservedOrderId: orderId }, { redeemedOrderId: orderId, status: 'REDEEMED' }] } });
    if (!grant) return { orderId: order.id, orderRef: order.orderRef || null, applied: false, reward: null };
    const reward = await prisma.storeReward.findUnique({ where: { id: grant.rewardId } });
    const off = grant.reservedDiscountGhs !== null && grant.reservedDiscountGhs !== undefined ? grant.reservedDiscountGhs : grant.discountCedi;
    const total = pesewasOf(order.amountGhs);
    const offP = pesewasOf(off);
    return {
        orderId: order.id, orderRef: order.orderRef || null, applied: true, source: grant.reservedDiscountGhs !== null && grant.reservedDiscountGhs !== undefined ? 'CHECKOUT' : 'TILL',
        status: grant.status === 'REDEEMED' ? 'USED' : 'RESERVED',
        discountCedi: offP === null ? null : engine.fromPesewas(offP),
        // A checkout voucher is already out of the order total, so that total is what the store is paid (merchant-funded).
        // A till voucher is taken off at the counter and the order total is not changed by it: unknown here, so null.
        orderTotalCedi: grant.reservedDiscountGhs !== null && grant.reservedDiscountGhs !== undefined && total !== null ? engine.fromPesewas(total) : null,
        reward: redemption.presentReward(reward),
    };
}

module.exports = { applyToOrder, releaseFromOrder, settleForOrder, freeForReversedOrder, reconcileReservations, rewardOnOrder, DEAD_STATUSES };
