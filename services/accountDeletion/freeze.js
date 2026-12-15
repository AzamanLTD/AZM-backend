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
//   - the path names something that creates or moves an obligation (orders,
//     bookings, tabs, rides, transfers, withdrawals, trades, vaults, payments...),
//   - the person has an open (PENDING or PROCESSING) deletion request,
//   - and the path is not the deletion route itself, so they can always cancel.
// Reading, chatting, signing out and refreshing a session are untouched. To use
// the money paths again the person cancels the request (which needs no password).
//
// A database that does not have the table yet (the migration is not applied) is
// the same as no request: nothing is frozen. Any other error propagates, and
// protect answers 503, as it does for any failed auth lookup.
// =============================================================================
'use strict';

const { OPEN_STATUSES } = require('./constants');

const CHANGING = new Set(['POST', 'PUT', 'PATCH', 'DELETE']);
const OBLIGATION_PATH = /\/(orders?|order-?book|bookings?|reservations?|tabs?|rides?|transit|stays?|withdraw\w*|transfers?|peer\w*|deposits?|trades?|escrows?|vaults?|savings|susu|stak\w*|invoices?|pay\w*|checkout|cart|send|exchange|convert\w*|azm|bills?|split\w*|quotes?|wallet\w*|money|fiat|crypto|smart-?route\w*|round-?up)(\/|$)/i;
const ALLOWED_PATH = /\/deletion-request(\/|$)/i;

const isFrozenRequest = (method, path) => CHANGING.has(String(method).toUpperCase()) && OBLIGATION_PATH.test(path) && !ALLOWED_PATH.test(path);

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

module.exports = { deletionFreeze, isFrozenRequest, OBLIGATION_PATH };
