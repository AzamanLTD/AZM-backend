// services/access/accessAuditService.js
// =============================================================================
// The rights change log (13 Dec 2026).
//
// Every change to who may do what is written to AccessChangeLog IN THE SAME
// DATABASE TRANSACTION as the change itself. Unlike utils/businessAudit
// (which swallows its own failures so a log can never break a request), a
// rights change without its log row must not exist: if the row cannot be
// written, the change rolls back and the caller gets the error.
//
// Inside the same transaction the business's accessEpoch is bumped (a client's
// cached access can tell it is stale) and a mirror row goes to AuditLog so the
// existing Activity Log screen keeps working.
//
// AccessChangeLog is append-only: the migration installs a trigger that refuses
// UPDATE and DELETE. This module never offers either.
// =============================================================================
'use strict';

const ACCESS_ACTIONS = Object.freeze([
    'ROLE_CREATED', 'ROLE_EDITED', 'ROLE_ARCHIVED',
    'ASSIGNMENT_ADDED', 'ASSIGNMENT_CHANGED', 'ASSIGNMENT_REMOVED',
    'GRANT_ADDED', 'GRANT_REVOKED',
    'COLLAB_INVITED', 'COLLAB_APPROVED', 'COLLAB_REVOKED',
    'OWNER_TRANSFERRED',
    // Reserved for the next steps: a refused sensitive key, an over-limit request.
    'ACCESS_DENIED', 'APPROVAL_REQUIRED',
]);

const ACTOR_KINDS = Object.freeze(['OWNER', 'EMPLOYEE', 'COLLABORATOR', 'ADMIN', 'SYSTEM']);

const keysOf = (side) => {
    if (Array.isArray(side)) return side;
    if (side && Array.isArray(side.permissions)) return side.permissions;
    return [];
};

/** { added, removed } between two effective key sets. */
function diffKeys(before, after) {
    const b = new Set(keysOf(before));
    const a = new Set(keysOf(after));
    return {
        added: [...a].filter((k) => !b.has(k)).sort(),
        removed: [...b].filter((k) => !a.has(k)).sort(),
    };
}

const clip = (value, max) => (value === undefined || value === null ? null : String(value).slice(0, max));

/**
 * Write one log row with the client `db` (a transaction client, so the row
 * commits or rolls back with the change). Throws on any failure.
 */
async function writeAccessChange(db, entry) {
    if (!entry || !entry.businessProfileId) throw new Error('An access change needs a business.');
    if (!ACCESS_ACTIONS.includes(entry.action)) throw new Error(`Unknown access action: ${entry.action}`);
    const actorKind = entry.actorKind || 'OWNER';
    if (!ACTOR_KINDS.includes(actorKind)) throw new Error(`Unknown actor kind: ${actorKind}`);

    const hasSets = entry.before !== undefined || entry.after !== undefined;
    const diff = hasSets ? diffKeys(entry.before, entry.after) : null;
    const after = entry.after === undefined ? null : { ...(Array.isArray(entry.after) ? { permissions: entry.after } : entry.after), diff };
    const before = entry.before === undefined ? null : (Array.isArray(entry.before) ? { permissions: entry.before } : entry.before);

    const row = await db.accessChangeLog.create({
        data: {
            businessProfileId: entry.businessProfileId,
            locationId: entry.locationId || null,
            actorId: entry.actorId == null ? null : Number(entry.actorId),
            actorKind,
            subjectUserId: entry.subjectUserId == null ? null : Number(entry.subjectUserId),
            subjectEmployeeId: entry.subjectEmployeeId || null,
            action: entry.action,
            before,
            after,
            reason: clip(entry.reason, 300),
            ipAddress: clip(entry.ipAddress, 64),
            deviceId: clip(entry.deviceId, 100),
            requestId: clip(entry.requestId, 100),
        },
    });

    await db.businessProfile.update({
        where: { id: entry.businessProfileId },
        data: { accessEpoch: { increment: 1 } },
        select: { id: true },
    });

    await db.auditLog.create({
        data: {
            actorId: entry.actorId == null ? null : Number(entry.actorId),
            actorName: clip(entry.actorName, 100),
            action: entry.action,
            targetType: 'ACCESS',
            targetId: entry.subjectEmployeeId ? String(entry.subjectEmployeeId) : (entry.subjectUserId != null ? String(entry.subjectUserId) : null),
            metadata: {
                businessProfileId: entry.businessProfileId,
                locationId: entry.locationId || null,
                accessChangeLogId: row.id,
                diff,
                _bizAudit: true,
            },
            ipAddress: clip(entry.ipAddress, 64),
        },
    });
    return row;
}

/**
 * Make a rights change and log it atomically. `work(tx)` performs the change
 * with the transaction client and returns its result; if it or the log write
 * throws, neither is kept. `describe(result)` returns the log entry (it may
 * read what the change produced).
 */
async function recordAccessChange(prisma, work, describe) {
    return prisma.$transaction(async (tx) => {
        const result = await work(tx);
        await writeAccessChange(tx, describe(result));
        return result;
    });
}

module.exports = { ACCESS_ACTIONS, ACTOR_KINDS, diffKeys, writeAccessChange, recordAccessChange };
