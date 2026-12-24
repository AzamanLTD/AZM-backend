// services/storeRewards/progressService.js
// =============================================================================
// A customer's progress at one store, computed from the server's own record of
// PAID orders, and the issuing of vouchers when a rule is complete.
//
// Nothing here trusts the app: a streak, a count or a reward exists only
// because paid orders exist. Progress is never stored, so a refund that moves
// an order out of the paid statuses lowers it at once. A voucher already issued
// is not clawed back by that alone: an admin or the business revokes it.
//
// One issuance per qualifying event: every voucher carries an idempotency key
// built from the rule and the cycle it completes, with a unique index behind
// it, so a replay, a double read or two requests at once issue it once.
// =============================================================================
'use strict';

const { StoreRewardsError, getLimits } = require('./limits');
const engine = require('./engine');
const { hashPhone } = require('../identity/phoneHash');

/** An order counts once it is paid. DISPUTED, REFUNDED, CANCELLED and unpaid orders never do. */
const PAID_STATUSES = Object.freeze(['PAID', 'DELIVERED', 'COMPLETED']);
const DAY_MS = 86400000;

/** Is the program on, in its dates, and not switched off by the platform? */
function programState(program, limits, kybStatus, now) {
    if (!program) return 'NONE';
    if (limits.killSwitch) return 'PLATFORM_OFF';
    if (!program.enabled) return 'PAUSED';
    if (program.startsAt && now < program.startsAt) return 'NOT_STARTED';
    if (program.endsAt && now >= program.endsAt) return 'ENDED';
    if (limits.requireKybVerified && kybStatus !== 'VERIFIED') return 'PAUSED';
    return 'ACTIVE';
}

/**
 * Why this customer cannot earn at this business, or null. The owner, anyone
 * with a seat on the business, and anyone sharing the owner's verified phone
 * earn nothing there.
 */
async function exclusionReason(prisma, { businessProfileId, userId }) {
    const business = await prisma.businessProfile.findUnique({ where: { id: businessProfileId }, select: { id: true, userId: true } });
    if (!business) return 'NO_BUSINESS';
    if (business.userId === userId) return 'OWNER';
    const seat = await prisma.businessEmployee.findFirst({
        where: { businessProfileId, userId, status: { in: ['ACTIVE', 'SUSPENDED', 'ON_LEAVE'] } }, select: { id: true },
    });
    if (seat) return 'STAFF';
    const [owner, customer] = await Promise.all([
        prisma.user.findUnique({ where: { id: business.userId }, select: { phoneHash: true, phoneNumber: true } }),
        prisma.user.findUnique({ where: { id: userId }, select: { phoneHash: true, phoneNumber: true } }),
    ]);
    // A number is verified on one account at a time. The account it moved from
    // keeps it as typed text, so moving it does not hide that the two share it.
    if (owner && customer) {
        const sharedWith = (proved, other) => Boolean(proved.phoneHash)
            && (proved.phoneHash === other.phoneHash || proved.phoneHash === hashPhone(other.phoneNumber));
        if (sharedWith(owner, customer) || sharedWith(customer, owner)) return 'SHARED_PHONE';
    }
    return null;
}

/** The customer's qualifying paid orders at the business since `from`, oldest first. */
async function qualifyingOrders(prisma, { businessProfileId, userId, from, to, limits }) {
    const where = { businessProfileId, customerId: userId, status: { in: PAID_STATUSES } };
    if (from || to) where.createdAt = { ...(from ? { gte: from } : {}), ...(to ? { lt: to } : {}) };
    const rows = await prisma.businessOrder.findMany({
        where, select: { id: true, createdAt: true, amountGhs: true }, orderBy: { createdAt: 'asc' }, take: 5000,
    });
    const min = engine.toPesewas(limits.minOrderCedi) || 0;
    const out = [];
    for (const r of rows) {
        const amountPesewas = engine.toPesewas(r.amountGhs === null || r.amountGhs === undefined ? null : String(r.amountGhs));
        // An order whose cedi amount is not known cannot be shown to meet the minimum.
        if (min > 0 && (amountPesewas === null || amountPesewas < min)) continue;
        out.push({ id: r.id, createdAt: r.createdAt, amountPesewas });
    }
    return out;
}

async function loadRulesAndRewards(prisma, program) {
    const [rules, rewards] = await Promise.all([
        prisma.storeRewardRule.findMany({ where: { programId: program.id, status: 'ACTIVE' }, orderBy: { createdAt: 'asc' } }),
        prisma.storeReward.findMany({ where: { programId: program.id } }),
    ]);
    return { rules, rewardById: new Map(rewards.map((r) => [r.id, r])) };
}

const ordersSince = (orders, from) => orders.filter((o) => o.createdAt >= from);

/**
 * Where the customer stands at one store. Every value that cannot be known is
 * null (the app shows a dash), never 0.
 */
async function getProgress(prisma, { userId, businessProfileId, now = new Date() }) {
    const [limits, program, biz] = await Promise.all([
        getLimits(prisma),
        prisma.storeRewardProgram.findUnique({ where: { businessProfileId } }),
        prisma.businessProfile.findUnique({ where: { id: businessProfileId }, select: { id: true, businessName: true, kybStatus: true } }),
    ]);
    if (!biz) throw new StoreRewardsError('BUSINESS_NOT_FOUND', 'Business not found.', 404);
    const state = programState(program, limits, biz.kybStatus, now);
    const base = {
        businessProfileId, businessName: biz.businessName || null, programState: state,
        timezone: program ? program.timezone : null, termsText: program ? program.termsText || null : null,
        excluded: null, orderCount: null, spendCedi: null, lastOrderAt: null, rules: [], vouchersAvailable: null,
    };
    if (!program || state === 'NONE') return base;
    const excluded = await exclusionReason(prisma, { businessProfileId, userId });
    if (excluded) return { ...base, excluded };

    const { rules, rewardById } = await loadRulesAndRewards(prisma, program);
    const earliest = rules.length ? new Date(Math.min(...rules.map((r) => r.countFrom.getTime()))) : now;
    const all = await qualifyingOrders(prisma, { businessProfileId, userId, from: earliest, limits });
    const available = await prisma.storeRewardGrant.count({ where: { userId, businessProfileId, status: 'AVAILABLE', expiresAt: { gt: now } } });
    const spend = engine.sumSpend(all);
    return {
        ...base,
        orderCount: all.length,
        spendCedi: engine.fromPesewas(spend),
        lastOrderAt: all.length ? all[all.length - 1].createdAt : null,
        vouchersAvailable: available,
        rules: rules.map((rule) => {
            const mine = ordersSince(all, rule.countFrom);
            const reward = rewardById.get(rule.rewardId);
            return {
                ruleId: rule.id, kind: rule.kind, repeatable: rule.repeatable,
                reward: reward ? { id: reward.id, title: reward.title, type: reward.type, validDays: reward.validDays } : null,
                progress: engine.ruleProgress({ ...rule, thresholdCedi: rule.thresholdCedi === null ? null : String(rule.thresholdCedi) }, mine, program.timezone, now),
            };
        }),
    };
}

const isUniqueViolation = (err) => err && (err.code === 'P2002' || /Unique constraint/i.test(String(err.message)));

/**
 * Issue the vouchers the customer has earned and not yet been given. Safe to
 * call as often as you like (on a read, on an order being paid, from a job):
 * each cycle of each rule is issued once. Returns the vouchers issued now.
 */
async function evaluateCustomer(prisma, { userId, businessProfileId, now = new Date() }) {
    const [limits, program, biz] = await Promise.all([
        getLimits(prisma),
        prisma.storeRewardProgram.findUnique({ where: { businessProfileId } }),
        prisma.businessProfile.findUnique({ where: { id: businessProfileId }, select: { id: true, kybStatus: true } }),
    ]);
    if (!biz || programState(program, limits, biz.kybStatus, now) !== 'ACTIVE') return [];
    if (await exclusionReason(prisma, { businessProfileId, userId })) return [];

    const { rules, rewardById } = await loadRulesAndRewards(prisma, program);
    if (!rules.length) return [];
    const earliest = new Date(Math.min(...rules.map((r) => r.countFrom.getTime())));
    const all = await qualifyingOrders(prisma, { businessProfileId, userId, from: earliest, limits });
    const issued = [];
    const weekAgo = new Date(now.getTime() - 7 * DAY_MS);

    for (const rule of rules) {
        const reward = rewardById.get(rule.rewardId);
        if (!reward || reward.status !== 'ACTIVE') continue;
        const mine = ordersSince(all, rule.countFrom);
        const cycles = engine.earnedCycles({ ...rule, thresholdCedi: rule.thresholdCedi === null ? null : String(rule.thresholdCedi) }, mine, program.timezone);
        for (const cycle of cycles) {
            const key = `${cycle.key}:user:${userId}`;
            const had = await prisma.storeRewardGrant.findUnique({ where: { idempotencyKey: key }, select: { id: true } });
            if (had) continue;
            // Caps that wait: the voucher stays earned and is issued on a later pass.
            const [lastForRule, weekly, ofThisReward] = await Promise.all([
                prisma.storeRewardGrant.findFirst({ where: { userId, ruleId: rule.id }, orderBy: { grantedAt: 'desc' }, select: { grantedAt: true } }),
                prisma.storeRewardGrant.count({ where: { userId, businessProfileId, grantedAt: { gte: weekAgo } } }),
                prisma.storeRewardGrant.count({ where: { userId, rewardId: reward.id } }),
            ]);
            if (rule.cooldownDays > 0 && lastForRule && now.getTime() - lastForRule.grantedAt.getTime() < rule.cooldownDays * DAY_MS) break;
            if (weekly >= limits.maxGrantsPerCustomerPerWeek) break;
            if (reward.perCustomerCap !== null && reward.perCustomerCap !== undefined && ofThisReward >= reward.perCustomerCap) break;
            const grant = await issueGrant(prisma, { program, reward, ruleId: rule.id, userId, key, source: 'RULE', drawId: null, now });
            if (grant) issued.push(grant);
            else break; // the reward's own issue cap is reached
        }
    }
    return issued;
}

/**
 * Create one voucher, its audit event, and count it against the reward's issue
 * cap, together. Returns null when the cap is reached; returns null too when
 * the key was already used (someone else issued it first).
 */
async function issueGrant(prisma, { program, reward, ruleId, userId, key, source, drawId, now }) {
    const run = async (tx) => {
        // Claim the reward's issue cap first, so a refusal writes nothing.
        const claimed = await tx.storeReward.updateMany({
            where: reward.totalIssueCap === null || reward.totalIssueCap === undefined
                ? { id: reward.id } : { id: reward.id, issuedCount: { lt: reward.totalIssueCap } },
            data: { issuedCount: { increment: 1 } },
        });
        if (claimed.count !== 1) return null;
        const grant = await tx.storeRewardGrant.create({
            data: {
                programId: program.id, businessProfileId: program.businessProfileId, userId, rewardId: reward.id, ruleId: ruleId || null,
                drawId: drawId || null, source, idempotencyKey: key, programVersion: program.version, faceValueCedi: reward.faceValueCedi,
                status: 'AVAILABLE', grantedAt: now, expiresAt: new Date(now.getTime() + reward.validDays * DAY_MS),
            },
        });
        await tx.storeRewardEvent.create({
            data: {
                businessProfileId: program.businessProfileId, userId, type: 'GRANTED', grantId: grant.id, drawId: drawId || null, createdAt: now,
                detail: { rewardId: reward.id, ruleId: ruleId || null, source, programVersion: program.version, idempotencyKey: key },
            },
        });
        return grant;
    };
    // Given a transaction client already, join it; otherwise open one. A repeat
    // of the same key fails the unique index and rolls the whole thing back.
    if (typeof prisma.$transaction !== 'function') return run(prisma);
    try {
        return await prisma.$transaction(run);
    } catch (err) {
        if (isUniqueViolation(err)) return null;
        throw err;
    }
}

/** Called when an order becomes paid. Never throws: a rewards problem must not fail a payment. */
async function onOrderPaid(prisma, orderId, { now = new Date(), logger = null } = {}) {
    try {
        const order = await prisma.businessOrder.findUnique({ where: { id: orderId }, select: { businessProfileId: true, customerId: true, status: true } });
        if (!order || !order.customerId || !PAID_STATUSES.includes(order.status)) return [];
        return await evaluateCustomer(prisma, { userId: order.customerId, businessProfileId: order.businessProfileId, now });
    } catch (err) {
        if (logger) logger.warn({ err, orderId }, '[storeRewards] onOrderPaid failed');
        return [];
    }
}

module.exports = {
    PAID_STATUSES, programState, exclusionReason, qualifyingOrders, getProgress, evaluateCustomer, issueGrant, onOrderPaid, isUniqueViolation,
};
