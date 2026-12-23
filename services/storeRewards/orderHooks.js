// services/storeRewards/orderHooks.js
// =============================================================================
// Where store rewards meets an order. The order paths call these two functions
// after the money has moved; nothing here can fail an order.
//
//   afterOrderPaid(prisma, orderId)      the order is paid (or completed): give
//                                        the customer any voucher they have now
//                                        earned. Idempotent: the issuing keys
//                                        make a repeat, a replay or two paths
//                                        reaching the same order issue once.
//   afterOrderReversed(prisma, orderId)  the order was refunded or cancelled
//                                        after it was counted: cancel the
//                                        vouchers that ONLY that order earned,
//                                        if they are still unused.
//
// Each also looks after the voucher APPLIED to that order at checkout (phase
// C): paid marks it used, cancelled or refunded lets it go.
//
// Both are fail-soft by contract: they never throw, and a database that has
// not had the store rewards migration applied (P2021/P2022) is a quiet no-op.
// Only cedi orders count (the progress service reads amountGhs), so USDC never
// enters this module.
// =============================================================================
'use strict';

const logger = require('../../src/config/logger');
const { getLimits } = require('./limits');
const engine = require('./engine');
const progress = require('./progressService');
const checkout = require('./checkoutService');

const notInstalled = (err) => Boolean(err && (err.code === 'P2021' || err.code === 'P2022'));

function hasModels(prisma) {
    return Boolean(prisma && prisma.storeRewardProgram && prisma.storeRewardGrant && prisma.businessOrder);
}

/** Issue what the customer has earned now that this order is paid. Returns the vouchers issued. */
async function afterOrderPaid(prisma, orderId, { now = new Date() } = {}) {
    try {
        if (!orderId || !hasModels(prisma)) return [];
        // A voucher applied at checkout is used up now that the order is paid. Its own
        // fault never stops the earning below, and the sweep settles it if this missed.
        try {
            await checkout.settleForOrder(prisma, orderId, { now });
        } catch (err) {
            if (!notInstalled(err)) logger.warn({ err: err && err.message, orderId }, '[storeRewards] settling the applied voucher failed');
        }
        return await progress.onOrderPaid(prisma, orderId, { now, logger });
    } catch (err) {
        if (!notInstalled(err)) logger.warn({ err: err && err.message, orderId }, '[storeRewards] afterOrderPaid failed');
        return [];
    }
}

/**
 * Cancel the unused vouchers that this order, and only this order, earned.
 * A voucher is earned by it when the customer's cycle keys WITH the order
 * counted include the voucher's key and the keys WITHOUT it do not. A used,
 * expired-and-used or already-cancelled voucher is never touched, and a
 * voucher that the customer would still hold without this order stays.
 */
async function revokeGrantsEarnedFromOrder(prisma, orderId, { now = new Date() } = {}) {
    const order = await prisma.businessOrder.findUnique({
        where: { id: orderId }, select: { id: true, businessProfileId: true, customerId: true, createdAt: true, amountGhs: true, status: true },
    });
    if (!order || !order.customerId) return [];
    // A paid order is not a reversal: nothing to cancel.
    if (progress.PAID_STATUSES.includes(order.status)) return [];
    const { businessProfileId, customerId: userId } = order;
    const program = await prisma.storeRewardProgram.findUnique({ where: { businessProfileId } });
    if (!program) return [];

    const limits = await getLimits(prisma);
    const rules = await prisma.storeRewardRule.findMany({ where: { programId: program.id, status: 'ACTIVE' } });
    if (!rules.length) return [];
    const earliest = new Date(Math.min(...rules.map((r) => r.countFrom.getTime())));
    const without = await progress.qualifyingOrders(prisma, { businessProfileId, userId, from: earliest, limits });

    // The same order as if it were still paid, if it would have counted.
    const min = engine.toPesewas(limits.minOrderCedi) || 0;
    const amount = engine.toPesewas(order.amountGhs === null || order.amountGhs === undefined ? null : String(order.amountGhs));
    const counted = !(min > 0 && (amount === null || amount < min)) && order.createdAt >= earliest;
    const withOrder = counted && !without.some((o) => o.id === order.id)
        ? [...without, { id: order.id, createdAt: order.createdAt, amountPesewas: amount }].sort((a, b) => a.createdAt - b.createdAt)
        : without;
    if (withOrder === without) return [];

    const revoked = [];
    for (const rule of rules) {
        const shape = { ...rule, thresholdCedi: rule.thresholdCedi === null ? null : String(rule.thresholdCedi) };
        const slice = (list) => list.filter((o) => o.createdAt >= rule.countFrom);
        // A spend rule with an order of unknown amount cannot be judged: leave it.
        if (rule.kind === 'SPEND_CEDI' && (engine.sumSpend(slice(withOrder)) === null || engine.sumSpend(slice(without)) === null)) continue;
        const keysWith = new Set(engine.earnedCycles(shape, slice(withOrder), program.timezone).map((c) => `${c.key}:user:${userId}`));
        const keysWithout = new Set(engine.earnedCycles(shape, slice(without), program.timezone).map((c) => `${c.key}:user:${userId}`));
        for (const key of keysWith) {
            if (keysWithout.has(key)) continue;
            const grant = await prisma.storeRewardGrant.findUnique({ where: { idempotencyKey: key } });
            if (!grant || grant.status !== 'AVAILABLE' || grant.source !== 'RULE' || grant.reservedOrderId) continue;
            const done = await prisma.$transaction(async (tx) => {
                // Free the cycle's key so the customer can earn it again with a new order,
                // and give the reward's issue cap back: it was never used.
                const res = await tx.storeRewardGrant.updateMany({
                    where: { id: grant.id, status: 'AVAILABLE' },
                    data: {
                        status: 'REVOKED', revokedAt: now, revokedReason: 'The order that earned it was refunded or cancelled.',
                        codeHash: null, codeExpiresAt: null, idempotencyKey: `${key}:revoked:${grant.id}`.slice(0, 200),
                    },
                });
                if (res.count !== 1) return false;
                await tx.storeReward.updateMany({ where: { id: grant.rewardId, issuedCount: { gt: 0 } }, data: { issuedCount: { decrement: 1 } } });
                await tx.storeRewardEvent.create({
                    data: {
                        businessProfileId, userId, actorUserId: null, type: 'REVOKED', grantId: grant.id, createdAt: now,
                        detail: { reason: 'ORDER_REVERSED', orderId: order.id, idempotencyKey: key },
                    },
                });
                return true;
            });
            if (done) revoked.push(grant.id);
        }
    }
    return revoked;
}

/** The order was refunded or cancelled: cancel what only it earned. Never throws. */
async function afterOrderReversed(prisma, orderId, { now = new Date() } = {}) {
    try {
        if (!orderId || !hasModels(prisma) || typeof prisma.$transaction !== 'function') return [];
        // A voucher applied to this order is let go (or given back) first, then what the order earned is taken back.
        try {
            await checkout.freeForReversedOrder(prisma, orderId, { now });
        } catch (err) {
            if (!notInstalled(err)) logger.warn({ err: err && err.message, orderId }, '[storeRewards] freeing the applied voucher failed');
        }
        return await revokeGrantsEarnedFromOrder(prisma, orderId, { now });
    } catch (err) {
        if (!notInstalled(err)) logger.warn({ err: err && err.message, orderId }, '[storeRewards] afterOrderReversed failed');
        return [];
    }
}

module.exports = { afterOrderPaid, afterOrderReversed, revokeGrantsEarnedFromOrder };
