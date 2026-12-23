// controllers/accountDeletionController.js
// =============================================================================
// HTTP for account deletion. Thin: the rules live in services/accountDeletion.
// Every response is { success, ... }. A database without the tables answers 503,
// never a guess.
//
//   POST /api/users/me/deletion-request          ask (re-auth and 2FA required)
//   GET  /api/users/me/deletion-request          status; ?blockers=1 adds the live list
//   POST /api/users/me/deletion-request/cancel   cancel during the grace period
//   POST /api/users/me/deletion-request/acknowledge-forfeit   agree again after earning more points
//   GET  /api/account-deletions/admin/requests          list (users.view)
//   GET  /api/account-deletions/admin/requests/:id      one request, with live blockers and the last dry-run report
//   GET  /api/account-deletions/admin/inbound-funds     money held for a closed account (users.view)
//   POST /api/account-deletions/admin/inbound-funds/:id/resolve   record a manual refund or a dismissal, once (platform.settings, 2FA)
//   GET|PUT /api/account-deletions/admin/settings       the switch (platform.settings)
// =============================================================================
'use strict';

const logger = require('../src/config/logger');
const { AccountDeletionError, getSetting, updateSetting } = require('../services/accountDeletion/setting');
const requests = require('../services/accountDeletion/requestService');
const { resolveFund } = require('../services/accountDeletion/inboundFunds');
const { computeBlockers } = require('../services/accountDeletion/blockers');
const { createNotifier } = require('../services/accountDeletion/notices');
const { STATUS, REASON_CODES } = require('../services/accountDeletion/constants');

const prismaOf = (req) => req.app.get('prisma');

// The app registers its notifier; otherwise the app's own notification and email services.
function notifierOf(req) {
    const registered = req.app.get('accountDeletionNotifier');
    if (registered) return registered;
    let emailService = null;
    try { emailService = require('../services/emailService'); } catch (_e) { /* no email: the notice is skipped */ }
    return createNotifier({ notificationService: req.app.get('notificationService'), emailService });
}

function fail(res, err, where) {
    if (err instanceof AccountDeletionError) {
        return res.status(err.status).json({ success: false, code: err.code, message: err.message, ...(err.code === 'INVALID_REASON' ? { allowed: REASON_CODES } : {}), ...err.extra });
    }
    // P2021/P2022: the table or column is not there yet (the migration has not been applied).
    if (err && (err.code === 'P2021' || err.code === 'P2022')) {
        logger.error({ err }, `[accountDeletion] ${where}: tables not installed`);
        return res.status(503).json({ success: false, code: 'NOT_INSTALLED', message: 'Account deletion is not available yet.' });
    }
    // A deletion that cannot check what blocks it is refused, never allowed.
    logger.error({ err }, `[accountDeletion] ${where}`);
    return res.status(500).json({ success: false, message: 'Something went wrong. Nothing was changed.' });
}

const wrap = (where, fn) => async (req, res) => {
    try {
        return await fn(req, res);
    } catch (err) {
        return fail(res, err, where);
    }
};

const emailOf = async (req, userId) => {
    const u = await prismaOf(req).user.findUnique({ where: { id: userId }, select: { email: true } });
    return u ? u.email : null;
};

// Runs before the re-auth step, so a person is not asked for a code for something that is switched off.
const requireEnabled = wrap('requireEnabled', async (req, res) => {
    const setting = await getSetting(prismaOf(req));
    if (!setting.enabled) {
        throw new AccountDeletionError('DELETION_NOT_ENABLED', 'Account deletion from the app is not available yet.', 503);
    }
    req.accountDeletionSetting = setting;
    return 'next';
});

const gate = (req, res, next) => requireEnabled(req, res).then((r) => { if (r === 'next') next(); });

const create = wrap('create', async (req, res) => {
    const userId = req.user.id;
    const body = req.body || {};
    const { request, graceDays, dryRun, forfeits } = await requests.createRequest(prismaOf(req), {
        userId, reasonCode: body.reasonCode, acknowledgeForfeit: body.acknowledgeForfeit,
    });
    notifierOf(req).requested({ userId, email: await emailOf(req, userId), scheduledFor: dryRun ? null : request.scheduledFor }).catch(() => {});
    res.status(201).json({
        success: true,
        // While the dry run is on nobody is erased yet, so no date is promised.
        message: dryRun
            ? 'Your request is recorded. Account deletion is not switched on yet, so nothing will happen until it is; we will tell you when it is. You can cancel at any time.'
            : `Your account will be deleted on ${request.scheduledFor.toISOString().slice(0, 10)}. You can cancel until then.`,
        graceDays,
        erasureActive: !dryRun,
        forfeited: forfeits || null,
        request: requests.present(request),
    });
});

const status = wrap('status', async (req, res) => {
    const out = await requests.getStatus(prismaOf(req), { userId: req.user.id, withBlockers: req.query.blockers === '1' });
    res.set('Cache-Control', 'no-store');
    res.json({ success: true, ...out });
});

const cancel = wrap('cancel', async (req, res) => {
    const userId = req.user.id;
    const row = await requests.cancelRequest(prismaOf(req), { userId });
    notifierOf(req).cancelled({ userId, email: await emailOf(req, userId) }).catch(() => {});
    res.json({ success: true, message: 'Your account deletion was cancelled.', request: requests.present(row) });
});

const acknowledgeForfeit = wrap('acknowledgeForfeit', async (req, res) => {
    if (req.body && req.body.acknowledgeForfeit !== true) {
        return res.status(400).json({ success: false, code: 'ACK_REQUIRED', message: 'Send acknowledgeForfeit: true to agree to lose the points and discount credit you hold.' });
    }
    const out = await requests.acknowledgeForfeit(prismaOf(req), { userId: req.user.id });
    res.json({ success: true, message: 'Noted. The points and discount credit you hold now will be lost when the account is deleted.', forfeits: out.forfeits, request: requests.present(out.request) });
});

// ── admin: read, and the switch ─────────────────────────────────────────────
const adminPresent = (row) => ({
    id: row.id,
    userId: row.userId,
    erasureRef: row.erasureRef,
    status: row.status,
    reasonCode: row.reasonCode,
    requestedAt: row.requestedAt,
    scheduledFor: row.scheduledFor,
    nextAttemptAt: row.nextAttemptAt,
    attempts: row.attempts,
    lastError: row.lastError,
    lastBlockers: row.lastBlockers,
    lastCheckedAt: row.lastCheckedAt,
    dryRunReport: row.dryRunReport,
    cancelledAt: row.cancelledAt,
    completedAt: row.completedAt,
    summary: row.summary,
    forfeitAcknowledgedAt: row.forfeitAcknowledgedAt || null,
    forfeitSnapshot: row.forfeitSnapshot || null,
});

const adminList = wrap('adminList', async (req, res) => {
    const where = {};
    if (req.query.status) {
        const wanted = String(req.query.status).toUpperCase();
        if (!Object.values(STATUS).includes(wanted)) throw new AccountDeletionError('INVALID_VALUE', `status must be one of: ${Object.values(STATUS).join(', ')}.`);
        where.status = wanted;
    }
    const limit = Math.min(Math.max(parseInt(req.query.limit, 10) || 50, 1), 200);
    const rows = await prismaOf(req).accountDeletionRequest.findMany({ where, orderBy: { requestedAt: 'desc' }, take: limit });
    res.json({ success: true, requests: rows.map(adminPresent) });
});

const adminGet = wrap('adminGet', async (req, res) => {
    const row = await prismaOf(req).accountDeletionRequest.findUnique({ where: { id: String(req.params.id) } });
    if (!row) throw new AccountDeletionError('NOT_FOUND', 'No such request.', 404);
    // Live, for an open request. After the erasure there is nothing to check.
    const live = row.status === STATUS.PENDING || row.status === STATUS.PROCESSING
        ? await computeBlockers(prismaOf(req), row.userId)
        : null;
    res.json({ success: true, request: adminPresent(row), liveBlockers: live });
});

// Money that arrived for an erased account and was held instead of credited.
const adminInboundFunds = wrap('adminInboundFunds', async (req, res) => {
    const where = {};
    if (req.query.status) where.status = String(req.query.status).toUpperCase();
    const rows = await prismaOf(req).unresolvedInboundFund.findMany({ where, orderBy: { createdAt: 'desc' }, take: 200 });
    res.json({ success: true, funds: rows });
});

// Record that a held amount was refunded by hand or dismissed. Moves no money; settles the hold once.
const adminResolveFund = wrap('adminResolveFund', async (req, res) => {
    const out = await resolveFund(prismaOf(req), { id: req.params.id, adminId: req.user.id, adminName: req.user.username, body: req.body, ipAddress: req.ip });
    res.json({ success: true, replayed: out.replayed, fund: out.fund });
});

const adminGetSettings = wrap('adminGetSettings', async (req, res) => {
    res.json({ success: true, setting: await getSetting(prismaOf(req)) });
});

const adminUpdateSettings = wrap('adminUpdateSettings', async (req, res) => {
    const { setting, armed } = await updateSetting(prismaOf(req), { adminId: req.user.id, adminName: req.user.username, body: req.body, ipAddress: req.ip });
    if (armed) {
        // Real erasure needs a second, different admin. Nothing has changed except the arm.
        return res.status(202).json({ success: true, armed: true, needsSecondAdmin: true, message: 'Real erasure is armed. A different admin must send the same request within 24 hours to switch it on. Nothing is erased until then.', setting });
    }
    res.json({ success: true, armed: false, setting });
});

module.exports = { gate, create, status, cancel, acknowledgeForfeit, adminList, adminGet, adminGetSettings, adminUpdateSettings, adminInboundFunds, adminResolveFund };
