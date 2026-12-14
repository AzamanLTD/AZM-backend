/**
 * The brand colour columns on a real PostgreSQL engine (PGlite, in memory,
 * driven from test-support/brand-colours-pglite-run.js in a child Node process).
 *
 * CI builds its database with `prisma db push` from the new schema, so the
 * columns are already there and the installer's work never shows. This suite
 * builds BusinessProfile as production has it today (no brand colour columns),
 * runs exactly the installer's statements and then the migration file, and
 * proves: the two columns are added as nullable VARCHAR(7) with no default;
 * every existing row is untouched; running again changes nothing; a value that
 * is too long is refused by the database.
 */
const { execFileSync } = require('child_process');
const path = require('path');
const { BRAND_COLOURS_DDL } = require('../infra/lib/brandColoursDdl');

const EXPECTED = [
  { column_name: 'brandAccentColor', data_type: 'character varying', character_maximum_length: 7, is_nullable: 'YES', column_default: null },
  { column_name: 'brandNeutralColor', data_type: 'character varying', character_maximum_length: 7, is_nullable: 'YES', column_default: null },
];
const OLD_ROWS = [
  { id: 1, businessName: 'Old Shop', adAccentColor: '#FFAA00' },
  { id: 2, businessName: 'Plain Shop', adAccentColor: null },
];

describe('brand colour DDL on the pre-change table (PGlite)', () => {
  let seen;
  beforeAll(() => {
    const stdout = execFileSync(process.execPath,
      [path.join(__dirname, '..', 'test-support', 'brand-colours-pglite-run.js')],
      { encoding: 'utf8', timeout: 60000 });
    seen = JSON.parse(stdout.split('\n').find((l) => l.startsWith('RESULT ')).slice('RESULT '.length));
  }, 90000);

  test('the installer is two catalogue-guarded steps with no transaction wrapper', () => {
    expect(BRAND_COLOURS_DDL).toHaveLength(2);
    for (const s of BRAND_COLOURS_DDL) {
      expect(s).toMatch(/information_schema\.columns/);
      expect(s).toMatch(/lock_timeout/);
      expect(s).not.toMatch(/\b(BEGIN;|COMMIT|DROP|UPDATE|DELETE)\b/i);
    }
  });

  test('before: the table has no brand colour columns', () => {
    expect(seen.columnsBefore).toEqual([]);
    expect(seen.rowsBefore).toEqual(OLD_ROWS);
  });

  test('after the installer: two nullable VARCHAR(7) columns, no default, every row untouched', () => {
    expect(seen.columnsAfter).toEqual(EXPECTED);
    expect(seen.rowsAfter).toEqual(OLD_ROWS.map((r) => ({ ...r, brandAccentColor: null, brandNeutralColor: null })));
  });

  test('run again: nothing changes and nothing fails', () => {
    expect(seen.columnsAfterSecondRun).toEqual(EXPECTED);
    expect(seen.rowsAfterSecondRun).toEqual(seen.rowsAfter);
  });

  test('a colour can be stored, and the database refuses more than seven characters', () => {
    expect(seen.written).toEqual({ brandAccentColor: '#1E6FD9', brandNeutralColor: null });
    expect(seen.tooLong).toMatch(/value too long/);
  });

  test('the migration file does the same, and a second run is also a no-op', () => {
    expect(seen.migrationColumns).toEqual(EXPECTED);
    expect(seen.migrationColumnsSecondRun).toEqual(EXPECTED);
    expect(seen.migrationRows).toEqual(seen.rowsAfter.map((r) => ({ ...r })));
  });
});
