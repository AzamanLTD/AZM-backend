'use strict';

// The launch edition's UI switches do not authorise moving money. Keep
// historical reads, provider reconciliation and non-financial actions intact.
const router = require('express').Router();
const { externalPaymentsOnly: stop } = require('./externalPaymentsOnly');

// Every POST stopped until Azaman may hold money (services/moneyPhase.js),
// whatever it carries. services/moneyActions.js reads this list too, so what a
// page is told and what is refused cannot disagree.
//
// Cancelling a coach trip is open in every phase: what was paid to the operator
// directly is noted as owed back, and money Azaman still holds may always go back.
const STOPPED_POSTS = Object.freeze([
    '/business-os/transit/trips/:id/settle',
    // This hold asks the passenger to pay from a wallet to get a ticket.
    // Refuse it before seats are held or the payment invitation is sent.
    '/business-os/transit/counter/wallet-holds',
    '/vaults/:id/auto-rule', '/vaults/:id/yield/toggle-auto',
    '/savings/goals/:id/deposit', '/savings/goals/:id/withdraw',
    '/cross-border-susu/contribute', '/cross-border-susu/payout',
    '/azm-stake/create', '/azm-stake/unstake', '/azm-auction/bid',
    '/susu/groups', '/susu/groups/:id/contract', '/susu', '/susu/:id/contract/accept',
    '/susu/:id/auto-retain',
    '/wallet/withdraw', '/wallet/internal-transfer', '/wallet/deposit/initialize',
    '/finance/withdraw/fiat', '/withdraw/fiat', '/withdraw/crypto',
    '/withdraw/ghs', '/withdraw/bank', '/deposit/fiat/initiate',
    '/deposit/fiat/initiate/moolre', '/deposit/fiat/initiate/moolre/otp',
    '/escrow/fund', '/escrow/satisfy', '/multi-currency/convert',
    '/business/invoices/:invoiceId/pay', '/dine-in/tabs/:tabId/pay',
    '/shared-bills/dine-in/:tabId/pay', '/shared-bills/dine-in/:tabId/pay-rest',
    '/shared-bills/requests/:requestId/pay', '/business-os/payroll/disburse',
    '/business-os/ewa/withdraw', '/business-os/employees/my-ewa-request',
    '/business-os/orders/:id/refund', '/business-os/finance/payout',
    '/conversations/:conversationId/messages/:messageId/accept-money',
    '/conversations/:conversationId/messages/:messageId/fund-escrow',
    '/conversations/:conversationId/messages/:messageId/release-escrow',
    '/smart-routes', '/smart-routes/:id/resume', '/smart-routes/:id/run-now',
    '/vaults/:id/deposit', '/vaults/:id/break', '/shared-vaults/:id/deposit',
    '/vaults/:id/yield/enable', '/vaults/:id/yield/compound',
    '/round-up/process', '/azm-gifts/send', '/azm-convert', '/order-book/orders',
    '/trades/initiate', '/trades/accept', '/p2p/ping', '/p2p/ping/accept',
    '/p2p/complete', '/p2p/underpayment', '/p2p/overpayment',
]);
router.post([...STOPPED_POSTS], stop);
// A reservation without wallet funding still holds the seat or room.
router.post(['/marketplace/business/:id/reservations', '/marketplace/transit/trips/:id/book'],
    (req, res, next) => req.body?.payWith == null ? next() : stop(req, res));
router.patch('/smart-routes/:id', stop);
router.post('/conversations/:id/messages', (req, res, next) => {
    if (!req.is('application/json')) return stop(req, res);
    const type = req.body?.type;
    if (type === undefined || type === 'TEXT' || req.body?.e2ee) return next();
    return stop(req, res);
});

// Legacy checkout defaults an omitted currency to USDC. Explicit GHS
// direct orders may still reserve stock without initiating payment.
router.post(['/storefront/:id/checkout', '/storefront/:id/order'], (req, res, next) => {
    if (req.body?.currency !== 'GHS' || (req.body.paymentMode ?? 'DIRECT') !== 'DIRECT') {
        return stop(req, res);
    }
    return next();
});

module.exports = router;
module.exports.STOPPED_POSTS = STOPPED_POSTS;
