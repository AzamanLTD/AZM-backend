/**
 * Account deletion: the schema, the migration and the installer agree, and the
 * migration works on a real PostgreSQL engine (PGlite, in memory, in a child
 * process; never a real database). Stubs hide schema faults, so this suite also
 * reads the columns the code writes against prisma/schema.prisma.
 */
const fs = require('fs');
const path = require('path');
const { execFileSync } = require('child_process');
const { ACCOUNT_DELETION_DDL, ACCOUNT_DELETION_TABLES, TABLE_DDL, GUARD_DDL, EXPECTED_COLUMNS, REQUIRED_INDEXES } = require('../infra/lib/accountDeletionDdl');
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

    test('the tables are additive and guarded, and touch no existing table, not even by a foreign key', () => {
        const all = TABLE_DDL.join('\n');
        const code = MIGRATION.replace(/^--.*$/gm, '');
        for (const text of [all, code]) {
            expect(text).not.toMatch(/\b(DROP|DELETE\s+FROM|TRUNCATE|RENAME|REFERENCES)\b|\bUPDATE\s+"|\bINSERT\b/i);
        }
        for (const s of TABLE_DDL) expect(s).toMatch(/IF NOT EXISTS/i);
        expect(all).not.toMatch(/"User"/);
        expect(all).not.toMatch(/ALTER\s+TABLE/i);
    });

    test('the one statement set that touches an existing table is the refuse-credit guard on "User", and nothing else', () => {
        expect(GUARD_DDL).toHaveLength(2);
        const [fn, trg] = GUARD_DDL;
        expect(fn).toMatch(/^CREATE OR REPLACE FUNCTION "accountDeletionRefuseCredit"\(\) RETURNS trigger/);
        expect(trg).toMatch(/^DO \$\$/);
        expect(trg).toMatch(/IF NOT EXISTS \(SELECT 1 FROM pg_trigger WHERE tgname = 'accountDeletionRefuseCredit'/);
        expect(trg).toMatch(/BEFORE UPDATE OF [^\n]*\n\s*ON "User" FOR EACH ROW WHEN \(OLD\."isDeleted"\)/);
        // it never adds a column, changes a row, drops or deletes anything, or adds a foreign key
        for (const text of GUARD_DDL) expect(text).not.toMatch(/\b(DROP|DELETE|TRUNCATE|RENAME|REFERENCES|ALTER\s+TABLE|INSERT|UPDATE\s+")/i);
        // and it is in the migration a person applies, after the lock timeout
        const body = norm(MIGRATION);
        expect(body.indexOf("SET lock_timeout = '5s'")).toBeGreaterThan(-1);
        expect(body.indexOf(norm(fn))).toBeGreaterThan(body.indexOf("SET lock_timeout"));
        expect(ACCOUNT_DELETION_DDL).toEqual([...TABLE_DDL, ...GUARD_DDL]);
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
        expect(REQUIRED_INDEXES).toHaveLength(3);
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

    test('"User" gets no foreign key, no new constraint, no column and no row changed: only the guard trigger', () => {
        expect(seen.foreignKeys).toEqual([]);
        expect(seen.userConstraintsUnchanged).toBe(true);
        expect(seen.userRowsUnchanged).toBe(true);
    });

    test('the guard: one trigger however often it is applied; a live account is unaffected; an erased one cannot be credited in any of the six balances', () => {
        expect(seen.triggerCount).toBe(1);
        for (const r of Object.values(seen.guard.liveCredit)) expect(r).toBe('ok');
        expect(seen.guard.liveStillWorks).toBe('ok');
        expect(Object.keys(seen.guard.erasedCredit)).toHaveLength(6);
        for (const r of Object.values(seen.guard.erasedCredit)) expect(r).toMatch(/ACCOUNT_ERASED/);
        // not a figure going up: a no-op, a debit and a change to another column are all fine, and the balance never moved
        expect(seen.guard.erasedSameValue).toBe('ok');
        expect(seen.guard.erasedDebit).toBe('ok');
        expect(seen.guard.erasedOtherColumn).toBe('ok');
        expect(seen.guard.erasedBalanceAfter).toBe('0.00000000');
    });

    test('held inbound money: one row per provider reference, open by default', () => {
        expect(seen.sameProviderRef).toMatch(/duplicate key|unique/i);
        expect(seen.otherProviderRef).toBe('accepted');
        expect(seen.otherOutput).toBe('accepted'); // a second output of the same transaction is its own hold
        expect(seen.fundDefaults).toEqual({ status: 'OPEN', note: null, resolvedAt: null });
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

describe('the installer takes its lock on "User" safely', () => {
    const installer = fs.readFileSync(path.join(ROOT, 'infra', 'install-account-deletion-overlay.js'), 'utf8');
    const runbook = fs.readFileSync(path.join(ROOT, 'DEPLOY_RUNBOOK.md'), 'utf8');

    test('the trigger statement runs in its own transaction with local timeouts, and a lock failure says to re-run', () => {
        expect(installer).toMatch(/SET LOCAL lock_timeout/);
        expect(installer).toMatch(/SET LOCAL statement_timeout/);
        expect(installer).toMatch(/\$transaction\(/);
        expect(installer).toMatch(/Run the release step again at a quiet moment/);
        // the guard statements go through the guarded runner; the tables do not need it
        expect(installer).toMatch(/for \(const statement of GUARD_DDL\)\s*\{\s*await runGuardStatement\(prisma, statement\)/);
        expect(installer).not.toMatch(/ACCOUNT_DELETION_DDL\)\s*\{\s*await prisma\.\$executeRawUnsafe/);
    });

    test('the runbook tells the operator to use a quiet window and to run the report first', () => {
        expect(runbook).toMatch(/Account deletion: run its release step in a quiet window/);
        expect(runbook).toMatch(/closed-accounts-report\.js/);
        expect(runbook).toMatch(/inbound-funds\/:id\/resolve/);
    });

    test('a lock failure is recognised by its SQLSTATE and by its message', () => {
        const { isLockFailure } = (() => {
            const m = installer.match(/function isLockFailure[\s\S]*?\r?\n\}\r?\n/)[0];
            // eslint-disable-next-line no-new-func
            return { isLockFailure: new Function(`${m}; return isLockFailure;`)() };
        })();
        expect(isLockFailure({ message: 'canceling statement due to lock timeout' })).toBe(true);
        expect(isLockFailure({ meta: { code: '55P03' } })).toBe(true);
        expect(isLockFailure({ message: 'syntax error at or near' })).toBe(false);
    });
});
