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
// Also proved here:
//   • every statement shape is matched to the end of the statement, so a
//     second clause never passes as the first;
//   • a constraint is in place only with the SAME body (pg_get_constraintdef,
//     against the body worded by Postgres on a temporary copy); a different
//     body stops the release before anything changes;
//   • the walk-in key index is built CONCURRENTLY, outside any transaction,
//     after asking to_regclass, and an invalid one is rebuilt;
//   • the quantity and tax-currency CHECKs are added NOT VALID and validated
//     separately, warning rather than failing on old rows.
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

// The stub's stand-in for Postgres's own wording of a CHECK: what matters is
// that the same body always reads back the same, and a different one does not.
const worded = (body) => `CHECK ${body.replace(/\s+/g, ' ').trim()}`;

const WALK_IN_INDEX_DEF = `CREATE UNIQUE INDEX "${overlay.WALK_IN_KEY_INDEX}" ON public."BusinessOrder" USING btree ("businessProfileId", "idempotencyKey") WHERE (("customerId" IS NULL) AND ("idempotencyKey" IS NOT NULL))`;

/**
 * A catalogue stub: columns, constraints ({ convalidated, def }) by
 * "Table.name", and indexes by name. `executed` holds the statements run on
 * the client itself (never the probe's, which run inside its transaction).
 */
function catalogue({ columns = {}, constraints = {}, indexes = {}, failValidate = false } = {}) {
    const executed = [];
    const probes = [];
    const client = {
        executed,
        probes,
        constraints,
        indexes,
        $queryRawUnsafe: jest.fn(async (sql, a, b) => {
            if (sql.includes('information_schema.columns')) return columns[`${a}.${b}`] ? [columns[`${a}.${b}`]] : [];
            if (sql.includes('pg_index')) {
                const name = String(a).replace(/"/g, '');
                return indexes[name] ? [indexes[name]] : [];
            }
            if (sql.includes('pg_constraint')) return constraints[`${a}.${b}`] ? [constraints[`${a}.${b}`]] : [];
            throw new Error(`unexpected catalogue query: ${sql}`);
        }),
        $executeRawUnsafe: jest.fn(async (sql) => {
            executed.push(sql);
            if (sql.startsWith('CREATE UNIQUE INDEX CONCURRENTLY')) indexes[overlay.WALK_IN_KEY_INDEX] = { valid: true, unique: true, def: WALK_IN_INDEX_DEF };
            if (/VALIDATE CONSTRAINT/.test(sql) && failValidate) {
                throw Object.assign(new Error('Raw query failed. Code: `23514`. Message: check constraint is violated by some row'), { meta: { code: '23514' } });
            }
            return 0;
        }),
        $transaction: jest.fn(async (fn) => {
            let def = null;
            const tx = {
                $executeRawUnsafe: async (sql) => {
                    const m = sql.match(/^ALTER TABLE "azm_constraint_probe" ADD CONSTRAINT "\w+" CHECK ([\s\S]*)$/);
                    if (m) def = worded(m[1]);
                    probes.push(sql);
                    return 0;
                },
                $queryRawUnsafe: async () => [{ def }],
            };
            return fn(tx);
        }),
    };
    return client;
}

/** The catalogue of a database where the whole installer has already run. */
function installedCatalogue() {
    const columns = {};
    const constraints = {};
    for (const { sql } of allStatements()) {
        const { shape, match } = overlay.shapeOf(sql);
        const key = `${match[1]}.${match[2]}`;
        if (shape.kind === 'add-column') columns[key] = { ...(columns[key] || {}), data_type: 'numeric', is_nullable: 'YES' };
        if (shape.kind === 'column-type') columns[key] = { ...(columns[key] || {}), data_type: 'character varying', character_maximum_length: Number(match[3]) };
        if (shape.kind === 'drop-not-null') columns[key] = { ...(columns[key] || {}), data_type: 'numeric', is_nullable: 'YES' };
        if (shape.kind === 'add-check') constraints[key] = { convalidated: true, def: worded(match[3]) };
    }
    for (const check of overlay.LATER_VALIDATED_CHECKS) {
        constraints[`${check.table}.${check.name}`] = { convalidated: true, def: worded(check.body) };
    }
    const indexes = { [overlay.WALK_IN_KEY_INDEX]: { valid: true, unique: true, def: WALK_IN_INDEX_DEF } };
    return { columns, constraints, indexes };
}

beforeEach(() => jest.clearAllMocks());

describe('the contract files, as the runner applies them', () => {
    test('every statement in both files has a shape the runner can ask the catalogue about', () => {
        const kinds = allStatements().map(({ sql }) => overlay.shapeOf(sql).shape.kind);
        // 18 for the order and its lines, 18 for the cedi escrow contract
        // (prisma/sql/2026-12-07-smart-escrow-currency-contract.sql).
        expect(kinds).toHaveLength(36);
        expect(new Set(kinds)).toEqual(new Set(['add-column', 'column-type', 'drop-not-null', 'drop-constraint', 'add-check']));
    });

    test.each([
        ['an ADD COLUMN with a second clause', 'ALTER TABLE "BusinessOrder" ADD COLUMN IF NOT EXISTS "x" INT, DROP COLUMN "amountUsdc"'],
        ['an ADD COLUMN with a default', 'ALTER TABLE "BusinessOrder" ADD COLUMN IF NOT EXISTS "x" INT DEFAULT 0'],
        ['two CHECKs in one statement', 'ALTER TABLE "BusinessOrder" ADD CONSTRAINT ck_a CHECK ("x" > 0), ADD CONSTRAINT ck_b CHECK ("y" > 0)'],
        ['a CHECK followed by another clause', 'ALTER TABLE "BusinessOrder" ADD CONSTRAINT ck_a CHECK ("x" > 0), DROP COLUMN "y"'],
        ['a type change with a USING clause', 'ALTER TABLE "BusinessOrder" ALTER COLUMN "currency" TYPE VARCHAR(8) USING "currency"::text'],
    ])('%s is refused, not judged on its first clause', (_label, sql) => {
        expect(() => overlay.shapeOf(sql)).toThrow(/cannot ask the catalogue/);
    });

    test('a CHECK whose body holds quoted parentheses and nested ones is still one body', () => {
        const { shape, match } = overlay.shapeOf(`ALTER TABLE "T" ADD CONSTRAINT ck_x CHECK (("a" IN ('(', ')')) OR ("b" > 0))`);
        expect(shape.kind).toBe('add-check');
        expect(match[3]).toBe(`(("a" IN ('(', ')')) OR ("b" > 0))`);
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
        // Each existing CHECK's body was worded by Postgres on a temporary
        // copy of its table, never on the table itself.
        expect(db.probes.filter((sql) => sql.startsWith('CREATE TEMP TABLE "azm_constraint_probe" (LIKE "BusinessOrder") ON COMMIT DROP'))).toHaveLength(6);
    });

    test('on the pre-overlay database every change runs, in file order, and no constraint is dropped', async () => {
        // Production before the overlay: the money columns are NOT NULL and
        // nothing of the contract exists.
        const db = catalogue({
            columns: {
                'SmartEscrow.amountUsdc': { data_type: 'numeric', is_nullable: 'NO' },
                'SmartEscrow.feeUsdc': { data_type: 'numeric', is_nullable: 'NO' },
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
        // 5 for the order and its lines, 4 for the cedi escrow contract.
        expect(db.executed.filter((sql) => /ADD CONSTRAINT/i.test(sql))).toHaveLength(9);
    });

    test('a constraint already in place with the same body is kept, not dropped and re-added', async () => {
        const installed = installedCatalogue();
        delete installed.constraints['BusinessOrderItem.ck_businessorderitem_currency_shape'];
        const db = catalogue(installed);
        for (const file of overlay.SQL_FILES) {
            // eslint-disable-next-line no-await-in-loop
            await overlay.applyContractFile(db, file);
        }
        expect(db.executed).toHaveLength(1);
        expect(db.executed[0]).toMatch(/^ALTER TABLE "BusinessOrderItem" ADD CONSTRAINT ck_businessorderitem_currency_shape CHECK/);
    });

    test('a same-named constraint with another body stops the release before anything changes', async () => {
        const installed = installedCatalogue();
        // Everything else is missing, so a runner that went ahead would alter.
        installed.columns = {};
        installed.constraints['BusinessOrder.ck_businessorder_currency_allowed'] = {
            convalidated: true, def: `CHECK ((("currency")::text = ANY ((ARRAY['GHS'::character varying, 'USDC'::character varying, 'EUR'::character varying])::text[])))`,
        };
        const db = catalogue(installed);
        const attempt = overlay.install(db);
        await expect(attempt).rejects.toThrow(/BusinessOrder\.ck_businessorder_currency_allowed exists with another definition/);
        await expect(overlay.install(catalogue(installed))).rejects.toThrow(/In the database: .*EUR.* This release: CHECK/);
        expect(db.executed).toEqual([]);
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

            const present = catalogue({ constraints: { 'BusinessOrder.ck_obsolete': { convalidated: true, def: 'CHECK (true)' } } });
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
            const firstChange = sql.search(/ALTER TABLE|CREATE /);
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

    test('a flat tax preset can state its currency', () => {
        expect(block('tax preset currency')).toContain('ALTER TABLE "BusinessTaxPreset" ADD COLUMN "currency" VARCHAR(8)');
        const check = overlay.LATER_VALIDATED_CHECKS.find((c) => c.name === overlay.TAX_CURRENCY_CHECK);
        expect(check.body).toBe(`("currency" IS NULL OR "currency" IN ('GHS', 'USDC'))`);
    });

    describe('the walk-in key index', () => {
        const installedWithout = (indexes) => { const c = installedCatalogue(); c.indexes = indexes; return c; };

        test('is partial on (business, key) and built CONCURRENTLY, on the client, after asking to_regclass', async () => {
            const db = catalogue(installedWithout({}));
            await overlay.install(db);
            expect(overlay.WALK_IN_INDEX_SQL).toBe(
                `CREATE UNIQUE INDEX CONCURRENTLY IF NOT EXISTS "${overlay.WALK_IN_KEY_INDEX}" ON "BusinessOrder" ("businessProfileId", "idempotencyKey") WHERE "customerId" IS NULL AND "idempotencyKey" IS NOT NULL`,
            );
            // Asked first, by name, through to_regclass.
            const asked = db.$queryRawUnsafe.mock.calls.find(([sql]) => sql.includes('to_regclass'));
            expect(asked[1]).toBe(`"${overlay.WALK_IN_KEY_INDEX}"`);
            // Built as a statement of its own: never inside a transaction.
            expect(db.executed).toContain(overlay.WALK_IN_INDEX_SQL);
            expect(db.probes.some((sql) => sql.includes('INDEX'))).toBe(false);
            expect(overlay.WALK_IN_KEY_INDEX.length).toBeLessThanOrEqual(63); // a Postgres identifier
        });

        test('a valid one with the same shape is kept; an invalid one is dropped concurrently and built again', async () => {
            const kept = catalogue(installedWithout({ [overlay.WALK_IN_KEY_INDEX]: { valid: true, unique: true, def: WALK_IN_INDEX_DEF } }));
            await overlay.install(kept);
            expect(kept.executed.some((sql) => sql.includes('INDEX'))).toBe(false);

            const broken = catalogue(installedWithout({ [overlay.WALK_IN_KEY_INDEX]: { valid: false, unique: true, def: WALK_IN_INDEX_DEF } }));
            await overlay.install(broken);
            expect(broken.executed.filter((sql) => sql.includes('INDEX'))).toEqual([
                `DROP INDEX CONCURRENTLY IF EXISTS "${overlay.WALK_IN_KEY_INDEX}"`,
                overlay.WALK_IN_INDEX_SQL,
            ]);
        });

        test('one of that name with another shape stops the release', async () => {
            const db = catalogue(installedWithout({ [overlay.WALK_IN_KEY_INDEX]: { valid: true, unique: false, def: WALK_IN_INDEX_DEF.replace('UNIQUE ', '') } }));
            await expect(overlay.install(db)).rejects.toThrow(/exists with another definition/);
        });
    });

    describe('the CHECKs added NOT VALID, then validated', () => {
        const without = (...names) => {
            const c = installedCatalogue();
            for (const name of names) delete c.constraints[name];
            return c;
        };

        test('each is added NOT VALID and validated in a statement of its own', async () => {
            const db = catalogue(without(`BusinessOrderItem.${overlay.QUANTITY_CHECK}`, `BusinessTaxPreset.${overlay.TAX_CURRENCY_CHECK}`));
            await overlay.install(db);
            const ddl = db.executed.filter((sql) => /CONSTRAINT/.test(sql));
            expect(ddl).toEqual([
                `ALTER TABLE "BusinessOrderItem" ADD CONSTRAINT "${overlay.QUANTITY_CHECK}" CHECK ("quantity" > 0) NOT VALID`,
                `ALTER TABLE "BusinessOrderItem" VALIDATE CONSTRAINT "${overlay.QUANTITY_CHECK}"`,
                `ALTER TABLE "BusinessTaxPreset" ADD CONSTRAINT "${overlay.TAX_CURRENCY_CHECK}" CHECK ("currency" IS NULL OR "currency" IN ('GHS', 'USDC')) NOT VALID`,
                `ALTER TABLE "BusinessTaxPreset" VALIDATE CONSTRAINT "${overlay.TAX_CURRENCY_CHECK}"`,
            ]);
            expect(logger.warn).not.toHaveBeenCalled();
        });

        test('old rows that break one leave it in force but unvalidated, with a warning, not a failed release', async () => {
            const db = catalogue({ ...without(`BusinessOrderItem.${overlay.QUANTITY_CHECK}`), failValidate: true });
            const report = await overlay.install(db);
            expect(report).toContain(`BusinessOrderItem.${overlay.QUANTITY_CHECK}: not-validated`);
            expect(logger.warn).toHaveBeenCalledWith(expect.stringContaining('NOT VALIDATED'));
        });

        test('one left unvalidated by an earlier release is validated, not added again', async () => {
            const installed = installedCatalogue();
            installed.constraints[`BusinessOrderItem.${overlay.QUANTITY_CHECK}`].convalidated = false;
            const db = catalogue(installed);
            await overlay.install(db);
            expect(db.executed.filter((sql) => /CONSTRAINT/.test(sql))).toEqual([
                `ALTER TABLE "BusinessOrderItem" VALIDATE CONSTRAINT "${overlay.QUANTITY_CHECK}"`,
            ]);
        });
    });

    test('a re-run on an installed database runs only the self-guarding blocks', async () => {
        const db = catalogue(installedCatalogue());
        await overlay.install(db);
        expect(db.executed).toEqual(overlay.GUARDED_BLOCKS.map(([, sql]) => sql));
        expect(logger.warn).not.toHaveBeenCalled();
    });
});
