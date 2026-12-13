/**
 * The FUEL category installer on a real PostgreSQL engine (PGlite, in memory,
 * driven from test-support/fuel-category-pglite-run.js in a child Node process).
 *
 * CI builds its database with `prisma db push` from the new schema, so the
 * enum already has FUEL there and the installer's work never shows. This suite
 * builds the BusinessCategory enum as production has it today (twelve values,
 * no FUEL), a table that uses it, and runs exactly the installer's statements:
 *
 *   - each statement runs on its own, not wrapped in a transaction;
 *   - FUEL is added, every old value (REAL_ESTATE included) and every existing
 *     row is untouched;
 *   - run again it changes nothing and does not fail;
 *   - the server's availability probe reads false before and true after.
 * The migration folder carries the same statement.
 */
const fs = require('fs');
const path = require('path');
const { execFileSync } = require('child_process');
const { FUEL_CATEGORY_DDL } = require('../infra/lib/fuelCategoryDdl');

const OLD_VALUES = ['FREELANCE_SERVICES', 'RETAIL', 'FOOD_BEVERAGE', 'TECHNOLOGY', 'REAL_ESTATE', 'EDUCATION',
    'HEALTH_WELLNESS', 'ENTERTAINMENT', 'LOGISTICS', 'FINANCIAL_SERVICES', 'OTHER', 'HOSPITALITY'];

describe('FUEL category DDL on the pre-change enum (PGlite)', () => {
    let seen;
    beforeAll(() => {
        const stdout = execFileSync(process.execPath,
            [path.join(__dirname, '..', 'test-support', 'fuel-category-pglite-run.js')],
            { encoding: 'utf8', timeout: 60000 });
        seen = JSON.parse(stdout.split('\n').find((l) => l.startsWith('RESULT ')).slice('RESULT '.length));
    }, 90000);

    test('the installer is one plain ADD VALUE IF NOT EXISTS statement, nothing wrapping it', () => {
        expect(FUEL_CATEGORY_DDL).toEqual([`ALTER TYPE "BusinessCategory" ADD VALUE IF NOT EXISTS 'FUEL';`]);
        for (const s of FUEL_CATEGORY_DDL) expect(s).not.toMatch(/\b(BEGIN|COMMIT|DO \$\$)\b/i);
    });

    test('the migration folder holds the same statement, not wrapped in a transaction', () => {
        const migrations = path.join(__dirname, '..', 'prisma', 'migrations');
        const dir = fs.readdirSync(migrations).find((d) => d.endsWith('_fuel_business_category'));
        const sql = fs.readFileSync(path.join(migrations, dir, 'migration.sql'), 'utf8');
        const code = sql.split('\n').filter((l) => !l.trim().startsWith('--')).join('\n');
        expect(code.trim()).toBe(FUEL_CATEGORY_DDL[0]);
    });

    test('before: the probe says FUEL is missing and the database refuses it', () => {
        expect(seen.labelsBefore).toEqual(OLD_VALUES);
        expect(seen.probeBefore).toBe(false);
        expect(seen.insertBefore).toMatch(/invalid input value for enum/);
    });

    test('after: FUEL is added at the end, old values and rows are untouched, the probe says present', () => {
        expect(seen.labelsAfter).toEqual([...OLD_VALUES, 'FUEL']);
        expect(seen.rowsAfter).toEqual([{ category: 'REAL_ESTATE', offered: '{HOSPITALITY}' }, { category: 'RETAIL', offered: '{}' }]);
        expect(seen.probeAfter).toBe(true);
    });

    test('run again: no change, no error', () => {
        expect(seen.labelsAfterSecondRun).toEqual([...OLD_VALUES, 'FUEL']);
    });
});
