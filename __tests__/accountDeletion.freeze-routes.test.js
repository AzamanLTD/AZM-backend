/**
 * The freeze list is complete and sensible.
 *
 * services/accountDeletion/freezeRoutes.js says, route by route, what a person with an open deletion
 * request may not do. This test reads every route file and the mount table, so that a NEW mutating route
 * cannot ship without someone choosing whether it is frozen:
 *   - a mutating route under a mount that has no default fails;
 *   - a route in an ALLOW mount whose path names money or an obligation must be listed on purpose;
 *   - a route in a DENY mount whose path names settling or cancelling must be listed on purpose;
 *   - every listed entry must point at a real route, and nothing is listed twice.
 */
const fs = require('fs');
const path = require('path');
const { allMutatingRoutes, mountsByFile } = require('../test-support/mutatingRoutes');
const { MOUNT_DEFAULTS, DENY_ROUTES, ALLOW_ROUTES, classify, listedRule, ALLOW, DENY, norm } = require('../services/accountDeletion/freezeRoutes');

// Route files that no mount line in src/routes/index.js names directly.
const OTHER_MOUNTS = {
    'repairReceiptRoutes.js': ['/api/business-os'],
    'businessOSRideRoutes.js': ['/api/business-os'],
    'businessOSFuelRoutes.js': ['/api/business-os'],
    'businessOSSpendingRoutes.js': ['/api/business-os'],
    'businessTaxPresetCanonicalRoutes.js': ['/api/business-os'],
    'chatUploadRoutesExtended.js': ['/api/chat'],
    'outsidePaymentRoutes.js': ['/api/external-payments/bills'],
    'liabilityContractRoutes.js': ['/api/liability-contract', '/api/admin/liability-contract'],
    'proofOfResidencyRoutes.js': ['/api/users/proof-of-residency', '/api/admin/proof-of-residency'],
};
// Never mounted (see the note in src/routes/index.js): nothing can call these.
const NOT_MOUNTED = new Set(['developerRoutes.js', 'adRoutes.js', 'p2pRoutes.js', 'vendorStatsRoutes.js']);

// Staff and admin surfaces: the person asking to delete is not acting as staff, and an admin account cannot delete itself.
const STAFF_MOUNT = /^\/api\/(admin|internal|war-room)(\/|$)/;

// A path "names money" when one of its words is one of these (whole words, split on / and -), or when it ends in a
// noun that creates something (an order, a booking, a hold ...).
const word = (list) => new RegExp(`(^|[/:-])(${list})($|[/:-])`, 'i');
const MONEY_WORDS = word('pay|payout|payroll|ewa|withdraw|deposit|transfer|fund|contribute|bid|join|accept|redeem|boost|convert|checkout|purchase|buy|sale|sales|gift|stake|invoice|invoices|charge|charges|bill|trade|trades|escrow|vault|vaults|susu|savings|topup|loan|spend|extension|apply|upgrade|quote|cash-sale');
const CREATES = /\/(orders?|bookings?|reservations?|tabs|holds|requests?|rides?|cart)$/i;
const SETTLING_WORDS = word('cancel|confirm|fulfil|fulfill|release|refund|dispute|decline|reject|revoke|leave|close|satisfy|complete|status|void|end|stop|pause|break|unstake|retract|payout|withdraw|review|extend|respond|proof|equip|default|rates|disable|toggle|remove|settle');
const mounts = mountsByFile();
const rows = [];
for (const r of allMutatingRoutes()) {
    if (NOT_MOUNTED.has(r.file)) continue;
    const prefixes = mounts[r.file] || OTHER_MOUNTS[r.file];
    rows.push({ ...r, prefixes: prefixes || null });
}
const fullPath = (prefix, route) => norm(`${prefix}/${route}`);

describe('every mutating route has been classified for the freeze', () => {
    test.each([...NOT_MOUNTED])('%s has no live router mount', file => {
        expect(mounts[file]).toBeUndefined();
    });

    test('every route file is mounted somewhere the test knows', () => {
        const unknown = [...new Set(rows.filter((r) => !r.prefixes).map((r) => r.file))];
        expect(unknown).toEqual([]);
    });

    test('every mount that carries a mutating route has a default', () => {
        const missing = new Set();
        for (const r of rows) for (const p of r.prefixes || []) {
            if (!Object.keys(MOUNT_DEFAULTS).some((m) => p === m || p.startsWith(`${m}/`))) missing.add(`${p} (${r.file})`);
        }
        expect([...missing]).toEqual([]);
    });

    test('a route in an ALLOW mount that names money is listed on purpose; one in a DENY mount that names settling is too', () => {
        const unreviewed = [];
        for (const r of rows) for (const p of r.prefixes || []) {
            if (STAFF_MOUNT.test(p)) continue;
            const full = fullPath(p, r.route);
            const verdict = classify(r.method, full);
            if (verdict.rule === 'listed') continue;
            if (verdict.action === ALLOW && (MONEY_WORDS.test(r.route) || CREATES.test(r.route))) unreviewed.push(`${r.method} ${full}   (allowed by default, but its path names money: list it)`);
            if (verdict.action === DENY && SETTLING_WORDS.test(r.route)) unreviewed.push(`${r.method} ${full}   (denied by default, but its path names settling: list it)`);
        }
        expect([...new Set(unreviewed)]).toEqual([]);
    });

    test('every listed entry points at a real route, and nothing is listed twice', () => {
        const real = new Set();
        for (const r of rows) for (const p of r.prefixes || []) real.add(`${r.method} ${fullPath(p, r.route)}`);
        const all = [...DENY_ROUTES, ...ALLOW_ROUTES];
        expect(new Set(all).size).toBe(all.length);
        expect(DENY_ROUTES.filter((e) => ALLOW_ROUTES.includes(e))).toEqual([]);
        // Some entries name a route that the text scan cannot see (a method added in a router chain), so a
        // missing entry is reported rather than silently trusted.
        const unknown = all.filter((e) => !real.has(e));
        expect(unknown).toEqual([]);
    });
});

describe('the decisions the owner named', () => {
    test.each([
        ['POST', '/api/shared-vaults/5/deposit', DENY], ['POST', '/api/azm-auction/bid', DENY], ['POST', '/api/cross-border-susu', DENY],
        ['POST', '/api/p2p/ping/accept', DENY], ['POST', '/api/dine-in/tables/abc/join', DENY], ['POST', '/api/azm/spend/ad-boost', DENY],
        ['POST', '/api/store-rewards/business/2/redeem', DENY], ['POST', '/api/azm-convert', DENY], ['POST', '/api/cross-border-susu/contribute', DENY],
        ['POST', '/api/susu/groups/5/contract', DENY],
        ['POST', '/api/chat/send', ALLOW], ['POST', '/api/auth/logout', ALLOW], ['POST', '/api/users/me/deletion-request/cancel', ALLOW],
        ['POST', '/api/business-os/orders/5/refund', ALLOW], ['POST', '/api/reservations/5/cancel', ALLOW], ['POST', '/api/reservations/5/confirm', ALLOW],
        ['POST', '/api/external-payments', DENY], ['PUT', '/api/external-payments/method', DENY],
        ['PUT', '/api/external-payments/shop/business/b1/grant', DENY], ['POST', '/api/external-payments/shop/orders/o1/accept', DENY],
        ['POST', '/api/external-payments/p1/proof', ALLOW], ['POST', '/api/external-payments/p1/review', ALLOW],
        ['POST', '/api/external-payments/shop/orders/o1/proof', ALLOW], ['POST', '/api/external-payments/shop/orders/o1/review', ALLOW],
        ['POST', '/api/external-payments/bills/INVOICE/i1/proof/details', ALLOW], ['POST', '/api/external-payments/bills/INVOICE/i1/review', ALLOW],
        ['POST', '/api/external-payments/bills/ORDER/o1/refund/sent', ALLOW], ['POST', '/api/external-payments/bills/ORDER/o1/refund/received', ALLOW],
        ['POST', '/api/external-payments/bills/ORDER/o1/refund/missing', ALLOW],
        ['POST', '/api/trades/dispute', ALLOW], ['POST', '/api/p2p/complete', DENY],
        ['POST', '/api/p2p/underpayment', DENY], ['POST', '/api/p2p/overpayment', DENY],
        ['POST', '/api/ads/create', DENY], ['POST', '/api/vendor/apply', DENY], ['POST', '/api/escrow/satisfy', ALLOW],
        ['PATCH', '/api/orders/5/status', ALLOW], ['POST', '/api/wallet/withdraw', ALLOW], ['POST', '/api/payment-requests/5/decline', ALLOW],
    ])('%s %s is %s', (method, p, expected) => {
        expect(classify(method, p).action).toBe(expected);
    });

    test('the most specific entry wins over the mount default', () => {
        expect(listedRule('POST', '/api/business-os/hotel/stays/:reservationId/charges/reviewed').action).toBe(DENY);
        expect(classify('POST', '/api/business-os/hotel/stays/room-61/charges/reviewed').action).toBe(DENY);
        expect(listedRule('POST', '/api/trades/decline').action).toBe(ALLOW);
        expect(classify('POST', '/api/trades/initiate').action).toBe(DENY); // by the mount default
    });
});
