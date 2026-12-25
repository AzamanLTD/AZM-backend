// services/moneyActions.js
// =============================================================================
// Which money actions of a business this server runs. Read from the list the
// server itself refuses by (middleware/phaseOnePayments.js), so a button comes
// back on its own when its path leaves that list or its phase comes. Saying
// "yes" here grants nothing: the action still has its own rights and checks.
// =============================================================================
'use strict';

const { STOPPED_POSTS } = require('../middleware/phaseOnePayments');
const { PHASE } = require('./moneyPhase');

const MONEY_ACTIONS = Object.freeze({
    payrollDisburse: '/business-os/payroll/disburse',
    earlyWageWithdraw: '/business-os/ewa/withdraw',
    orderRefund: '/business-os/orders/:id/refund',
    businessPayout: '/business-os/finance/payout',
    tripSettle: '/business-os/transit/trips/:id/settle',
    tripCancel: '/business-os/transit/trips/:id/cancel',
});

const moneyActions = (stopped = STOPPED_POSTS, phase = PHASE.RECORDS) => Object.fromEntries(
    Object.entries(MONEY_ACTIONS).map(([name, path]) => [name, phase >= PHASE.HOLDS || !stopped.includes(path)]),
);

module.exports = { MONEY_ACTIONS, moneyActions };
