'use strict';

// How far a refund is, read from its rows. What they mean is in ./refunds.

const { CONFIRMED, pesewas, cedis, cameIn, read } = require('./record');

const SENT = 'SENT';
const RECEIVED = 'RECEIVED';
const MISSING = 'MISSING';
const OWED = 'OWED';

const counts = (row) => row.state !== MISSING;

/** What was sent back so far, without what never arrived. */
const backOf = (payment) => payment.refunds.reduce((sum, row) => sum + (counts(row) ? pesewas(row.amount) : 0n), 0n);

/** What still has to be sent. */
function leftOf(payment) {
    if (!payment.refundState || payment.refundState === RECEIVED) return 0n;
    const left = pesewas(payment.refundAmount) - backOf(payment);
    return left > 0n ? left : 0n;
}

/** The most that can still go back. */
const mostOf = (payment) => (payment.status === CONFIRMED ? cameIn(payment) - backOf(payment) : leftOf(payment));

/** Does all of the bill's money go back, or only a part of it? */
const isWhole = (payment) => Boolean(payment?.refundState) && (payment.status !== CONFIRMED || pesewas(payment.refundAmount) >= pesewas(payment.amount));

const at = (time) => (time ? new Date(time).toISOString() : null);

/** What both sides see of it, or null. */
function refundView(payment) {
    if (!payment?.refundState) return null;
    return {
        state: payment.refundState, amount: payment.refundAmount, reference: payment.refundReference ? read(payment.refundReference) : null,
        owedAt: at(payment.refundOwedAt), sentAt: at(payment.refundSentAt), receivedAt: at(payment.refundReceivedAt),
        left: cedis(leftOf(payment)),
        // The last sending did not arrive, says the customer.
        missing: payment.refundState === OWED && payment.refunds.at(-1)?.state === MISSING,
        sent: payment.refunds.map((row) => ({
            number: row.number, amount: row.amount, method: row.method, sentOn: row.sentOn, reference: row.reference ? read(row.reference) : null,
            state: row.state, sentAt: row.sentBy == null ? null : at(row.sentAt), answeredAt: at(row.answeredAt),
        })),
    };
}

module.exports = { SENT, RECEIVED, MISSING, OWED, counts, backOf, leftOf, mostOf, isWhole, refundView };
