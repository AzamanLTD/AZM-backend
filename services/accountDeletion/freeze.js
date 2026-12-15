// services/accountDeletion/freeze.js
// =============================================================================
// THE FREEZE. From the moment a person asks to delete their account until they
// cancel or it is erased, the account may not take on NEW obligations. Without
// this, an order, booking or tab could be created between the blockers check
// and the erasure (creating one writes nothing to the User row, so the row lock
// cannot see it) and be left owned by an erased account.
//
// Where it runs: authMiddleware.protect, the one path every signed-in request
// takes. A request is refused with 423 ACCOUNT_DELETION_PENDING when ALL of:
//   - the method changes something (POST, PUT, PATCH, DELETE),
//   - the route is listed as one that CREATES an obligation or adds money in flight
//     (services/accountDeletion/freezeRoutes.js: an explicit list, checked by a test
//     that every mutating route has been classified, never a guess from a path word),
//   - and the person has an open (PENDING or PROCESSING) deletion request.
// Reading, chatting, signing out, cancelling the deletion, and every action that
// CLEARS something already open (cancel, confirm, fulfil, release, refund, dispute,
// withdraw) are untouched, so the blockers can always be cleared. To take on new
// obligations again the person cancels the request (which needs no password).
//
// A database that does not have the table yet (the migration is not applied) is
// the same as no request: nothing is frozen. Any other error propagates, and
// protect answers 503, as it does for any failed auth lookup.
// =============================================================================
'use strict';

const { OPEN_STATUSES } = require('./constants');

const { isFrozenRoute } = require('./freezeRoutes');

const isFrozenRequest = isFrozenRoute;

async function deletionFreeze(prisma, { userId, method, path }) {
    if (!isFrozenRequest(method, path)) return null;
    if (!prisma || !prisma.accountDeletionRequest) return null;
    try {
        const open = await prisma.accountDeletionRequest.findFirst({ where: { userId, status: { in: OPEN_STATUSES } }, select: { id: true } });
        return open ? { code: 'ACCOUNT_DELETION_PENDING', message: 'This account has a deletion request, so new orders, bookings and payments are paused. Cancel the request to continue.' } : null;
    } catch (err) {
        if (err && (err.code === 'P2021' || err.code === 'P2022')) return null;
        throw err;
    }
}

module.exports = { deletionFreeze, isFrozenRequest };
