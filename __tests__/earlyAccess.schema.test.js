/**
 * Early access: the schema, the migration and the installer agree, and the
 * migration works on a real PostgreSQL engine (PGlite, in memory, in a child
 * process; never a real database). Stubs hide schema faults, so this suite
 * also reads the columns the code writes against prisma/schema.prisma.
 */
const fs = require('fs');
const path = require('path');
const { execFileSync } = require('child_process');
const { EARLY_ACCESS_DDL, EARLY_ACCESS_TABLES } = require('../infra/lib/earlyAccessDdl');
const { EXPECTED_COLUMNS, REQUIRED_INDEXES } = require('../infra/install-early-access-overlay');
const { FEATURES } = require('../services/earlyAccess/features');
const { DEFAULTS } = require('../services/earlyAccess/launchEdition');
const { SCHEMA } = require('../test-support/storeRewardsPrismaStub');

const ROOT = path.join(__dirname, '..');
const MIGRATION = fs.readFileSync(path.join(ROOT, 'prisma', 'migrations', '20261215100000_early_access_waitlist', 'migration.sql'), 'utf8');
const norm = (s) => s.replace(/\s+/g, ' ').trim();
/** Made after these tables, each by its own migration, which the app schema installer runs later in a release. */
const ADDED_LATER = { LaunchEditionSetting: ['moneyPhase'] };
const scalarColumns = (model) => Object.entries(SCHEMA[model].fields).filter(([, f]) => !f.relation).map(([n]) => n);

describe('schema, migration and installer agree', () => {
    test('the installer expects exactly the columns the Prisma models have, in order', () => {
        for (const table of EARLY_ACCESS_TABLES) expect([...EXPECTED_COLUMNS[table], ...(ADDED_LATER[table] || [])]).toEqual(scalarColumns(table));
        expect(Object.keys(EXPECTED_COLUMNS).sort()).toEqual([...EARLY_ACCESS_TABLES].sort());
    });

    test('the migration file carries every installer statement', () => {
        const body = norm(MIGRATION);
        for (const statement of EARLY_ACCESS_DDL) expect(body).toContain(norm(statement));
    });

    test('everything is additive and guarded: no drop, delete, truncate, rename or change to an existing table', () => {
        const all = EARLY_ACCESS_DDL.join('\n');
        expect(all).not.toMatch(/\b(DROP|DELETE\s+FROM|TRUNCATE|RENAME)\b|\bUPDATE\s+"/i);
        expect(MIGRATION.replace(/^--.*$/gm, '')).not.toMatch(/\b(DROP|DELETE\s+FROM|TRUNCATE|RENAME)\b|\bUPDATE\s+"/i);
        for (const s of EARLY_ACCESS_DDL) {
            if (/ALTER TABLE/i.test(s)) {
                // the only ALTER is the new table's own foreign key, added once and only if missing
                expect(s).toMatch(/ALTER TABLE "EarlyAccessSignup" ADD CONSTRAINT/);
                expect(s).toMatch(/IF NOT EXISTS \(SELECT 1 FROM pg_constraint/);
            } else {
                expect(s).toMatch(/IF NOT EXISTS/i);
            }
        }
        const touched = new Set([...all.matchAll(/REFERENCES "(\w+)"/g)].map((m) => m[1]));
        expect([...touched]).toEqual(['User']);
    });

    test('the release chain and both CI lanes run the installer, after the store rewards installers', () => {
        const pkg = JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8'));
        const chain = pkg.scripts.release.split('&&').map((c) => c.trim());
        const at = chain.indexOf('node infra/install-early-access-overlay.js');
        expect(at).toBeGreaterThan(chain.indexOf('node infra/install-store-rewards-apply-overlay.js'));
        expect(at).toBeLessThan(chain.indexOf('node infra/verify-authority-boundary.js'));
        for (const wf of ['test.yml', 'financial-durability.yml']) {
            expect(fs.readFileSync(path.join(ROOT, '.github', 'workflows', wf), 'utf8')).toContain('node infra/install-early-access-overlay.js');
        }
        expect(REQUIRED_INDEXES).toHaveLength(2);
    });

    test('the code defaults are the database defaults, and the feature list is the single source', () => {
        expect(DEFAULTS.lockedFeatures).toEqual(FEATURES);
        const setting = EARLY_ACCESS_DDL.join('\n');
        const arrayDefault = /ARRAY\[(.*?)\]::TEXT\[\]/.exec(setting)[1].split(',').map((x) => x.trim().replace(/'/g, ''));
        expect(arrayDefault).toEqual(FEATURES);
        const model = /model LaunchEditionSetting \{[\s\S]*?\}/.exec(fs.readFileSync(path.join(ROOT, 'prisma', 'schema.prisma'), 'utf8').replace(/\r\n/g, '\n'))[0];
        expect(JSON.parse(/lockedFeatures\s+String\[\]\s+@default\((\[.*?\])\)/.exec(model)[1])).toEqual(FEATURES);
    });

    test('the new tables are modelled and only the contact columns hold personal data', () => {
        expect(Object.keys(SCHEMA)).toEqual(expect.arrayContaining(['EarlyAccessSignup', 'LaunchEditionSetting']));
        expect(scalarColumns('EarlyAccessSignup')).toEqual(['id', 'feature', 'userId', 'contactKey', 'email', 'phone', 'createdAt']);
    });
});

describe('the migration on a real PostgreSQL engine (PGlite)', () => {
    let seen;
    beforeAll(() => {
        const stdout = execFileSync(process.execPath, [path.join(ROOT, 'test-support', 'early-access-pglite-run.js')], { encoding: 'utf8', timeout: 90000 });
        seen = JSON.parse(stdout.split('\n').find((l) => l.startsWith('RESULT ')).slice('RESULT '.length));
    }, 120000);

    test('applied twice and then through the installer, it makes both tables with the model columns', () => {
        for (const table of EARLY_ACCESS_TABLES) {
            expect(seen.columns.filter((c) => c.t === table).map((c) => c.c)).toEqual(scalarColumns(table));
        }
        expect(seen.indexes).toEqual(expect.arrayContaining(['EarlyAccessSignup_feature_createdAt_idx', ...REQUIRED_INDEXES]));
        expect(seen.uniqueIndexes).toEqual(expect.arrayContaining(REQUIRED_INDEXES));
        expect(seen.foreignKeys).toEqual(['EarlyAccessSignup_userId_fkey']);
    });

    test('the database defaults for the setting equal the defaults in code', () => {
        expect(seen.settingRow.launchEdition).toBe(DEFAULTS.launchEdition);
        expect(seen.settingRow.lockedFeatures).toEqual(DEFAULTS.lockedFeatures);
        expect(seen.settingRow.updatedById).toBeNull();
        expect(seen.settingRow.moneyPhase).toBe(DEFAULTS.moneyPhase);
    });

    test('the money phase is 1, 2 or 3 in the database too', () => {
        expect(seen.moneyPhases).toEqual({ 0: 'refused', 1: 'accepted', 2: 'accepted', 3: 'accepted', 4: 'refused' });
    });

    test('one sign-up per user and feature, and per contact and feature; a signed-in row and an anonymous row never collide', () => {
        expect(seen.sameUserSameFeature).toMatch(/duplicate key|unique/i);
        expect(seen.sameUserOtherFeature).toBe('accepted');
        expect(seen.otherUserSameFeature).toBe('accepted');
        expect(seen.sameContactSameFeature).toMatch(/duplicate key|unique/i);
        expect(seen.sameContactOtherFeature).toBe('accepted');
        expect(seen.orphanUser).toMatch(/foreign key/i);
    });

    test('deleting a user removes their sign-ups and nobody else\'s', () => {
        expect(seen.beforeUserDelete).toBe(2);
        expect(seen.afterUserDelete.user7).toBe(0);
        expect(seen.afterUserDelete.others).toBe(3);
    });
});
