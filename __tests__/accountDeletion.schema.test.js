/**
 * Account deletion: the schema, the migration and the installer agree, and the
 * migration works on a real PostgreSQL engine (PGlite, in memory, in a child
 * process; never a real database). Stubs hide schema faults, so this suite also
 * reads the columns the code writes against prisma/schema.prisma.
 */
const fs = require('fs');
const path = require('path');
const { execFileSync } = require('child_process');
const { ACCOUNT_DELETION_DDL, ACCOUNT_DELETION_TABLES } = require('../infra/lib/accountDeletionDdl');
const { EXPECTED_COLUMNS, REQUIRED_INDEXES } = require('../infra/install-account-deletion-overlay');
const { DEFAULTS } = require('../services/accountDeletion/setting');
const { STATUS, OPEN_STATUSES } = require('../services/accountDeletion/constants');
const { SCHEMA } = require('../test-support/storeRewardsPrismaStub');

const ROOT = path.join(__dirname, '..');
const MIGRATION = fs.readFileSync(path.join(ROOT, 'prisma', 'migrations', '20261215120000_account_deletion', 'migration.sql'), 'utf8');
const norm = (s) => s.replace(/\s+/g, ' ').trim();
const scalarColumns = (model) => Object.entries(SCHEMA[model].fields).filter(([, f]) => !f.relation).map(([n]) => n);

describe('schema, migration and installer agree', () => {
    test('the installer expects exactly the columns the Prisma models have, in order', () => {
        for (const table of ACCOUNT_DELETION_TABLES) expect(EXPECTED_COLUMNS[table]).toEqual(scalarColumns(table));
        expect(Object.keys(EXPECTED_COLUMNS).sort()).toEqual([...ACCOUNT_DELETION_TABLES].sort());
    });

    test('the migration file carries every installer statement', () => {
        const body = norm(MIGRATION);
        for (const statement of ACCOUNT_DELETION_DDL) expect(body).toContain(norm(statement));
    });

    test('everything is additive and guarded, and no existing table is touched, not even by a foreign key', () => {
        const all = ACCOUNT_DELETION_DDL.join('\n');
        const code = MIGRATION.replace(/^--.*$/gm, '');
        for (const text of [all, code]) {
            expect(text).not.toMatch(/\b(DROP|DELETE\s+FROM|TRUNCATE|RENAME|ALTER\s+TABLE|REFERENCES)\b|\bUPDATE\s+"|\bINSERT\b/i);
        }
        for (const s of ACCOUNT_DELETION_DDL) expect(s).toMatch(/IF NOT EXISTS/i);
        expect(all).not.toMatch(/"User"/);
    });

    test('the release chain and both CI lanes run the installer, after the early-access installer, before the final gate', () => {
        const pkg = JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8'));
        const chain = pkg.scripts.release.split('&&').map((c) => c.trim());
        const at = chain.indexOf('node infra/install-account-deletion-overlay.js');
        expect(at).toBeGreaterThan(chain.indexOf('node infra/install-early-access-overlay.js'));
        expect(at).toBeLessThan(chain.indexOf('node infra/verify-authority-boundary.js'));
        expect(chain.filter((c) => c === 'node infra/install-account-deletion-overlay.js')).toHaveLength(1);
        for (const wf of ['test.yml', 'financial-durability.yml']) {
            expect(fs.readFileSync(path.join(ROOT, '.github', 'workflows', wf), 'utf8')).toContain('node infra/install-account-deletion-overlay.js');
        }
        expect(REQUIRED_INDEXES).toHaveLength(2);
    });

    test('the installer is not wired into boot', () => {
        const boot = fs.readFileSync(path.join(ROOT, 'infra', 'autoRelease.js'), 'utf8');
        expect(boot).not.toMatch(/account-deletion/);
    });

    test('the code defaults are the database defaults: off, dry run on, 30 days', () => {
        expect(DEFAULTS).toEqual({ enabled: false, dryRun: true, graceDays: 30 });
        const model = /model AccountDeletionSetting \{[\s\S]*?\}/.exec(fs.readFileSync(path.join(ROOT, 'prisma', 'schema.prisma'), 'utf8').replace(/\r\n/g, '\n'))[0];
        expect(model).toMatch(/enabled\s+Boolean\s+@default\(false\)/);
        expect(model).toMatch(/dryRun\s+Boolean\s+@default\(true\)/);
        expect(model).toMatch(/graceDays\s+Int\s+@default\(30\)/);
        const ddl = ACCOUNT_DELETION_DDL.join('\n');
        expect(ddl).toMatch(/"enabled" BOOLEAN NOT NULL DEFAULT false/);
        expect(ddl).toMatch(/"dryRun" BOOLEAN NOT NULL DEFAULT true/);
        expect(ddl).toMatch(/"graceDays" INTEGER NOT NULL DEFAULT 30/);
    });

    test('the open statuses are the ones the unique key is for, and the status column fits them', () => {
        expect(OPEN_STATUSES).toEqual([STATUS.PENDING, STATUS.PROCESSING]);
        for (const s of Object.values(STATUS)) expect(s.length).toBeLessThanOrEqual(16);
    });
});

describe('the migration on a real PostgreSQL engine (PGlite)', () => {
    let seen;
    beforeAll(() => {
        const stdout = execFileSync(process.execPath, [path.join(ROOT, 'test-support', 'account-deletion-pglite-run.js')], { encoding: 'utf8', timeout: 90000 });
        seen = JSON.parse(stdout.split('\n').find((l) => l.startsWith('RESULT ')).slice('RESULT '.length));
    }, 120000);

    test('applied twice and then through the installer, it makes both tables with the model columns', () => {
        for (const table of ACCOUNT_DELETION_TABLES) {
            expect(seen.columns.filter((c) => c.t === table).map((c) => c.c)).toEqual(scalarColumns(table));
        }
        expect(seen.uniqueIndexes).toEqual(expect.arrayContaining(REQUIRED_INDEXES));
        expect(seen.indexes).toEqual(expect.arrayContaining(['AccountDeletionRequest_userId_requestedAt_idx', 'AccountDeletionRequest_status_scheduledFor_idx', ...REQUIRED_INDEXES]));
    });

    test('it leaves "User" alone: no foreign key, no new constraint, no row changed', () => {
        expect(seen.foreignKeys).toEqual([]);
        expect(seen.userConstraintsUnchanged).toBe(true);
        expect(seen.userRowsUnchanged).toBe(true);
    });

    test('the database defaults for the setting equal the defaults in code', () => {
        expect(seen.settingRow).toMatchObject({ enabled: DEFAULTS.enabled, dryRun: DEFAULTS.dryRun, graceDays: DEFAULTS.graceDays, updatedById: null });
    });

    test('one open request per person, any number of closed ones, and an erasure reference is never reused', () => {
        expect(seen.secondOpenForSameUser).toMatch(/duplicate key|unique/i);
        expect(seen.openForOtherUser).toBe('accepted');
        expect(seen.closedRowsForSameUser).toEqual(['accepted', 'accepted', 'accepted']);
        expect(seen.sameErasureRef).toMatch(/duplicate key|unique/i);
        expect(seen.requestForMissingUser).toBe('accepted'); // plain column: the request is a record, not a child of the user row
    });

    test('a new request starts PENDING with no attempts, no next attempt and no report', () => {
        expect(seen.rowDefaults).toEqual({ status: 'PENDING', attempts: 0, nextAttemptAt: null, lastBlockers: null, summary: null });
    });
});
