// services/storeRewards/limits.js
// =============================================================================
// The platform limits that bound every store rewards program, and the errors
// the feature raises. Every limit is an admin setting (one StoreRewardLimits
// row, id 1, written with an AuditLog row); a missing row means these
// defaults, which are deliberately low. Nothing here is hard-coded in a client.
// =============================================================================
'use strict';

const { audit } = require('../../utils/audit');
const { toPesewas, fromPesewas } = require('./engine');

class StoreRewardsError extends Error {
    constructor(code, message, status = 400, detail = null) {
        super(message);
        this.name = 'StoreRewardsError';
        this.code = code;
        this.status = status;
        this.detail = detail;
    }
}

// Whole-number limits: [default, min, max]. Cedi limits are decimal strings.
const INT_LIMITS = Object.freeze({
    minThreshold: [2, 1, 1000],
    maxThreshold: [100, 1, 1000],
    maxGraceUnits: [1, 0, 10],
    minValidDays: [1, 1, 365],
    maxValidDays: [14, 1, 365],
    maxRewardsPerProgram: [10, 1, 100],
    maxRulesPerProgram: [5, 1, 50],
    maxGrantsPerCustomerPerWeek: [2, 1, 100],
    maxRedemptionsPerCustomerPerDay: [2, 1, 100],
    drawEntryCapPerCustomer: [10, 1, 1000],
    drawCooloffDays: [7, 0, 365],
    drawMonthlyWinCap: [2, 1, 100],
    maxDrawWinnersPerWeek: [3, 1, 100],
    codeTtlMinutes: [10, 1, 120],
});
const CEDI_LIMITS = Object.freeze({
    maxRewardValueCedi: ['200.00', '1.00', '100000.00'],
    minOrderCedi: ['1.00', '0.00', '100000.00'],
    maxDrawWeeklyBudgetCedi: ['300.00', '0.00', '1000000.00'],
});
const PERCENT_LIMIT = Object.freeze({ maxPercentOff: ['30.00', '1.00', '100.00'] });
const BOOL_LIMITS = Object.freeze({ killSwitch: false, requireKybVerified: true });

function defaults() {
    const out = { ...BOOL_LIMITS };
    for (const [k, v] of Object.entries(INT_LIMITS)) out[k] = v[0];
    for (const [k, v] of Object.entries(CEDI_LIMITS)) out[k] = v[0];
    for (const [k, v] of Object.entries(PERCENT_LIMIT)) out[k] = v[0];
    return out;
}

const asText = (v) => (v === null || v === undefined ? null : String(v));

/** One row (or none) to the limits object: numbers for counts, strings for cedi. */
function present(row) {
    const base = defaults();
    if (!row) return { ...base, source: 'defaults', updatedAt: null, updatedById: null };
    const out = { ...base };
    for (const k of Object.keys(BOOL_LIMITS)) if (typeof row[k] === 'boolean') out[k] = row[k];
    for (const k of Object.keys(INT_LIMITS)) if (Number.isInteger(row[k])) out[k] = row[k];
    for (const k of [...Object.keys(CEDI_LIMITS), ...Object.keys(PERCENT_LIMIT)]) {
        const p = toPesewas(asText(row[k]));
        if (p !== null) out[k] = fromPesewas(p);
    }
    return { ...out, source: 'admin', updatedAt: row.updatedAt || null, updatedById: row.updatedById ?? null };
}

async function getLimits(prisma) {
    const row = await prisma.storeRewardLimits.findUnique({ where: { id: 1 } });
    return present(row);
}

/** Validate a partial update. Returns the data to write; throws on any bad value. */
function validateLimitsUpdate(body) {
    const data = {};
    const bad = (key, why) => { throw new StoreRewardsError('INVALID_LIMIT', `${key}: ${why}`, 400, { key }); };
    for (const [key, value] of Object.entries(body || {})) {
        if (key in BOOL_LIMITS) {
            if (typeof value !== 'boolean') bad(key, 'must be true or false');
            data[key] = value;
        } else if (key in INT_LIMITS) {
            const [, min, max] = INT_LIMITS[key];
            if (!Number.isInteger(value) || value < min || value > max) bad(key, `must be a whole number from ${min} to ${max}`);
            data[key] = value;
        } else if (key in CEDI_LIMITS || key in PERCENT_LIMIT) {
            const [, min, max] = key in CEDI_LIMITS ? CEDI_LIMITS[key] : PERCENT_LIMIT[key];
            const p = typeof value === 'string' ? toPesewas(value) : null;
            if (p === null) bad(key, 'must be an exact decimal string such as "20.00"');
            if (p < toPesewas(min) || p > toPesewas(max)) bad(key, `must be from ${min} to ${max}`);
            data[key] = fromPesewas(p);
        } else {
            throw new StoreRewardsError('UNKNOWN_LIMIT', `Unknown limit: ${key}`, 400, { key });
        }
    }
    if (!Object.keys(data).length) throw new StoreRewardsError('INVALID_LIMIT', 'Nothing to change.', 400);
    return data;
}

/** The limits as they would be after `data`, to check they do not contradict each other. */
function checkConsistency(merged) {
    if (merged.minThreshold > merged.maxThreshold) {
        throw new StoreRewardsError('INVALID_LIMIT', 'minThreshold cannot exceed maxThreshold.', 400);
    }
    if (merged.minValidDays > merged.maxValidDays) {
        throw new StoreRewardsError('INVALID_LIMIT', 'minValidDays cannot exceed maxValidDays.', 400);
    }
}

async function updateLimits(prisma, { adminId, adminName, body, ipAddress }) {
    const data = validateLimitsUpdate(body);
    const before = await getLimits(prisma);
    checkConsistency({ ...before, ...data });
    // The change and its audit row are one transaction: no limit changes
    // without durable evidence of who changed it.
    const row = await prisma.$transaction(async (tx) => {
        const saved = await tx.storeRewardLimits.upsert({
            where: { id: 1 },
            create: { id: 1, ...data, updatedById: adminId },
            update: { ...data, updatedById: adminId },
        });
        await audit(tx, {
            actorId: adminId, actorName: adminName, action: 'STORE_REWARD_LIMITS_UPDATE', targetType: 'SYSTEM', targetId: 'store-reward-limits',
            metadata: { changed: data, previous: Object.fromEntries(Object.keys(data).map((k) => [k, before[k]])) }, ipAddress,
        }, { throwOnError: true });
        return saved;
    });
    return present(row);
}

module.exports = { StoreRewardsError, defaults, present, getLimits, validateLimitsUpdate, updateLimits, INT_LIMITS, CEDI_LIMITS, PERCENT_LIMIT, BOOL_LIMITS };
