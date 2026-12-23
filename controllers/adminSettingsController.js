// controllers/adminSettingsController.js
// =============================================================================
// AZAMAN — ADMIN GLOBAL SETTINGS CONTROLLER
//
// GET  /api/admin/settings       — Fetch all financial parameters
// PUT  /api/admin/settings       — Update financial parameters (partial update)
// POST /api/admin/users/:id/risk-tier — Assign withdrawal risk tier to a user
// GET  /api/admin/audit-log      — Fetch settings change history
//
// Every mutation writes an AdminSettingsAuditLog row for full traceability.
const logger = require('../src/config/logger');
// Changes apply IMMEDIATELY to the next transaction — no caching.
// =============================================================================

/**
 * GET /api/admin/settings
 * Returns all admin-configurable financial parameters from GlobalSettings.
 */
exports.getSettings = async (req, res) => {
    const prisma = req.app.get('prisma');
    try {
        let settings = await prisma.globalSettings.findUnique({ where: { id: 1 } });

        // Auto-create if missing (first boot)
        if (!settings) {
            settings = await prisma.globalSettings.create({ data: { id: 1 } });
        }

        // Return only the admin-configurable financial fields
        return res.status(200).json({
            success: true,
            settings: {
                // P2P fees
                p2pFeePct: Number(settings.p2pFeePct),
                bankMargin: Number(settings.bankMargin),
                thirdPartyMargin: Number(settings.thirdPartyMargin),

                // Revenue split
                vendorShareUnder1k: Number(settings.vendorShareUnder1k),
                vendorShareOver1k: Number(settings.vendorShareOver1k),
                tierThreshold: Number(settings.tierThreshold),
                vendorMinCollateral: Number(settings.vendorMinCollateral),

                // Withdrawal & exit fees
                baseExitFeePct: Number(settings.baseExitFeePct),
                fiatWithdrawalFeePct: Number(settings.fiatWithdrawalFeePct),
                cryptoWithdrawalFeePct: Number(settings.cryptoWithdrawalFeePct),
                cryptoPlatformFeePct: Number(settings.cryptoPlatformFeePct),

                // Risk-tier fee map
                withdrawalFeeByRiskTier: settings.withdrawalFeeByRiskTier,

                // Per-payment-method P2P fee rates
                feeByPaymentMethod: settings.feeByPaymentMethod,

                // Supported payment methods (definitions + required fields)
                supportedPaymentMethods: settings.supportedPaymentMethods,

                // Gas fee estimates
                gasFeeTrc20: Number(settings.gasFeeTrc20),
                gasFeeErc20: Number(settings.gasFeeErc20),
                gasFeeBep20: Number(settings.gasFeeBep20),

                // Payout config
                autoPayoutEnabled: settings.autoPayoutEnabled,
                autoPayoutThresholdUsdc: Number(settings.autoPayoutThresholdUsdc),
                autoPayoutMaxAmountUsdc: Number(settings.autoPayoutMaxAmountUsdc),
                autoPayoutIntervalMs: settings.autoPayoutIntervalMs,

                // Oracle rates
                liveUsdToGhs: Number(settings.liveUsdToGhs),
                liveRetailRate: Number(settings.liveRetailRate),
                liveCorporateRate: Number(settings.liveCorporateRate),
                liveRateSource: settings.liveRateSource,
                lastRateSync: settings.lastRateSync,
                // Truthful rate provenance (issue #271 / PR 271B)
                lastExternalSync: settings.lastExternalSync,
                lastAdminSetAt: settings.lastAdminSetAt,
                lastEchoAt: settings.lastEchoAt,

                // Version gate
                minAppVersion: settings.minAppVersion,
                forceUpdateUrl: settings.forceUpdateUrl,
                updateMessage: settings.updateMessage,

                // Phase 5: Susu profit percentage
                susuProfitPct: Number(settings.susuProfitPct),

                // Smart Escrow platform policy
                smartEscrowFeePct: Number(settings.smartEscrowFeePct),
                escrowDraftExpiryHours: Number(settings.escrowDraftExpiryHours),
                escrowFundedExpiryDays: Number(settings.escrowFundedExpiryDays),

                // Shared bills and "pay for me" (off by default).
                sharedBillsEnabled: settings.sharedBillsEnabled === true,
                // Cedi store purchases (native cedi wallet → cedi escrow).
                // The switch is off unless an admin turned it on; the cedi fee
                // is null when it follows the USDC percentage.
                nativeGhsPurchaseEnabled: settings.nativeGhsPurchaseEnabled === true,
                smartEscrowFeePctGhs: settings.smartEscrowFeePctGhs == null ? null : Number(settings.smartEscrowFeePctGhs),
                // The room bill for hotel stays (off by default).
                stayFolioEnabled: settings.stayFolioEnabled === true,
                // Ride: when an arrived trip pays out (whole minutes).
                rideArrivalMinMinutes: settings.rideArrivalMinMinutes ?? null,
                rideSettleDelayMinutes: settings.rideSettleDelayMinutes ?? null,
                // Ride: counter tickets may go by SMS (off by default).
                rideCounterSmsEnabled: settings.rideCounterSmsEnabled === true,
                // Referral: days after sign-up a customer may still add a code.
                referralApplyWindowDays: settings.referralApplyWindowDays ?? null,
            }
        });
    } catch (error) {
        logger.error({ err: error }, '[adminSettings.get] error');
        return res.status(500).json({ success: false, message: error.message });
    }
};

/**
 * PUT /api/admin/settings
 * Partial update — only provided fields are changed.
 * Writes an audit log entry with old→new diffs.
 */
// Fee rates the Fee Lab owns (src/lib/feeLabCatalog.js, its publishable
// targets): changed only through POST /api/admin/fee-lab/publish, which
// needs a second factor, refuses a value someone changed meanwhile, and
// audits both trails. This writer refuses a CHANGE to them (409
// FEE_MANAGED_IN_FEE_LAB), so an open old page can never silently undo a
// publish. A form that resends them unchanged still saves its other fields,
// and entries of a rate map the Fee Lab does not list (a new payment
// method) can still be set here.
const feeLabCatalog = require('../src/lib/feeLabCatalog');
// Ride timings (minutes): at most four hours before arrival counts, and at
// most a day's wait before an arrived trip settles.
const RIDE_MINUTE_LIMITS = Object.freeze({ rideArrivalMinMinutes: 240, rideSettleDelayMinutes: 1440 });
const FEE_LAB_OWNED = (() => {
    const scalars = new Set();
    const maps = {};
    for (const point of feeLabCatalog.FEE_POINTS) {
        for (const param of point.params) {
            if (!feeLabCatalog.isPublishable(param)) continue;
            const t = param.target;
            if (t.kind === 'globalSettings') scalars.add(t.field);
            if (t.kind === 'globalSettingsJson') (maps[t.field] = maps[t.field] || new Set()).add(t.path);
        }
    }
    return { scalars, maps };
})();
const _num = (v) => (v == null || v === '' ? null : Number(v));
const _sameRate = (a, b) => {
    const x = _num(a); const y = _num(b);
    if (x == null || y == null) return x == null && y == null;
    return Number.isFinite(x) && Number.isFinite(y) && Math.abs(x - y) < 1e-9;
};
const _asMap = (v) => {
    if (v == null) return {};
    if (typeof v === 'string') { try { return JSON.parse(v) || {}; } catch { return null; } }
    return typeof v === 'object' ? v : null;
};
const _feeLabOwnedChanges = (body, current) => {
    const changed = [];
    if (!body) return changed;
    for (const field of FEE_LAB_OWNED.scalars) {
        if (body[field] !== undefined && !_sameRate(body[field], current[field])) changed.push(field);
    }
    for (const [field, keys] of Object.entries(FEE_LAB_OWNED.maps)) {
        if (body[field] === undefined) continue;
        const next = _asMap(body[field]);
        const now = _asMap(current[field]);
        if (!next || !now) { changed.push(field); continue; }
        for (const key of keys) if (!_sameRate(next[key], now[key])) changed.push(`${field}.${key}`);
    }
    return changed;
};

exports.updateSettings = async (req, res) => {
    const prisma = req.app.get('prisma');
    try {
        const adminId = req.user.id;
        const adminName = req.user.username;

        // Fetch current values for diff
        let current = await prisma.globalSettings.findUnique({ where: { id: 1 } });
        if (!current) {
            current = await prisma.globalSettings.create({ data: { id: 1 } });
        }

        const owned = _feeLabOwnedChanges(req.body, current);
        if (owned.length) {
            return res.status(409).json({
                success: false,
                code: 'FEE_MANAGED_IN_FEE_LAB',
                fields: owned,
                message: `Fee rates are changed in the Fee Lab (with a second factor): ${owned.join(', ')}. `
                    + 'Reload this page: it may show an old value.',
            });
        }

        // Whitelist of updatable fields
        const ALLOWED_FIELDS = [
            'p2pFeePct', 'bankMargin', 'thirdPartyMargin',
            'vendorShareUnder1k', 'vendorShareOver1k', 'tierThreshold', 'vendorMinCollateral',
            'baseExitFeePct', 'fiatWithdrawalFeePct', 'cryptoWithdrawalFeePct', 'cryptoPlatformFeePct',
            'withdrawalFeeByRiskTier', 'feeByPaymentMethod', 'supportedPaymentMethods',
            'gasFeeTrc20', 'gasFeeErc20', 'gasFeeBep20',
            'autoPayoutEnabled', 'autoPayoutThresholdUsdc', 'autoPayoutMaxAmountUsdc', 'autoPayoutIntervalMs',
            'liveUsdToGhs',
            'minAppVersion', 'forceUpdateUrl', 'updateMessage',
            'susuProfitPct',
            'smartEscrowFeePct', 'escrowDraftExpiryHours', 'escrowFundedExpiryDays',
            'sharedBillsEnabled',
            'nativeGhsPurchaseEnabled', 'smartEscrowFeePctGhs',
            'stayFolioEnabled',
            'rideArrivalMinMinutes', 'rideSettleDelayMinutes',
            'rideCounterSmsEnabled',
            'referralApplyWindowDays',
        ];

        const updateData = {};
        const changes = {};

        // §1 provider-owned canonical fields (review follow-up 2026-10-18):
        // liveRetailRate / liveRateSource are established ONLY by a validated
        // Kotani observation in OracleService (the one-writer promise). A
        // generic admin settings update can neither mutate them nor spoof
        // their provenance — in particular, an admin-supplied
        // liveRateSource: 'KOTANI_PAY' must NOT be able to relabel a manual
        // value as a provider observation. Any request that carries these
        // fields is rejected loudly instead of being silently ignored, so a
        // spoofing attempt is visible to the operator and the audit trail.
        const PROVIDER_OWNED_FIELDS = ['liveRetailRate', 'liveRateSource'];
        for (const field of PROVIDER_OWNED_FIELDS) {
            if (Object.prototype.hasOwnProperty.call(req.body || {}, field)) {
                return res.status(400).json({
                    success: false,
                    message: `'${field}' is a provider-owned canonical rate field: it is written only by a validated `
                        + 'Kotani observation and cannot be set through admin settings.',
                });
            }
        }

        for (const field of ALLOWED_FIELDS) {
            if (req.body[field] === undefined) continue;
            // A Fee Lab rate resent unchanged (checked above): nothing to
            // write or audit. (Rate maps pass through: their Fee Lab entries
            // are unchanged, other entries may be new.)
            if (FEE_LAB_OWNED.scalars.has(field)) continue;

            let newValue = req.body[field];
            const oldValue = current[field];

            // On/off switches: a real boolean only (never "true" or 1),
            // audited like every other field below. sharedBillsEnabled is
            // shared bills and "pay for me"; nativeGhsPurchaseEnabled is the
            // cedi purchase kill switch; stayFolioEnabled is the room bill;
            // rideCounterSmsEnabled lets counter tickets go by SMS.
            if (field === 'sharedBillsEnabled' || field === 'nativeGhsPurchaseEnabled' || field === 'stayFolioEnabled'
                || field === 'rideCounterSmsEnabled') {
                if (typeof newValue !== 'boolean') {
                    return res.status(400).json({
                        success: false,
                        message: `${field} must be true or false.`
                    });
                }
                updateData[field] = newValue;
                changes[field] = { old: oldValue, new: newValue };
                continue;
            }

            // Referral apply window, whole days: a real number from 1 to 60.
            if (field === 'referralApplyWindowDays') {
                if (!Number.isInteger(newValue) || newValue < 1 || newValue > 60) {
                    return res.status(400).json({
                        success: false,
                        message: `referralApplyWindowDays must be a whole number of days from 1 to 60 (got ${newValue}).`
                    });
                }
                updateData[field] = newValue;
                changes[field] = { old: oldValue, new: newValue };
                continue;
            }

            // Ride timings, whole minutes: how soon after leaving a coach may
            // be marked arrived, and how long a conductor's arrival waits
            // before the trip settles. A real whole number only.
            if (field === 'rideArrivalMinMinutes' || field === 'rideSettleDelayMinutes') {
                const max = RIDE_MINUTE_LIMITS[field];
                if (!Number.isInteger(newValue) || newValue < 0 || newValue > max) {
                    return res.status(400).json({
                        success: false,
                        message: `${field} must be a whole number of minutes from 0 to ${max} (got ${newValue}).`
                    });
                }
                updateData[field] = newValue;
                changes[field] = { old: oldValue, new: newValue };
                continue;
            }

            // The escrow fee on a cedi sale, a fraction 0..1. null clears it,
            // so the cedi fee follows the USDC percentage (smartEscrowFeePct).
            if (field === 'smartEscrowFeePctGhs') {
                if (newValue !== null) {
                    const n = typeof newValue === 'string' && newValue.trim() !== '' ? Number(newValue) : newValue;
                    if (typeof n !== 'number' || !Number.isFinite(n) || n < 0 || n > 1) {
                        return res.status(400).json({
                            success: false,
                            message: `smartEscrowFeePctGhs must be a number between 0 and 1, or null to follow smartEscrowFeePct (got ${newValue}).`
                        });
                    }
                    newValue = n;
                }
                updateData[field] = newValue;
                changes[field] = { old: oldValue, new: newValue };
                continue;
            }

            // Type coercion for Decimal fields. Preserve integer expiry settings.
            if (typeof newValue === 'number' || (typeof newValue === 'string' && !isNaN(parseFloat(newValue)))) {
                if (field !== 'autoPayoutEnabled' && field !== 'autoPayoutIntervalMs'
                    && field !== 'minAppVersion' && field !== 'forceUpdateUrl' && field !== 'updateMessage'
                    && field !== 'withdrawalFeeByRiskTier'
                    && field !== 'liveRateSource'
                    && field !== 'escrowDraftExpiryHours' && field !== 'escrowFundedExpiryDays') {
                    newValue = parseFloat(newValue);
                } else if (field === 'escrowDraftExpiryHours' || field === 'escrowFundedExpiryDays') {
                    newValue = parseInt(newValue, 10);
                }
            }

            // Validation: percentage fields must be 0..1
            const pctFields = [
                'p2pFeePct', 'bankMargin', 'thirdPartyMargin',
                'vendorShareUnder1k', 'vendorShareOver1k',
                'baseExitFeePct', 'fiatWithdrawalFeePct', 'cryptoWithdrawalFeePct', 'cryptoPlatformFeePct',
                'susuProfitPct', 'smartEscrowFeePct',
            ];
            if (pctFields.includes(field)) {
                if (typeof newValue !== 'number' || newValue < 0 || newValue > 1) {
                    return res.status(400).json({
                        success: false,
                        message: `${field} must be a number between 0 and 1 (got ${newValue}).`
                    });
                }
            }

            // Validation: the mock/admin USDC→GHS rate must be finite and positive.
            if (field === 'liveUsdToGhs') {
                if (typeof newValue !== 'number' || !Number.isFinite(newValue) || newValue <= 0 || newValue > 1000000) {
                    return res.status(400).json({
                        success: false,
                        message: 'liveUsdToGhs must be a positive number no greater than 1,000,000.'
                    });
                }
            }

            // Validation: tierThreshold must be positive
            if (field === 'tierThreshold' && (typeof newValue !== 'number' || newValue < 0)) {
                return res.status(400).json({
                    success: false,
                    message: 'tierThreshold must be a non-negative number.'
                });
            }

            // Smart Escrow policy bounds prevent accidental zero/negative expiry
            // or unbounded operational windows. These are platform policy values,
            // not per-merchant settings.
            if (field === 'escrowDraftExpiryHours' && (!Number.isInteger(newValue) || newValue < 1 || newValue > 720)) {
                return res.status(400).json({
                    success: false,
                    message: 'escrowDraftExpiryHours must be an integer between 1 and 720.'
                });
            }
            if (field === 'escrowFundedExpiryDays' && (!Number.isInteger(newValue) || newValue < 1 || newValue > 3650)) {
                return res.status(400).json({
                    success: false,
                    message: 'escrowFundedExpiryDays must be an integer between 1 and 3650.'
                });
            }

            updateData[field] = newValue;
            changes[field] = { old: oldValue, new: newValue };
        }

        // Manual admin rate changes record their OWN provenance — they never
        // masquerade as external market observations (issue #271 / PR 271B).
        // Existing quotes keep the rate they were issued with until their own
        // expiry.
        //
        // Provenance contract (issue #271 / PR 271B): a manual admin rate
        // entry is NOT an external market observation. It must never refresh
        // lastRateSync/lastExternalSync (which would fabricate freshness).
        // Instead the manual provenance is recorded explicitly: lastAdminSetAt
        // is stamped and liveRateSource is labeled 'AZM_ADMIN_OVERRIDE' unless
        // the admin supplied an explicit source in the same request.
        if (Object.prototype.hasOwnProperty.call(updateData, 'liveUsdToGhs')) {
            updateData.lastAdminSetAt = new Date();
            changes.lastAdminSetAt = { old: current.lastAdminSetAt, new: updateData.lastAdminSetAt };
            if (!Object.prototype.hasOwnProperty.call(updateData, 'liveRateSource')) {
                updateData.liveRateSource = 'AZM_ADMIN_OVERRIDE';
                changes.liveRateSource = { old: current.liveRateSource, new: updateData.liveRateSource };
            }
        }

        if (Object.keys(updateData).length === 0) {
            return res.status(400).json({ success: false, message: 'No valid fields to update.' });
        }

        // Atomic: update settings + write audit log
        const [updated] = await prisma.$transaction([
            prisma.globalSettings.update({
                where: { id: 1 },
                data: updateData,
            }),
            prisma.adminSettingsAuditLog.create({
                data: {
                    adminId,
                    adminName,
                    action: 'UPDATE_SETTINGS',
                    targetType: 'GLOBAL_SETTINGS',
                    targetId: '1',
                    changes,
                }
            }),
        ]);

        return res.status(200).json({
            success: true,
            message: 'Settings updated. Changes apply to the next transaction immediately.',
            settings: updateData,
        });
    } catch (error) {
        logger.error({ err: error }, '[adminSettings.update] error');
        return res.status(500).json({ success: false, message: error.message });
    }
};

/**
 * POST /api/admin/users/:id/risk-tier
 * Assign a withdrawal risk tier to a specific user.
 * Body: { tier: 'STANDARD' | 'TRUSTED' | 'HIGH_RISK' }
 */
exports.setUserRiskTier = async (req, res) => {
    const prisma = req.app.get('prisma');
    try {
        const userId = parseInt(req.params.id, 10);
        const { tier } = req.body;
        const adminId = req.user.id;
        const adminName = req.user.username;

        if (isNaN(userId)) {
            return res.status(400).json({ success: false, message: 'Invalid user ID.' });
        }

        const validTiers = ['STANDARD', 'TRUSTED', 'HIGH_RISK'];
        if (!tier || !validTiers.includes(tier)) {
            return res.status(400).json({
                success: false,
                message: `tier must be one of: ${validTiers.join(', ')}`
            });
        }

        const user = await prisma.user.findUnique({
            where: { id: userId },
            select: { id: true, username: true, withdrawalRiskTier: true }
        });
        if (!user) {
            return res.status(404).json({ success: false, message: 'User not found.' });
        }

        const oldTier = user.withdrawalRiskTier;
        if (oldTier === tier) {
            return res.status(200).json({
                success: true,
                message: `User already has risk tier ${tier}.`,
                user: { id: userId, withdrawalRiskTier: tier }
            });
        }

        await prisma.$transaction([
            prisma.user.update({
                where: { id: userId },
                data: { withdrawalRiskTier: tier },
            }),
            prisma.adminSettingsAuditLog.create({
                data: {
                    adminId,
                    adminName,
                    action: 'SET_USER_RISK_TIER',
                    targetType: 'USER_RISK_TIER',
                    targetId: String(userId),
                    changes: { withdrawalRiskTier: { old: oldTier, new: tier } },
                }
            }),
        ]);

        return res.status(200).json({
            success: true,
            message: `User ${user.username} risk tier changed: ${oldTier} → ${tier}`,
            user: { id: userId, username: user.username, withdrawalRiskTier: tier }
        });
    } catch (error) {
        logger.error({ err: error }, '[adminSettings.setUserRiskTier] error');
        return res.status(500).json({ success: false, message: error.message });
    }
};

/**
 * GET /api/admin/audit-log
 * Paginated list of all admin settings changes.
 * Query: ?page=1&limit=50&action=UPDATE_SETTINGS
 */
exports.getAuditLog = async (req, res) => {
    const prisma = req.app.get('prisma');
    try {
        const page = Math.max(1, parseInt(req.query.page || '1', 10));
        const limit = Math.min(100, Math.max(1, parseInt(req.query.limit || '50', 10)));
        const skip = (page - 1) * limit;

        const where = {};
        if (req.query.action) where.action = req.query.action;
        if (req.query.targetType) where.targetType = req.query.targetType;
        if (req.query.adminId) where.adminId = parseInt(req.query.adminId, 10);

        const [logs, total] = await Promise.all([
            prisma.adminSettingsAuditLog.findMany({
                where,
                orderBy: { createdAt: 'desc' },
                skip,
                take: limit,
            }),
            prisma.adminSettingsAuditLog.count({ where }),
        ]);

        return res.status(200).json({
            success: true,
            logs,
            pagination: { page, limit, total, totalPages: Math.ceil(total / limit) },
        });
    } catch (error) {
        logger.error({ err: error }, '[adminSettings.getAuditLog] error');
        return res.status(500).json({ success: false, message: error.message });
    }
};
