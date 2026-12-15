// services/accountDeletion/lateMoney.js
// =============================================================================
// MONEY THAT ARRIVES AFTER AN ACCOUNT IS ERASED. A person can still send USDC to
// their old deposit address or pay an old reference. That money must never be
// credited to a closed account (nobody could ever spend it), and must not
// vanish. Two layers:
//
//   1. parkIfErased, called by an inbound-money entry point that resolves the
//      target account from an address or reference: if the account is erased it
//      records the money in UnresolvedInboundFund, keyed by (source, providerRef)
//      so a provider retry lands on the same row, and tells the caller to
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
async function parkIfErased(db, { userId, source, providerRef, amount, currency }) {
    if (!(await isErased(db, userId))) return false;
    try {
        await db.unresolvedInboundFund.create({
            data: { userId, source, providerRef: String(providerRef).slice(0, 120), amount, currency, status: 'OPEN', note: 'Arrived for an erased account; not credited.' },
        });
    } catch (err) {
        // A retry of the same payment: already held.
        if (!(err && err.code === 'P2002')) throw err;
    }
    logger.error({ userId, source, providerRef, amount, currency }, '[accountDeletion] money arrived for an erased account; held, not credited');
    return true;
}

module.exports = { parkIfErased, isErased };
