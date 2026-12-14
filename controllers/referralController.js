'use strict';
const logger = require('../src/config/logger');
const referrals = require('../services/onboarding/referralService');

// =============================================================================
// POST /api/referrals/apply   (signed in; 5 failed tries in 10 minutes, then 429)
//   body { code }
//   200 { success, applied: true, code, referrer: { username }, appliedAt }
//   404 UNKNOWN_CODE, 409 ALREADY_HAS_CODE | WINDOW_CLOSED (with windowDays),
//   422 CODE_NOT_USABLE (deliberately vague), 400 CODE_REQUIRED
//   every refusal: { success:false, applied:false, reason, message }
// `applied: true` is sent only after the link is written. The code owner's
// handle comes back only on acceptance.
// =============================================================================
const MESSAGES = {
    CODE_REQUIRED: 'Enter the code.',
    UNKNOWN_CODE: "We don't know that code. Check it with the person who sent it.",
    CODE_NOT_USABLE: "This code can't be used on your account.",
    ALREADY_HAS_CODE: 'You have already added a code.',
    WINDOW_CLOSED: 'The time for adding a code has passed.',
    ACCOUNT_NOT_FOUND: 'Account not found.',
};

exports.applyCode = async (req, res) => {
    const prisma = req.app.get('prisma');
    try {
        const raw = req.body && req.body.code;
        if (typeof raw !== 'string' || !raw.trim()) {
            return res.status(400).json({ success: false, applied: false, reason: 'CODE_REQUIRED', message: MESSAGES.CODE_REQUIRED });
        }
        const result = await referrals.applyCodeToAccount(prisma, req.user.id, raw);
        if (!result.ok) {
            return res.status(result.status).json({
                success: false,
                applied: false,
                reason: result.reason,
                ...(result.windowDays ? { windowDays: result.windowDays } : {}),
                message: MESSAGES[result.reason] || 'This code could not be applied.',
            });
        }
        return res.status(200).json({
            success: true,
            applied: true,
            code: result.code,
            referrer: result.referrer,
            appliedAt: result.appliedAt.toISOString(),
        });
    } catch (error) {
        logger.error({ err: error }, '[referrals.apply] error');
        return res.status(500).json({ success: false, applied: false, message: 'Could not apply the code right now.' });
    }
};
