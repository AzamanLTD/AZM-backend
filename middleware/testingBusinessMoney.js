'use strict';

// =============================================================================
// A testing business (services/testingBusiness) moves no real money.
//
// One place refuses every request that would charge a customer, pay someone
// out or settle money for one, whatever else the server allows at the time.
// It is mounted before middleware/phaseOnePayments, whose refusal ("Pay
// outside Azaman") would tell a customer to pay a store that is only a test.
//
// Two kinds of request:
//   • a customer paying: the business is the one the bill, booking, order or
//     store in the address belongs to;
//   • the business side: the business the caller acts for, resolved exactly
//     as the route itself resolves it (resolveBusinessContext).
//
// Ordering, booking and chatting carry no payment and pass, and so does what the
// staff write down: cash at the till, for a table, for a room or at the coach
// counter, and a fare paid to the operator. These are records of a test
// (services/testingBusiness) and move nothing (CASH_RECORDS). Anything that is
// not a testing business passes untouched. Without a valid sign-in nothing is
// read: the route itself refuses. When the business cannot be read the request
// is refused: it would move money.
//
// The request passes the same limiters here as on its own route, ahead of the
// database read (each counts a request once: middleware/rateLimitMiddleware).
// =============================================================================

const express = require('express');
const logger = require('../src/config/logger');
const { TESTING_NO_MONEY, TESTING_NO_MONEY_MESSAGE, isTesting } = require('../services/testingBusiness');

const MARK = { select: { isTesting: true } };
const markOf = (row) => (row && row.businessProfile) || null;

const OF_TAB = (db, req) => db.dineInTab.findUnique({ where: { id: req.params.tabId }, select: { businessProfile: MARK } }).then(markOf);
const OF_SHOP_ORDER = (db, req) => db.businessOrder.findUnique({ where: { id: req.params.id }, select: { businessProfile: MARK } }).then(markOf);
const OF_ESCROW = async (db, req) => {
    const escrowId = req.body && req.body.escrowId;
    if (typeof escrowId !== 'string' || !escrowId) return null;
    const row = await db.smartEscrow.findUnique({ where: { id: escrowId }, select: { ticket: { select: { businessProfile: MARK } } } });
    return row ? markOf(row.ticket) : null;
};
const byId = (id) => ({ where: { OR: [{ id }, { bizId: id }] }, select: { isTesting: true } });
const OF_STORE = (db, req) => db.businessProfile.findFirst(byId(String(req.params.id)));

/** The business the caller acts for: the owner's, the employer's, or the one an admin opened. */
async function OF_ACTOR(db, req) {
    const { resolveBusinessContext } = require('./requirePermission');
    const { requestedBusinessIdOf } = require('../services/businessSelection');
    const scope = req.adminBusinessScope || null;
    const context = await resolveBusinessContext(db, req.user, {
        adminScoped: Boolean(scope),
        adminScopedBusinessId: scope ? scope.businessProfileId : null,
        requestedBusinessId: scope ? null : requestedBusinessIdOf(req),
    });
    if (!context) return null;
    return db.businessProfile.findUnique({ where: { id: context.businessProfileId }, select: { isTesting: true } });
}

const paysFromWallet = (req) => req.body != null && req.body.payWith != null;
const notADirectCediOrder = (req) => !req.body || req.body.currency !== 'GHS' || (req.body.paymentMode ?? 'DIRECT') !== 'DIRECT';
// Cash at a testing till is only written down, and marked as a test (posOrderService).
const notCash = (req) => String((req.body && req.body.paymentMethod) || 'CASH').toUpperCase() !== 'CASH';

/** What staff only write down. Open here on purpose; everything else that touches money is refused below. */
const CASH_RECORDS = Object.freeze([
    '/business-os/pos/cash-close-tab', '/business-os/hotel/stays/:reservationId/settle-cash',
    '/business-os/transit/counter/sales', '/business-os/transit/reservations/:id/confirm',
    // Gives back what is held, and a testing business holds nothing.
    '/business-os/transit/trips/:id/cancel',
]);

/** [method, path, whose business, only when]. Paths are under /api. */
const REFUSED = Object.freeze([
    // A customer paying.
    ['post', '/business/invoices/:invoiceId/pay', (db, req) => db.businessInvoice.findUnique({ where: { id: req.params.invoiceId }, select: { businessProfile: MARK } }).then(markOf)],
    ['post', '/dine-in/tabs/:tabId/pay', OF_TAB],
    ['post', '/shared-bills/dine-in/:tabId/pay', OF_TAB],
    ['post', '/shared-bills/dine-in/:tabId/pay-rest', OF_TAB],
    ['post', '/shared-bills/requests/:requestId/pay', async (db, req) => {
        const row = await db.sharedBillPayRequest.findUnique({ where: { id: req.params.requestId }, select: { bill: { select: { businessProfileId: true } } } });
        return row ? db.businessProfile.findUnique({ where: { id: row.bill.businessProfileId }, select: { isTesting: true } }) : null;
    }],
    ['post', '/escrow/fund', OF_ESCROW],
    ['post', '/escrow/satisfy', OF_ESCROW],
    ['post', '/marketplace/business/:id/reservations', OF_STORE, paysFromWallet],
    ['post', '/marketplace/transit/trips/:id/book', (db, req) => db.transitTrip.findUnique({ where: { id: req.params.id }, select: { businessProfile: MARK } }).then(markOf), paysFromWallet],
    ['post', '/storefront/:id/checkout', OF_STORE, notADirectCediOrder],
    ['post', '/storefront/:id/order', OF_STORE, notADirectCediOrder],
    // Paying a shop outside Azaman: its receiving account and the receipts.
    ['put', '/external-payments/shop/business/:id/method', OF_STORE],
    ['post', '/external-payments/shop/business/:id/method/check', OF_STORE],
    ['post', '/external-payments/shop/orders/:id/proof', OF_SHOP_ORDER],
    ['post', '/external-payments/shop/orders/:id/review', OF_SHOP_ORDER],
    ['post', '/admin/shop-accounts/:id/:revision/approve', OF_STORE],
    // The business side: taking, returning, paying out and settling.
    ...[
        '/pos/cash-sale', '/transit/counter/wallet-holds', '/transit/trips/:id/settle',
        '/payroll/disburse', '/ewa/withdraw', '/employees/my-ewa-request',
        '/orders/:id/refund', '/finance/payout',
    ].map((path) => ['post', `/business-os${path}`, OF_ACTOR]),
    ['post', '/business-os/pos/order', OF_ACTOR, notCash],
]);

const pass = (req, res, next) => next();

function check(path, businessOf, onlyWhen) {
    return async function testingBusinessCheck(req, res, next) {
        if (onlyWhen && !onlyWhen(req)) return next();
        let business;
        try {
            // Reads the sign-in and, for an admin, the business they opened.
            if (!req.adminBusinessScope) await require('./adminBusinessScope').adminBusinessScope(req, res, () => {});
            if (!req.user || !req.user.id) return next();
            business = await businessOf(req.app.get('prisma'), req);
        } catch (err) {
            logger.error({ err, path }, '[testingBusinessMoney] could not read whose business this is');
            return res.status(503).json({ success: false, code: 'BUSINESS_CHECK_UNAVAILABLE', message: 'We could not check this business. Nothing was moved. Try again.' });
        }
        if (!isTesting(business)) return next();
        return res.status(403).json({ success: false, code: TESTING_NO_MONEY, message: TESTING_NO_MONEY_MESSAGE });
    };
}

/**
 * The router, mounted under /api. `limitersOf(method, path)` answers the
 * limiters of a route (src/routes/index).
 */
function testingBusinessMoney({ limitersOf = () => [pass] } = {}) {
    const router = express.Router();
    for (const [method, path, businessOf, onlyWhen] of REFUSED) {
        router[method](path, ...limitersOf(method, path), check(path, businessOf, onlyWhen));
    }
    return router;
}

module.exports = { testingBusinessMoney, REFUSED, CASH_RECORDS };
