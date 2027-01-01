// =============================================================================
// Which acts of the admin portal ask once more who is at the keyboard, read
// from the routers as they are really built, and who may make a sign-in token.
// =============================================================================
process.env.JWT_SECRET = process.env.JWT_SECRET || 'grave-acts-secret';
jest.mock('../src/config/logger', () => ({ info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() }));

const fs = require('fs');
const path = require('path');
const ROOT = path.join(__dirname, '..');

const routersIn = (mod) => (typeof mod === 'function' && mod.stack ? [mod] : Object.values(mod || {}).filter((v) => typeof v === 'function' && v.stack));
const chainOf = (file, method, url) => {
    for (const router of routersIn(require(path.join(ROOT, 'routes', file)))) {
        const layer = router.stack.find((l) => l.route?.path === url && l.route.methods[method]);
        if (layer) return layer.route.stack.map((l) => l.handle);
    }
    throw new Error(`${file} has no ${method} ${url}`);
};

test.each([
    // who has power
    ['adminRoutes.js', 'post', '/users/:id/role'],
    ['adminRoutes.js', 'post', '/team/roles'],
    ['adminRoutes.js', 'post', '/team/numbers'],
    ['adminRoutes.js', 'delete', '/team/:userId/roles/:role'],
    ['adminRoutes.js', 'post', '/support-people'],
    ['adminRoutes.js', 'delete', '/support-people/:userId'],
    ['adminControlPlaneRoutes.js', 'post', '/staff'],
    ['adminControlPlaneRoutes.js', 'patch', '/staff/:id'],
    ['adminControlPlaneRoutes.js', 'put', '/staff/:id/permissions'],
    // who may use Azaman
    ['adminRoutes.js', 'post', '/announcements'],
    ['adminRoutes.js', 'post', '/users/:id/ban'],
    ['adminRoutes.js', 'post', '/reports/:id/act'],
    ['adminRoutes.js', 'post', '/businesses/:bizId/suspend'],
    ['adminRoutes.js', 'delete', '/businesses/:bizId'],
    // whose papers are accepted
    ['adminRoutes.js', 'post', '/kyc/approve'],
    ['kycRoutes.js', 'post', '/admin/override'],
    ['proofOfResidencyRoutes.js', 'post', '/:userId/review'],
    ['adminRoutes.js', 'post', '/business-kyb/:bizId/approve'],
    // where money goes
    ['adminRoutes.js', 'post', '/shop-accounts/:business/:revision/approve'],
    ['adminRoutes.js', 'post', '/withdrawals/:id/approve'],
    ['adminRoutes.js', 'post', '/users/:id/credit'],
    ['adminRoutes.js', 'post', '/payouts/batch-process'],
    ['adminRoutes.js', 'post', '/profits/liquidate'],
    ['adminRoutes.js', 'post', '/escrow-disputes/:id/resolve'],
    ['adminRbacRoutes.js', 'post', '/approvals/:id/approve'],
])('%s %s %s asks again', (file, method, url) => {
    const chain = chainOf(file, method, url);
    const at = chain.findIndex((fn) => fn.adminProof);
    expect(at).toBeGreaterThanOrEqual(0);
    // Before anything is changed, and after the right was checked.
    expect(at).toBeLessThan(chain.length - 1);
    const right = chain.findIndex((fn) => fn.adminRight);
    if (right >= 0) expect(at).toBeGreaterThan(right);
});

test('the retired vendor review action cannot be invoked even on the legacy router', () => {
    expect(() => chainOf('vendorStatsRoutes.js', 'post', '/applications/:id/review'))
        .toThrow('vendorStatsRoutes.js has no post /applications/:id/review');
});

test('sign-in tokens are made in one place, which names the door', () => {
    const makers = [];
    const walk = (dir) => {
        for (const entry of fs.readdirSync(path.join(ROOT, dir), { withFileTypes: true })) {
            const at = `${dir}/${entry.name}`;
            if (entry.isDirectory()) walk(at);
            else if (entry.name.endsWith('.js') && /^(?!\s*(\/\/|\*)).*\bjwt\.sign\(/m.test(fs.readFileSync(path.join(ROOT, at), 'utf8'))) makers.push(at);
        }
    };
    ['controllers', 'middleware', 'routes', 'services', 'src'].forEach(walk);
    expect(makers.sort()).toEqual([
        'services/authTokenService.js',
        'services/businessOS/kioskCapability.js', // a kiosk's own note
        'services/signIn/adminProof.js', // "it is really you", not a sign-in
    ]);
});
