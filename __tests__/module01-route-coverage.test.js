// __tests__/module01-route-coverage.test.js
// =============================================================================
// r26/P1 — EXECUTABLE ROUTE-COVERAGE INVENTORY (drift guard, phase 2)
//
// The Module 01 catalog drift test proves that every requirePermission('x')
// uses a known key. It proves nothing about routes that LACK a guard. This
// test closes that gap: every route in routes/businessOSRoutes.js must be
// exactly one of:
//
//   1. GUARDED      — carries requirePermission('<known catalog key>').
//   2. SELF-SERVICE — a worker self-service endpoint where the employee's own
//                     identity (req.user.id) is the authorization and the
//                     handler is participant-scoped (my-* / me / swaps /
//                     clock-in / time-off / messaging).
//   3. DOCUMENTED    — an explicitly classified exception below, with the
//                     security reason recorded. Adding a route to the
//                     exception list requires justifying it here in review.
//
// Any new route that is none of these fails this suite — a new privileged
// business route can never silently ship without a permission guard.
// =============================================================================
const fs = require('fs');
const path = require('path');
const { ALL_KEYS } = require('../config/permissionTemplates');

const ROUTES_FILE = path.join(__dirname, '..', 'routes', 'businessOSRoutes.js');

// Worker self-service surface: the employee's own identity is the authority.
// Kept as pattern rules + a path allowlist so additions are review-visible.
const SELF_SERVICE_PATH_PATTERNS = [
    /^\/employees\/me($|\b)/,
    /^\/employees\/my-/,
    /^\/employees\/shifts\/open$/,
    /^\/employees\/shifts\/[^/]+\/clock-(in|out)$/,
    // Clocking in without a planned shift: the handler takes the caller's own
    // active job at the named workplace (employmentToClock), never another's.
    /^\/employees\/clock-(in|out)$/,
    /^\/employees\/shifts\/[^/]+\/request-swap$/,
    /^\/employees\/time-off$/,
    // Taking back one's own request: both services look it up by the caller.
    /^\/employees\/time-off\/:requestId$/,
    /^\/employees\/shift-swaps\/:swapId$/,
    // Worker files an own time-off request; approvals stay guarded behind
    // shifts.approve_timeoff on the approve/reject routes.
    /^\/time-off$/,
    /^\/shifts\/my-schedule$/,
    /^\/time-off\/my-requests$/,
    /^\/transit\/drivers\/my-schedule$/,
    // Shift swap request/claim/list: any active employee may offer, claim,
    // and view OPEN swaps for their business. Approval is authority-bearing
    // and IS guarded (shifts.approve_swap) on the approve/reject routes.
    /^\/shifts\/swaps$/,
    /^\/shifts\/swaps\/[^/]+\/claim$/,
    // Employee-to-employee messaging: handlers are participant-scoped by
    // req.user.id (participantAId/participantBId filters), so any active
    // business member may use their own conversations only.
    /^\/messages(\/|$)/,
];

// Explicitly classified exceptions (privileged-looking but intentionally
// unguarded). Every entry needs a reason that a reviewer can check.
const DOCUMENTED_EXCEPTIONS = {
    'POST /kiosk/pin-auth':
        'Shared-device clock-in kiosk: the per-employee PIN is the authorization capability; the endpoint returns only the employee identity for clock-in/out, not business data.',
    'POST /kiosk/clock-in':
        "Shared-device clock-in kiosk (same capability model as pin-auth): PIN-gated, returns only the employee identity and writes only the employee's own attendance.",
    'POST /kiosk/clock-out':
        "Shared-device clock-out kiosk (same PIN capability model): writes only the employee's own attendance event.",
    'GET /permission-templates':
        'Reads the canonical permission catalog/role templates — vocabulary only, zero business data. Any authenticated business member may read it so non-owner permission managers can render their own delegation ceiling.',
};

// A handover is a privileged operation even when both people work here.
// The named middleware selects exactly one right from the duty being handled.
// Read both literal keys from that guard, rather than exempting these paths
// from permission checks or accepting either grant for both duties.
function dutyPermissions(src) {
    const guard = /^const dutyAccess = .*?=> \{([\s\S]*?)^\};/m.exec(src)?.[1];
    if (!guard) return null;
    const body = guard.replace(/\s+/g, ' ').trim();
    if (!body.startsWith("const kind = req.method === 'GET' ? req.query.kind : req.body?.kind;")) return null;
    if (!body.includes("if (kind !== 'ROOM' && kind !== 'STOCK') { return res.status(400)")) return null;
    const keys = /return requirePermission\(kind === 'ROOM' \? '([^']+)' : '([^']+)'\)\(req, res, next\);$/.exec(body);
    return keys ? keys.slice(1) : null;
}

// The board reads a chosen branch. A cooking action has to resolve the
// ticket's actual outlet, even if the body claims a different one.
const ticketWrites = new Set([
    'patch /restaurant/kds/:id/status',
    'patch /restaurant/kds/:id/instructions',
    'patch /restaurant/kds/:id/instructions/acknowledge',
    'patch /restaurant/kds/:id/item-status',
    'post /restaurant/kds/:id/bump',
    'post /restaurant/kds/:id/assign-chef',
]);

function guardOf(method, path, segment, args) {
    if (method === 'get' && path === '/restaurant/kds') {
        return /^,\s*requirePermission\((\[\s*'restaurant\.kitchen\.view',\s*'restaurant\.dinein\.manage'\s*\]),\s*\{\s*outlet:\s*'query:locationId',\s*useAssignedRights:\s*true,\s*strictAssignments:\s*true,?\s*\}\),/.exec(args);
    }
    if (method === 'patch' && path === '/restaurant/kds/:id/estimate') {
        return /^,\s*requirePermission\(('restaurant\.kitchen\.manage'),\s*\{\s*outlet:\s*'body:locationId',\s*useAssignedRights:\s*true,\s*strictAssignments:\s*true,?\s*\}\),/.exec(args);
    }
    if (method === 'post' && path === '/restaurant/kitchen/hold') {
        return /^,\s*requirePermission\(('restaurant\.kitchen\.manage'),\s*\{\s*outlet:\s*'body:locationId',\s*useAssignedRights:\s*true,\s*missingOutletNotFound:\s*true,?\s*\}\),/.exec(args);
    }
    if (method === 'post' && path === '/restaurant/kitchen/release') {
        return /^,\s*requirePermission\(('restaurant\.kitchen\.manage'),\s*\{\s*outlet:\s*'body:locationId',\s*useAssignedRights:\s*true,?\s*\}\),/.exec(args);
    }
    if ((method === 'patch' && path === '/hotel/housekeeping/:id/checklist') ||
        (method === 'post' && path === '/hotel/housekeeping/:id/complete')) {
        return /^,\s*requirePermission\(('hotel\.housekeeping\.manage'),\s*\{\s*outlet:\s*housekeepingTaskOutlet,\s*useAssignedRights:\s*true,\s*strictAssignments:\s*true,?\s*\}\),/.exec(args);
    }
    if (method === 'post' && path === '/hotel/housekeeping/:id/assign') {
        return /^,\s*requirePermission\(('hotel\.housekeeping\.manage'),\s*\{\s*outlet:\s*housekeepingTaskOutlet,\s*useAssignedRights:\s*true,?\s*\}\),/.exec(args);
    }
    if (ticketWrites.has(method + ' ' + path)) {
        return /^,\s*requirePermission\(('restaurant\.kitchen\.manage'),\s*\{\s*outlet:\s*kitchenTicketOutlet,\s*useAssignedRights:\s*true,\s*strictAssignments:\s*true,?\s*\}\),/.exec(args);
    }
    // Store-wide stock must use the assigned business grant. Neither
    // a generic permission nor a neighboring guard proves its scope.
    const stockRead = (method === 'post' && path === '/retail/serials/lookup') ||
        method === 'get' && ['/retail/stock-overview', '/retail/stock-movements', '/retail/purchase-orders', '/retail/stock-counts'].includes(path);
    if ((method === 'post' && ['/retail/purchase-orders', '/retail/stock-counts', '/retail/stock-counts/:id/reconcile'].includes(path)) ||
        (method === 'patch' && path === '/retail/stock-counts/:id/items/:itemId') ||
        (method === 'patch' && path === '/retail/purchase-orders/:id')) {
        return /^,\s*requirePermission\(('retail\.manage'),\s*\{\s*outlet:\s*'business',\s*useAssignedRights:\s*true,\s*strictAssignments:\s*true,?\s*\}\),/.exec(args);
    }
    const transfer = path === '/retail/stock-transfers' || path === '/retail/stock-transfers/:id/actions';
    if (method === 'post' && path === '/pos/cash-sale') {
        return /^,\s*requirePermission\(('orders\.manage'),\s*tillAccess\.sale\),/.exec(args);
    }
    const lookup = method === 'get' && path === '/retail/products/lookup';
    return lookup
        ? /^,\s*requirePermission\((\['orders\.view', 'orders\.manage', 'retail\.view', 'retail\.manage'\]),\s*\{\s*outlet:\s*'query:locationId',\s*useAssignedRights:\s*true,\s*strictAssignments:\s*true,?\s*\}\),/.exec(
            args,
        )
        : transfer
        ? /^,\s*requirePermission\(('retail\.manage'),\s*\{\s*outlet:\s*stockTransfers\.entryOutlet,\s*useAssignedRights:\s*true,?\s*\}\),/.exec(
            args,
        )
        : stockRead
        ? /^,\s*requirePermission\(('retail\.view'),\s*\{\s*outlet:\s*'business',\s*useAssignedRights:\s*true,\s*strictAssignments:\s*true,?\s*\}\),/.exec(
            args,
        )
        : /requirePermission\((\[[^\]]*\]|'[^']+')\)/.exec(segment)
        || /^,\s*requirePermission\(('[^']+'),\s*\{\s*outlet:\s*'body:locationId',\s*useAssignedRights:\s*true,?\s*\}\),/.exec(
            args,
        );
}

function buildInventory(src = fs.readFileSync(ROUTES_FILE, 'utf8')) {
    const dutyKeys = dutyPermissions(src);
    const lines = src.split('\n');
    const routeRe = /router\.(get|post|patch|delete|put)\(\s*'([^']+)'/;
    const inventory = [];
    for (let i = 0; i < lines.length; i += 1) {
        const m = routeRe.exec(lines[i]);
        if (!m) continue;
        // A guard must appear within the route definition (same statement).
        const segment = lines.slice(i, i + 4).join('\n');
        const guardMatch = guardOf(m[1], m[2], segment, segment.slice(m.index + m[0].length));
        const keys = guardMatch ? [...guardMatch[1].matchAll(/'([^']+)'/g)].map((k) => k[1]) : [];
        const duty = /^,\s*dutyAccess,\s*dutyHandler\('(list|offer|decide)'\)\);/.exec(
            lines[i].slice(m.index + m[0].length),
        );
        inventory.push({
            method: m[1].toUpperCase(),
            path: m[2],
            permission: duty ? dutyKeys : guardMatch ? (keys.length ? keys : ['(empty list)']) : null,
            dutyOperation: duty?.[1],
        });
    }
    return inventory;
}

function classify(route) {
    if (route.permission) {
        const bad = route.permission.filter((k) => !ALL_KEYS.includes(k));
        return bad.length === 0
            ? { kind: 'GUARDED', valid: true }
            : { kind: 'GUARDED-BAD-KEY', valid: false, reason: `unknown catalog key ${bad.join(', ')}` };
    }
    // shiftBrief checks active employment and the caller's own open shift
    // at the requested workplace. Only this read is personal self-service.
    if (route.method === 'GET' && route.path === '/employees/work/brief') {
        return { kind: 'SELF_SERVICE', valid: true };
    }
    if (SELF_SERVICE_PATH_PATTERNS.some((re) => re.test(route.path))) {
        return { kind: 'SELF_SERVICE', valid: true };
    }
    const entry = `${route.method} ${route.path}`;
    if (DOCUMENTED_EXCEPTIONS[entry]) {
        return { kind: 'DOCUMENTED', valid: true };
    }
    return { kind: 'UNCLASSIFIED', valid: false };
}

describe('r26/P1 — route-coverage inventory (businessOSRoutes.js)', () => {
    const inventory = buildInventory();

    test('the inventory actually found routes (guard against a parse regression)', () => {
        expect(inventory.length).toBeGreaterThan(150);
    });

    test('only the personal shift brief read is classified as self-service', () => {
        const path = '/employees/work/brief';
        const read = inventory.find((route) => route.method === 'GET' && route.path === path);
        expect(read).toBeDefined();
        expect(classify(read)).toEqual({ kind: 'SELF_SERVICE', valid: true });
        for (const method of ['POST', 'PUT', 'PATCH', 'DELETE']) {
            expect(classify({ method, path }).valid).toBe(false);
        }
        expect(classify({ method: 'GET', path: path + '/team' }).valid).toBe(false);
    });

    test('the three handover routes enforce the matching room or stock management right', () => {
        const duties = inventory.filter(r => r.dutyOperation || r.path.startsWith('/duty-handovers'));
        expect(duties.map(r => [r.method, r.path, r.dutyOperation])).toEqual([
            ['GET', '/duty-handovers', 'list'],
            ['POST', '/duty-handovers', 'offer'],
            ['POST', '/duty-handovers/:id', 'decide'],
        ]);
        for (const route of duties) {
            expect(route.permission).toEqual(['hotel.housekeeping.manage', 'retail.manage']);
            expect(classify(route)).toEqual({ kind: 'GUARDED', valid: true });
        }
    });

    test('a missing duty guard or an unrecognized selector fails closed', () => {
        const source = fs.readFileSync(ROUTES_FILE, 'utf8');
        const read = src => buildInventory(src).find(r => r.method === 'GET' && r.path === '/duty-handovers');
        expect(classify(read(source.replace("dutyAccess, dutyHandler('list')", "dutyHandler('list')"))).valid).toBe(false);
        expect(classify(read(source.replace("kind !== 'ROOM' && kind !== 'STOCK'", "kind !== 'ROOM'"))).valid).toBe(false);
    });

    test('the legacy cash sale must use the same branch check as the main till', () => {
        const src = fs.readFileSync(ROUTES_FILE, 'utf8');
        const sale = text => buildInventory(text).find(r => r.method === 'POST' && r.path === '/pos/cash-sale');
        expect(classify(sale(src)).valid).toBe(true);
        expect(classify(sale(src.replaceAll(', tillAccess.sale', ''))).valid).toBe(false);
    });

    test('barcode reads are gated by the requested outlet and its assigned rights', () => {
        const src = fs.readFileSync(ROUTES_FILE, 'utf8');
        const lookup = text => buildInventory(text).find(r => r.method === 'GET' && r.path === '/retail/products/lookup');
        expect(lookup(src).permission).toEqual(['orders.view', 'orders.manage', 'retail.view', 'retail.manage']);
        expect(classify(lookup(src.replaceAll('strictAssignments: true', 'strictAssignments: false'))).valid).toBe(false);
        expect(classify(lookup(src.replaceAll("'query:locationId'", "'business'"))).valid).toBe(false);
    });

    test('each transfer operation starts with the assigned retail management grant', () => {
        const src = fs.readFileSync(ROUTES_FILE, 'utf8');
        const transfers = text => buildInventory(text).filter(r => r.path.startsWith('/retail/stock-transfers'));
        expect(transfers(src).map(r => [r.method, r.path, r.permission])).toEqual([
            ['GET', '/retail/stock-transfers', ['retail.manage']],
            ['POST', '/retail/stock-transfers', ['retail.manage']],
            ['POST', '/retail/stock-transfers/:id/actions', ['retail.manage']],
        ]);
        for (const changed of transfers(src.replaceAll('stockTransfers.entryOutlet', "'business'"))) {
            expect(classify(changed).valid).toBe(false);
        }
    });

    test('an assignment requires management rights at the actual room', () => {
        const path = '/hotel/housekeeping/:id/assign';
        const read = source => buildInventory(source).find(r => r.path === path && r.method === 'POST');
        expect(read(fs.readFileSync(ROUTES_FILE, 'utf8')).permission).toEqual(['hotel.housekeeping.manage']);
        for (const guard of [
            "requirePermission('hotel.housekeeping.manage')",
            "requirePermission('hotel.housekeeping.manage', { outlet: 'body:locationId', useAssignedRights: true })",
            "requirePermission('hotel.housekeeping.manage', { outlet: housekeepingTaskOutlet, useAssignedRights: false })",
            "requirePermission('hotel.housekeeping.inspect', { outlet: housekeepingTaskOutlet, useAssignedRights: true })",
        ]) {
            const changed = "router.post('/hotel/housekeeping/:id/assign', " + guard + ", wrap(handler));";
            expect(classify(read(changed)).valid).toBe(false);
        }
    });

    test('the stock overview needs the assigned business-wide stock right', () => {
        const path = '/retail/stock-overview';
        const read = source => buildInventory(source).find(r => r.path === path && r.method === 'GET');
        const src = fs.readFileSync(ROUTES_FILE, 'utf8');
        expect(read(src).permission).toEqual(['retail.view']);
        for (const guard of [
            "requirePermission('retail.view')",
            "requirePermission('retail.view', { outlet: 'body:locationId', useAssignedRights: true })",
            "requirePermission('retail.view', { outlet: 'business', useAssignedRights: false })",
            "requirePermission('retail.manage', { outlet: 'business', useAssignedRights: true })",
        ]) {
            const changed = "router.get('/retail/stock-overview', " + guard + ", wrap(handler));";
            expect(classify(read(changed)).valid).toBe(false);
        }
    });

    test.each([
        ['get', '/retail/stock-movements', 'retail.view'],
        ['post', '/retail/serials/lookup', 'retail.view'],
        ['get', '/retail/stock-counts', 'retail.view'],
        ['post', '/retail/stock-counts', 'retail.manage'],
        ['patch', '/retail/stock-counts/:id/items/:itemId', 'retail.manage'],
        ['post', '/retail/stock-counts/:id/reconcile', 'retail.manage'],
        ['get', '/retail/purchase-orders', 'retail.view'],
        ['post', '/retail/purchase-orders', 'retail.manage'],
        ['patch', '/retail/purchase-orders/:id', 'retail.manage'],
    ])('%s %s requires assigned business stock rights', (method, path, right) => {
        const read = source => buildInventory(source).find(r => r.path === path && r.method === method.toUpperCase());
        expect(read(fs.readFileSync(ROUTES_FILE, 'utf8')).permission).toEqual([right]);
        for (const options of ['', ", { outlet: 'business', useAssignedRights: true }", ", { outlet: 'business', useAssignedRights: false }", ", { outlet: 'body:locationId', useAssignedRights: true }"]) {
            const changed = `router.${method}('${path}', requirePermission('${right}'${options}), wrap(handler));`;
            expect(classify(read(changed)).valid).toBe(false);
        }
    });

    test.each([
        ['patch', '/hotel/housekeeping/:id/checklist'],
        ['post', '/hotel/housekeeping/:id/complete'],
    ])('%s %s requires the task outlet and current housekeeping assignment', (method, path) => {
        const route = guard => buildInventory("router." + method + "('" + path + "', " + guard + ", wrap(handler));")[0];
        const expected = "requirePermission('hotel.housekeeping.manage', { outlet: housekeepingTaskOutlet, useAssignedRights: true, strictAssignments: true })";
        expect(classify(route(expected))).toEqual({ kind: 'GUARDED', valid: true });
        for (const guard of [
            expected.replace('housekeepingTaskOutlet', "'body:locationId'"),
            expected.replace('hotel.housekeeping.manage', 'retail.view'),
            expected.replace('useAssignedRights: true', 'useAssignedRights: false'),
            expected.replace('strictAssignments: true', 'strictAssignments: false'),
            "requirePermission('hotel.housekeeping.manage')",
        ]) {
            expect(classify(route(guard)).valid).toBe(false);
        }
    });

    test('a kitchen estimate must require the kitchen right and the assigned outlet', () => {
        const src = fs.readFileSync(ROUTES_FILE, 'utf8');
        const path = '/restaurant/kds/:id/estimate';
        const estimate = source => buildInventory(source).find(r => r.path === path && r.method === 'PATCH');
        expect(estimate(src).permission).toEqual(['restaurant.kitchen.manage']);
        const snippet = src.slice(src.indexOf(`router.patch('${path}'`)).split('wrap(async')[0];
        expect(snippet).toContain("outlet: 'body:locationId'");
        expect(snippet).toContain('useAssignedRights: true');
        for (const changed of [snippet.replace('body:locationId', 'business'),
            snippet.replace('strictAssignments: true', 'strictAssignments: false'),
            snippet.replace('useAssignedRights: true', 'useAssignedRights: false')]) {
            expect(classify(estimate(changed)).valid).toBe(false);
        }
    });

    test('the board and cooking actions check their own active branch rights', () => {
        const src = fs.readFileSync(ROUTES_FILE, 'utf8');
        for (const entry of ['get /restaurant/kds', ...ticketWrites]) {
            const [method, path] = entry.split(' ');
            const start = src.indexOf('router.' + method + "('" + path + "'");
            expect(start).toBeGreaterThanOrEqual(0);
            const snippet = src.slice(start).split('wrap(async')[0];
            const route = text => buildInventory(text)[0];
            const board = method === 'get';
            expect(route(snippet).permission).toEqual(board
                ? ['restaurant.kitchen.view', 'restaurant.dinein.manage']
                : ['restaurant.kitchen.manage']);
            for (const changed of [
                snippet.replace(board ? "'query:locationId'" : 'kitchenTicketOutlet', "'body:locationId'"),
                snippet.replace('useAssignedRights: true', 'useAssignedRights: false'),
                snippet.replace('strictAssignments: true', 'strictAssignments: false'),
                snippet.replace(board ? 'restaurant.kitchen.view' : 'restaurant.kitchen.manage', 'settings.manage'),
                snippet.replace(/,\s*\{[^}]+\}/, ''),
            ]) {
                expect(classify(route(changed + '\n' + snippet)).valid).toBe(false);
            }
        }
    });

    test('both direct release and switching off a hold require assigned kitchen rights at the same outlet', () => {
        const src = fs.readFileSync(ROUTES_FILE, 'utf8');
        for (const action of ['hold', 'release']) {
            const start = src.indexOf("router.post('/restaurant/kitchen/" + action + "'");
            expect(start).toBeGreaterThanOrEqual(0);
            const snippet = src.slice(start).split('wrap(async')[0];
            expect(buildInventory(snippet)[0].permission).toEqual(['restaurant.kitchen.manage']);
            for (const changed of [
                snippet.replace('body:locationId', 'business'),
                snippet.replace('useAssignedRights: true', 'useAssignedRights: false'),
                snippet.replace('restaurant.kitchen.manage', 'restaurant.kitchen.view'),
            ]) {
                expect(classify(buildInventory(changed)[0]).valid).toBe(false);
            }
        }
    });

    test('every guarded route uses a known catalog key', () => {
        const bad = inventory.filter((r) => r.permission && r.permission.some((k) => !ALL_KEYS.includes(k)));
        expect(bad).toEqual([]);
    });

    test('every route is guarded, self-service, or explicitly documented — no silent gaps', () => {
        const violations = inventory.filter((r) => !classify(r).valid);
        expect(violations.map((r) => `${r.method} ${r.path} → ${classify(r).kind}`)).toEqual([]);
    });

    test('the management surface is materially guarded (not a self-serve-only registry)', () => {
        const guarded = inventory.filter((r) => r.permission);
        // Before r26 only ~50 of 213 routes were guarded; the hardening pass
        // guards every management action. If this number drops materially,
        // someone removed guards.
        expect(guarded.length).toBeGreaterThanOrEqual(165);
    });

    test('documented exceptions stay minimal (every one is a review decision)', () => {
        const exceptions = inventory.filter((r) => classify(r).kind === 'DOCUMENTED');
        expect(exceptions.length).toBeLessThanOrEqual(4);
    });
});
