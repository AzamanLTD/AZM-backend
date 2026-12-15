// services/accountDeletion/setting.js
// =============================================================================
// The account-deletion switch: one row (id 1) in AccountDeletionSetting, edited
// by an admin with platform.settings in one transaction with its AuditLog row.
// A missing row, or a database that does not have the table yet, means the
// defaults: deletion OFF, dry run ON, 30 days. Fails closed: when the setting
// cannot be read, nothing is erased and no new request is taken.
// =============================================================================
'use strict';

const { audit } = require('../../utils/audit');
const { DEFAULT_GRACE_DAYS, MIN_GRACE_DAYS, MAX_GRACE_DAYS } = require('./constants');

class AccountDeletionError extends Error {
    constructor(code, message, status = 400, extra = {}) {
        super(message);
        this.name = 'AccountDeletionError';
        this.code = code;
        this.status = status;
        this.extra = extra;
    }
}

const DEFAULTS = Object.freeze({ enabled: false, dryRun: true, graceDays: DEFAULT_GRACE_DAYS });

function isMissingTable(err) {
    return !!err && (err.code === 'P2021' || err.code === '42P01' || /does not exist/i.test(String(err.message || '')));
}

function present(row, { configured }) {
    return {
        enabled: row.enabled === true,
        dryRun: row.dryRun !== false,
        graceDays: Number.isInteger(row.graceDays) ? row.graceDays : DEFAULT_GRACE_DAYS,
        // Real erasure needs two different admins: one arms it, another confirms within ARM_WINDOW_MS.
        erasureArmedById: row.armedById || null,
        erasureArmedAt: row.armedAt || null,
        configured,
    };
}

async function getSetting(prisma) {
    let row;
    try {
        row = await prisma.accountDeletionSetting.findUnique({ where: { id: 1 } });
    } catch (err) {
        if (isMissingTable(err)) return present(DEFAULTS, { configured: false });
        throw err;
    }
    return row ? present(row, { configured: true }) : present(DEFAULTS, { configured: false });
}

function validateUpdate(body) {
    const b = body && typeof body === 'object' ? body : {};
    const data = {};
    if ('enabled' in b) {
        if (typeof b.enabled !== 'boolean') throw new AccountDeletionError('INVALID_VALUE', 'enabled must be true or false.');
        data.enabled = b.enabled;
    }
    if ('dryRun' in b) {
        if (typeof b.dryRun !== 'boolean') throw new AccountDeletionError('INVALID_VALUE', 'dryRun must be true or false.');
        data.dryRun = b.dryRun;
        // Turning the dry run off is what lets the worker erase people. It must
        // be typed out, so a stray request or a copied payload cannot do it.
        if (b.dryRun === false && b.confirmErase !== 'ERASE') {
            throw new AccountDeletionError('CONFIRMATION_REQUIRED', 'To turn the dry run off, send confirmErase: "ERASE". The worker will then erase accounts whose grace period has ended.', 400);
        }
    }
    if ('graceDays' in b) {
        if (!Number.isInteger(b.graceDays) || b.graceDays < MIN_GRACE_DAYS || b.graceDays > MAX_GRACE_DAYS) {
            throw new AccountDeletionError('INVALID_VALUE', `graceDays must be a whole number from ${MIN_GRACE_DAYS} to ${MAX_GRACE_DAYS}.`);
        }
        data.graceDays = b.graceDays;
    }
    if (!Object.keys(data).length) throw new AccountDeletionError('NOTHING_TO_UPDATE', 'Send enabled, dryRun and/or graceDays.');
    return data;
}

const ARM_WINDOW_MS = 24 * 60 * 60 * 1000;

/**
 * Save the switch. Turning the dry run OFF (real erasure) is a two-person step: the first admin
 * to ask arms it and nothing changes; a DIFFERENT admin repeating the request within 24 hours
 * switches it on. Turning the dry run back ON, or any request that does not touch it, clears an arm.
 * Returns { setting, armed } where armed is true when this call only armed it.
 */
async function updateSetting(prisma, { adminId, adminName, body, ipAddress, now = new Date() }) {
    const data = validateUpdate(body);
    const before = await getSetting(prisma);
    let armed = false;
    const write = { ...data };
    if (data.dryRun === false) {
        const fresh = before.erasureArmedAt && now.getTime() - new Date(before.erasureArmedAt).getTime() <= ARM_WINDOW_MS;
        if (before.erasureArmedById && before.erasureArmedById !== adminId && fresh) {
            write.armedById = null; write.armedAt = null; // second admin: applies, and the arm is spent
        } else {
            armed = true;
            delete write.dryRun; // first admin, the same admin again, or a stale arm: arm only
            write.armedById = adminId; write.armedAt = now;
        }
    } else {
        write.armedById = null; write.armedAt = null;
    }
    const row = await prisma.$transaction(async (tx) => {
        const saved = await tx.accountDeletionSetting.upsert({
            where: { id: 1 },
            create: { id: 1, enabled: DEFAULTS.enabled, dryRun: DEFAULTS.dryRun, graceDays: DEFAULTS.graceDays, ...write, updatedById: adminId },
            update: { ...write, updatedById: adminId },
        });
        const { armedById, armedAt, ...changed } = write; // eslint-disable-line no-unused-vars
        await audit(tx, {
            actorId: adminId, actorName: adminName, action: armed ? 'ACCOUNT_DELETION_ERASURE_ARMED' : 'ACCOUNT_DELETION_SETTING_UPDATE', targetType: 'SYSTEM', targetId: 'account-deletion',
            metadata: { changed, ...(armed ? { armedFor: { dryRun: false } } : {}), previous: { enabled: before.enabled, dryRun: before.dryRun, graceDays: before.graceDays } }, ipAddress,
        }, { throwOnError: true });
        return saved;
    });
    return { setting: present(row, { configured: true }), armed };
}

module.exports = { AccountDeletionError, DEFAULTS, ARM_WINDOW_MS, getSetting, updateSetting, validateUpdate, isMissingTable };
