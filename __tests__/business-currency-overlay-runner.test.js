// =============================================================================
// infra/install-business-currency-overlay.js asks the catalogue before it
// alters, so a re-run of the release takes no lock and re-scans nothing.
//
// Applied as written, the two contract files re-checked both order tables
// under an ACCESS EXCLUSIVE lock on every release: each DROP CONSTRAINT IF
// EXISTS + ADD CONSTRAINT ... CHECK pair re-validated every row, and every
// ADD COLUMN IF NOT EXISTS, ALTER COLUMN ... TYPE and DROP NOT NULL took the
// lock even with nothing to change. The runner now skips what is in place.
// The .sql files are unchanged: they stay the contract the real-PostgreSQL
// suites apply (release-overlay-installers.pg.test.js runs this installer
// twice on a real database).
//
// Driven here against a stub catalogue: what the runner asks, and what it
// then runs.
// =============================================================================
'use strict';

jest.mock('../src/config/logger', () => ({ info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() }));

const fs = require('fs');
const os = require('os');
const path = require('path');
const logger = require('../src/config/logger');
const overlay = require('../infra/install-business-currency-overlay');

const allStatements = () => overlay.SQL_FILES.flatMap((file) => overlay.statementsFromFile(file).map((sql) => ({ file, sql })));

/** A catalogue stub: columns and constraints by "Table.name". */
function catalogue({ columns = {}, constraints = {} } = {}) {
    const executed = [];
    return {
        executed,
        $queryRawUnsafe: jest.fn(async (sql, table, name) => {
            if (sql.includes('information_schema.columns')) return columns[`${table}.${name}`] ? [columns[`${table}.${name}`]] : [];
            if (sql.includes('pg_constraint')) return constraints[`${table}.${name}`] ? [constraints[`${table}.${name}`]] : [];
            throw new Error(`unexpected catalogue query: ${sql}`);
        }),
        $executeRawUnsafe: jest.fn(async (sql) => { executed.push(sql); return 0; }),
    };
}

/** The catalogue of a database where both contract files have already run. */
function installedCatalogue() {
    const columns = {};
    const constraints = {};
    for (const { sql } of allStatements()) {
        const { shape, match } = overlay.shapeOf(sql);
        const key = `${match[1]}.${match[2]}`;
        if (shape.kind === 'add-column') columns[key] = { ...(columns[key] || {}), data_type: 'numeric', is_nullable: 'YES' };
        if (shape.kind === 'column-type') columns[key] = { ...(columns[key] || {}), data_type: 'character varying', character_maximum_length: Number(match[3]) };
        if (shape.kind === 'drop-not-null') columns[key] = { ...(columns[key] || {}), data_type: 'numeric', is_nullable: 'YES' };
        if (shape.kind === 'add-check') constraints[key] = { convalidated: true };
    }
    return { columns, constraints };
}

beforeEach(() => jest.clearAllMocks());

describe('the contract files, as the runner applies them', () => {
    test('every statement in both files has a shape the runner can ask the catalogue about', () => {
        const kinds = allStatements().map(({ sql }) => overlay.shapeOf(sql).shape.kind);
        expect(kinds).toHaveLength(18);
        expect(new Set(kinds)).toEqual(new Set(['add-column', 'column-type', 'drop-not-null', 'drop-constraint', 'add-check']));
    });

    test('on a database where they already ran, nothing is altered: no lock, no scan', async () => {
        const db = catalogue(installedCatalogue());
        for (const file of overlay.SQL_FILES) {
            // eslint-disable-next-line no-await-in-loop
            const { ran, skipped } = await overlay.applyContractFile(db, file);
            expect(ran).toEqual([]);
            expect(skipped).toHaveLength(overlay.statementsFromFile(file).length);
        }
        expect(db.$executeRawUnsafe).not.toHaveBeenCalled();
    });

    test('on the pre-overlay database every change runs, in file order, and no constraint is dropped', async () => {
        // Production before the overlay: the money columns are NOT NULL and
        // nothing of the contract exists.
        const db = catalogue({
            columns: {
                'BusinessOrder.amountUsdc': { data_type: 'numeric', is_nullable: 'NO' },
                'BusinessOrderItem.unitPrice': { data_type: 'numeric', is_nullable: 'NO' },
                'BusinessOrderItem.lineTotal': { data_type: 'numeric', is_nullable: 'NO' },
            },
        });
        for (const file of overlay.SQL_FILES) {
            // eslint-disable-next-line no-await-in-loop
            await overlay.applyContractFile(db, file);
        }
        const expected = allStatements().map(({ sql }) => sql).filter((sql) => !/DROP CONSTRAINT/i.test(sql));
        expect(db.executed).toEqual(expected);
        expect(db.executed.filter((sql) => /ADD CONSTRAINT/i.test(sql))).toHaveLength(5);
    });

    test('a constraint already in place is kept, not dropped and re-added', async () => {
        const installed = installedCatalogue();
        // Only the order-line shape check is missing.
        delete installed.constraints['BusinessOrderItem.ck_businessorderitem_currency_shape'];
        const db = catalogue(installed);
        for (const file of overlay.SQL_FILES) {
            // eslint-disable-next-line no-await-in-loop
            await overlay.applyContractFile(db, file);
        }
        expect(db.executed).toHaveLength(1);
        expect(db.executed[0]).toMatch(/^ALTER TABLE "BusinessOrderItem" ADD CONSTRAINT ck_businessorderitem_currency_shape CHECK/);
    });

    describe('with a file of its own', () => {
        let dir;
        const fileWith = (body) => { const file = path.join(dir, 'contract.sql'); fs.writeFileSync(file, body); return file; };
        beforeEach(() => { dir = fs.mkdtempSync(path.join(os.tmpdir(), 'azm-overlay-')); });
        afterEach(() => { fs.rmSync(dir, { recursive: true, force: true }); });

        test('a statement it cannot ask about stops the file before anything in it runs', async () => {
            const db = catalogue();
            const file = fileWith([
                'ALTER TABLE "BusinessOrder" ADD COLUMN IF NOT EXISTS "x" INT;',
                'UPDATE "BusinessOrder" SET "x" = 1;',
            ].join('\n'));
            await expect(overlay.applyContractFile(db, file)).rejects.toThrow(/cannot ask the catalogue/);
            expect(db.$executeRawUnsafe).not.toHaveBeenCalled();
        });

        test('a DROP of a constraint the file does not add back runs only when it exists', async () => {
            const file = fileWith('ALTER TABLE "BusinessOrder" DROP CONSTRAINT IF EXISTS ck_obsolete;');
            const absent = catalogue();
            await overlay.applyContractFile(absent, file);
            expect(absent.executed).toEqual([]);

            const present = catalogue({ constraints: { 'BusinessOrder.ck_obsolete': { convalidated: true } } });
            await overlay.applyContractFile(present, file);
            expect(present.executed).toEqual(['ALTER TABLE "BusinessOrder" DROP CONSTRAINT IF EXISTS ck_obsolete']);
        });
    });
});

describe('the DDL the installer adds beside the contract files', () => {
    const block = (label) => overlay.GUARDED_BLOCKS.find(([l]) => l === label)[1];

    test('every block asks the catalogue before it alters anything', () => {
        for (const [label, sql] of overlay.GUARDED_BLOCKS) {
            const firstAsk = sql.search(/IF (NOT )?EXISTS \(/);
            const firstChange = sql.search(/ALTER TABLE|CREATE UNIQUE INDEX/);
            expect({ label, asksFirst: firstAsk > -1 && firstAsk < firstChange }).toEqual({ label, asksFirst: true });
        }
    });

    test('a walk-in sale may have no customer: DROP NOT NULL only while the column is NOT NULL', () => {
        const sql = block('walk-in customer');
        expect(sql).toMatch(/column_name = 'customerId'\s+AND is_nullable = 'NO'/);
        expect(sql).toContain('ALTER TABLE "BusinessOrder" ALTER COLUMN "customerId" DROP NOT NULL');
        // A missing column stops the release rather than being skipped.
        expect(sql).toContain("RAISE EXCEPTION 'BusinessOrder.customerId does not exist'");
    });

    test('walk-in sales keep exactly-once at the database: a partial unique index on (business, key)', () => {
        const sql = block('walk-in idempotency');
        expect(sql).toContain(`CREATE UNIQUE INDEX "${overlay.WALK_IN_KEY_INDEX}" ON "BusinessOrder" ("businessProfileId", "idempotencyKey")`);
        expect(sql).toContain('WHERE "customerId" IS NULL AND "idempotencyKey" IS NOT NULL');
        expect(overlay.WALK_IN_KEY_INDEX.length).toBeLessThanOrEqual(63); // a Postgres identifier
    });

    test('line quantity: added NOT VALID, then validated in its own statement, warning instead of failing on old rows', () => {
        const add = block('line quantity check');
        const validate = block('line quantity validation');
        expect(add).toContain(`ADD CONSTRAINT ${overlay.QUANTITY_CHECK} CHECK ("quantity" > 0) NOT VALID`);
        expect(add).not.toContain('VALIDATE');
        expect(validate).toContain('AND NOT c.convalidated');
        expect(validate).toContain(`VALIDATE CONSTRAINT ${overlay.QUANTITY_CHECK}`);
        expect(validate).toMatch(/EXCEPTION WHEN check_violation THEN\s+RAISE WARNING/);
    });

    test('a flat tax preset can state its currency, GHS or USDC', () => {
        const sql = block('tax preset currency');
        expect(sql).toContain('ALTER TABLE "BusinessTaxPreset" ADD COLUMN "currency" VARCHAR(8)');
        expect(sql).toContain(`CHECK ("currency" IS NULL OR "currency" IN ('GHS', 'USDC'))`);
    });

    test('a re-run on an installed database runs only the self-guarding blocks', async () => {
        const installed = installedCatalogue();
        installed.constraints[`BusinessOrderItem.${overlay.QUANTITY_CHECK}`] = { convalidated: true };
        const db = catalogue(installed);
        await overlay.install(db);
        expect(db.executed).toEqual(overlay.GUARDED_BLOCKS.map(([, sql]) => sql));
        expect(logger.warn).not.toHaveBeenCalled();
    });

    test('a quantity check old rows keep from validating is reported, not hidden', async () => {
        const installed = installedCatalogue();
        installed.constraints[`BusinessOrderItem.${overlay.QUANTITY_CHECK}`] = { convalidated: false };
        await overlay.install(catalogue(installed));
        expect(logger.warn).toHaveBeenCalledWith(expect.stringContaining('NOT VALIDATED'));
    });
});
