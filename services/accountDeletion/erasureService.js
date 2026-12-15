// services/accountDeletion/erasureService.js
// =============================================================================
// The part that destroys data. It does three things and nothing else:
//
//   previewErasure(db, userId)     counts what each statement WOULD touch.
//                                  Writes nothing. This is the dry run.
//   eraseAccount({ prisma, ... })  runs the plan (erasurePlan.js) for one
//                                  request, in ONE transaction.
//   (the worker decides when; see workers/accountDeletionWorker.js)
//
// WHAT MAKES IT SAFE
//   - One transaction. Any error, any blocker found late, any failed audit write
//     rolls back to exactly the state before: nothing is half erased.
//   - The user row is locked first (SELECT ... FOR UPDATE), so a wallet write
//     cannot land between the balance check and the erasure; then the blockers
//     are computed AGAIN inside the transaction, from that locked state.
//   - Every delete and update is scoped by the user's own id, as listed in
//     erasurePlan.js. There is no unscoped statement, no raw SQL that deletes,
//     and no statement on a financial table.
//   - A request is erased once: the worker claims it (PENDING -> PROCESSING) with
//     a conditional update, and the erasure only runs for the claimer. A request
//     whose user is already erased is closed, not erased again.
//   - Loyalty points and discount credit are set to zero with the person's agreement on the
//     request, and the amounts that were lost go into the audit row.
//   - The AuditLog row is written in the same transaction (strict), with the
//     counts and the opaque reference, never with a name or a contact.
// =============================================================================
'use strict';

const { audit } = require('../../utils/audit');
const { computeBlockers, computeForfeits, forfeitsIncreased } = require('./blockers');
const { getSetting } = require('./setting');
const { STATEMENTS, PROTECTED_MODELS, SCRUB_COLUMNS, userStatement, resolveWhere } = require('./erasurePlan');
const { STATUS, BLOCKER } = require('./constants');

function guard(statement) {
    if (PROTECTED_MODELS.includes(statement.model)) throw new Error(`refused: ${statement.id} targets a protected model`);
    if (statement.kind !== 'DELETE' && statement.kind !== 'UPDATE') throw new Error(`refused: ${statement.id} has no kind`);
    if (typeof statement.where !== 'function') throw new Error(`refused: ${statement.id} is not scoped to a user`);
    // A money row that is kept (RETAIN_SCRUB) is never deleted, and only its named personal columns may be written.
    const allowed = SCRUB_COLUMNS[statement.model];
    if (allowed) {
        if (statement.kind !== 'UPDATE') throw new Error(`refused: ${statement.id} deletes from a retained money table`);
        const written = Object.keys(statement.data(new Date(0), { ref: 'x' }));
        const outside = written.filter((c) => !allowed.includes(c));
        if (outside.length) throw new Error(`refused: ${statement.id} writes ${outside.join(', ')}, which ${statement.model} does not allow`);
    }
}

/** What the plan would touch for this user. Reads only. */
async function previewErasure(db, userId) {
    const steps = [];
    for (const s of STATEMENTS) {
        guard(s);
        const count = await db[s.model].count({ where: await resolveWhere(db, s, userId) });
        steps.push({ id: s.id, kind: s.kind, model: s.model, count });
    }
    return steps;
}

// Postgres only: a stand-in client (a unit test) has no raw query, and reaches
// the same code without the lock.
async function lockUserRow(tx, userId) {
    if (typeof tx.$queryRaw === 'function') {
        await tx.$queryRaw`SELECT "id" FROM "User" WHERE "id" = ${userId} FOR UPDATE`;
    }
}

/**
 * Erase one account, inside the caller's claim of the request.
 * Returns { outcome: 'ERASED', summary, contact } or { outcome: 'BLOCKED', blockers }
 * or { outcome: 'ALREADY_ERASED' }. Throws on any failure, after rolling back.
 * `contact` is the email and push token the account had, read before they were
 * erased, for the one closing notice. It is never stored.
 */
async function eraseAccount({ prisma, request, now = new Date() }) {
    const userId = request.userId;
    return prisma.$transaction(async (tx) => {
        await lockUserRow(tx, userId);
        // The switch is read again here, inside the transaction: an admin who turns deletion off, or
        // puts the dry run back on, stops an erasure that is already waiting on its turn.
        const setting = await getSetting(tx);
        if (!setting.enabled || setting.dryRun) return { outcome: 'HELD' };

        const user = await tx.user.findUnique({ where: { id: userId }, select: { id: true, isDeleted: true, email: true, fcmToken: true, azmBalance: true, activeDiscountCredit: true } });
        if (!user) throw new Error('ACCOUNT_NOT_FOUND');

        // Erased by THIS plan: the email carries this request's opaque reference. An
        // account that is only flagged isDeleted (the older one-step route sets the
        // flag and blanks little else) is NOT erased: it still goes through the plan.
        if (user.isDeleted && user.email === `${request.erasureRef}@azaman.deleted`) {
            // Already erased (by an earlier run whose bookkeeping did not finish).
            await tx.accountDeletionRequest.update({
                where: { id: request.id },
                data: { status: STATUS.COMPLETED, activeKey: null, completedAt: now, processingStartedAt: null, lastError: null, summary: { alreadyErased: true } },
            });
            return { outcome: 'ALREADY_ERASED' };
        }

        // Late blockers: anything that arrived during the grace period.
        const blockers = await computeBlockers(tx, userId, { now });
        // Points and discount credit are lost with the account. The person agreed to that when they
        // asked; if they have earned some since and not agreed, the erasure waits (they can cancel and ask again).
        const forfeits = await computeForfeits(tx, userId);
        if (forfeits && !request.forfeitAcknowledgedAt) {
            blockers.push({ code: BLOCKER.FORFEIT_NOT_ACKNOWLEDGED, message: 'You hold points or discount credit that are lost when the account is deleted. Agree to that in the app to continue.', detail: forfeits });
        } else if (forfeitsIncreased(forfeits, request.forfeitSnapshot)) {
            // They agreed to lose a smaller amount. Earned since: it needs a fresh agreement.
            blockers.push({ code: BLOCKER.FORFEIT_INCREASED, message: 'You have earned more points or discount credit since you agreed to lose them. Agree again in the app to continue.', detail: forfeits });
        }
        if (blockers.length) return { outcome: 'BLOCKED', blockers };

        const counts = {};
        for (const s of STATEMENTS) {
            guard(s);
            const where = await resolveWhere(tx, s, userId);
            const result = s.kind === 'DELETE'
                ? await tx[s.model].deleteMany({ where })
                : await tx[s.model].updateMany({ where, data: s.data(now, { ref: request.erasureRef }) });
            counts[s.id] = result.count;
        }
        await tx.user.update({ where: { id: userId }, data: userStatement(request.erasureRef, now) });

        const summary = { erasedAt: now.toISOString(), statements: counts };
        await tx.accountDeletionRequest.update({
            where: { id: request.id },
            data: { status: STATUS.COMPLETED, activeKey: null, completedAt: now, processingStartedAt: null, lastError: null, lastBlockers: null, summary },
        });
        await audit(tx, {
            actorId: null, actorName: 'account-deletion-worker', action: 'ACCOUNT_DELETION_ERASED', targetType: 'USER', targetId: String(userId),
            metadata: { requestId: request.id, erasureRef: request.erasureRef, statements: counts, forfeited: forfeits || null },
        }, { throwOnError: true });

        return { outcome: 'ERASED', summary, contact: { email: user.email, fcmToken: user.fcmToken } };
    }, { timeout: 60000, maxWait: 10000 });
}

module.exports = { previewErasure, eraseAccount };
