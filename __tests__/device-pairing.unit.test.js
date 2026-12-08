// Phone pairing without a database: reading a scanned code, and the guards on
// every route (portal routes need devices.manage; phone routes a signed-in
// user; the phone's fixed paths come before /:id).
const fs = require('fs');
const path = require('path');
const { tokenFrom, QR_PREFIX, EVENTS } = require('../services/devicePairingService');
const { PERMISSION_KEYS, ROLE_TEMPLATES } = require('../config/permissionTemplates');

describe('device pairing', () => {
    const token = 'a'.repeat(43);

    test('the code is the bare token or the QR link, nothing else', () => {
        expect(tokenFrom(`${QR_PREFIX}${token}`)).toBe(token);
        expect(tokenFrom(`  ${token}  `)).toBe(token);
        expect(tokenFrom('https://evil.test/pair/x')).toBeNull();
        expect(tokenFrom(`${QR_PREFIX}short`)).toBeNull();
        expect(tokenFrom(`${QR_PREFIX}${token};drop`)).toBeNull();
        expect(tokenFrom(null)).toBeNull();
    });

    test('every route carries its guard', () => {
        const src = fs.readFileSync(path.join(__dirname, '..', 'routes', 'devicePairingRoutes.js'), 'utf8');
        const lines = src.split('\n').filter((l) => l.startsWith('router.'));
        const guard = (method, route) => lines.find((l) => l.includes(`router.${method}('${route}'`));
        expect(guard('post', '/pairings')).toMatch(/protect, manage,/);
        expect(guard('get', '/pairings')).toMatch(/protect, manage,/);
        expect(guard('post', '/pairings/:id/end')).toMatch(/protect, manage,/);
        expect(guard('post', '/pairings/claim')).toMatch(/protectActive,/);
        expect(guard('post', '/pairings/:id/scan')).toMatch(/protectActive,/);
        const order = lines.map((l) => l.match(/'([^']+)'/)[1]);
        expect(order.indexOf('/pairings/me')).toBeLessThan(order.indexOf('/pairings/:id/end'));
        expect(order.indexOf('/pairings/claim')).toBeLessThan(order.indexOf('/pairings'));
    });

    test('devices.manage is a catalogued right the managers hold; owners hold everything', () => {
        expect(PERMISSION_KEYS.governance.map((p) => p.key)).toContain('devices.manage');
        expect(ROLE_TEMPLATES.GENERAL_MANAGER.permissions).toContain('devices.manage');
        expect(ROLE_TEMPLATES.BRANCH_MANAGER.permissions).toContain('devices.manage');
        expect(ROLE_TEMPLATES.SERVER.permissions).not.toContain('devices.manage');
    });

    test('the live events are documented', () => {
        const doc = fs.readFileSync(path.join(__dirname, '..', 'docs', 'live-events.md'), 'utf8');
        for (const e of Object.values(EVENTS)) expect(doc).toContain(`\`${e}\``);
    });
});
