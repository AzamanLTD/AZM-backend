// controllers/earlyAccessController.js
// =============================================================================
// HTTP for early-access sign-up and the launch-edition setting. Thin: the rules
// live in services/earlyAccess. Every response is { success, ... }. A database
// without the tables answers 503, never a guess.
//
//   POST   /api/early-access                    sign-up (signed in or not)
//   GET    /api/early-access/mine               the signed-in user's features
//   DELETE /api/early-access/:feature           leave a list
//   GET    /api/config/launch-edition           public: what is locked
//   GET    /api/early-access/admin/summary      counts per feature
//   GET|PUT /api/early-access/admin/launch-edition   the setting
// =============================================================================
'use strict';

const logger = require('../src/config/logger');
const { EarlyAccessError, getLaunchEdition, updateLaunchEdition } = require('../services/earlyAccess/launchEdition');
const signups = require('../services/earlyAccess/signupService');
const { FEATURES } = require('../services/earlyAccess/features');

const prismaOf = (req) => req.app.get('prisma');

function fail(res, err, where) {
    if (err instanceof EarlyAccessError) {
        return res.status(err.status).json({ success: false, code: err.code, message: err.message, ...(err.code === 'UNKNOWN_FEATURE' ? { allowed: FEATURES } : {}) });
    }
    // P2021/P2022: the table or column is not there yet (the migration has not been applied).
    if (err && (err.code === 'P2021' || err.code === 'P2022')) {
        logger.error({ err }, `[earlyAccess] ${where}: tables not installed`);
        return res.status(503).json({ success: false, code: 'NOT_INSTALLED', message: 'Early access is not available yet.' });
    }
    logger.error({ err }, `[earlyAccess] ${where}`);
    return res.status(500).json({ success: false, message: 'Something went wrong.' });
}

const wrap = (where, fn) => async (req, res) => {
    try {
        return await fn(req, res);
    } catch (err) {
        return fail(res, err, where);
    }
};

// 201 the first time, 200 when the person was already on the list. joinedAt is
// the stored time either way, and only after the row exists.
const join = wrap('join', async (req, res) => {
    const { signup, created } = await signups.join(prismaOf(req), { user: req.user || null, body: req.body });
    res.status(created ? 201 : 200).json({ success: true, feature: signup.feature, joinedAt: signup.joinedAt, alreadyJoined: !created });
});

const mine = wrap('mine', async (req, res) => {
    const joined = await signups.mine(prismaOf(req), req.user.id);
    res.json({ success: true, features: joined.map((j) => j.feature), joined });
});

const leave = wrap('leave', async (req, res) => {
    const result = await signups.leave(prismaOf(req), { userId: req.user.id, feature: req.params.feature });
    res.json({ success: true, ...result });
});

// Public, read before sign-in, never cached: an admin's change shows at once.
const launchEdition = wrap('launchEdition', async (req, res) => {
    const setting = await getLaunchEdition(prismaOf(req));
    res.set('Cache-Control', 'no-store');
    res.json({ success: true, launchEdition: setting.launchEdition, lockedFeatures: setting.lockedFeatures, moneyPhase: setting.moneyPhase });
});

const adminGetLaunchEdition = wrap('adminGetLaunchEdition', async (req, res) => {
    res.json({ success: true, setting: await getLaunchEdition(prismaOf(req)), features: FEATURES });
});

const adminUpdateLaunchEdition = wrap('adminUpdateLaunchEdition', async (req, res) => {
    const setting = await updateLaunchEdition(prismaOf(req), { adminId: req.user.id, adminName: req.user.username, body: req.body, ipAddress: req.ip });
    res.json({ success: true, setting, features: FEATURES });
});

const adminSummary = wrap('adminSummary', async (req, res) => {
    res.json({ success: true, counts: await signups.counts(prismaOf(req)) });
});

module.exports = { join, mine, leave, launchEdition, adminGetLaunchEdition, adminUpdateLaunchEdition, adminSummary };
