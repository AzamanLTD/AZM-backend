'use strict';

// Everything behind this takes from, or adds to, money that Azaman holds, so it
// belongs to phase 3 (services/moneyPhase.js). Before that it is refused. The
// public launch edition, which says what is shown, never grants it.
const { PHASE, HIGHEST, phaseReached } = require('../services/moneyPhase');

const refuse = (res) => res.status(403).json({
    success: false,
    code: 'EXTERNAL_PAYMENT_REQUIRED',
    message: 'Pay outside Azaman. No money was moved by this request.',
});

/** Refuses until `first`. `highest` is the last phase this release can do. */
const untilPhase = (first, highest = HIGHEST) => (req, res, next) => {
    if (highest < first) return refuse(res);
    return phaseReached(req.app.get('prisma'), first, highest).then((open) => (open ? next() : refuse(res)), next);
};

const externalPaymentsOnly = untilPhase(PHASE.HOLDS);

module.exports = { externalPaymentsOnly, untilPhase };
