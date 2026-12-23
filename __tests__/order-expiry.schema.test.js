/**
 * Order expiry: the Prisma models, the migration file and the installer agree,
 * and the DDL is additive. Stubs hide schema faults, so the columns the code
 * writes are read from prisma/schema.prisma itself.
 */
const fs = require('fs');
const path = require('path');
const { ORDER_EXPIRY_DDL } = require('../infra/lib/orderExpiryDdl');
const { EXPECTED_COLUMNS, ORDER_COLUMNS } = require('../infra/install-order-expiry-overlay');

const ROOT = path.join(__dirname, '..');
const SCHEMA = fs.readFileSync(path.join(ROOT, 'prisma', 'schema.prisma'), 'utf8');
const MIGRATION = fs.readFileSync(path.join(ROOT, 'prisma', 'migrations', '20261217100000_order_expiry_settings', 'migration.sql'), 'utf8');
const norm = (s) => s.replace(/\s+/g, ' ').trim();

const modelBody = (name) => {
    const m = SCHEMA.match(new RegExp(`model ${name} \\{([\\s\\S]*?)\\n\\}`));
    expect(m).not.toBeNull();
    return m[1];
};
const fieldNames = (body) => body.split(/\r?\n/)
    .map((l) => l.trim()).filter((l) => l && !l.startsWith('//') && !l.startsWith('@@'))
    .map((l) => l.split(/\s+/)[0]);

describe('order expiry schema, migration and installer agree', () => {
    test('the installer expects exactly the columns the model has, in order', () => {
        expect(EXPECTED_COLUMNS.OrderExpirySetting).toEqual(fieldNames(modelBody('OrderExpirySetting')));
    });

    test('BusinessOrder has the two new nullable columns', () => {
        const body = modelBody('BusinessOrder');
        for (const c of ORDER_COLUMNS) expect(fieldNames(body)).toContain(c);
        expect(body).toMatch(/expiresAt\s+DateTime\?/);
        expect(body).toMatch(/cancelReason\s+String\?/);
    });

    test('the migration file carries every installer statement', () => {
        const body = norm(MIGRATION);
        for (const statement of ORDER_EXPIRY_DDL) expect(body).toContain(norm(statement));
    });

    test('everything is additive and guarded', () => {
        const all = ORDER_EXPIRY_DDL.join('\n');
        expect(all).not.toMatch(/\b(DROP|DELETE\s+FROM|TRUNCATE|RENAME)\b|\bUPDATE\s+"/i);
        expect(MIGRATION.replace(/^--.*$/gm, '')).not.toMatch(/\b(DROP|DELETE\s+FROM|TRUNCATE|RENAME)\b|\bUPDATE\s+"/i);
        for (const s of ORDER_EXPIRY_DDL) expect(s).toMatch(/IF NOT EXISTS/i);
    });

    test('the release chain and both CI lanes run the installer', () => {
        const pkg = JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8'));
        const chain = pkg.scripts.release.split('&&').map((c) => c.trim());
        const at = chain.indexOf('node infra/install-order-expiry-overlay.js');
        expect(at).toBeGreaterThan(-1);
        expect(at).toBeLessThan(chain.indexOf('node infra/verify-authority-boundary.js'));
        for (const wf of ['test.yml', 'financial-durability.yml']) {
            expect(fs.readFileSync(path.join(ROOT, '.github', 'workflows', wf), 'utf8')).toContain('node infra/install-order-expiry-overlay.js');
        }
    });

    test('the sweep is registered with the scheduler', () => {
        expect(fs.readFileSync(path.join(ROOT, 'src', 'workers', 'index.js'), 'utf8')).toContain("register('order-expiry'");
    });
});
