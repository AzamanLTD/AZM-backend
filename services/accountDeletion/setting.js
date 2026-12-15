// services/accountDeletion/setting.js
// =============================================================================
// The account-deletion switch: one row (id 1) in AccountDeletionSetting, edited
// by an admin with platform.settings in one transaction with its AuditLog row.
// A missing row, or a database that does not have the table yet, means the
// defaults: deletion OFF, dry run ON, 30 days. Fails closed: when the setting
// cannot be read, nothing is erased and no new request is taken.
// =============================================================================
'use strict';

const crypto = require('crypto');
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
        erasureArmedHash: row.armedHash || null,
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

// What the two admins must agree on: the exact change, including the typed confirmation.
function payloadHash(data) {
    const keys = Object.keys(data).sort();
    return crypto.createHash('sha256').update(JSON.stringify(keys.map((k) => [k, data[k]]))).digest('hex');
}

// The same human behind two admin accounts is not two people: compare the one thing each account has
// that identifies a person (email, and phone when both have one).
async function sameHuman(db, firstId, secondId) {
    const [x, y] = await Promise.all([firstId, secondId].map((id) => db.user.findUnique({ where: { id }, select: { email: true, phoneNumber: true } })));
    if (!x || !y) return false;
    const mail = (v) => String(v || '').trim().toLowerCase();
    if (mail(x.email) && mail(x.email) === mail(y.email)) return true;
    return Boolean(x.phoneNumber && y.phoneNumber && x.phoneNumber === y.phoneNumber);
}

/**
 * Save the switch. Turning the dry run OFF (real erasure) is a two-person step: the first admin
 * to ask arms it (storing a hash of the exact request) and nothing changes; a DIFFERENT person,
 * sending the SAME request within 24 hours, switches it on. The arm is spent by a single
 * conditional write, so two simultaneous second calls cannot both succeed. Turning the dry run
 * back ON, or any request that does not touch it, clears an arm. A request that sets dryRun false
 * when it is already false changes nothing and needs no arm.
 * Returns { setting, armed } where armed is true when this call only armed it.
 */
async function updateSetting(prisma, { adminId, adminName, body, ipAddress, now = new Date() }) {
    const data = validateUpdate(body);
    const before = await getSetting(prisma);
    const hash = payloadHash({ ...data, ...(data.dryRun === false ? { confirmErase: 'ERASE' } : {}) });
    const needsArm = data.dryRun === false && before.dryRun !== false;
    const fresh = Boolean(before.erasureArmedAt) && now.getTime() - new Date(before.erasureArmedAt).getTime() <= ARM_WINDOW_MS;
    const second = needsArm && before.erasureArmedById && before.erasureArmedById !== adminId && fresh && before.erasureArmedHash === hash;
    let armed = false;
    const write = { ...data };
    if (needsArm && !second) {
        armed = true;
        delete write.dryRun; // first admin, the same admin again, a different request, or a stale arm: arm only
        write.armedById = adminId; write.armedAt = now; write.armedHash = hash;
    } else if (data.dryRun === false && before.dryRun === false) {
        // already off: nothing to arm; save the rest as asked
        delete write.dryRun; write.armedById = null; write.armedAt = null; write.armedHash = null;
    } else {
        write.armedById = null; write.armedAt = null; write.armedHash = null;
    }
    const row = await prisma.$transaction(async (tx) => {
        let saved;
        if (second) {
            if (await sameHuman(tx, before.erasureArmedById, adminId)) {
                throw new AccountDeletionError('SECOND_ADMIN_REQUIRED', 'The second admin must be a different person from the one who armed it.', 403);
            }
            // One conditional write: only the call that still finds the arm exactly as read can spend it.
            const spent = await tx.accountDeletionSetting.updateMany({
                where: { id: 1, armedById: before.erasureArmedById, armedHash: hash, armedAt: before.erasureArmedAt },
                data: { ...write, updatedById: adminId },
            });
            if (spent.count !== 1) throw new AccountDeletionError('ARM_ALREADY_USED', 'The arm was already used or changed. Read the setting again.', 409);
            saved = await tx.accountDeletionSetting.findUnique({ where: { id: 1 } });
        } else {
            saved = await tx.accountDeletionSetting.upsert({
                where: { id: 1 },
                create: { id: 1, enabled: DEFAULTS.enabled, dryRun: DEFAULTS.dryRun, graceDays: DEFAULTS.graceDays, ...write, updatedById: adminId },
                update: { ...write, updatedById: adminId },
            });
        }
        const { armedById, armedAt, armedHash, ...changed } = write; // eslint-disable-line no-unused-vars
        await audit(tx, {
            actorId: adminId, actorName: adminName, action: armed ? 'ACCOUNT_DELETION_ERASURE_ARMED' : 'ACCOUNT_DELETION_SETTING_UPDATE', targetType: 'SYSTEM', targetId: 'account-deletion',
            metadata: { changed: second ? { ...changed, dryRun: false } : changed, ...(armed ? { armedFor: { dryRun: false } } : {}), ...(second ? { armedBy: before.erasureArmedById } : {}), previous: { enabled: before.enabled, dryRun: before.dryRun, graceDays: before.graceDays } }, ipAddress,
        }, { throwOnError: true });
        return saved;
    });
    return { setting: present(row, { configured: true }), armed };
}

module.exports = { AccountDeletionError, DEFAULTS, ARM_WINDOW_MS, getSetting, updateSetting, validateUpdate, isMissingTable };
