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

test('User.nativeGhsBalance is created as the schema declares it', async () => {
    const sql = await statementsRun();
    expect(sql).toContain('ALTER TABLE "User" ADD COLUMN IF NOT EXISTS "nativeGhsBalance" DECIMAL(20,8) NOT NULL DEFAULT 0');
});

test('FraudAssessment gets asset and amountExact, and old rows their exact amount', async () => {
    const sql = await statementsRun();
    const add = sql.find((s) => s.startsWith('ALTER TABLE "FraudAssessment"'));
    expect(add).toMatch(/ADD COLUMN IF NOT EXISTS "asset" VARCHAR\(10\) NOT NULL DEFAULT 'USDC'/);
    expect(add).toMatch(/ADD COLUMN IF NOT EXISTS "amountExact" DECIMAL\(30,8\) NOT NULL DEFAULT 0/);
    expect(sql).toContain('UPDATE "FraudAssessment" SET "amountExact" = "amountUsdc" WHERE "amountExact" = 0 AND "amountUsdc" <> 0');
});

test('the new columns come before anything that reads User through Prisma', async () => {
    // Stage 1 runs before stage 2, and the installer runs first in the chain.
    const chain = require('../package.json').scripts.release.split(' && ').map((s) => s.trim());
    const drift = chain.indexOf('node infra/install-prod-drift-remediation.js');
    const susuSeed = chain.indexOf('node infra/seed-susu-foundation.js');
    expect(drift).toBeGreaterThan(-1);
    expect(drift).toBeLessThan(susuSeed);
});
