// controllers/storeRewardsController.js
// =============================================================================
// HTTP for store rewards. Thin: the rules live in services/storeRewards.
// Every response is { success, ... }. A value the server does not know is null.
// A database without the StoreReward* tables answers 503, never a guess.
// =============================================================================
'use strict';

const logger = require('../src/config/logger');
const { audit } = require('../utils/audit');
const { StoreRewardsError, getLimits, updateLimits } = require('../services/storeRewards/limits');
const program = require('../services/storeRewards/programService');
const progress = require('../services/storeRewards/progressService');
const redemption = require('../services/storeRewards/redemptionService');
const checkout = require('../services/storeRewards/checkoutService');
const draws = require('../services/storeRewards/drawService');
const engine = require('../services/storeRewards/engine');

const prismaOf = (req) => req.app.get('prisma');

function fail(res, err, where) {
    if (err instanceof StoreRewardsError) {
        return res.status(err.status).json({ success: false, code: err.code, message: err.message, ...(err.detail ? { detail: err.detail } : {}) });
    }
    // P2021/P2022: the table or column is not there yet (the migration has not been applied).
    if (err && (err.code === 'P2021' || err.code === 'P2022')) {
        logger.error({ err }, `[storeRewards] ${where}: tables not installed`);
        return res.status(503).json({ success: false, code: 'NOT_INSTALLED', message: 'Store rewards are not available yet.' });
    }
    logger.error({ err }, `[storeRewards] ${where}`);
    return res.status(500).json({ success: false, message: 'Something went wrong.' });
}

const wrap = (where, fn) => async (req, res) => {
    try {
        return await fn(req, res);
    } catch (err) {
        return fail(res, err, where);
    }
};

const intParam = (v) => { const n = Number(v); return Number.isInteger(n) && n > 0 ? n : null; };
const pageOf = (req) => ({
    limit: Math.min(Math.max(parseInt(req.query.limit, 10) || 50, 1), 200),
    offset: Math.max(parseInt(req.query.offset, 10) || 0, 0),
});

// ── Business side (the route checks the caller acts for :businessId) ─────────
const getProgram = wrap('getProgram', async (req, res) => {
    const view = await program.getProgramView(prismaOf(req), req.params.businessId);
    res.json({ success: true, ...view });
});

const saveProgram = wrap('saveProgram', async (req, res) => {
    const saved = await program.saveProgram(prismaOf(req), { businessProfileId: req.params.businessId, actorUserId: req.user.id, body: req.body });
    res.json({ success: true, program: saved });
});

const createReward = wrap('createReward', async (req, res) => {
    const reward = await program.createReward(prismaOf(req), { businessProfileId: req.params.businessId, actorUserId: req.user.id, body: req.body });
    res.status(201).json({ success: true, reward });
});
const updateReward = wrap('updateReward', async (req, res) => {
    const reward = await program.updateReward(prismaOf(req), { businessProfileId: req.params.businessId, actorUserId: req.user.id, rewardId: req.params.rewardId, body: req.body });
    res.json({ success: true, reward });
});
const archiveReward = wrap('archiveReward', async (req, res) => {
    const reward = await program.archiveReward(prismaOf(req), { businessProfileId: req.params.businessId, actorUserId: req.user.id, rewardId: req.params.rewardId });
    res.json({ success: true, reward });
});

const createRule = wrap('createRule', async (req, res) => {
    const rule = await program.createRule(prismaOf(req), { businessProfileId: req.params.businessId, actorUserId: req.user.id, body: req.body });
    res.status(201).json({ success: true, rule });
});
const updateRule = wrap('updateRule', async (req, res) => {
    const rule = await program.updateRule(prismaOf(req), { businessProfileId: req.params.businessId, actorUserId: req.user.id, ruleId: req.params.ruleId, body: req.body });
    res.json({ success: true, rule });
});
const archiveRule = wrap('archiveRule', async (req, res) => {
    const rule = await program.archiveRule(prismaOf(req), { businessProfileId: req.params.businessId, actorUserId: req.user.id, ruleId: req.params.ruleId });
    res.json({ success: true, rule });
});

/** The till: redeem a customer's code. Idempotent on `redemptionKey`. */
const redeem = wrap('redeem', async (req, res) => {
    const key = req.get('Idempotency-Key') || (req.body && req.body.redemptionKey) || null;
    if (key && String(key).length > 100) return res.status(400).json({ success: false, code: 'INVALID_KEY', message: 'The redemption key is too long.' });
    const result = await redemption.redeem(prismaOf(req), {
        businessProfileId: req.params.businessId, actorUserId: req.user.id,
        code: req.body && req.body.code, orderId: (req.body && req.body.orderId) || null, redemptionKey: key ? String(key) : null,
    });
    res.json({ success: true, redemption: result });
});

const listBusinessGrants = wrap('listBusinessGrants', async (req, res) => {
    const { limit, offset } = pageOf(req);
    const grants = await redemption.listForBusiness(prismaOf(req), { businessProfileId: req.params.businessId, status: req.query.status || null, limit, offset });
    res.json({ success: true, grants });
});

const revokeBusinessGrant = wrap('revokeBusinessGrant', async (req, res) => {
    const result = await redemption.revokeGrant(prismaOf(req), {
        grantId: req.params.grantId, businessProfileId: req.params.businessId, actorUserId: req.user.id, reason: req.body && req.body.reason,
    });
    res.json({ success: true, ...result });
});

/**
 * The business's own customers at its own program: a plain list, newest
 * activity first or by name. Never ranked by value, never a board.
 */
const listCustomers = wrap('listCustomers', async (req, res) => {
    const prisma = prismaOf(req);
    const businessProfileId = req.params.businessId;
    const { limit, offset } = pageOf(req);
    const limits = await getLimits(prisma);
    const orders = await prisma.businessOrder.findMany({
        where: { businessProfileId, customerId: { not: null }, status: { in: progress.PAID_STATUSES } },
        select: { customerId: true, createdAt: true, amountGhs: true }, orderBy: { createdAt: 'desc' }, take: 5000,
    });
    const min = engine.toPesewas(limits.minOrderCedi) || 0;
    const byUser = new Map();
    for (const o of orders) {
        const p = engine.toPesewas(o.amountGhs === null || o.amountGhs === undefined ? null : String(o.amountGhs));
        if (min > 0 && (p === null || p < min)) continue;
        const row = byUser.get(o.customerId) || { userId: o.customerId, orderCount: 0, lastOrderAt: o.createdAt };
        row.orderCount += 1;
        byUser.set(o.customerId, row);
    }
    const ids = [...byUser.keys()];
    const users = ids.length ? await prisma.user.findMany({ where: { id: { in: ids } }, select: { id: true, username: true } }) : [];
    const held = ids.length
        ? await prisma.storeRewardGrant.findMany({ where: { businessProfileId, userId: { in: ids }, status: 'AVAILABLE', expiresAt: { gt: new Date() } }, select: { userId: true } })
        : [];
    const heldBy = new Map();
    for (const g of held) heldBy.set(g.userId, (heldBy.get(g.userId) || 0) + 1);
    const nameOf = new Map(users.map((u) => [u.id, u.username]));
    let rows = ids.map((id) => ({ ...byUser.get(id), username: nameOf.get(id) || null, vouchersHeld: heldBy.get(id) || 0 }));
    rows = req.query.sort === 'name'
        ? rows.sort((a, b) => String(a.username).localeCompare(String(b.username)))
        : rows.sort((a, b) => b.lastOrderAt - a.lastOrderAt);
    res.json({ success: true, customers: rows.slice(offset, offset + limit), total: rows.length });
});

// ── Customer side: always the caller's own data ──────────────────────────────
const myProgress = wrap('myProgress', async (req, res) => {
    const prisma = prismaOf(req);
    const p = await progress.getProgress(prisma, { userId: req.user.id, businessProfileId: req.params.businessId });
    // Reading is also a good moment to give out what has been earned and not yet issued.
    const issued = await progress.evaluateCustomer(prisma, { userId: req.user.id, businessProfileId: req.params.businessId });
    const fresh = issued.length ? await progress.getProgress(prisma, { userId: req.user.id, businessProfileId: req.params.businessId }) : p;
    res.json({ success: true, progress: fresh, newVouchers: issued.length });
});

/** "Your stores": the stores where the caller holds a voucher or has a program to follow. */
const myStores = wrap('myStores', async (req, res) => {
    const prisma = prismaOf(req);
    const mine = await prisma.storeRewardGrant.findMany({ where: { userId: req.user.id }, select: { businessProfileId: true }, take: 200 });
    const orders = await prisma.businessOrder.findMany({
        where: { customerId: req.user.id, status: { in: progress.PAID_STATUSES } }, select: { businessProfileId: true }, distinct: ['businessProfileId'], take: 100,
    });
    const ids = [...new Set([...mine.map((g) => g.businessProfileId), ...orders.map((o) => o.businessProfileId)])];
    const programs = ids.length ? await prisma.storeRewardProgram.findMany({ where: { businessProfileId: { in: ids } }, select: { businessProfileId: true } }) : [];
    const stores = [];
    for (const p of programs) {
        stores.push(await progress.getProgress(prisma, { userId: req.user.id, businessProfileId: p.businessProfileId }));
    }
    res.json({ success: true, stores });
});

const myGrants = wrap('myGrants', async (req, res) => {
    const grants = await redemption.listWallet(prismaOf(req), { userId: req.user.id, status: req.query.status || null });
    res.json({ success: true, grants });
});

const myGrantCode = wrap('myGrantCode', async (req, res) => {
    const result = await redemption.requestCode(prismaOf(req), { userId: req.user.id, grantId: req.params.grantId });
    res.json({ success: true, ...result });
});

/** What a voucher would take off one of the caller's own unpaid orders. Reads only; the till uses it up. */
const myGrantQuote = wrap('myGrantQuote', async (req, res) => {
    const orderId = typeof req.query.orderId === 'string' ? req.query.orderId.trim() : '';
    if (!orderId || orderId.length > 64) return res.status(400).json({ success: false, code: 'INVALID_VALUE', message: 'orderId is required.' });
    const quote = await redemption.quoteForOrder(prismaOf(req), { userId: req.user.id, grantId: req.params.grantId, orderId });
    res.json({ success: true, quote });
});

/**
 * Apply one of the caller's vouchers to one of the caller's unpaid cedi orders.
 * Body: { orderId }. Header: Idempotency-Key. No amount is read from the client:
 * the server works the discount out and changes the order total itself.
 */
const myGrantApply = wrap('myGrantApply', async (req, res) => {
    const orderId = req.body && typeof req.body.orderId === 'string' ? req.body.orderId.trim() : '';
    if (!orderId || orderId.length > 64) return res.status(400).json({ success: false, code: 'INVALID_VALUE', message: 'orderId is required.' });
    const key = req.get('Idempotency-Key');
    const applied = await checkout.applyToOrder(prismaOf(req), { userId: req.user.id, grantId: req.params.grantId, orderId, idempotencyKey: key ? key.trim() : '' });
    res.status(applied.replayed ? 200 : 201).json({ success: true, applied });
});

/** Let a voucher go from an order that is still unpaid. */
const myGrantRelease = wrap('myGrantRelease', async (req, res) => {
    const released = await checkout.releaseFromOrder(prismaOf(req), { userId: req.user.id, grantId: req.params.grantId });
    res.json({ success: true, released });
});

/** The store's view of the voucher on one of its orders. */
const businessOrderReward = wrap('businessOrderReward', async (req, res) => {
    const out = await checkout.rewardOnOrder(prismaOf(req), { businessProfileId: req.params.businessId, orderId: req.params.orderId });
    res.json({ success: true, orderReward: out });
});

const myDraw = wrap('myDraw', async (req, res) => {
    const draw = await draws.getCustomerDrawStatus(prismaOf(req), { userId: req.user.id, businessProfileId: req.params.businessId });
    res.json({ success: true, draw });
});

const getPreferences = wrap('getPreferences', async (req, res) => {
    const pref = await prismaOf(req).storeRewardPreference.findUnique({ where: { userId: req.user.id } });
    res.json({ success: true, preferences: { nameInDraw: pref ? pref.nameInDraw : false, notify: pref ? pref.notify : true } });
});

const savePreferences = wrap('savePreferences', async (req, res) => {
    const data = {};
    for (const k of ['nameInDraw', 'notify']) {
        if (req.body && req.body[k] !== undefined) {
            if (typeof req.body[k] !== 'boolean') return res.status(400).json({ success: false, code: 'INVALID_VALUE', message: `${k} must be true or false.` });
            data[k] = req.body[k];
        }
    }
    if (!Object.keys(data).length) return res.status(400).json({ success: false, code: 'INVALID_VALUE', message: 'Nothing to change.' });
    const pref = await prismaOf(req).storeRewardPreference.upsert({ where: { userId: req.user.id }, create: { userId: req.user.id, ...data }, update: data });
    res.json({ success: true, preferences: { nameInDraw: pref.nameInDraw, notify: pref.notify } });
});

// ── Admin ────────────────────────────────────────────────────────────────────
const adminGetLimits = wrap('adminGetLimits', async (req, res) => {
    res.json({ success: true, limits: await getLimits(prismaOf(req)) });
});

const adminUpdateLimits = wrap('adminUpdateLimits', async (req, res) => {
    const limits = await updateLimits(prismaOf(req), { adminId: req.user.id, adminName: req.user.username, body: req.body, ipAddress: req.ip });
    res.json({ success: true, limits });
});

const adminRunDraw = wrap('adminRunDraw', async (req, res) => {
    const businessProfileId = req.body && req.body.businessProfileId;
    if (!businessProfileId) return res.status(400).json({ success: false, code: 'INVALID_VALUE', message: 'businessProfileId is required.' });
    const prisma = prismaOf(req);
    const result = await draws.runWeeklyDraw(prisma, { businessProfileId: String(businessProfileId), weekKey: (req.body && req.body.weekKey) || null, actorUserId: req.user.id });
    if (!result.alreadyRun) {
        await audit(prisma, { actorId: req.user.id, actorName: req.user.username, action: 'STORE_REWARD_DRAW_RUN', targetType: 'BUSINESS', targetId: String(businessProfileId), metadata: { weekKey: result.draw.weekKey, status: result.draw.status, skipReason: result.draw.skipReason }, ipAddress: req.ip });
    }
    res.status(result.alreadyRun ? 200 : 201).json({ success: true, ...result, draw: await draws.withWinnerUsernames(prisma, result.draw) });
});

const adminListDraws = wrap('adminListDraws', async (req, res) => {
    const prisma = prismaOf(req);
    const list = await draws.listDraws(prisma, { businessProfileId: req.query.businessProfileId || null });
    res.json({ success: true, draws: await draws.withWinnerUsernames(prisma, list) });
});

const adminRevokeGrant = wrap('adminRevokeGrant', async (req, res) => {
    const prisma = prismaOf(req);
    const result = await redemption.revokeGrant(prisma, { grantId: req.params.grantId, actorUserId: req.user.id, reason: req.body && req.body.reason });
    await audit(prisma, { actorId: req.user.id, actorName: req.user.username, action: 'STORE_REWARD_REVOKE', targetType: 'STORE_REWARD_GRANT', targetId: req.params.grantId, metadata: { reason: req.body.reason }, ipAddress: req.ip });
    res.json({ success: true, ...result });
});

module.exports = {
    getProgram, saveProgram, createReward, updateReward, archiveReward, createRule, updateRule, archiveRule,
    redeem, listBusinessGrants, revokeBusinessGrant, listCustomers,
    myProgress, myStores, myGrants, myGrantCode, myGrantQuote, myGrantApply, myGrantRelease, businessOrderReward, myDraw, getPreferences, savePreferences,
    adminGetLimits, adminUpdateLimits, adminRunDraw, adminListDraws, adminRevokeGrant,
    intParam,
};
