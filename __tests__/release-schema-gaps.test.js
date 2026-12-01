// =============================================================================
// The release must create every column the schema declares that production
// lacks. A rehearsal of the release from the live (15 Oct) schema found two
// that nothing on the production path created, because CI's `db push` made
// them and so CI never noticed: User.nativeGhsBalance (login, sign-up and the
// release's own step 4 failed without it) and FraudAssessment.asset /
// amountExact. The drift installer, release step 1 and run again at boot, now
// creates them. This drives its first stage against a recording client.
// =============================================================================

jest.mock('@prisma/client', () => ({ PrismaClient: jest.fn(() => ({})) }));
const fs = require('fs');
const {
    installProdDriftRemediation, CONTROL_PLANE_TABLES, CONTROL_PLANE_MIGRATION, statementsFromMigration,
} = require('../infra/install-prod-drift-remediation');

// `present` names the control-plane tables the catalogue says exist (none by
// default: an empty answer means "absent", as for every other check here).
async function statementsRun(present = []) {
    const sql = [];
    const db = {
        $executeRawUnsafe: async (s) => { sql.push(String(s).replace(/\s+/g, ' ').trim()); return 0; },
        $queryRawUnsafe: async (q) => (/unnest\(ARRAY\[/.test(String(q)) ? present.map((name) => ({ name })) : []),
    };
    const result = await installProdDriftRemediation(db);
    sql.result = result;
    return sql;
}

// The column as prisma/schema.prisma declares it, read from the schema itself.
function declared(model, field) {
    const schema = require('fs').readFileSync(require('path').join(__dirname, '..', 'prisma', 'schema.prisma'), 'utf8');
    const body = schema.match(new RegExp(`model ${model} \\{([\\s\\S]*?)\\n\\}`))[1];
    return body.split('\n').map((l) => l.trim()).find((l) => l.startsWith(`${field} `));
}

test('User.nativeGhsBalance is created as the schema declares it', async () => {
    expect(declared('User', 'nativeGhsBalance')).toMatch(/Decimal\s+@default\(0(\.0)?\)\s+@db\.Decimal\(20, 8\)/);
    const sql = await statementsRun();
    expect(sql.join('\n')).toContain('ALTER TABLE "User" ADD COLUMN "nativeGhsBalance" DECIMAL(20,8) NOT NULL DEFAULT 0;');
});

test('FraudAssessment gets asset and amountExact, and old rows their exact amount', async () => {
    expect(declared('FraudAssessment', 'asset')).toMatch(/String\s+@default\("USDC"\)\s+@db\.VarChar\(10\)/);
    expect(declared('FraudAssessment', 'amountExact')).toMatch(/Decimal\s+@default\(0\)\s+@db\.Decimal\(30, 8\)/);
    const sql = (await statementsRun()).join('\n');
    expect(sql).toContain(`ALTER TABLE "FraudAssessment" ADD COLUMN "asset" VARCHAR(10) NOT NULL DEFAULT 'USDC';`);
    expect(sql).toContain('ALTER TABLE "FraudAssessment" ADD COLUMN "amountExact" DECIMAL(30,8) NOT NULL DEFAULT 0;');
    expect(sql).toContain('UPDATE "FraudAssessment" SET "amountExact" = "amountUsdc" WHERE "amountExact" = 0 AND "amountUsdc" <> 0');
});

test('BusinessProduct.media (Product Photo Studio) is created as the schema declares it', async () => {
    expect(declared('BusinessProduct', 'media')).toMatch(/^media\s+Json\?$/);
    const sql = (await statementsRun()).join('\n');
    expect(sql).toContain('ALTER TABLE "BusinessProduct" ADD COLUMN "media" JSONB;');
});

test('every boot asks the catalogue before it alters or indexes, so it takes no lock for nothing', async () => {
    const sql = await statementsRun();
    const checked = sql.filter((x) => /nativeGhsBalance|FraudAssessment" ADD|FraudAssessment_asset_createdAt_idx|BusinessProduct" ADD|"dedupKey" TEXT|dedupKey_key"|"stakeBalance" DECIMAL|BusinessOrderItem_(orderId|productId)_idx/.test(x));
    // The filter must find the statements it is about, or this passes on nothing.
    for (const name of [
        '"nativeGhsBalance"', '"FraudAssessment" ADD COLUMN "asset"', '"BusinessProduct" ADD COLUMN "media"',
        '"AzmRewardLog" ADD COLUMN "dedupKey"', '"AzmSpendLog" ADD COLUMN "dedupKey"', '"AzmGift" ADD COLUMN "dedupKey"',
        '"BusinessProfile" ADD COLUMN "stakeBalance"',
        '"AzmRewardLog_userId_source_dedupKey_key"', '"AzmSpendLog_userId_source_dedupKey_key"', '"AzmGift_dedupKey_key"',
        '"BusinessOrderItem_orderId_idx"', '"BusinessOrderItem_productId_idx"',
    ]) {
        expect([name, checked.some((s) => s.includes(name))]).toEqual([name, true]);
    }
    for (const s of checked) {
        expect(s).toMatch(/^DO \$\$ BEGIN IF (NOT EXISTS \(SELECT 1 FROM information_schema\.columns|to_regclass)/);
    }
});

test('the media column is looked up in the catalogue, never added with a bare IF NOT EXISTS', async () => {
    const sql = await statementsRun();
    const media = sql.filter((s) => /"BusinessProduct"[^;]*"media"/.test(s));
    expect(media).toHaveLength(1);
    expect(media[0]).toMatch(/information_schema\.columns WHERE table_schema = current_schema\(\) AND table_name = 'BusinessProduct' AND column_name = 'media'/);
    expect(media[0]).not.toMatch(/IF NOT EXISTS "media"/);
});

// [table, column, the DDL type, the schema's declaration of it]
const BOOT_COLUMNS = [
    ['AzmRewardLog', 'dedupKey', 'TEXT', /^dedupKey\s+String\?$/],
    ['AzmSpendLog', 'dedupKey', 'TEXT', /^dedupKey\s+String\?$/],
    ['AzmGift', 'dedupKey', 'TEXT', /^dedupKey\s+String\?$/],
    ['BusinessProfile', 'stakeBalance', 'DECIMAL(20,8) NOT NULL DEFAULT 0', /^stakeBalance\s+Decimal\s+@default\(0\)\s+@db\.Decimal\(20, 8\)$/],
    ['BusinessProduct', 'media', 'JSONB', /^media\s+Json\?$/],
    ['User', 'nativeGhsBalance', 'DECIMAL(20,8) NOT NULL DEFAULT 0', /Decimal\s+@default\(0(\.0)?\)\s+@db\.Decimal\(20, 8\)/],
];

test.each(BOOT_COLUMNS)('%s.%s is added only after the catalogue says it is missing', async (table, column, type, declaration) => {
    expect(declared(table, column)).toMatch(declaration);
    const sql = await statementsRun();
    const adds = sql.filter((s) => s.includes(`ALTER TABLE "${table}" ADD COLUMN "${column}" ${type};`));
    expect(adds).toHaveLength(1);
    expect(adds[0]).toMatch(/^DO \$\$ BEGIN IF NOT EXISTS \(SELECT 1 FROM information_schema\.columns /);
    expect(adds[0]).toContain(`WHERE table_schema = current_schema() AND table_name = '${table}' AND column_name = '${column}') THEN`);
});

test('no statement adds a column with a bare ADD COLUMN IF NOT EXISTS', async () => {
    const sql = await statementsRun();
    expect(sql.filter((s) => /ADD COLUMN IF NOT EXISTS/i.test(s))).toEqual([]);
});

test.each([
    ['AzmRewardLog_userId_source_dedupKey_key', 'CREATE UNIQUE INDEX', '"AzmRewardLog"("userId", "source", "dedupKey")'],
    ['AzmSpendLog_userId_source_dedupKey_key', 'CREATE UNIQUE INDEX', '"AzmSpendLog"("userId", "source", "dedupKey")'],
    ['AzmGift_dedupKey_key', 'CREATE UNIQUE INDEX', '"AzmGift"("dedupKey")'],
    ['BusinessOrderItem_orderId_idx', 'CREATE INDEX', '"BusinessOrderItem"("orderId")'],
    ['BusinessOrderItem_productId_idx', 'CREATE INDEX', '"BusinessOrderItem"("productId")'],
])('the index %s is built only when to_regclass finds none', async (name, create, on) => {
    const sql = await statementsRun();
    const builds = sql.filter((s) => s.includes(`"${name}"`));
    expect(builds).toHaveLength(1);
    expect(builds[0]).toBe(
        `DO $$ BEGIN IF to_regclass(format('%I.%I', current_schema(), '${name}')) IS NULL THEN `
        + `${create} "${name}" ON ${on}; END IF; END $$;`,
    );
});

test('no statement builds an index with a bare CREATE INDEX IF NOT EXISTS', async () => {
    const sql = await statementsRun();
    // The one exception is the control-plane migration's own indexes, on its own
    // small admin tables. They run only while a control-plane table is missing
    // (see the tests at the end), never at an ordinary boot.
    const controlPlane = new RegExp(`ON "(${CONTROL_PLANE_TABLES.join('|')})"`);
    expect(sql.filter((s) => /CREATE (UNIQUE )?INDEX IF NOT EXISTS/i.test(s) && !controlPlane.test(s))).toEqual([]);
});

test('the new columns come before anything that reads User through Prisma', async () => {
    // Stage 1 runs before stage 2, and the installer runs first in the chain.
    const chain = require('../package.json').scripts.release.split(' && ').map((s) => s.trim());
    const drift = chain.indexOf('node infra/install-prod-drift-remediation.js');
    const susuSeed = chain.indexOf('node infra/seed-susu-foundation.js');
    expect(drift).toBeGreaterThan(-1);
    expect(drift).toBeLessThan(susuSeed);
});

// =============================================================================
// The admin role tables (found missing in production on 1 Dec 2026): every admin
// request checks the admin's role in AdminRoleAssignment and fails closed with
// 503 without it; the control-plane tables back the Team and Control plane pages.
// =============================================================================
describe('AdminRoleAssignment', () => {
    it('is created as the schema declares it, with its unique index', async () => {
        expect(declared('AdminRoleAssignment', 'id')).toMatch(/^id\s+Int\s+@id\s+@default\(autoincrement\(\)\)$/);
        expect(declared('AdminRoleAssignment', 'userId')).toMatch(/^userId\s+Int\s+@unique$/);
        expect(declared('AdminRoleAssignment', 'role')).toMatch(/^role\s+String\s+@db\.VarChar\(30\)/);
        expect(declared('AdminRoleAssignment', 'assignedBy')).toMatch(/^assignedBy\s+Int\?$/);
        expect(declared('AdminRoleAssignment', 'assignedAt')).toMatch(/^assignedAt\s+DateTime\s+@default\(now\(\)\)$/);
        expect(declared('AdminRoleAssignment', 'updatedAt')).toMatch(/^updatedAt\s+DateTime\s+@updatedAt$/);

        const sql = await statementsRun();
        const create = sql.find((s) => s.startsWith('CREATE TABLE IF NOT EXISTS "AdminRoleAssignment"'));
        expect(create).toBe(
            'CREATE TABLE IF NOT EXISTS "AdminRoleAssignment" ( "id" INTEGER GENERATED BY DEFAULT AS IDENTITY NOT NULL, '
            + '"userId" INTEGER NOT NULL, "role" VARCHAR(30) NOT NULL, "assignedBy" INTEGER, '
            + '"assignedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP, "updatedAt" TIMESTAMP(3) NOT NULL, '
            + 'CONSTRAINT "AdminRoleAssignment_pkey" PRIMARY KEY ("id") )',
        );
        const index = sql.filter((s) => s.includes('"AdminRoleAssignment_userId_key"'));
        expect(index).toEqual([
            'DO $$ BEGIN IF to_regclass(format(\'%I.%I\', current_schema(), \'AdminRoleAssignment_userId_key\')) IS NULL THEN '
            + 'CREATE UNIQUE INDEX "AdminRoleAssignment_userId_key" ON "AdminRoleAssignment"("userId"); END IF; END $$;',
        ]);
    });

    it('matches the migration that made it in CI', () => {
        const migration = fs.readFileSync(
            require('path').join(__dirname, '..', 'prisma', 'migrations', '20261009100000_r272_admin_role_assignment', 'migration.sql'), 'utf8',
        ).replace(/--.*\n/g, '').replace(/\s+/g, ' ');
        expect(migration).toContain('"id" INTEGER GENERATED BY DEFAULT AS IDENTITY NOT NULL');
        expect(migration).toContain('"role" VARCHAR(30) NOT NULL');
        expect(migration).toContain('"assignedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP');
        expect(migration).toContain('CREATE UNIQUE INDEX "AdminRoleAssignment_userId_key" ON "AdminRoleAssignment"("userId")');
    });
});

describe('the control-plane tables', () => {
    const migrationTables = () => [...fs.readFileSync(CONTROL_PLANE_MIGRATION, 'utf8')
        .matchAll(/CREATE TABLE IF NOT EXISTS "(\w+)"/g)].map((m) => m[1]);

    it('are exactly the tables of the migration they come from', () => {
        expect([...CONTROL_PLANE_TABLES].sort()).toEqual(migrationTables().sort());
        expect(CONTROL_PLANE_TABLES).toHaveLength(7);
    });

    it('are created from that migration, statement by statement, while any is missing', async () => {
        const sql = await statementsRun([]);
        const expected = statementsFromMigration(CONTROL_PLANE_MIGRATION).map((s) => s.replace(/\s+/g, ' ').trim());
        expect(expected.length).toBeGreaterThan(14);
        for (const statement of expected) expect([statement, sql.includes(statement)]).toEqual([statement, true]);
        // And in the migration's order: a table before the table that points at it.
        const at = (needle) => sql.findIndex((s) => s.startsWith(needle));
        expect(at('CREATE TABLE IF NOT EXISTS "ControlDepartment"')).toBeLessThan(at('CREATE TABLE IF NOT EXISTS "ControlDuty"'));
        expect(at('CREATE TABLE IF NOT EXISTS "StaffProfile"')).toBeLessThan(at('CREATE TABLE IF NOT EXISTS "StaffPermissionGrant"'));
        expect(sql.result.ok).toBe(true);
    });

    it('seed their starting permissions and duties without overwriting a row that exists', async () => {
        const sql = (await statementsRun([])).join('\n');
        for (const key of ['staff.view', 'staff.manage', 'disputes.resolve', 'withdrawals.approve', 'audit.export']) {
            expect(sql).toContain(`('${key}'`);
        }
        for (const key of ['ESCROW_DISPUTES', 'CUSTOMER_SUPPORT', 'FINANCE_OPERATIONS']) expect(sql).toContain(`('${key}'`);
        expect(sql.match(/ON CONFLICT \("key"\) DO NOTHING/g)).toHaveLength(2);
    });

    it('are left alone once they all exist, so a boot never re-seeds what an admin changed', async () => {
        const sql = await statementsRun(CONTROL_PLANE_TABLES);
        expect(sql.filter((s) => /Control(Department|Permission|Duty)|Staff(Profile|PermissionGrant|DutyAssignment|ActivityEvent)/.test(s))).toEqual([]);
        expect(sql.some((s) => s.includes('INSERT INTO "ControlPermission"'))).toBe(false);
        expect(sql.result.ok).toBe(true);
    });

    it('are completed when only some exist (every statement tolerates what is there)', async () => {
        const sql = await statementsRun(['ControlDepartment', 'ControlPermission']);
        expect(sql.some((s) => s.startsWith('CREATE TABLE IF NOT EXISTS "StaffProfile"'))).toBe(true);
        expect(sql.result.ok).toBe(true);
    });

    it('ask the catalogue by name, in the current schema', async () => {
        const asked = [];
        const db = {
            $executeRawUnsafe: async () => 0,
            $queryRawUnsafe: async (q) => { asked.push(String(q).replace(/\s+/g, ' ')); return []; },
        };
        await installProdDriftRemediation(db);
        const q = asked.find((x) => /unnest\(ARRAY\[/.test(x));
        expect(q).toContain("to_regclass(format('%I.%I', current_schema(), t.name)) IS NOT NULL");
        for (const t of CONTROL_PLANE_TABLES) expect(q).toContain(`'${t}'`);
    });

    it('a failed statement fails the installer, so the release stops there', async () => {
        const db = {
            $executeRawUnsafe: async (s) => { if (String(s).includes('"StaffProfile"')) throw new Error('boom'); return 0; },
            $queryRawUnsafe: async () => [],
        };
        const errors = jest.spyOn(console, 'error').mockImplementation(() => {});
        const result = await installProdDriftRemediation(db);
        errors.mockRestore();
        expect(result.ok).toBe(false);
        expect(result.stage1).toBe(false);
    });

    it('a failed catalogue read fails it too, rather than skipping the tables', async () => {
        const db = {
            $executeRawUnsafe: async () => 0,
            $queryRawUnsafe: async (q) => { if (/unnest\(ARRAY\[/.test(String(q))) throw new Error('catalogue down'); return []; },
        };
        const errors = jest.spyOn(console, 'error').mockImplementation(() => {});
        const result = await installProdDriftRemediation(db);
        errors.mockRestore();
        expect(result.ok).toBe(false);
    });
});
