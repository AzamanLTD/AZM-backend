// =============================================================================
// /api/developer is not mounted.
//
// routes/developerRoutes.js checked only that the caller was signed in. With
// no businessId (or any businessId) it listed every business's API keys and
// webhooks, webhook secrets included, and let anyone add a webhook to any
// business, so that business's order, reservation and invoice events were
// posted to the caller's URL. No client calls it (the portal's Developer page
// is a mock). Until it resolves the business from the caller, it must not be
// reachable.
//
// Calling mountRoutes loads every router in the app (about a minute), so this
// reads the registry's code instead, as phase2.test.js does, with comments
// removed so the explanation left in the registry does not count.
// =============================================================================

const fs = require('fs');
const path = require('path');

const registry = fs.readFileSync(path.join(__dirname, '..', 'src', 'routes', 'index.js'), 'utf8');
const code = registry
    .replace(/\/\*[\s\S]*?\*\//g, '')
    .split(/\r?\n/)
    .map((line) => line.replace(/^\s*\/\/.*$/, ''))
    .join('\n');

describe('/api/developer', () => {
    test('the route registry does not load routes/developerRoutes', () => {
        expect(code).not.toMatch(/developerRoutes/);
    });

    test('nothing is mounted at /api/developer', () => {
        expect(code).not.toMatch(/['"`]\/api\/developer/);
    });

    test('the registry still mounts its other routers (the check reads real code)', () => {
        expect(code).toMatch(/app\.use\('\/api\/business-os'/);
        expect(code).toMatch(/require\('\.\.\/\.\.\/routes\/qrRoutes'\)/);
    });
});
