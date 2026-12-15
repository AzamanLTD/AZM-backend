// services/accountDeletion/lateMoney.js
// =============================================================================
// MONEY THAT ARRIVES AFTER AN ACCOUNT IS ERASED. A person can still send USDC to
// their old deposit address or pay an old reference. That money must never be
// credited to a closed account (nobody could ever spend it), and must not
// vanish. Two layers:
//
//   1. parkIfErased, called by an inbound-money entry point that resolves the
//      target account from an address or reference: if the account is erased it
//      records the money in UnresolvedInboundFund, keyed by (source, providerRef, outputRef)
//      so a provider retry lands on the same row while each output of a multi-output
//      transaction keeps its own, and tells the caller to
//      acknowledge the provider without crediting. An admin reads the list
//      (GET /api/account-deletions/admin/inbound-funds) and refunds it by hand.
//   2. a database trigger on "User" (infra/lib/accountDeletionDdl.js) refuses any
//      update that would raise a balance of a deleted account, so a path that
//      does not call parkIfErased (an internal refund, a settlement that
//      resolved the account earlier) fails and rolls back instead of crediting.
//
// An account counts as closed when isDeleted is true.
// =============================================================================
'use strict';

const logger = require('../../src/config/logger');

async function isErased(db, userId) {
    const u = await db.user.findUnique({ where: { id: userId }, select: { isDeleted: true } });
    return Boolean(u && u.isDeleted);
}

/**
 * Returns true when the money was parked (the caller must NOT credit it), false when
 * the account is live. A failure to read the account throws: the caller must not credit on doubt.
 */
async function parkIfErased(db, { userId, source, providerRef, outputRef = '', amount, currency }) {
    if (!(await isErased(db, userId))) return false;
    try {
        await db.unresolvedInboundFund.create({
            data: { userId, source, providerRef: String(providerRef).slice(0, 120), outputRef: String(outputRef || '').slice(0, 80), amount, currency, status: 'OPEN', note: 'Arrived for an erased account; not credited.' },
        });
    } catch (err) {
        // A retry of the same payment: already held.
        if (!(err && err.code === 'P2002')) throw err;
    }
    logger.error({ userId, source, providerRef, amount, currency }, '[accountDeletion] money arrived for an erased account; held, not credited');
    return true;
}

/**
 * True when an error is the database trigger refusing to credit a closed account
 * (SQLSTATE P0001, message ACCOUNT_ERASED). Prisma reports it under several shapes
 * (the message, meta.message, or a wrapped cause), so all are read.
 */
function isClosedAccountRefusal(err) {
    if (!err) return false;
    const text = [err.message, err.meta && err.meta.message, err.cause && err.cause.message, err.meta && err.meta.code]
        .filter(Boolean).join(' ');
    return /ACCOUNT_ERASED/.test(text);
}

/**
 * Record, once, that a settlement or credit for a closed account was refused, so a person can
 * decide what to do and so a worker or a provider callback stops trying. Keyed by (source, ref):
 * a second call finds the same row. It never throws: it is called from error handlers, where a
 * second failure must not hide the first. Returns true when a row now exists.
 */
async function flagClosedAccount(db, { userId, source, ref, amount = 0, currency = 'GHS', note }) {
    try {
        await db.unresolvedInboundFund.create({
            data: {
                userId: Number(userId) || 0, source: String(source).slice(0, 24), providerRef: String(ref).slice(0, 120), outputRef: '',
                amount, currency, status: 'OPEN', note: String(note || 'A credit for a closed account was refused; nothing was credited.').slice(0, 300),
            },
        });
    } catch (err) {
        if (!(err && err.code === 'P2002')) {
            logger.error({ err, source, ref }, '[accountDeletion] could not record a refused credit for a closed account');
            return false;
        }
    }
    logger.error({ userId, source, ref, amount, currency }, '[accountDeletion] a credit for a closed account was refused and flagged; it will not be retried');
    return true;
}

/** True when this item was already flagged (any status), so a worker skips it instead of looping. */
async function isFlagged(db, source, ref) {
    if (!db || !db.unresolvedInboundFund) return false;
    try {
        const row = await db.unresolvedInboundFund.findFirst({ where: { source: String(source).slice(0, 24), providerRef: String(ref).slice(0, 120) }, select: { id: true } });
        return Boolean(row);
    } catch (err) {
        // Without the table (the overlay not installed yet) nothing is flagged.
        if (err && (err.code === 'P2021' || err.code === 'P2022')) return false;
        throw err;
    }
}

module.exports = { parkIfErased, isErased, isClosedAccountRefusal, flagClosedAccount, isFlagged };
