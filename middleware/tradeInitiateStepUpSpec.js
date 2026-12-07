// middleware/tradeInitiateStepUpSpec.js
// The one TRADE_INITIATE step-up descriptor. Both entry points that can create
// a trade (POST /api/trades/initiate and the queue route POST /api/ai/queue/
// initiate, which falls through to the same handler) bind the grant with it,
// so the handler's in-transaction requireConsumedStepUp checks the same thing
// whichever path served the request.
//
// It binds what the handler actually executes: the ad, both amounts and the
// payment method. The handler parses the amounts with parseFloat, so a finite
// JSON number is bound as String(n), the exact text whose parseFloat is the
// value executed (refused if not finite).
'use strict';

const executedNumberText = (v) => (typeof v === 'number' ? (Number.isFinite(v) ? String(v) : null) : (v == null ? null : String(v)));

const TRADE_INITIATE_STEP_UP = Object.freeze({
    actionType: 'TRADE_INITIATE',
    routeScope: 'POST /api/trades/initiate',
    currency: () => 'USDC',
    amount: (req) => executedNumberText(req.body && req.body.amountCrypto),
    resource: (req) => (req.body && req.body.adId != null ? String(req.body.adId) : null),
    params: (req) => ({
        amountFiat: executedNumberText(req.body && req.body.amountFiat),
        paymentMethod: (req.body && req.body.paymentMethod) || null,
    }),
});

module.exports = { TRADE_INITIATE_STEP_UP, executedNumberText };
