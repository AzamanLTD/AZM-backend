// services/accountDeletion/freezeRoutes.js
// =============================================================================
// WHAT THE FREEZE REFUSES, written down route by route. While a person has an open
// deletion request they may not take on NEW obligations (an order, a booking, a bid,
// a vault contribution, a payment request ...), because one created after the final
// check would be left owned by an erased account. They must still be able to CLEAR
// what they already owe or are owed (cancel, confirm, fulfil, release, refund,
// dispute, withdraw) or the blockers could never go away, and to chat, read, sign
// out and cancel the deletion.
//
// How a request is classified (see classify below), on the full path with /api/vN
// treated as /api:
//   1. an entry in DENY_ROUTES or ALLOW_ROUTES, written "METHOD /full/path" with
//      :params standing for any one segment; the entry with the most fixed
//      segments wins;
//   2. otherwise the default of the longest MOUNT_DEFAULTS prefix;
//   3. otherwise ALLOW (nothing that no one has classified locks a person out).
//
// The guard test (__tests__/accountDeletion.freeze-routes.test.js) reads every
// route file and the mount table and FAILS when a mutating route sits under a mount
// with no default, or when a route whose path names money or an obligation (in an
// ALLOW mount), or one that settles something (in a DENY mount), is not listed here
// on purpose. Adding such a route means choosing, here, whether it is frozen.
// =============================================================================
'use strict';

const ALLOW = 'ALLOW';
const DENY = 'DENY';

// Default for every mutation under a prefix. A prefix not listed falls back to ALLOW.
const MOUNT_DEFAULTS = Object.freeze({
    // ---- DENY: the whole mount creates money movement or an obligation ----
    '/api/shared-vaults': DENY, '/api/vaults': DENY, '/api/savings': DENY, '/api/susu': DENY, '/api/cross-border-susu': DENY,
    '/api/external-payments': DENY,
    '/api/trades': DENY, '/api/p2p': DENY, '/api/escrow': DENY, '/api/payment-requests': DENY, '/api/shared-bills': DENY,
    '/api/azm': DENY, '/api/azm-auction': DENY, '/api/azm-convert': DENY, '/api/azm-stake': DENY, '/api/multi-currency': DENY,
    '/api/order-book': DENY, '/api/liability-contract': DENY, '/api/loyalty': ALLOW, '/api/store-rewards': ALLOW,

    // ---- ALLOW: reading, profile, social, settling, staff and admin work ----
    '/api/public': ALLOW, '/api/admin': ALLOW, '/api/internal': ALLOW, '/api/auth': ALLOW, '/api/security': ALLOW, '/api/step-up': ALLOW,
    '/api/users': ALLOW, '/api/users/me': ALLOW, '/api/account-deletions': ALLOW, '/api/me': ALLOW, '/api/handles': ALLOW,
    '/api/referrals': ALLOW, '/api/early-access': ALLOW, '/api/config': ALLOW, '/api/kyc': ALLOW, '/api/notifications': ALLOW,
    '/api/chat': ALLOW, '/api/chat-upload': ALLOW, '/api/direct-messages': ALLOW, '/api/conversations': ALLOW, '/api/group-chats': ALLOW,
    '/api/messages': ALLOW, '/api/friends': ALLOW, '/api/contacts': ALLOW, '/api/follows': ALLOW, '/api/bookmarks': ALLOW,
    '/api/blocks': ALLOW, '/api/reports': ALLOW, '/api/support': ALLOW, '/api/support-desk': ALLOW,
    '/api/stories': ALLOW, '/api/showcases': ALLOW, '/api/social-proof': ALLOW, '/api/recommendation-feedback': ALLOW, '/api/discovery': ALLOW,
    '/api/ads': DENY, '/api/ad-posts': ALLOW, '/api/ai': ALLOW, '/api/oracle': ALLOW, '/api/credit-score': ALLOW, '/api/proof-of-reserves': ALLOW,
    '/api/fraud': ALLOW, '/api/governance': ALLOW, '/api/journal': ALLOW, '/api/e2ee': ALLOW, '/api/calls': ALLOW, '/api/webhooks': ALLOW,
    '/api/changelog': ALLOW, '/api/receipts': ALLOW, '/api/tickets': ALLOW, '/api/devices': ALLOW, '/api/access': ALLOW, '/api/presence': ALLOW,
    '/api/qr': ALLOW, '/api/war-room': ALLOW, '/api/vendor': DENY, '/api/trade-accounts': ALLOW, '/api/payout-destinations': ALLOW,
    '/api/bank-beneficiaries': ALLOW, '/api/saved-momo': ALLOW, '/api/bills': ALLOW, '/api/wallet-pass': ALLOW, '/api/quotes': ALLOW,
    '/api/orders': ALLOW, '/api/marketplace-penalty': ALLOW, '/api/marketplace-seat-map': ALLOW, '/api/marketplace-finance': ALLOW,
    '/api/wallet': ALLOW, '/api/withdraw': ALLOW, '/api/deposit': ALLOW, '/api/finance': ALLOW, '/api/azm-gifts': ALLOW, '/api/round-up': ALLOW,
    '/api/smart-routes': ALLOW, '/api/business': ALLOW, '/api/business-os': ALLOW, '/api/dine-in': ALLOW, '/api/reservations': ALLOW,
    '/api/transit': ALLOW, '/api/marketplace': ALLOW, '/api/storefront': ALLOW, '/api/stays': ALLOW, '/api/storefront-checkout': ALLOW,
});

// Mutations that CREATE a new obligation or move money in a way that adds to what stands in the way of erasure.
const DENY_ROUTES = Object.freeze([
    // deposits that wait on a provider
    'POST /api/deposit/fiat/initiate', 'POST /api/deposit/fiat/initiate/moolre', 'POST /api/deposit/fiat/initiate/moolre/otp', 'POST /api/wallet/deposit/initialize',
    // orders, bookings, tabs, rides, stays
    'POST /api/storefront/:businessProfileId/checkout', 'POST /api/storefront/:businessProfileId/order',
    'POST /api/reservations', 'POST /api/reservations/:reservationId/accept-counter',
    'POST /api/marketplace/transit/parcel-requests',
    'POST /api/transit/bookings', 'POST /api/marketplace/transit/trips/:id/holds', 'POST /api/marketplace/transit/trips/:id/book', 'POST /api/marketplace/business/:bizId/reservations',
    'POST /api/stays/:reservationId/extension', 'POST /api/stays/:reservationId/late-checkout', 'POST /api/stays/:reservationId/early-check-in',
    'POST /api/dine-in/tabs', 'POST /api/dine-in/tabs/:tabId/items', 'POST /api/dine-in/tabs/:tabId/customer-items', 'POST /api/dine-in/tabs/:tabId/pay',
    'POST /api/dine-in/tables/:token/join', 'POST /api/dine-in/bookings', 'POST /api/dine-in/bookings/waitlist',
    'POST /api/business/invoices/:invoiceId/pay',
    // asking others for money, or taking a share of a bill
    'POST /api/friends/transfer/request', 'POST /api/conversations/:conversationId/messages/:messageId/accept-money', 'POST /api/conversations/:conversationId/messages/:messageId/fund-escrow',
    // groups, pots and queues
    'POST /api/group-chats/:id/susu/initiate', 'POST /api/group-chats/:id/susu/vouch', 'POST /api/ai/queue/initiate',
    // recurring and automatic money
    'POST /api/round-up/process', 'POST /api/smart-routes', 'POST /api/smart-routes/:id/run-now', 'POST /api/smart-routes/:id/resume',
    // paid extras
    'POST /api/stories/:id/boost', 'POST /api/handles/hold',
    // rewards (spending points or a reward at the till)
    'POST /api/store-rewards/business/:businessId/redeem', 'POST /api/store-rewards/me/grants/:grantId/apply', 'POST /api/loyalty/me/programs/:programId/redeem',
    // staff and payroll money that creates a new obligation
    'POST /api/business-os/payroll/process', 'POST /api/business-os/ewa/withdraw', 'POST /api/business-os/employees/my-ewa-request',
    'POST /api/business-os/pos/order', 'POST /api/business-os/pos/cash-sale', 'POST /api/business-os/transit/counter/sales',
    'POST /api/business-os/hotel/stays/:reservationId/charges/reviewed',
    'POST /api/business-os/hotel/stays/:reservationId/charges', 'POST /api/business-os/hotel/stays/:reservationId/charge-table',
    'POST /api/business-os/invoices/process-recurring', 'POST /api/business-os/invoices/:id/enable-recurring', 'POST /api/business-os/retail/purchase-orders',
]);

// Mutations that stay open: they settle, cancel, release or report, or they are not about money at all but
// their path names money. The first group lists the exceptions inside DENY mounts; the second records the
// routes in ALLOW mounts that were looked at on purpose.
const ALLOW_ROUTES = Object.freeze([
    // Resolves an already assigned open tab. No tab or guest is created.
    'POST /api/dine-in/tables/confirm',
    // -- exceptions inside DENY mounts: settling, cancelling, reporting, reading --
    // Finish existing records during the cooling-off period. New obligations,
    // receiving details and reviewer grants remain frozen.
    'DELETE /api/external-payments/method',
    'POST /api/external-payments/:id/proof', 'POST /api/external-payments/:id/review',
    'POST /api/external-payments/shop/orders/:id/proof', 'POST /api/external-payments/shop/orders/:id/review',
    // A bill at a business: finishing what is already owed, for either side.
    'POST /api/external-payments/bills/:kind/:id/proof/details', 'POST /api/external-payments/bills/:kind/:id/proof/picture',
    'POST /api/external-payments/bills/:kind/:id/nudge', 'POST /api/external-payments/bills/:kind/:id/review',
    'POST /api/external-payments/bills/:kind/:id/refund/sent', 'POST /api/external-payments/bills/:kind/:id/refund/received',
    'POST /api/external-payments/bills/:kind/:id/refund/missing',
    'POST /api/trades/decline', 'POST /api/trades/extend', 'POST /api/trades/extend/respond', 'POST /api/trades/upload-proof', 'POST /api/trades/dispute', 'POST /api/trades/review',
    'POST /api/escrow/satisfy', 'POST /api/escrow/dispute', 'POST /api/escrow/cancel',
    'POST /api/payment-requests/:id/cancel', 'POST /api/payment-requests/:id/decline',
    'POST /api/shared-bills/requests/:requestId/decline', 'POST /api/shared-bills/requests/:requestId/cancel', 'DELETE /api/shared-bills/dine-in/:tabId/guests/:userId',
    'DELETE /api/shared-vaults/:id',
    'POST /api/vaults/:id/break', 'DELETE /api/vaults/:id/auto-rule', 'POST /api/vaults/:id/yield/disable', 'POST /api/vaults/:id/yield/toggle-auto',
    'POST /api/savings/goals/:id/withdraw', 'PUT /api/savings/goals/:id/pause',
    'POST /api/susu/groups/:id/cancel', 'POST /api/susu/:id/cancel', 'POST /api/susu/invites/:id/decline', 'POST /api/susu/invites/:id/revoke',
    'POST /api/cross-border-susu/payout',
    'POST /api/azm/spend/card-skin/equip',
    'POST /api/azm-stake/unstake', 'DELETE /api/azm-auction/bid',
    'PATCH /api/multi-currency/wallets/default', 'PUT /api/multi-currency/rates',
    'DELETE /api/order-book/orders/:id',

    // -- ALLOW mounts, looked at on purpose: they settle, cancel, release, report or are not money at all --
    'POST /api/conversations/:conversationId/messages/:messageId/decline-money', 'POST /api/conversations/:conversationId/messages/:messageId/release-escrow',
    'POST /api/conversations/:conversationId/messages/:messageId/dispute-escrow',
    'POST /api/chat/send', 'POST /api/direct-messages/send', 'POST /api/business-os/messages/:conversationId/send',
    // taking money OUT of the person's own balance, or quoting it: this is how a balance is cleared
    'POST /api/wallet/withdraw', 'POST /api/wallet/internal-transfer', 'POST /api/finance/withdraw/fiat', 'POST /api/withdraw/ghs/quote', 'POST /api/withdraw/bank/quote',
    // provider callbacks (no signed-in person) and notification triggers
    'POST /api/finance/webhook/deposit', 'POST /api/notifications/trigger/trade-started', 'POST /api/notifications/trigger/deposit-success',
    // a person to person transfer that is paid or declined at once, and friend and group requests (no money)
    'POST /api/friends/request', 'PUT /api/friends/request/:id/accept', 'POST /api/friends/transfer/send', 'PUT /api/friends/transfer/:id/fulfill', 'PUT /api/friends/transfer/:id/decline',
    'POST /api/group-chats/:id/susu/cancel', 'POST /api/group-chats/:id/join-requests', 'POST /api/group-chats/:id/join-requests/:reqId/approve', 'POST /api/group-chats/:id/join-requests/:reqId/reject',
    // staff and operator actions on a business's own books (its customers' orders still arrive; these settle them)
    'POST /api/business-os/payroll/disburse', 'POST /api/business-os/payroll/paid-by-hand', 'POST /api/business-os/payroll/:id/not-paid', 'POST /api/business-os/finance/payout', 'POST /api/business-os/invoices/:id/disable-recurring', 'PATCH /api/business-os/retail/purchase-orders/:id',
    // Move an existing parcel between trips without charging or settling funds.
    'POST /api/business-os/transit/cargo/:id/transfer',
    'POST /api/business-os/transit/counter/holds', 'POST /api/business-os/transit/counter/sales/:bookingId/ticket/sms',
    'POST /api/business/invoices', 'POST /api/business/invoices/:invoiceId/send', 'POST /api/business/invoices/:invoiceId/email', 'POST /api/business/invoices/:invoiceId/remind', 'POST /api/business/invoices/:invoiceId/void', 'POST /api/business/invoices/:invoiceId/mark-paid', 'POST /api/business/invoices/:invoiceId/undo-paid',
    'POST /api/dine-in/floor/tabs', 'POST /api/dine-in/tabs/:tabId/request-bill', 'PATCH /api/reservations/:reservationId/checkout',
    // not money: a referral code, a storefront template, a wallet pass
    'DELETE /api/store-rewards/me/grants/:grantId/apply', 'POST /api/stays/:reservationId/requests', 'POST /api/referrals/apply', 'POST /api/storefront/me/apply-template', 'POST /api/wallet-pass/vault/:vaultId',
]);

const norm = (p) => String(p || '').split('?')[0].replace(/\/{2,}/g, '/').replace(/^\/api\/v\d+(?=\/|$)/, '/api').replace(/\/+$/, '') || '/';
const segs = (p) => norm(p).split('/').filter(Boolean);

function compile(entries, action) {
    return entries.map((e) => {
        const i = e.indexOf(' ');
        const method = e.slice(0, i);
        const parts = segs(e.slice(i + 1));
        return { entry: e, action, method, parts, fixed: parts.filter((s) => !s.startsWith(':')).length };
    });
}
const PATTERNS = [...compile(DENY_ROUTES, DENY), ...compile(ALLOW_ROUTES, ALLOW)];
const MOUNTS = Object.keys(MOUNT_DEFAULTS).sort((a, b) => b.length - a.length);

function matches(pattern, method, parts) {
    return pattern.method === method && pattern.parts.length === parts.length && pattern.parts.every((s, i) => s.startsWith(':') || s === parts[i]);
}

/** The listed entry that governs this request, if any. */
function listedRule(method, path) {
    const m = String(method).toUpperCase();
    const parts = segs(path);
    let best = null;
    for (const p of PATTERNS) if (matches(p, m, parts) && (!best || p.fixed > best.fixed)) best = p;
    return best;
}

/** The longest mount prefix that has a default, or null. */
function mountOf(path) {
    const n = norm(path);
    return MOUNTS.find((m) => n === m || n.startsWith(`${m}/`)) || null;
}

/** { action: 'ALLOW' | 'DENY', rule: 'listed' | 'mount' | 'unclassified', entry? } */
function classify(method, path) {
    const listed = listedRule(method, path);
    if (listed) return { action: listed.action, rule: 'listed', entry: listed.entry };
    const mount = mountOf(path);
    if (mount) return { action: MOUNT_DEFAULTS[mount], rule: 'mount', mount };
    return { action: ALLOW, rule: 'unclassified' };
}

const CHANGING = new Set(['POST', 'PUT', 'PATCH', 'DELETE']);
const isFrozenRoute = (method, path) => CHANGING.has(String(method).toUpperCase()) && classify(method, path).action === DENY;

module.exports = { ALLOW, DENY, MOUNT_DEFAULTS, DENY_ROUTES, ALLOW_ROUTES, classify, isFrozenRoute, listedRule, mountOf, norm };
