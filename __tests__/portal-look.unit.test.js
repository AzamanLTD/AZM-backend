'use strict';

// A business's look in its portals: what is accepted, how it is written, and
// who may write it. The real-database behaviour (other businessMeta keys kept,
// a concurrent write to another key not lost) is in portal-look.pg.test.js.

const fs = require('node:fs');
const path = require('node:path');
const {
    parsePortalLook, savePortalLook, clearPortalLook, PortalLookError,
} = require('../services/businessOS/portalLook');

const LOOK = {
    preset: 'atlantic', accent: '#1F5FD0', paper: 'cool', rail: 'tint', shape: 'soft', backdrop: 'glow', weave: true,
};

describe('parsePortalLook', () => {
    test('accepts a complete look and writes the colour in one case', () => {
        expect(parsePortalLook(LOOK)).toEqual({ ...LOOK, accent: '#1f5fd0' });
        expect(parsePortalLook({ ...LOOK, preset: null }).preset).toBe(null);
    });

    test.each([
        ['not an object', 'a look'],
        [null, 'A look is an object.'],
        [[], 'A look is an object.'],
    ])('refuses %p', (body) => {
        expect(() => parsePortalLook(body)).toThrow(PortalLookError);
    });

    test('refuses a missing field, naming it', () => {
        const { weave, ...rest } = LOOK;
        expect(() => parsePortalLook(rest)).toThrow('Missing: weave.');
    });

    test('refuses a field it does not know, so nothing else can ride in', () => {
        expect(() => parsePortalLook({ ...LOOK, css: 'body{}' })).toThrow('Unknown field: css.');
    });

    test('names a few unknown fields, not every key sent', () => {
        const many = { ...LOOK };
        for (let i = 0; i < 500; i += 1) many[`k${i}`] = i;
        let message = '';
        try { parsePortalLook(many); } catch (err) { message = err.message; }
        expect(message).toBe('Unknown field: k0, k1, k2 and 497 more.');
    });

    test.each([
        ['accent', 'red'],
        ['accent', '#12345'],
        ['accent', 'javascript:alert(1)'],
        ['paper', 'neon'],
        ['rail', ''],
        ['shape', 'square'],
        ['backdrop', 'video'],
        ['weave', 'yes'],
        ['preset', 'Not A Preset!'],
        ['preset', 7],
    ])('refuses %s = %p', (field, value) => {
        expect(() => parsePortalLook({ ...LOOK, [field]: value })).toThrow(PortalLookError);
    });

    test('a refusal is a 400', () => {
        expect.assertions(2);
        try { parsePortalLook({ ...LOOK, paper: 'neon' }); } catch (err) {
            expect(err.status).toBe(400);
            expect(err.code).toBe('PORTAL_LOOK_INVALID');
        }
    });
});

/** A prisma stand-in that records the SQL it is asked to run. */
function stubPrisma({ changed = 1, row = { id: 'biz-1', businessMeta: {} } } = {}) {
    const ran = [];
    return {
        ran,
        $executeRaw: async (sql) => { ran.push(sql); return changed; },
        businessProfile: { findUnique: async () => row },
    };
}

describe('savePortalLook', () => {
    test('merges only the look into businessMeta, in one statement', async () => {
        const prisma = stubPrisma();
        const look = parsePortalLook(LOOK);
        await expect(savePortalLook(prisma, 'biz-1', look)).resolves.toEqual(look);
        expect(prisma.ran).toHaveLength(1);
        // Prisma.sql: `sql` is the text with ? for each value (`text` numbers them $1, $2).
        const { sql, values } = prisma.ran[0];
        expect(sql).toMatch(/COALESCE\(NULLIF\("businessMeta", 'null'::jsonb\), '\{\}'::jsonb\) \|\| jsonb_build_object\('portalLook', \?::jsonb\)/);
        expect(sql).toMatch(/jsonb_typeof\("businessMeta"\) IN \('object', 'null'\)/);
        expect(values).toEqual([JSON.stringify(look), 'biz-1']);
    });

    test('a business that is not there is a 404', async () => {
        const prisma = stubPrisma({ changed: 0, row: null });
        await expect(savePortalLook(prisma, 'nope', parsePortalLook(LOOK))).rejects.toMatchObject({ status: 404 });
    });

    test('settings that are not an object are refused, not replaced', async () => {
        const prisma = stubPrisma({ changed: 0, row: { id: 'biz-1' } });
        await expect(savePortalLook(prisma, 'biz-1', parsePortalLook(LOOK))).rejects.toMatchObject({ status: 409, code: 'BUSINESS_META_NOT_OBJECT' });
    });
});

describe('clearPortalLook', () => {
    test('removes only the look', async () => {
        const prisma = stubPrisma();
        await expect(clearPortalLook(prisma, 'biz-1')).resolves.toBe(null);
        expect(prisma.ran[0].sql).toMatch(/"businessMeta" - 'portalLook'/);
    });

    test('a business with no settings at all has no look to remove: done', async () => {
        const prisma = stubPrisma({ changed: 0, row: { id: 'biz-1', businessMeta: null } });
        await expect(clearPortalLook(prisma, 'biz-1')).resolves.toBe(null);
    });

    test('a business that is not there is a 404', async () => {
        const prisma = stubPrisma({ changed: 0, row: null });
        await expect(clearPortalLook(prisma, 'nope')).rejects.toMatchObject({ status: 404 });
    });
});

describe('the routes', () => {
    const source = fs.readFileSync(path.join(__dirname, '..', 'routes', 'businessOSRoutes.js'), 'utf8');

    test('both need the right to manage the business’s settings', () => {
        expect(source).toContain("router.put('/portal-look', requirePermission('settings.manage'),");
        expect(source).toContain("router.delete('/portal-look', requirePermission('settings.manage'),");
    });

    test('an Azaman admin looking in is refused', () => {
        expect(source).toMatch(/req\.businessContext\?\.isAdminImpersonation/);
        expect(source).toContain("code: 'PORTAL_LOOK_ADMIN_SCOPE'");
        const put = source.slice(source.indexOf("router.put('/portal-look'"), source.indexOf("router.delete('/portal-look'"));
        expect(put).toMatch(/if \(refuseAdminLook\(req, res\)\) return;/);
    });

    test('the business is the one the permission check resolved, never one the caller names', () => {
        const block = source.slice(source.indexOf("router.put('/portal-look'"), source.indexOf("// ── MODULE 06"));
        expect(block).toContain('const bpId = req.businessProfileId;');
        expect(block).not.toMatch(/req\.(body|query|params)\.businessProfileId/);
    });

    test('every change is written to the business’s audit log', () => {
        expect(source).toContain("action: 'PORTAL_LOOK_CHANGED'");
        expect(source).toContain("action: 'PORTAL_LOOK_RESET'");
    });
});
