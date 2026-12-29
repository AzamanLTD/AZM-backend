// services/storeRewards/redemptionService.js
// =============================================================================
// The customer's voucher wallet and the till.
//
//   - A customer asks for a short-lived code for one voucher they hold. The
//     code is shown once and only its keyed hash is stored.
//   - Staff at the business type or scan the code. The server checks it and
//     marks the voucher REDEEMED in one conditional update: two tills, or one
//     till pressed twice, can never redeem the same voucher twice. A redemption
//     key makes the same press repeatable without a second effect.
//   - Nothing is "used" until this server says so.
//
// A voucher is a discount entitlement, not money: nothing is credited to the
// customer, and the business takes the discount out of its own price.
// =============================================================================
'use strict';

const crypto = require('crypto');
const { StoreRewardsError, getLimits } = require('./limits');
const engine = require('./engine');
const { PAID_STATUSES } = require('./progressService');
const { priceVoucher } = require('./voucherPricing');

const DAY_MS = 86400000;
const CODE_ALPHABET = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789'; // no 0/O, 1/I
const CODE_LENGTH = 8;
const LOCK_AFTER_FAILURES = 5;
const LOCK_WINDOW_MS = 10 * 60 * 1000;

function codeSecret() {
    return process.env.STORE_REWARD_CODE_SECRET || process.env.JWT_SECRET || 'store-reward-code';
}

function hashCode(code) {
    return crypto.createHmac('sha256', codeSecret()).update(code).digest('hex');
}

function normaliseCode(raw) {
    return String(raw || '').toUpperCase().replace(/[^A-Z0-9]/g, '');
}

function newCode() {
    let out = '';
    for (let i = 0; i < CODE_LENGTH; i += 1) out += CODE_ALPHABET[crypto.randomInt(CODE_ALPHABET.length)];
    return out;
}

/** What a voucher is right now. Expiry is read from the date, so it is never late. */
function effectiveStatus(grant, now) {
    if (grant.status === 'AVAILABLE' && grant.expiresAt <= now) return 'EXPIRED';
    return grant.status;
}

function presentReward(r) {
    if (!r) return null;
    return {
        id: r.id, type: r.type, title: r.title, description: r.description || null,
        percentOff: r.percentOff === null || r.percentOff === undefined ? null : engine.fromPesewas(engine.toPesewas(String(r.percentOff))),
        amountOffCedi: engine.fromPesewas(engine.toPesewas(r.amountOffCedi === null || r.amountOffCedi === undefined ? null : String(r.amountOffCedi))),
        minSpendCedi: engine.fromPesewas(engine.toPesewas(r.minSpendCedi === null || r.minSpendCedi === undefined ? null : String(r.minSpendCedi))),
        itemName: r.itemName || null, productId: r.productId || null, bundleItems: r.bundleItems || null,
        bundlePriceCedi: engine.fromPesewas(engine.toPesewas(r.bundlePriceCedi === null || r.bundlePriceCedi === undefined ? null : String(r.bundlePriceCedi))),
    };
}

function presentGrant(g, reward, now, { business = null } = {}) {
    return {
        id: g.id, status: effectiveStatus(g, now), source: g.source,
        businessProfileId: g.businessProfileId, businessName: business ? business.businessName || null : null,
        reward: presentReward(reward), grantedAt: g.grantedAt, expiresAt: g.expiresAt,
        redeemedAt: g.redeemedAt || null, revokedAt: g.revokedAt || null,
        daysLeft: effectiveStatus(g, now) === 'AVAILABLE' ? Math.max(0, Math.ceil((g.expiresAt.getTime() - now.getTime()) / DAY_MS)) : null,
        codeActive: Boolean(g.codeHash && g.codeExpiresAt && g.codeExpiresAt > now && g.status === 'AVAILABLE'),
        // Applied to one unpaid order at checkout (phase C): held for that order until it is paid or let go.
        appliedOrderId: g.reservedOrderId || null,
        inUse: Boolean(g.reservedOrderId && g.status === 'AVAILABLE'),
    };
}

/** The customer's own wallet: available first (soonest to expire first), then the rest. */
async function listWallet(prisma, { userId, status = null, now = new Date(), limit = 100 }) {
    const grants = await prisma.storeRewardGrant.findMany({ where: { userId }, orderBy: { grantedAt: 'desc' }, take: Math.min(limit, 200) });
    const rewardIds = [...new Set(grants.map((g) => g.rewardId))];
    const bizIds = [...new Set(grants.map((g) => g.businessProfileId))];
    const [rewards, businesses] = await Promise.all([
        rewardIds.length ? prisma.storeReward.findMany({ where: { id: { in: rewardIds } } }) : [],
        bizIds.length ? prisma.businessProfile.findMany({ where: { id: { in: bizIds } }, select: { id: true, businessName: true } }) : [],
    ]);
    const rewardById = new Map(rewards.map((r) => [r.id, r]));
    const bizById = new Map(businesses.map((b) => [b.id, b]));
    let rows = grants.map((g) => presentGrant(g, rewardById.get(g.rewardId), now, { business: bizById.get(g.businessProfileId) }));
    if (status) rows = rows.filter((r) => r.status === status);
    const rank = { AVAILABLE: 0, REDEEMED: 1, EXPIRED: 2, REVOKED: 3 };
    rows.sort((a, b) => (rank[a.status] - rank[b.status]) || (a.status === 'AVAILABLE' ? new Date(a.expiresAt) - new Date(b.expiresAt) : new Date(b.grantedAt) - new Date(a.grantedAt)));
    return rows;
}

/** Show the customer a code for one of their vouchers. The code is returned once. */
async function requestCode(prisma, { userId, grantId, now = new Date() }) {
    const limits = await getLimits(prisma);
    const grant = await prisma.storeRewardGrant.findFirst({ where: { id: grantId, userId } });
    if (!grant) throw new StoreRewardsError('GRANT_NOT_FOUND', 'Voucher not found.', 404);
    const status = effectiveStatus(grant, now);
    if (status !== 'AVAILABLE') throw new StoreRewardsError(`VOUCHER_${status}`, `This voucher is ${status.toLowerCase()}.`, 409);
    if (grant.reservedOrderId) throw new StoreRewardsError('VOUCHER_IN_USE', 'This voucher is already applied to an order.', 409);
    const ttlMs = limits.codeTtlMinutes * 60 * 1000;
    const codeExpiresAt = new Date(Math.min(now.getTime() + ttlMs, grant.expiresAt.getTime()));
    // A collision on the unique hash is as unlikely as a guess; a second try settles it.
    for (let attempt = 0; attempt < 3; attempt += 1) {
        const code = newCode();
        try {
            const res = await prisma.storeRewardGrant.updateMany({
                where: { id: grant.id, userId, status: 'AVAILABLE', reservedOrderId: null }, data: { codeHash: hashCode(code), codeExpiresAt },
            });
            if (res.count !== 1) throw new StoreRewardsError('VOUCHER_UNAVAILABLE', 'This voucher can no longer be used.', 409);
            return { grantId: grant.id, code, codeExpiresAt };
        } catch (err) {
            if (err instanceof StoreRewardsError) throw err;
            if (!(err && (err.code === 'P2002'))) throw err;
        }
    }
    throw new StoreRewardsError('CODE_UNAVAILABLE', 'Could not make a code. Try again.', 503);
}

async function recordFailure(prisma, { businessProfileId, actorUserId, reason, now }) {
    await prisma.storeRewardEvent.create({ data: { businessProfileId, actorUserId, type: 'REDEEM_FAILED', detail: { reason }, createdAt: now } });
}

/**
 * Staff at the till redeem a code. The rights check happens in the route; this
 * function holds the rules that no right can waive.
 *   orderId (optional): the order the discount is for; checked to be this
 *   customer's order at this business, and the discount is worked out on it.
 *   redemptionKey (optional): the same key gives the same answer, once.
 */
async function redeem(prisma, { businessProfileId, actorUserId, code, orderId = null, redemptionKey = null, now = new Date() }) {
    if (redemptionKey) {
        const done = await prisma.storeRewardGrant.findFirst({ where: { businessProfileId, redemptionKey } });
        if (done && done.status === 'REDEEMED') return { ...(await presentRedemption(prisma, done, now)), replayed: true };
    }
    const failures = await prisma.storeRewardEvent.count({
        where: { actorUserId, type: 'REDEEM_FAILED', createdAt: { gte: new Date(now.getTime() - LOCK_WINDOW_MS) } },
    });
    if (failures >= LOCK_AFTER_FAILURES) {
        throw new StoreRewardsError('TOO_MANY_ATTEMPTS', 'Too many wrong codes. Try again in a few minutes.', 429);
    }
    const normalised = normaliseCode(code);
    if (normalised.length !== CODE_LENGTH) {
        await recordFailure(prisma, { businessProfileId, actorUserId, reason: 'MALFORMED', now });
        throw new StoreRewardsError('INVALID_CODE', 'That code is not valid.', 404);
    }
    const grant = await prisma.storeRewardGrant.findFirst({ where: { codeHash: hashCode(normalised), businessProfileId } });
    if (!grant) {
        await recordFailure(prisma, { businessProfileId, actorUserId, reason: 'UNKNOWN_CODE', now });
        throw new StoreRewardsError('INVALID_CODE', 'That code is not valid.', 404);
    }
    if (grant.userId === actorUserId) throw new StoreRewardsError('SELF_REDEMPTION', 'Staff cannot redeem their own voucher.', 403);
    const status = effectiveStatus(grant, now);
    if (status === 'REDEEMED') throw new StoreRewardsError('ALREADY_REDEEMED', 'This voucher has already been used.', 409);
    if (status === 'REVOKED') throw new StoreRewardsError('VOUCHER_REVOKED', 'This voucher was cancelled.', 410);
    if (status === 'EXPIRED') throw new StoreRewardsError('VOUCHER_EXPIRED', 'This voucher has expired.', 410);
    if (grant.reservedOrderId) throw new StoreRewardsError('VOUCHER_IN_USE', 'This voucher is already applied to an online order.', 409);
    if (!grant.codeExpiresAt || grant.codeExpiresAt <= now) throw new StoreRewardsError('CODE_EXPIRED', 'This code has expired. Ask the customer for a new one.', 410);

    const limits = await getLimits(prisma);
    const today = await prisma.storeRewardGrant.count({
        where: { userId: grant.userId, businessProfileId, status: 'REDEEMED', redeemedAt: { gte: new Date(now.getTime() - DAY_MS) } },
    });
    if (today >= limits.maxRedemptionsPerCustomerPerDay) {
        throw new StoreRewardsError('DAILY_LIMIT', 'This customer has reached the daily limit for vouchers at this store.', 429);
    }

    const reward = await prisma.storeReward.findUnique({ where: { id: grant.rewardId } });
    let discountPesewas = null;
    let order = null;
    if (orderId) {
        order = await prisma.businessOrder.findFirst({
            where: { id: orderId, businessProfileId, customerId: grant.userId },
            select: { id: true, status: true, amountGhs: true, orderRef: true, promotionId: true, discountAmount: true },
        });
        if (!order) throw new StoreRewardsError('ORDER_MISMATCH', 'That order is not this customer\'s order at this store.', 409);
        if (['CANCELLED', 'REFUNDED'].includes(order.status)) throw new StoreRewardsError('ORDER_NOT_OPEN', 'That order is cancelled or refunded.', 409);
        if (order.promotionId || Number(order.discountAmount) > 0) throw new StoreRewardsError('DISCOUNT_ALREADY_ON_ORDER', 'This order already has a discount.', 409);
        // One voucher per order: an order that already carries a checkout voucher takes no second one at the till.
        if (await prisma.storeRewardGrant.count({ where: { reservedOrderId: order.id } })) {
            throw new StoreRewardsError('ORDER_HAS_VOUCHER', 'That order already has a voucher applied.', 409);
        }
        const amount = engine.toPesewas(order.amountGhs === null || order.amountGhs === undefined ? null : String(order.amountGhs));
        discountPesewas = engine.discountFor(reward, amount, null);
    }

    let redeemed;
    try {
      redeemed = await prisma.$transaction(async (tx) => {
        const res = await tx.storeRewardGrant.updateMany({
            where: { id: grant.id, status: 'AVAILABLE', expiresAt: { gt: now }, reservedOrderId: null },
            data: {
                status: 'REDEEMED', redeemedAt: now, redeemedByUserId: actorUserId, redeemedOrderId: order ? order.id : null,
                // The till voucher also takes the order's single voucher slot (the unique reservedOrderId), so
                // it and a checkout voucher on the same order exclude each other in the database, not by a
                // check that two requests could both pass. No checkout discount is recorded: reservedDiscountGhs stays null.
                ...(order ? { reservedOrderId: order.id, reservedAt: now } : {}),
                redemptionKey: redemptionKey || null, discountCedi: discountPesewas === null ? null : engine.fromPesewas(discountPesewas),
                codeHash: null, codeExpiresAt: null,
            },
        });
        if (res.count !== 1) throw new StoreRewardsError('ALREADY_REDEEMED', 'This voucher has already been used.', 409);
        await tx.storeRewardEvent.create({
            data: {
                businessProfileId, userId: grant.userId, actorUserId, type: 'REDEEMED', grantId: grant.id, createdAt: now,
                detail: { rewardId: grant.rewardId, orderId: order ? order.id : null, discountCedi: discountPesewas === null ? null : engine.fromPesewas(discountPesewas), redemptionKey: redemptionKey || null },
            },
        });
        return tx.storeRewardGrant.findUnique({ where: { id: grant.id } });
      });
    } catch (err) {
        if (err && err.code === 'P2002') throw new StoreRewardsError('ORDER_HAS_VOUCHER', 'That order already has a voucher applied.', 409);
        throw err;
    }
    return { ...(await presentRedemption(prisma, redeemed, now)), replayed: false };
}

async function presentRedemption(prisma, grant, now) {
    const [reward, customer] = await Promise.all([
        prisma.storeReward.findUnique({ where: { id: grant.rewardId } }),
        prisma.user.findUnique({ where: { id: grant.userId }, select: { id: true, username: true } }),
    ]);
    return {
        grantId: grant.id, status: effectiveStatus(grant, now), redeemedAt: grant.redeemedAt || null, redeemedOrderId: grant.redeemedOrderId || null,
        discountCedi: grant.discountCedi === null || grant.discountCedi === undefined ? null : engine.fromPesewas(engine.toPesewas(String(grant.discountCedi))),
        reward: presentReward(reward), customer: customer ? { userId: customer.id, username: customer.username } : null,
    };
}

/**
 * What this voucher would take off one of the customer's own unpaid orders.
 * A quote only: it reserves nothing and writes nothing, and the voucher is not
 * used until the till redeems it. Everything is worked out here from the
 * server's own records (the order's cedi total, the voucher as it was granted,
 * the platform limits as they are now); the caller sends two ids and no amount.
 * Cedi only: an order with no cedi total cannot be quoted.
 */
async function quoteForOrder(prisma, { userId, grantId, orderId, now = new Date() }) {
    const limits = await getLimits(prisma);
    if (limits.killSwitch) throw new StoreRewardsError('REWARDS_DISABLED', 'Rewards are switched off at the moment.', 409);
    const grant = await prisma.storeRewardGrant.findFirst({ where: { id: grantId, userId } });
    if (!grant) throw new StoreRewardsError('GRANT_NOT_FOUND', 'Voucher not found.', 404);
    const status = effectiveStatus(grant, now);
    if (status !== 'AVAILABLE') throw new StoreRewardsError(`VOUCHER_${status}`, `This voucher is ${status.toLowerCase()}.`, 409);
    if (grant.reservedOrderId && grant.reservedOrderId !== orderId) {
        throw new StoreRewardsError('VOUCHER_IN_USE', 'This voucher is already applied to another order.', 409);
    }
    const order = await prisma.businessOrder.findFirst({
        where: { id: orderId, customerId: userId, businessProfileId: grant.businessProfileId },
        select: { id: true, status: true, currency: true, amountGhs: true, orderRef: true, promotionId: true, discountAmount: true },
    });
    if (!order) throw new StoreRewardsError('ORDER_MISMATCH', 'That order is not yours at the store this voucher is for.', 409);
    if (order.status !== 'AWAITING_PAYMENT') throw new StoreRewardsError('ORDER_NOT_OPEN', 'A voucher can only be quoted on an order that is waiting for payment.', 409);
    const total = engine.toPesewas(order.amountGhs === null || order.amountGhs === undefined ? null : String(order.amountGhs));
    if (order.currency !== 'GHS' || total === null) throw new StoreRewardsError('ORDER_NOT_CEDI', 'Vouchers apply to cedi orders only.', 409);
    if (order.promotionId || Number(order.discountAmount) > 0) throw new StoreRewardsError('DISCOUNT_ALREADY_ON_ORDER', 'This order already has a discount.', 409);
    const reward = await prisma.storeReward.findUnique({ where: { id: grant.rewardId } });
    if (!reward) throw new StoreRewardsError('GRANT_NOT_FOUND', 'Voucher not found.', 404);
    if (grant.reservedOrderId === order.id) {
        // Already applied to this order: the total on the order is the discounted one.
        const off = engine.toPesewas(String(grant.reservedDiscountGhs));
        return {
            grantId: grant.id, orderId: order.id, orderRef: order.orderRef || null, currency: 'GHS', applicable: false, reason: 'ALREADY_APPLIED', applied: true,
            orderTotalCedi: engine.fromPesewas(total + off), discountCedi: engine.fromPesewas(off), totalAfterCedi: engine.fromPesewas(total),
            minSpendCedi: presentReward(reward).minSpendCedi, expiresAt: grant.expiresAt, reward: presentReward(reward),
        };
    }

    const { off, applicable, reason } = priceVoucher({ reward, grant, limits, totalPesewas: total });
    return {
        grantId: grant.id, orderId: order.id, orderRef: order.orderRef || null, currency: 'GHS', applicable, reason,
        orderTotalCedi: engine.fromPesewas(total),
        discountCedi: off === null ? null : engine.fromPesewas(off),
        totalAfterCedi: off === null ? null : engine.fromPesewas(total - off),
        minSpendCedi: presentReward(reward).minSpendCedi, expiresAt: grant.expiresAt,
        reward: presentReward(reward),
    };
}

/** Cancel a voucher (business or admin), with a reason. A used voucher cannot be cancelled. */
async function revokeGrant(prisma, { grantId, businessProfileId = null, actorUserId, reason, now = new Date() }) {
    const why = String(reason || '').trim();
    if (!why || why.length > 300) throw new StoreRewardsError('REASON_REQUIRED', 'A reason of up to 300 characters is required.', 400);
    const grant = await prisma.storeRewardGrant.findFirst({ where: { id: grantId, ...(businessProfileId ? { businessProfileId } : {}) } });
    if (!grant) throw new StoreRewardsError('GRANT_NOT_FOUND', 'Voucher not found.', 404);
    if (grant.status === 'REDEEMED') throw new StoreRewardsError('ALREADY_REDEEMED', 'A used voucher cannot be cancelled.', 409);
    // Applied to an unpaid order: the customer's total already carries it. It is let go (or used) when that order is.
    if (grant.reservedOrderId) throw new StoreRewardsError('VOUCHER_IN_USE', 'This voucher is applied to an order and cannot be cancelled until that order is paid or let go.', 409);
    return prisma.$transaction(async (tx) => {
        const res = await tx.storeRewardGrant.updateMany({
            where: { id: grant.id, status: { in: ['AVAILABLE', 'EXPIRED'] }, reservedOrderId: null },
            data: { status: 'REVOKED', revokedAt: now, revokedReason: why, codeHash: null, codeExpiresAt: null },
        });
        if (res.count !== 1) throw new StoreRewardsError('VOUCHER_UNAVAILABLE', 'This voucher can no longer be cancelled.', 409);
        await tx.storeRewardEvent.create({
            data: { businessProfileId: grant.businessProfileId, userId: grant.userId, actorUserId, type: 'REVOKED', grantId: grant.id, detail: { reason: why }, createdAt: now },
        });
        return { grantId: grant.id, status: 'REVOKED' };
    });
}

/** The business's own list of vouchers it has issued, newest first. Customer names only: no ranking. */
async function listForBusiness(prisma, { businessProfileId, status = null, now = new Date(), limit = 100, offset = 0 }) {
    const grants = await prisma.storeRewardGrant.findMany({ where: { businessProfileId }, orderBy: { grantedAt: 'desc' }, take: Math.min(limit, 200), skip: offset });
    const users = grants.length ? await prisma.user.findMany({ where: { id: { in: [...new Set(grants.map((g) => g.userId))] } }, select: { id: true, username: true } }) : [];
    const rewards = grants.length ? await prisma.storeReward.findMany({ where: { id: { in: [...new Set(grants.map((g) => g.rewardId))] } } }) : [];
    const userById = new Map(users.map((u) => [u.id, u]));
    const rewardById = new Map(rewards.map((r) => [r.id, r]));
    let rows = grants.map((g) => ({
        ...presentGrant(g, rewardById.get(g.rewardId), now),
        customer: userById.get(g.userId) ? { userId: g.userId, username: userById.get(g.userId).username } : null,
        faceValueCedi: engine.fromPesewas(engine.toPesewas(String(g.faceValueCedi))),
        discountCedi: g.discountCedi === null || g.discountCedi === undefined ? null : engine.fromPesewas(engine.toPesewas(String(g.discountCedi))),
    }));
    if (status) rows = rows.filter((r) => r.status === status);
    return rows;
}

/** For a job: write EXPIRED onto vouchers whose date has passed. Reads never depend on this. */
async function expireDueGrants(prisma, { now = new Date(), limit = 500 } = {}) {
    const due = await prisma.storeRewardGrant.findMany({ where: { status: 'AVAILABLE', expiresAt: { lte: now }, reservedOrderId: null }, select: { id: true, businessProfileId: true, userId: true }, take: limit });
    let expired = 0;
    for (const g of due) {
        const res = await prisma.storeRewardGrant.updateMany({ where: { id: g.id, status: 'AVAILABLE', expiresAt: { lte: now }, reservedOrderId: null }, data: { status: 'EXPIRED', codeHash: null, codeExpiresAt: null } });
        if (res.count === 1) {
            expired += 1;
            await prisma.storeRewardEvent.create({ data: { businessProfileId: g.businessProfileId, userId: g.userId, type: 'EXPIRED', grantId: g.id, detail: {}, createdAt: now } });
        }
    }
    return { expired };
}

module.exports = {
    effectiveStatus, presentGrant, presentReward, listWallet, requestCode, quoteForOrder, redeem, revokeGrant, listForBusiness, expireDueGrants,
    hashCode, normaliseCode, CODE_LENGTH, PAID_STATUSES,
};
