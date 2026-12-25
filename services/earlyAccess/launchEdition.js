// services/earlyAccess/launchEdition.js
// =============================================================================
// The launch-edition setting the app reads before sign-in. One row (id 1) in
// LaunchEditionSetting, edited by an admin with platform.settings in one
// transaction with its AuditLog row. A missing row, or a database that does not
// have the table yet, means the defaults: launch edition on and every
// early-access feature locked. launchEdition false is the instant off switch:
// the app is told nothing is locked.
//
// The money phase is stored in the same row (services/moneyPhase.js). It says how
// money is taken, not what is shown, and the two never change each other.
// =============================================================================
'use strict';

const { audit } = require('../../utils/audit');
const { FEATURES, normaliseFeature } = require('./features');
const { HIGHEST, isPhase, effectivePhase } = require('../moneyPhase');

class EarlyAccessError extends Error {
    constructor(code, message, status = 400) {
        super(message);
        this.name = 'EarlyAccessError';
        this.code = code;
        this.status = status;
    }
}

const DEFAULTS = Object.freeze({ launchEdition: true, lockedFeatures: FEATURES, moneyPhase: 1 });

function isMissingTable(err) {
    return !!err && (err.code === 'P2021' || err.code === '42P01' || /does not exist/i.test(String(err.message || '')));
}

/**
 * What the app is told is launchEdition and lockedFeatures (empty when the
 * edition is off). storedLockedFeatures is the list an admin saved, which stays
 * put while the edition is off so switching it back on restores the same locks.
 * moneyPhase is what counts now; storedMoneyPhase is the saved choice, and
 * highestMoneyPhase the last one this release can do.
 */
function present(row, { configured }) {
    const launchEdition = row.launchEdition === true;
    const stored = Array.isArray(row.lockedFeatures) ? row.lockedFeatures.filter((f) => FEATURES.includes(f)) : [];
    return {
        launchEdition,
        lockedFeatures: launchEdition ? FEATURES.filter((f) => stored.includes(f)) : [],
        storedLockedFeatures: FEATURES.filter((f) => stored.includes(f)),
        moneyPhase: effectivePhase(row.moneyPhase),
        storedMoneyPhase: isPhase(row.moneyPhase) ? row.moneyPhase : 1,
        highestMoneyPhase: HIGHEST,
        configured,
    };
}

async function getLaunchEdition(prisma) {
    let row;
    try {
        row = await prisma.launchEditionSetting.findUnique({ where: { id: 1 } });
    } catch (err) {
        if (isMissingTable(err)) return present(DEFAULTS, { configured: false });
        throw err;
    }
    return row ? present(row, { configured: true }) : present(DEFAULTS, { configured: false });
}

function validateUpdate(body) {
    const b = body && typeof body === 'object' ? body : {};
    const data = {};
    if ('launchEdition' in b) {
        if (typeof b.launchEdition !== 'boolean') throw new EarlyAccessError('INVALID_VALUE', 'launchEdition must be true or false.');
        data.launchEdition = b.launchEdition;
    }
    if ('lockedFeatures' in b) {
        if (!Array.isArray(b.lockedFeatures)) throw new EarlyAccessError('INVALID_VALUE', 'lockedFeatures must be a list.');
        const seen = new Set();
        for (const raw of b.lockedFeatures) {
            const feature = normaliseFeature(raw);
            if (!feature) throw new EarlyAccessError('UNKNOWN_FEATURE', `Unknown feature. Allowed: ${FEATURES.join(', ')}.`);
            seen.add(feature);
        }
        data.lockedFeatures = FEATURES.filter((f) => seen.has(f));
    }
    if ('moneyPhase' in b) {
        if (!isPhase(b.moneyPhase)) throw new EarlyAccessError('INVALID_VALUE', 'moneyPhase must be 1, 2 or 3.');
        if (b.moneyPhase > HIGHEST) throw new EarlyAccessError('PHASE_NOT_READY', `This release can take money up to phase ${HIGHEST}.`, 409);
        data.moneyPhase = b.moneyPhase;
    }
    if (!Object.keys(data).length) throw new EarlyAccessError('NOTHING_TO_UPDATE', 'Send launchEdition, lockedFeatures and/or moneyPhase.');
    return data;
}

async function updateLaunchEdition(prisma, { adminId, adminName, body, ipAddress }) {
    const data = validateUpdate(body);
    const before = await getLaunchEdition(prisma);
    const row = await prisma.$transaction(async (tx) => {
        const saved = await tx.launchEditionSetting.upsert({
            where: { id: 1 },
            create: { id: 1, launchEdition: DEFAULTS.launchEdition, lockedFeatures: [...DEFAULTS.lockedFeatures], moneyPhase: DEFAULTS.moneyPhase, ...data, updatedById: adminId },
            update: { ...data, updatedById: adminId },
        });
        await audit(tx, {
            actorId: adminId, actorName: adminName, action: 'LAUNCH_EDITION_UPDATE', targetType: 'SYSTEM', targetId: 'launch-edition',
            metadata: { changed: data, previous: { launchEdition: before.launchEdition, lockedFeatures: before.storedLockedFeatures, moneyPhase: before.storedMoneyPhase } }, ipAddress,
        }, { throwOnError: true });
        return saved;
    });
    return present(row, { configured: true });
}

module.exports = { EarlyAccessError, DEFAULTS, getLaunchEdition, updateLaunchEdition, validateUpdate, isMissingTable };
