// services/accountDeletion/requestService.js
// =============================================================================
// A person's own side of account deletion: ask, look, cancel. Nothing here
// erases anything; the worker does, after the grace period.
//
//   createRequest   refuses when the switch is off, when something blocks the
//                   deletion (the blockers come back as a list), or when one is
//                   already open. Otherwise stores the request, scheduled
//                   `graceDays` ahead, and audits it.
//   cancelRequest   closes an open request that the worker has not claimed.
//   getStatus       the person's current request (if any) and, when asked, what
//                   would block a deletion right now.
//
// The account stays fully usable until the erasure. Nothing is said to have
// happened until the stored row says so.
// =============================================================================
'use strict';

const crypto = require('crypto');
const { audit } = require('../../utils/audit');
const { AccountDeletionError, getSetting } = require('./setting');
const { computeBlockers } = require('./blockers');
const { STATUS, OPEN_STATUSES, REASON_CODES } = require('./constants');

const DAY_MS = 24 * 60 * 60 * 1000;

// An opaque reference, 27 characters, not derived from anything about the person.
const newErasureRef = () => `ER-${crypto.randomBytes(12).toString('hex')}`;

function present(row) {
    if (!row) return null;
    return {
        id: row.id,
        status: row.status,
        requestedAt: row.requestedAt,
        scheduledFor: row.scheduledFor,
        // Only an open request that has not been claimed can still be cancelled.
        canCancel: row.status === STATUS.PENDING,
        cancelledAt: row.cancelledAt || null,
        completedAt: row.completedAt || null,
        blockers: Array.isArray(row.lastBlockers) ? row.lastBlockers.map((b) => ({ code: b.code, message: b.message, count: b.count })) : null,
        blockersCheckedAt: row.lastCheckedAt || null,
    };
}

function normaliseReason(value) {
    if (value === undefined || value === null || value === '') return null;
    const code = String(value).trim().toUpperCase();
    if (!REASON_CODES.includes(code)) throw new AccountDeletionError('INVALID_REASON', `reasonCode must be one of: ${REASON_CODES.join(', ')}.`);
    return code;
}

async function lockUserRow(tx, userId) {
    if (typeof tx.$queryRaw === 'function') await tx.$queryRaw`SELECT "id" FROM "User" WHERE "id" = ${userId} FOR UPDATE`;
}

async function createRequest(prisma, args) {
    try {
        return await createRequestOnce(prisma, args);
    } catch (err) {
        // The unique activeKey is the last word on "one open request per person": a lost race ends here, not as a 500.
        if (err && err.code === 'P2002') {
            throw new AccountDeletionError('ALREADY_REQUESTED', 'You have already asked to delete this account.', 409);
        }
        throw err;
    }
}

async function createRequestOnce(prisma, { userId, reasonCode, now = new Date(), ipAddress, actorName }) {
    const reason = normaliseReason(reasonCode);
    const setting = await getSetting(prisma);
    if (!setting.enabled) {
        throw new AccountDeletionError('DELETION_NOT_ENABLED', 'Account deletion from the app is not available yet.', 503);
    }

    return prisma.$transaction(async (tx) => {
        await lockUserRow(tx, userId);
        const existing = await tx.accountDeletionRequest.findFirst({ where: { userId, status: { in: OPEN_STATUSES } } });
        if (existing) {
            throw new AccountDeletionError('ALREADY_REQUESTED', 'You have already asked to delete this account.', 409, { request: present(existing) });
        }
        const blockers = await computeBlockers(tx, userId);
        if (blockers.length) {
            throw new AccountDeletionError('DELETION_BLOCKED', 'Your account cannot be deleted yet. Resolve the items listed, then ask again.', 409, { blockers });
        }
        const row = await tx.accountDeletionRequest.create({
            data: {
                userId,
                activeKey: String(userId),
                erasureRef: newErasureRef(),
                status: STATUS.PENDING,
                reasonCode: reason,
                requestedAt: now,
                scheduledFor: new Date(now.getTime() + setting.graceDays * DAY_MS),
                lastCheckedAt: now,
            },
        });
        await audit(tx, {
            actorId: userId, actorName: actorName || null, action: 'ACCOUNT_DELETION_REQUESTED', targetType: 'USER', targetId: String(userId),
            metadata: { requestId: row.id, scheduledFor: row.scheduledFor.toISOString(), graceDays: setting.graceDays, reasonCode: reason }, ipAddress,
        }, { throwOnError: true });
        return { request: row, graceDays: setting.graceDays };
    });
}

async function cancelRequest(prisma, { userId, now = new Date(), ipAddress, actorName }) {
    return prisma.$transaction(async (tx) => {
        const open = await tx.accountDeletionRequest.findFirst({ where: { userId, status: { in: OPEN_STATUSES } } });
        if (!open) throw new AccountDeletionError('NO_OPEN_REQUEST', 'There is no deletion request to cancel.', 404);
        // Conditional on PENDING: a request the worker has claimed is past cancelling.
        const result = await tx.accountDeletionRequest.updateMany({
            where: { id: open.id, status: STATUS.PENDING },
            data: { status: STATUS.CANCELLED, activeKey: null, cancelledAt: now, processingStartedAt: null },
        });
        if (result.count !== 1) {
            throw new AccountDeletionError('ALREADY_PROCESSING', 'This deletion has started and can no longer be cancelled.', 409);
        }
        const row = await tx.accountDeletionRequest.findUnique({ where: { id: open.id } });
        await audit(tx, {
            actorId: userId, actorName: actorName || null, action: 'ACCOUNT_DELETION_CANCELLED', targetType: 'USER', targetId: String(userId),
            metadata: { requestId: open.id }, ipAddress,
        }, { throwOnError: true });
        return row;
    });
}

async function getStatus(prisma, { userId, withBlockers = false }) {
    const setting = await getSetting(prisma);
    const latest = await prisma.accountDeletionRequest.findFirst({ where: { userId }, orderBy: { requestedAt: 'desc' } });
    const out = { enabled: setting.enabled, graceDays: setting.graceDays, request: present(latest) };
    if (withBlockers) out.blockers = await computeBlockers(prisma, userId);
    return out;
}

module.exports = { createRequest, cancelRequest, getStatus, present, newErasureRef, normaliseReason };
