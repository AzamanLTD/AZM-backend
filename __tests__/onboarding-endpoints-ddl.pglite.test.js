/**
 * The onboarding columns and the HandleHold table on a real PostgreSQL engine
 * (PGlite, in memory, driven from test-support/onboarding-endpoints-pglite-run.js
 * in a child Node process).
 *
 * CI builds its database with `prisma db push`, so the columns are already there
 * and the installer's work never shows. This suite builds "User" and
 * "GlobalSettings" as production has them today, runs exactly the installer's
 * statements and then the migration file, and proves: the new columns are added
 * with the right types and no default (the settings column defaults to 7);
 * every existing row is untouched; running again changes nothing; HandleHold's
 * two unique indexes refuse a second hold on one handle or one device.
 */
const { execFileSync } = require('child_process');
const path = require('path');

const COLS = (rows) => rows.map((r) => `${r.table_name}.${r.column_name}:${r.data_type}${r.character_maximum_length ? `(${r.character_maximum_length})` : ''}:${r.is_nullable}:${r.column_default}`);
const EXPECTED = [
  'GlobalSettings.referralApplyWindowDays:integer:NO:7',
  'HandleHold.createdAt:timestamp without time zone:NO:CURRENT_TIMESTAMP',
  'HandleHold.deviceId:character varying(64):NO:null',
  'HandleHold.expiresAt:timestamp without time zone:NO:null',
  'HandleHold.handle:character varying(30):NO:null',
  'HandleHold.handleKey:character varying(30):NO:null',
  'HandleHold.id:text:NO:null',
  'User.howHeard:character varying(24):YES:null',
  'User.howHeardDetail:character varying(80):YES:null',
  'User.onboardingInterests:jsonb:YES:null',
  'User.referralAppliedAt:timestamp without time zone:YES:null',
  'User.referredByUserId:integer:YES:null',
];
const OLD_USERS = [
  { id: 1, username: 'Old_One', email: 'a@x.test', referredByCode: 'AMA10' },
  { id: 2, username: 'Old_Two', email: 'b@x.test', referredByCode: null },
];

describe('onboarding endpoints DDL on the pre-change tables (PGlite)', () => {
  let seen;
  beforeAll(() => {
    const stdout = execFileSync(process.execPath,
      [path.join(__dirname, '..', 'test-support', 'onboarding-endpoints-pglite-run.js')],
      { encoding: 'utf8', timeout: 90000 });
    seen = JSON.parse(stdout.split('\n').find((l) => l.startsWith('RESULT ')).slice('RESULT '.length));
  }, 120000);

  test('before: none of the new columns or the table exist', () => {
    expect(seen.columnsBefore).toEqual([]);
  });

  test('after the installer: the columns and table are as the schema names them', () => {
    expect(COLS(seen.columnsAfter)).toEqual(EXPECTED);
  });

  test('every existing row is untouched; the new cells are null and the window is 7', () => {
    expect(seen.usersAfter).toEqual(OLD_USERS);
    for (const row of seen.newUserCells) for (const v of Object.values(row)) expect(v).toBeNull();
    expect(seen.windowAfter).toEqual({ referralApplyWindowDays: 7 });
  });

  test('run again: nothing changes and nothing fails', () => {
    expect(COLS(seen.columnsSecondRun)).toEqual(EXPECTED);
    expect(seen.indexesSecondRun).toEqual(seen.indexesAfter);
  });

  test('HandleHold has its primary key, two unique indexes and the expiry index', () => {
    expect(seen.indexesAfter.map((i) => i.indexname)).toEqual([
      'HandleHold_deviceId_key', 'HandleHold_expiresAt_idx', 'HandleHold_handleKey_key', 'HandleHold_pkey',
    ]);
    expect(seen.indexesAfter.find((i) => i.indexname === 'HandleHold_handleKey_key').indexdef).toMatch(/UNIQUE/);
    expect(seen.indexesAfter.find((i) => i.indexname === 'HandleHold_deviceId_key').indexdef).toMatch(/UNIQUE/);
  });

  test('the database refuses a second hold on one handle or by one device, and an over-long answer code', () => {
    expect(seen.dupHandle).toMatch(/duplicate key|unique/i);
    expect(seen.dupDevice).toMatch(/duplicate key|unique/i);
    expect(seen.howHeardTooLong).toMatch(/value too long/);
  });

  test('a code and a list of verticals can be stored', () => {
    expect(seen.written).toEqual({ howHeard: 'CREATOR', onboardingInterests: ['EAT', 'RIDE'] });
  });

  test('the migration file does the same, and a second run is also a no-op', () => {
    expect(COLS(seen.migrationColumns)).toEqual(EXPECTED);
    expect(COLS(seen.migrationColumnsSecondRun)).toEqual(EXPECTED);
    expect(seen.migrationIndexes.map((i) => i.indexname)).toEqual(seen.indexesAfter.map((i) => i.indexname));
    expect(seen.migrationUsers).toEqual(OLD_USERS);
    expect(seen.migrationWindow).toEqual({ referralApplyWindowDays: 7 });
  });
});
