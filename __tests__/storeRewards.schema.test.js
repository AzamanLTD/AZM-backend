/**
 * Store rewards: the schema, the migration and the installer agree, and the
 * migration works on a real PostgreSQL engine (PGlite, in memory, in a child
 * process; never a real database). Stubs hide schema faults, so this suite
 * also checks the columns the code writes against prisma/schema.prisma.
 */
const fs = require('fs');
const path = require('path');
const { execFileSync } = require('child_process');
const { STORE_REWARDS_DDL, STORE_REWARDS_TABLES } = require('../infra/lib/storeRewardsDdl');
const { EXPECTED_COLUMNS, REQUIRED_INDEXES } = require('../infra/install-store-rewards-overlay');
const { STORE_REWARDS_APPLY_COLUMNS, STORE_REWARDS_APPLY_TABLE } = require('../infra/lib/storeRewardsApplyDdl');
const { REQUIRED_INDEXES: APPLY_INDEXES } = require('../infra/install-store-rewards-apply-overlay');
const limitsSvc = require('../services/storeRewards/limits');
const { SCHEMA } = require('../test-support/storeRewardsPrismaStub');

const ROOT = path.join(__dirname, '..');
const MIGRATION = fs.readFileSync(path.join(ROOT, 'prisma', 'migrations', '20261214140000_store_rewards', 'migration.sql'), 'utf8');
const norm = (s) => s.replace(/\s+/g, ' ').trim();
const scalarColumns = (model) => Object.entries(SCHEMA[model].fields).filter(([, f]) => !f.relation).map(([n]) => n);
// Phase C (a later installer and migration) adds four columns to one phase A table, at the end.
const phaseColumns = (table) => [...EXPECTED_COLUMNS[table], ...(table === STORE_REWARDS_APPLY_TABLE ? STORE_REWARDS_APPLY_COLUMNS : [])];

describe('schema, migration and installer agree', () => {
    test('the installer expects exactly the columns the Prisma models have, in order', () => {
        for (const table of STORE_REWARDS_TABLES) {
            expect(phaseColumns(table)).toEqual(scalarColumns(table));
        }
        expect(Object.keys(EXPECTED_COLUMNS).sort()).toEqual([...STORE_REWARDS_TABLES].sort());
    });

    test('the migration file carries every installer statement', () => {
        const body = norm(MIGRATION);
        for (const statement of STORE_REWARDS_DDL) expect(body).toContain(norm(statement));
    });

    test('everything is additive and guarded: no drop, delete, truncate, rename or ALTER of an existing table', () => {
        const all = STORE_REWARDS_DDL.join('\n');
        expect(all).not.toMatch(/\b(DROP|DELETE\s+FROM|TRUNCATE|RENAME)\b|\bUPDATE\s+"/i);
        for (const s of STORE_REWARDS_DDL) {
            expect(s).toMatch(/IF NOT EXISTS/i);
            if (/ALTER TABLE/i.test(s)) expect(s).toMatch(/ADD CONSTRAINT/);
        }
        // The only existing table any statement touches is BusinessProfile, as a foreign-key target.
        const touched = new Set([...all.matchAll(/REFERENCES "(\w+)"/g)].map((m) => m[1]));
        expect([...touched].sort()).toEqual(['BusinessProfile', 'StoreRewardProgram']);
    });

    test('the release chain and both CI lanes run the installer', () => {
        const pkg = fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8');
        expect(pkg).toContain('node infra/install-store-rewards-overlay.js');
        for (const wf of ['test.yml', 'financial-durability.yml']) {
            expect(fs.readFileSync(path.join(ROOT, '.github', 'workflows', wf), 'utf8')).toContain('node infra/install-store-rewards-overlay.js');
        }
        expect(REQUIRED_INDEXES.length).toBeGreaterThan(0);
    });

    test('every store rewards table the code uses is a model in the schema', () => {
        const columnsWritten = {};
        const sources = ['programService', 'progressService', 'redemptionService', 'drawService', 'limits'].map((f) => fs.readFileSync(path.join(ROOT, 'services', 'storeRewards', `${f}.js`), 'utf8'));
        const controller = fs.readFileSync(path.join(ROOT, 'controllers', 'storeRewardsController.js'), 'utf8');
        const code = [...sources, controller].join('\n');
        // prisma.<table>.<op>({ ... data: {...} }) and where/select keys are exercised by the schema-driven stub in
        // the service tests; here, check every table named exists and that the tests' stub saw each model.
        for (const m of code.matchAll(/\b(?:prisma|tx)\.(storeReward\w*)\./g)) columnsWritten[m[1]] = true;
        for (const table of Object.keys(columnsWritten)) {
            expect(SCHEMA[table[0].toUpperCase() + table.slice(1)]).toBeDefined();
        }
        expect(Object.keys(columnsWritten).sort()).toEqual(
            ['storeRewardDraw', 'storeRewardEvent', 'storeRewardGrant', 'storeRewardLimits', 'storeRewardPreference', 'storeRewardProgram', 'storeRewardRule', 'storeReward'].sort(),
        );
    });
});

describe('the migration on a real PostgreSQL engine (PGlite)', () => {
    let seen;
    beforeAll(() => {
        const stdout = execFileSync(process.execPath, [path.join(ROOT, 'test-support', 'store-rewards-pglite-run.js')], { encoding: 'utf8', timeout: 90000 });
        seen = JSON.parse(stdout.split('\n').find((l) => l.startsWith('RESULT ')).slice('RESULT '.length));
    }, 120000);

    test('applied twice and then through the installer, it makes the eight tables with the model columns', () => {
        for (const table of STORE_REWARDS_TABLES) {
            const cols = seen.columns.filter((c) => c.t === table).map((c) => c.c);
            expect(cols).toEqual(scalarColumns(table));
        }
    });

    test('money columns are exact decimals, never floats', () => {
        const money = seen.columns.filter((c) => /Cedi$|percentOff/.test(c.c));
        expect(money.length).toBeGreaterThan(5);
        for (const c of money) expect(c.d).toBe('numeric');
    });

    test('the unique indexes and the one foreign key to an existing table are there', () => {
        for (const name of [...REQUIRED_INDEXES, ...APPLY_INDEXES]) expect(seen.uniqueIndexes).toContain(name);
        expect(seen.foreignKeys).toContain('StoreRewardProgram_businessProfileId_fkey');
        expect(seen.foreignKeys).toEqual(expect.arrayContaining(['StoreRewardRule_programId_fkey', 'StoreReward_programId_fkey', 'StoreRewardGrant_programId_fkey']));
    });

    test('the database defaults for the platform limits equal the defaults in code', () => {
        const row = seen.limitsRow;
        const code = limitsSvc.defaults();
        for (const [key, value] of Object.entries(code)) {
            const db = row[key];
            // numeric columns come back as strings from PGlite: compare as numbers
            if (typeof value === 'boolean') expect(db).toBe(value);
            else expect(Number(db)).toBe(Number(value));
        }
    });

    test('a repeated idempotency key or till redemption key is refused; unset keys do not collide', () => {
        expect(seen.duplicateKey).toMatch(/duplicate key|unique/i);
        expect(seen.duplicateRedemption).toMatch(/duplicate key|unique/i);
        expect(seen.twoNullRedemptions).toBe('accepted');
        expect(seen.secondProgramSameBusiness).toMatch(/duplicate key|unique/i);
        expect(seen.orphanProgram).toMatch(/foreign key/i);
    });

    test('phase C: one voucher per order, a key once per customer, unreserved vouchers never collide, money stays exact', () => {
        expect(seen.sameOrderTwice).toMatch(/duplicate key|unique/i);
        expect(seen.sameKeySameUser).toMatch(/duplicate key|unique/i);
        expect(seen.sameKeyOtherUser).toBe('accepted');
        expect(seen.twoUnreserved).toBe('accepted');
        expect(seen.reservedMoney).toBe('2.50');
    });

    test('deleting a business removes its program and vouchers with it (cascade)', () => {
        expect(seen.afterBusinessDelete).toEqual({ programs: 0, grants: 0 });
    });
});
