// =============================================================================
// The CI route check still sees every router the registry mounts.
//
// scripts/route-checker (CI's frontend/backend gate) finds mounts by reading
// app.use('<prefix>', ..., require('<router>')) lines of src/routes/index.js,
// and it cannot read past a call between the prefix and the require. The
// rate-limit change wrote the /api/business mount as
// app.use('/api/business', generalLimiter, limitRoutes(...), require(...)),
// which hid businessRoutes from the gate: every business-portal call to
// /api/business/* would fail CI as "no backend route". The limiter is now
// built on its own line.
//
// This runs the real checker against a stand-in frontend that calls one
// route of each router the limiter changes touched.
// =============================================================================

const { spawnSync } = require('child_process');
const fs = require('fs');
const os = require('os');
const path = require('path');

const CHECKER = path.join(__dirname, '..', 'scripts', 'route-checker.js');

describe('route check against the registry', () => {
    let root;
    beforeAll(() => {
        root = fs.mkdtempSync(path.join(os.tmpdir(), 'azm-routemounts-'));
        fs.mkdirSync(path.join(root, 'src', 'lib'), { recursive: true });
        fs.writeFileSync(path.join(root, 'src', 'lib', 'api.js'), [
            "request('/api/business/me');",
            "request('/api/business/invoices');",
            "request(`/api/business/invoices/${id}/pay`, { method: 'POST' });",
            "request('/api/business-os/payroll');",
            "request('/api/business-os/pos/order', { method: 'POST' });",
            "request('/api/business-os/finance/dashboard');",
            "request('/api/auth/business-session/login', { method: 'POST' });",
            "request('/api/auth/business-session', { method: 'POST' });",
            '',
        ].join('\n'));
        fs.writeFileSync(path.join(root, 'src', 'lib', 'marketplaceApi.js'), "request('/api/business/orders');\n");
    });
    afterAll(() => fs.rmSync(root, { recursive: true, force: true }));

    test('finds a backend route for each call', () => {
        const r = spawnSync(process.execPath, [CHECKER], {
            encoding: 'utf8',
            env: { ...process.env, ROUTE_CHECK_FRONTEND_ROOT: root, ROUTE_CHECK_REQUIRE_FRONTEND: '1' },
        });
        const output = `${r.stdout}\n${r.stderr}`;
        expect(output).toMatch(/9 frontend API calls/);
        expect(output).toMatch(/PASS: All frontend API calls have matching backend routes/);
        expect(r.status).toBe(0);
    });
});
