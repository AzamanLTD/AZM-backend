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
const { installProdDriftRemediation } = require('../infra/install-prod-drift-remediation');

async function statementsRun() {
    const sql = [];
    const db = {
        $executeRawUnsafe: async (s) => { sql.push(String(s).replace(/\s+/g, ' ').trim()); return 0; },
        $queryRawUnsafe: async () => [],
    };
    await installProdDriftRemediation(db);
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
    const checked = sql.filter((x) => /nativeGhsBalance|FraudAssessment" ADD|FraudAssessment_asset_createdAt_idx|BusinessProduct" ADD/.test(x));
    // The filter must find the statements it is about, or this passes on nothing.
    for (const name of ['"nativeGhsBalance"', '"FraudAssessment" ADD COLUMN "asset"', '"BusinessProduct" ADD COLUMN "media"']) {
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

test('the new columns come before anything that reads User through Prisma', async () => {
    // Stage 1 runs before stage 2, and the installer runs first in the chain.
    const chain = require('../package.json').scripts.release.split(' && ').map((s) => s.trim());
    const drift = chain.indexOf('node infra/install-prod-drift-remediation.js');
    const susuSeed = chain.indexOf('node infra/seed-susu-foundation.js');
    expect(drift).toBeGreaterThan(-1);
    expect(drift).toBeLessThan(susuSeed);
});
