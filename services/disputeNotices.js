// services/disputeNotices.js
// =============================================================================
// TELLING THE TWO SIDES OF A DISPUTE
//
// Opening and deciding a dispute reached the two sides only over an open
// socket, so a store whose money was held, or a customer whose money came
// back, heard nothing unless the app was on the screen. These are ordinary
// notices: kept in the list, and pushed when the app is closed.
//
// Best effort: the money has already moved when these run, so a notice that
// fails is logged and never fails the request.
// =============================================================================

const logger = require('../src/config/logger');
const { readDispute } = require('./disputeView');

const ABOUT = {
    ORDER: 'order', RESERVATION: 'reservation', TRIP: 'trip', TABLE: 'table', AGREEMENT: 'agreement',
};

const _subject = ({ kind, reference }) => {
    const thing = ABOUT[kind] || 'payment';
    return reference ? `${thing} ${reference}` : `${thing === 'agreement' ? 'an' : 'a'} ${thing}`;
};
const _held = ({ amountGhs }) => (amountGhs ? `GH₵${amountGhs}` : 'The money');

function openedNotice(dispute) {
    return {
        title: 'A dispute was opened',
        body: `The other side reported a problem with ${_subject(dispute.about)}. `
            + `${_held(dispute)} is held while Azaman looks at it.`,
    };
}

function decidedNotice(dispute) {
    const mine = dispute.side === 'PAYER' ? dispute.payerPercent : dispute.payeePercent;
    let outcome;
    if (dispute.outcome === 'REFUNDED') {
        outcome = dispute.side === 'PAYER' ? 'The money goes back to you.' : 'The money goes back to the customer.';
    } else if (dispute.outcome === 'PAID_OUT') {
        outcome = dispute.side === 'PAYER' ? 'The money goes to the seller.' : 'The money goes to you.';
    } else if (dispute.outcome === 'SPLIT' && mine != null) {
        outcome = `${mine}% of the money goes to you.`;
    } else {
        outcome = 'Open it to see the decision.';
    }
    return { title: 'Your dispute has been decided', body: `About ${_subject(dispute.about)}: ${outcome}` };
}

async function _tell({ prisma, notifier, disputeId, userId, words }) {
    if (!notifier || typeof notifier.sendNotification !== 'function' || userId == null) return;
    try {
        const dispute = await readDispute(prisma, { disputeId, userId });
        if (!dispute) return;
        await notifier.sendNotification({
            userId,
            ...words(dispute),
            category: 'SECURITY_ACCOUNT',
            actionPayload: { action: 'OPEN_DISPUTE', disputeId: String(disputeId) },
        });
    } catch (err) {
        logger.warn({ err: err && err.message, disputeId }, '[dispute] notice failed');
    }
}

/** The side that did not open it. */
async function tellDisputeOpened({ prisma, notifier, escrow, dispute }) {
    if (!escrow || !dispute) return;
    const other = dispute.raisedById === escrow.payerId ? escrow.payeeId : escrow.payerId;
    await _tell({ prisma, notifier, disputeId: dispute.id, userId: other, words: openedNotice });
}

/** Both sides, once the decision has committed. */
async function tellDisputeDecided({ prisma, notifier, escrow, dispute }) {
    if (!escrow || !dispute) return;
    await Promise.all([escrow.payerId, escrow.payeeId].map((userId) => (
        _tell({ prisma, notifier, disputeId: dispute.id, userId, words: decidedNotice })
    )));
}

module.exports = { tellDisputeOpened, tellDisputeDecided, openedNotice, decidedNotice };
