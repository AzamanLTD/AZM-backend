// Driver for __tests__/fuel-category-ddl.pglite.test.js. Runs in its own Node
// process because PGlite loads its engine with a dynamic import that Jest's
// module sandbox refuses without --experimental-vm-modules. Builds the
// BusinessCategory enum as production has it (no FUEL), applies the installer's
// statements, and prints what it saw as one JSON object. Never touches a real
// database: PGlite is Postgres in memory.
'use strict';
const { PGlite } = require('@electric-sql/pglite');
const { FUEL_CATEGORY_DDL } = require('../infra/lib/fuelCategoryDdl');
const availability = require('../services/businessCategoryAvailability');

const OLD_VALUES = ['FREELANCE_SERVICES', 'RETAIL', 'FOOD_BEVERAGE', 'TECHNOLOGY', 'REAL_ESTATE', 'EDUCATION',
    'HEALTH_WELLNESS', 'ENTERTAINMENT', 'LOGISTICS', 'FINANCIAL_SERVICES', 'OTHER', 'HOSPITALITY'];

(async () => {
    const db = new PGlite();
    const labels = async () => (await db.query(
        `SELECT e.enumlabel FROM pg_enum e JOIN pg_type t ON t.oid = e.enumtypid
          WHERE t.typname = 'BusinessCategory' ORDER BY e.enumsortorder`)).rows.map((r) => r.enumlabel);
    // The slice of the Prisma client the probe uses: a tagged-template $queryRaw.
    const prismaLike = {
        $queryRaw: async (strings, ...values) => {
            const text = strings.reduce((acc, s, i) => acc + s + (i < values.length ? `$${i + 1}` : ''), '');
            return (await db.query(text, values)).rows;
        },
    };
    const out = {};

    await db.exec(`CREATE TYPE "BusinessCategory" AS ENUM (${OLD_VALUES.map((v) => `'${v}'`).join(', ')});
        CREATE TABLE "BusinessProfile" (id serial PRIMARY KEY, category "BusinessCategory" NOT NULL DEFAULT 'OTHER',
          "offeredCategories" "BusinessCategory"[] NOT NULL DEFAULT ARRAY[]::"BusinessCategory"[]);
        INSERT INTO "BusinessProfile" (category, "offeredCategories")
          VALUES ('REAL_ESTATE', ARRAY['HOSPITALITY']::"BusinessCategory"[]), ('RETAIL', DEFAULT);`);

    out.labelsBefore = await labels();
    out.probeBefore = await availability.isCategoryAvailable(prismaLike, 'FUEL');
    try {
        await db.query(`INSERT INTO "BusinessProfile" (category) VALUES ('FUEL')`);
        out.insertBefore = 'accepted';
    } catch (e) { out.insertBefore = String(e.message); }

    for (const s of FUEL_CATEGORY_DDL) await db.exec(s); // each statement on its own, no transaction
    out.labelsAfter = await labels();
    out.rowsAfter = (await db.query(`SELECT category, "offeredCategories"::text AS offered FROM "BusinessProfile" ORDER BY id`)).rows;
    await db.query(`INSERT INTO "BusinessProfile" (category) VALUES ('FUEL')`);
    availability.resetCategoryAvailabilityForTests();
    out.probeAfter = await availability.isCategoryAvailable(prismaLike, 'FUEL');

    for (const s of FUEL_CATEGORY_DDL) await db.exec(s); // second run
    out.labelsAfterSecondRun = await labels();
    await db.close();
    process.stdout.write(`RESULT ${JSON.stringify(out)}\n`);
})().catch((e) => { process.stderr.write(`${e.stack}\n`); process.exit(1); });
