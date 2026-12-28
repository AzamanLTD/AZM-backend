// controllers/savedMomoController.js
// =============================================================================
// AZAMAN — SAVED MOMO ACCOUNTS  (Master Sprint v2, 2026-05-27)
//
// Endpoints:
//   POST  /api/saved-momo/lookup     — resolve registered name (no save)
//   POST  /api/saved-momo            — create (requires password re-confirm
//                                       OR 2FA token if enabled)
//   GET   /api/saved-momo            — list
//   PATCH /api/saved-momo/:id        — rename / mark primary
//   DELETE /api/saved-momo/:id
// =============================================================================

const logger = require('../src/config/logger');
const bcrypt = require('bcryptjs');
const {
    verifyAndClaimTotp,
    sendTotpFailure,
    sendTotpUnavailable,
    TOTP_CODES,
} = require('../src/services/totpStepClaimService');

const wrap = (fn) => async (req, res) => {
    try { await fn(req, res); }
    catch (err) {
        // §WP-F: a claim-store outage is service-unavailable, never a 400 that
        // reads like the caller sent a bad request.
        if (err && err.code === TOTP_CODES.UNAVAILABLE) return sendTotpUnavailable(res);
        logger.error(`[savedMomoController] ${fn.name || 'h'}:`, err.message);
        res.status(400).json({ success: false, message: err.message });
    }
};

// =============================================================================
// PUBLIC: name lookup (does NOT persist anything)
// =============================================================================
exports.lookup = wrap(async function lookup(req, res) {
    const { provider, phoneNumber } = req.body || {};
    if (typeof provider !== 'string' || !provider.trim() || typeof phoneNumber !== 'string' || !phoneNumber.trim()) {
        return res.status(400).json({ success: false, message: 'Enter a phone number and mobile network.' });
    }
    const svc = req.app.get('momoNameLookupService');
    if (svc?.mode !== "LIVE") {
        return res.status(503).json({ success: false, message: 'Name lookup is unavailable. Please try again later.' });
    }
    const result = await svc.resolveName({ provider, phoneNumber });
    if (!result.ok) {
        return res.status(400).json({ success: false, message: result.message });
    }
    res.json({ success: true, name: result.name, msisdn: result.msisdn, provider: result.provider });
});

// =============================================================================
// CREATE — gated by password re-confirm OR 2FA token
// =============================================================================
exports.create = wrap(async function create(req, res) {
    const prisma = req.app.get('prisma');
    const userId = req.user.id;
    const { nickname, provider, phoneNumber, password, totpToken, isPrimary = false } = req.body;

    if (!nickname || !provider || !phoneNumber) {
        return res.status(400).json({
            success: false,
            message: 'nickname, provider, and phoneNumber are required.',
        });
    }

    // Security gate
    const user = await prisma.user.findUnique({
        where: { id: userId },
        select: { password: true, isTwoFactorEnabled: true, twoFactorSecret: true },
    });
    if (!user) return res.status(401).json({ success: false, message: 'Auth failed.' });

    if (user.isTwoFactorEnabled) {
        if (!totpToken) {
            return res.status(401).json({
                success: false,
                code: '2FA_REQUIRED',
                message: 'Two-factor token required to save a payout destination.',
            });
        }
        const verdict = await verifyAndClaimTotp({
            prisma,
            userId,
            secret: user.twoFactorSecret,
            token: totpToken,
        });
        if (!verdict.ok) {
            return sendTotpFailure(res, verdict, { invalidStatus: 401, invalidMessage: 'Invalid 2FA token.' });
        }
    } else {
        if (!password) {
            return res.status(401).json({
                success: false,
                code: 'PASSWORD_REQUIRED',
                message: 'Password required to save a payout destination.',
            });
        }
        const matches = await bcrypt.compare(password, user.password);
        if (!matches) {
            return res.status(401).json({ success: false, message: 'Invalid password.' });
        }
    }

    // Resolve name via lookup (best-effort — we still save if lookup fails so
    // users with edge-case numbers aren't blocked, but we mark unverified).
    let accountName = null;
    let isVerified = false;
    try {
        const svc = req.app.get('momoNameLookupService');
        const lookupRes = await svc.resolveName({ provider, phoneNumber });
        if (lookupRes.ok) {
            accountName = lookupRes.name;
            isVerified = true;
            // Use normalised phone the lookup returned
            req.body.phoneNumber = lookupRes.msisdn;
        }
    } catch (_) { /* swallow */ }

    // Optional primary flip — clear other primaries first
    if (isPrimary) {
        await prisma.savedMomoAccount.updateMany({
            where: { userId, isPrimary: true },
            data: { isPrimary: false },
        });
    }

    const created = await prisma.savedMomoAccount.create({
        data: {
            userId,
            nickname: String(nickname).slice(0, 40),
            provider,
            phoneNumber: req.body.phoneNumber,
            accountName,
            isVerified,
            isPrimary,
        },
    });

    res.status(201).json({ success: true, account: created });
});

exports.list = wrap(async function list(req, res) {
    const prisma = req.app.get('prisma');
    const accounts = await prisma.savedMomoAccount.findMany({
        where: { userId: req.user.id },
        orderBy: [{ isPrimary: 'desc' }, { createdAt: 'desc' }],
    });
    res.json({ success: true, accounts });
});

exports.update = wrap(async function update(req, res) {
    const prisma = req.app.get('prisma');
    const { id } = req.params;
    const { nickname, isPrimary } = req.body;

    const acc = await prisma.savedMomoAccount.findUnique({ where: { id } });
    if (!acc || acc.userId !== req.user.id) {
        return res.status(404).json({ success: false, message: 'Account not found.' });
    }

    if (isPrimary === true) {
        await prisma.savedMomoAccount.updateMany({
            where: { userId: req.user.id, isPrimary: true },
            data: { isPrimary: false },
        });
    }

    const updated = await prisma.savedMomoAccount.update({
        where: { id },
        data: {
            ...(nickname ? { nickname: String(nickname).slice(0, 40) } : {}),
            ...(isPrimary !== undefined ? { isPrimary: !!isPrimary } : {}),
        },
    });
    res.json({ success: true, account: updated });
});

exports.remove = wrap(async function remove(req, res) {
    const prisma = req.app.get('prisma');
    const { id } = req.params;
    const acc = await prisma.savedMomoAccount.findUnique({ where: { id } });
    if (!acc || acc.userId !== req.user.id) {
        return res.status(404).json({ success: false, message: 'Account not found.' });
    }
    await prisma.savedMomoAccount.delete({ where: { id } });
    res.json({ success: true });
});
