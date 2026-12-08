/**
 * Release-path proof for the two money installers, on a CLEAN DISPOSABLE DATABASE.
 *
 * WHY THIS SUITE EXISTS: in this repository production DDL is deployed ONLY by the
 * overlay installers run from `npm run release`; `prisma db push` is a dev/test
 * path and creates NO CHECK constraints. A suite that merely asserts "the Prisma
 * client can create a row" therefore proves nothing about production.
 *
 * This suite builds a brand-new empty database, gives it the PRE-OVERLAY shape
 * production actually has (a legacy BusinessOrder with a NOT NULL amountUsdc and
 * no currency column at all, and NO money-settings revision table), then runs the
 * shipped installers as child processes — the same commands the release chain
 * runs — and proves what they add, that the constraints bite, and that a re-run
 * is a no-op.
 *
 * It deliberately does NOT use `prisma db push` to build the database: that would
 * create the very columns and tables under test and hide the gap this suite is
 * meant to catch.
 */
const { execFileSync } = require('child_process');
const { Prisma } = require('@prisma/client');
const path = require('path');

const BASE = process.env.TEST_DATABASE_URL;
const hasDb = !!BASE;
if (!hasDb) console.warn('[release-overlays] TEST_DATABASE_URL not set — skipping.');

const DB = `azm_release_overlay_${process.pid}_${Date.now()}`;
const ROOT = path.join(__dirname, '..');

// A disposable database of our own means one code path: one server. We cannot
// CREATE DATABASE inside the database under test, so the admin connection strips
// the pathname and points at the maintenance database.
function baseUrl() {
    const u = new URL(BASE);
    return u;
}
function urlFor(db) {
    const u = baseUrl();
    u.pathname = `/${db}`;
    u.search = '';
    return u.toString();
}
const el = (name) => `"${name}"`;

const run = hasDb ? describe : describe.skip;

run('money installers on a clean disposable database (the release path)', () => {
    const { PrismaClient } = require('@prisma/client');
    let adminPg;
    let db;
    let runtime;
    const ROLE = 'azm_release_runtime';
    const RPW = 'release-runtime-pw';
    const urlForRole = (role, password) => {
        const u = baseUrl();
        u.username = role;
        u.password = password;
        u.pathname = `/${DB}`;
        u.search = '';
        return u.toString();
    };

    const psql = async (sql) => db.$executeRawUnsafe(sql);

    const runInstaller = (script) => execFileSync(process.execPath, [path.join('infra', script)], {
        cwd: ROOT,
        env: { ...process.env, DATABASE_URL: urlFor(DB) },
        stdio: 'pipe',
    });

    const constraintNames = async (table) => {
        const rows = await db.$queryRawUnsafe(
            `SELECT conname FROM pg_constraint WHERE conrelid = '"${table}"'::regclass AND contype = 'c' ORDER BY 1`
        );
        return rows.map((r) => r.conname);
    };

    beforeAll(async () => {
        adminPg = new PrismaClient({ datasources: { db: { url: urlFor('postgres') } } });
        await adminPg.$executeRawUnsafe(`DROP DATABASE IF EXISTS ${el(DB)} WITH (FORCE)`);
        await adminPg.$executeRawUnsafe(`CREATE DATABASE ${el(DB)}`);
        db = new PrismaClient({ datasources: { db: { url: urlFor(DB) } } });

        // Pre-overlay production shape: no currency, no amountGhs, amountUsdc NOT
        // NULL. This is what the historical db-push path left behind.
        await psql(`CREATE TABLE "BusinessOrder" (
            "id" TEXT PRIMARY KEY,
            "businessProfileId" TEXT NOT NULL,
            "customerId" TEXT NOT NULL,
            "orderRef" TEXT NOT NULL UNIQUE,
            "title" TEXT NOT NULL,
            "amountUsdc" DECIMAL(20,8) NOT NULL,
            "status" TEXT,
            "idempotencyKey" TEXT,
            "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP
        )`);
        // A legacy order written before the currency contract existed.
        await psql(`INSERT INTO "BusinessOrder" ("id","businessProfileId","customerId","orderRef","title","amountUsdc","status")
            VALUES ('legacy-1','biz-1','cust-1','REF-1','Jollof',12.50000000,'PAID')`);

        // Its lines, in the shape infra/install-prod-drift-remediation.js gives
        // production: USDC unit price and line total, both NOT NULL, and no cedi
        // columns at all.
        await psql(`CREATE TABLE "BusinessOrderItem" (
            "id" TEXT PRIMARY KEY,
            "orderId" TEXT NOT NULL,
            "productId" TEXT NOT NULL,
            "name" VARCHAR(200) NOT NULL,
            "unitPrice" DECIMAL(20,8) NOT NULL,
            "quantity" INTEGER NOT NULL DEFAULT 1,
            "lineTotal" DECIMAL(20,8) NOT NULL
        )`);
        await psql(`INSERT INTO "BusinessOrderItem" ("id","orderId","productId","name","unitPrice","quantity","lineTotal")
            VALUES ('line-legacy-1','legacy-1','prod-1','Jollof',6.25000000,2,12.50000000)`);
        // A line of zero, written before any quantity check: the release must
        // not fail on it, and must not pretend it validated it either.
        await psql(`INSERT INTO "BusinessOrderItem" ("id","orderId","productId","name","unitPrice","quantity","lineTotal")
            VALUES ('line-legacy-zero','legacy-1','prod-1','Jollof',6.25000000,0,0)`);

        // The settings row and the tax presets, as the release finds them: no
        // till switch and no preset currency yet.
        await psql(`CREATE TABLE "GlobalSettings" ("id" INTEGER PRIMARY KEY)`);
        await psql(`INSERT INTO "GlobalSettings" ("id") VALUES (1)`);
        // The escrow as production has it before the cedi escrow contract:
        // USDC amount and fee NOT NULL, no currency, no cedi columns. A
        // legacy USDC escrow must pass the new CHECKs untouched.
        await psql(`CREATE TABLE "SmartEscrow" (
            "id" TEXT PRIMARY KEY,
            "ticketId" TEXT NOT NULL UNIQUE,
            "payerId" INTEGER NOT NULL,
            "payeeId" INTEGER NOT NULL,
            "amountUsdc" DECIMAL(20,8) NOT NULL,
            "feeUsdc" DECIMAL(20,8) NOT NULL DEFAULT 0,
            "status" TEXT NOT NULL DEFAULT 'DRAFT'
        )`);
        await psql(`INSERT INTO "SmartEscrow" ("id","ticketId","payerId","payeeId","amountUsdc","feeUsdc","status")
            VALUES ('escrow-legacy-1','TCK-1',1,2,12.50000000,0.12500000,'FUNDED')`);
        await psql(`CREATE TABLE "BusinessTaxPreset" (
            "id" TEXT PRIMARY KEY,
            "businessProfileId" TEXT NOT NULL,
            "name" VARCHAR(100) NOT NULL,
            "type" TEXT NOT NULL,
            "value" DECIMAL(10,4) NOT NULL,
            "isDefault" BOOLEAN NOT NULL DEFAULT false
        )`);
        await psql(`INSERT INTO "BusinessTaxPreset" ("id","businessProfileId","name","type","value","isDefault")
            VALUES ('preset-legacy','biz-1','Levy','FLAT',2,true)`);

        // AdminMoneySettingRevision is deliberately NOT created: the #404 gap was a
        // Prisma model with nothing in production to back it.

        // A restricted RUNTIME identity, holding ordinary DML rights including
        // TRUNCATE, proves the append-only guard is the trigger and not merely a
        // missing privilege. Note it must NOT be the table owner: the owner keeps
        // administrative capability by design (see the installer's boundary note).
        await db.$executeRawUnsafe(`DROP ROLE IF EXISTS ${ROLE}`);
        await db.$executeRawUnsafe(`CREATE ROLE ${ROLE} LOGIN PASSWORD '${RPW}' NOSUPERUSER NOCREATEDB NOCREATEROLE`);
        await db.$executeRawUnsafe(`GRANT USAGE ON SCHEMA public TO ${ROLE}`);
        runtime = new PrismaClient({ datasources: { db: { url: urlForRole(ROLE, RPW) } } });
    }, 60000);

    afterAll(async () => {
        await runtime?.$disconnect().catch(() => {});
        await db?.$disconnect().catch(() => {});
        if (adminPg) {
            await adminPg.$executeRawUnsafe(`DROP DATABASE IF EXISTS ${el(DB)} WITH (FORCE)`).catch(() => {});
            await adminPg.$disconnect().catch(() => {});
        }
    }, 60000);

    describe('before the release installers run', () => {
        test('the legacy order table has no currency representation and a NOT NULL USDC amount', async () => {
            const cols = await db.$queryRawUnsafe(
                `SELECT column_name, is_nullable FROM information_schema.columns
                 WHERE table_name = 'BusinessOrder' AND column_name IN ('currency','amountGhs','amountUsdc')`
            );
            const byName = Object.fromEntries(cols.map((c) => [c.column_name, c.is_nullable]));
            expect(byName.currency).toBeUndefined();
            expect(byName.amountGhs).toBeUndefined();
            expect(byName.amountUsdc).toBe('NO');
        });

        test('the legacy order-line table has no cedi columns and NOT NULL USDC money', async () => {
            const cols = await db.$queryRawUnsafe(
                `SELECT column_name, is_nullable FROM information_schema.columns
                 WHERE table_name = 'BusinessOrderItem'
                   AND column_name IN ('unitPrice','lineTotal','unitPriceGhs','lineTotalGhs')`
            );
            const byName = Object.fromEntries(cols.map((c) => [c.column_name, c.is_nullable]));
            expect(byName).toEqual({ unitPrice: 'NO', lineTotal: 'NO' });
        });

        test('the money-settings revision table does not exist at all', async () => {
            const rows = await db.$queryRawUnsafe(
                `SELECT to_regclass('"AdminMoneySettingRevision"')::text AS t`
            );
            expect(rows[0].t).toBeNull();
        });
    });

    describe('after the release installers run', () => {
        beforeAll(async () => {
            runInstaller('install-business-currency-overlay.js');
            runInstaller('install-admin-money-settings-overlay.js');
            // Rights are granted only once the tables exist.
            await db.$executeRawUnsafe(`GRANT SELECT, INSERT, UPDATE, DELETE, TRUNCATE ON "AdminMoneySettingRevision" TO ${ROLE}`);
        }, 120000);

        test('the currency columns are added with the declared precision', async () => {
            const cols = await db.$queryRawUnsafe(
                `SELECT column_name, data_type, character_maximum_length, numeric_precision, numeric_scale, is_nullable
                 FROM information_schema.columns
                 WHERE table_name = 'BusinessOrder' AND column_name IN ('currency','amountGhs')`
            );
            const byName = Object.fromEntries(cols.map((c) => [c.column_name, c]));
            expect(byName.currency.character_maximum_length).toBe(8);
            expect(byName.amountGhs.numeric_precision).toBe(20);
            expect(byName.amountGhs.numeric_scale).toBe(2);
            expect(byName.amountGhs.is_nullable).toBe('YES');
        });

        test('the legacy NOT NULL on amountUsdc is relaxed for GHS-only orders', async () => {
            const [col] = await db.$queryRawUnsafe(
                `SELECT is_nullable FROM information_schema.columns
                 WHERE table_name = 'BusinessOrder' AND column_name = 'amountUsdc'`
            );
            expect(col.is_nullable).toBe('YES');
        });

        test('exactly the three contract CHECKs are installed by the shared SQL file', async () => {
            expect(await constraintNames('BusinessOrder')).toEqual([
                'ck_businessorder_amount_present',
                'ck_businessorder_currency_allowed',
                'ck_businessorder_currency_shape',
            ]);
        });

        test('the legacy row survives untouched and is not relabelled as native GHS', async () => {
            const [row] = await db.$queryRawUnsafe(
                `SELECT "currency", "amountGhs", "amountUsdc" FROM "BusinessOrder" WHERE id = 'legacy-1'`
            );
            expect(row.currency).toBeNull();
            expect(row.amountGhs).toBeNull();
            // Prisma renders the canonical Decimal (12.5); psql would print
            // 12.50000000 for the same value. Compare the value, not the padding.
            expect(new Prisma.Decimal(row.amountUsdc).equals(12.5)).toBe(true);
        });

        test('a native GHS order needs no USDC amount at all', async () => {
            await psql(`INSERT INTO "BusinessOrder" ("id","businessProfileId","customerId","orderRef","title","currency","amountGhs")
                VALUES ('ghs-1','biz-1','cust-1','REF-GHS-1','Waakye','GHS',25.00)`);
            const [row] = await db.$queryRawUnsafe(
                `SELECT "amountUsdc","amountGhs" FROM "BusinessOrder" WHERE id = 'ghs-1'`
            );
            expect(row.amountUsdc).toBeNull();
            expect(new Prisma.Decimal(row.amountGhs).equals(25)).toBe(true);
        });

        test('cedis can never be written into the USDC column or vice versa', async () => {
            // GHS-tagged row carrying a USDC amount.
            await expect(psql(`INSERT INTO "BusinessOrder" ("id","businessProfileId","customerId","orderRef","title","currency","amountUsdc")
                VALUES ('bad-1','biz-1','cust-1','REF-BAD-1','x','GHS',10)`)).rejects.toThrow(/ck_businessorder_currency_shape/);
            // Untagged row carrying a GHS amount.
            await expect(psql(`INSERT INTO "BusinessOrder" ("id","businessProfileId","customerId","orderRef","title","amountGhs")
                VALUES ('bad-2','biz-1','cust-1','REF-BAD-2','x',10)`)).rejects.toThrow(/ck_businessorder_currency_shape/);
            // Both amounts at once.
            await expect(psql(`INSERT INTO "BusinessOrder" ("id","businessProfileId","customerId","orderRef","title","currency","amountUsdc","amountGhs")
                VALUES ('bad-3','biz-1','cust-1','REF-BAD-3','x','GHS',10,10)`)).rejects.toThrow(/ck_businessorder_currency_shape/);
            // No money at all.
            await expect(psql(`INSERT INTO "BusinessOrder" ("id","businessProfileId","customerId","orderRef","title")
                VALUES ('bad-4','biz-1','cust-1','REF-BAD-4','x')`)).rejects.toThrow(/ck_businessorder_amount_present/);
            // A currency the platform cannot settle.
            await expect(psql(`INSERT INTO "BusinessOrder" ("id","businessProfileId","customerId","orderRef","title","currency","amountUsdc")
                VALUES ('bad-5','biz-1','cust-1','REF-BAD-5','x','USD',10)`)).rejects.toThrow(/ck_businessorder_currency_allowed/);
        });

        test('a USDC order is still expressible, tagged explicitly', async () => {
            await psql(`INSERT INTO "BusinessOrder" ("id","businessProfileId","customerId","orderRef","title","currency","amountUsdc")
                VALUES ('usdc-1','biz-1','cust-1','REF-USDC-1','x','USDC',10.00000000)`);
            const [row] = await db.$queryRawUnsafe(
                `SELECT "amountGhs" FROM "BusinessOrder" WHERE id = 'usdc-1'`
            );
            expect(row.amountGhs).toBeNull();
        });
    });

    // The same installer carries the order's LINES into the contract
    // (prisma/sql/2026-11-28-business-order-item-currency-contract.sql).
    describe('the order-line currency contract the same installer adds', () => {
        const insertLine = (id, columns, values) => psql(
            `INSERT INTO "BusinessOrderItem" ("id","orderId","productId","name","quantity",${columns})
             VALUES ('${id}','ghs-1','prod-1','Waakye',2,${values})`
        );

        test('the cedi line columns are added at exact pesewa precision and the USDC ones admit NULL', async () => {
            const cols = await db.$queryRawUnsafe(
                `SELECT column_name, numeric_precision, numeric_scale, is_nullable
                 FROM information_schema.columns
                 WHERE table_name = 'BusinessOrderItem'
                   AND column_name IN ('unitPrice','lineTotal','unitPriceGhs','lineTotalGhs')`
            );
            const byName = Object.fromEntries(cols.map((c) => [c.column_name, c]));
            for (const name of ['unitPriceGhs', 'lineTotalGhs']) {
                expect(byName[name].numeric_precision).toBe(20);
                expect(byName[name].numeric_scale).toBe(2);
                expect(byName[name].is_nullable).toBe('YES');
            }
            // A cedi line carries no USDC price, so these can no longer be NOT NULL.
            expect(byName.unitPrice.is_nullable).toBe('YES');
            expect(byName.lineTotal.is_nullable).toBe('YES');
        });

        test('the two line CHECKs of the shared SQL file are installed, and the quantity CHECK beside them', async () => {
            expect(await constraintNames('BusinessOrderItem')).toEqual([
                'ck_businessorderitem_currency_shape',
                'ck_businessorderitem_ghs_line_exact',
                'ck_businessorderitem_quantity_positive',
            ]);
        });

        test('the legacy line survives untouched and is not relabelled as cedis', async () => {
            const [row] = await db.$queryRawUnsafe(
                `SELECT "unitPrice", "lineTotal", "unitPriceGhs", "lineTotalGhs" FROM "BusinessOrderItem" WHERE id = 'line-legacy-1'`
            );
            expect(new Prisma.Decimal(row.unitPrice).equals(6.25)).toBe(true);
            expect(new Prisma.Decimal(row.lineTotal).equals(12.5)).toBe(true);
            expect(row.unitPriceGhs).toBeNull();
            expect(row.lineTotalGhs).toBeNull();
        });

        test('a cedi line needs no USDC price at all', async () => {
            await insertLine('line-ghs-1', '"unitPriceGhs","lineTotalGhs"', '12.35, 24.70');
            const [row] = await db.$queryRawUnsafe(
                `SELECT "unitPrice", "lineTotal", "unitPriceGhs"::text AS unit, "lineTotalGhs"::text AS total
                 FROM "BusinessOrderItem" WHERE id = 'line-ghs-1'`
            );
            expect(row).toEqual({ unitPrice: null, lineTotal: null, unit: '12.35', total: '24.70' });
        });

        test('a line can never carry both currencies, neither, or half of one', async () => {
            // Cedi numbers in the USDC columns as well as the cedi ones.
            await expect(insertLine('line-bad-1', '"unitPrice","lineTotal","unitPriceGhs","lineTotalGhs"', '12.35, 24.70, 12.35, 24.70'))
                .rejects.toThrow(/ck_businessorderitem_currency_shape/);
            // No money at all.
            await expect(psql(`INSERT INTO "BusinessOrderItem" ("id","orderId","productId","name","quantity")
                VALUES ('line-bad-2','ghs-1','prod-1','x',1)`)).rejects.toThrow(/ck_businessorderitem_currency_shape/);
            // Half a cedi line.
            await expect(insertLine('line-bad-3', '"unitPriceGhs"', '12.35'))
                .rejects.toThrow(/ck_businessorderitem_currency_shape/);
            // Half a USDC line.
            await expect(insertLine('line-bad-4', '"unitPrice"', '12.35'))
                .rejects.toThrow(/ck_businessorderitem_currency_shape/);
        });

        test('a cedi line must multiply out and cost something', async () => {
            await expect(insertLine('line-bad-5', '"unitPriceGhs","lineTotalGhs"', '12.35, 24.00'))
                .rejects.toThrow(/ck_businessorderitem_ghs_line_exact/);
            await expect(insertLine('line-bad-6', '"unitPriceGhs","lineTotalGhs"', '0, 0'))
                .rejects.toThrow(/ck_businessorderitem_ghs_line_exact/);
        });

        test('a USDC line is still expressible exactly as before', async () => {
            await insertLine('line-usdc-1', '"unitPrice","lineTotal"', '5.00000000, 10.00000000');
            const [row] = await db.$queryRawUnsafe(
                `SELECT "unitPriceGhs", "lineTotalGhs" FROM "BusinessOrderItem" WHERE id = 'line-usdc-1'`
            );
            expect(row).toEqual({ unitPriceGhs: null, lineTotalGhs: null });
        });
    });

    // The same installer carries the till's own schema: the switch, walk-in
    // sales with no customer and their exactly-once key, positive line
    // quantities, and the currency of a flat tax preset.
    describe("the till's schema the same installer adds", () => {
        const order = (id, { business = 'biz-1', customer = null, key = null } = {}) => psql(
            `INSERT INTO "BusinessOrder" ("id","businessProfileId","customerId","orderRef","title","currency","amountGhs","idempotencyKey")
             VALUES ('${id}','${business}',${customer === null ? 'NULL' : `'${customer}'`},'REF-${id}','POS Sale (CASH)','GHS',12.35,${key === null ? 'NULL' : `'${key}'`})`
        );

        test('the till switch is installed off', async () => {
            const [col] = await db.$queryRawUnsafe(
                `SELECT data_type, is_nullable, column_default FROM information_schema.columns
                 WHERE table_name = 'GlobalSettings' AND column_name = 'posCashTillEnabled'`
            );
            expect(col).toEqual({ data_type: 'boolean', is_nullable: 'NO', column_default: 'false' });
            const [row] = await db.$queryRawUnsafe(`SELECT "posCashTillEnabled" AS open FROM "GlobalSettings" WHERE id = 1`);
            expect(row.open).toBe(false);
        });

        test('a walk-in sale may have no customer', async () => {
            const [col] = await db.$queryRawUnsafe(
                `SELECT is_nullable FROM information_schema.columns WHERE table_name = 'BusinessOrder' AND column_name = 'customerId'`
            );
            expect(col.is_nullable).toBe('YES');
            await order('walk-in-1', { key: 'till-key-1' });
        });

        test('one walk-in sale per business and key: the database refuses a second', async () => {
            // Postgres names the columns of the index that refused it, not the index:
            // these two are the walk-in index's (a sale with a customer is keyed on three).
            await expect(order('walk-in-dup', { key: 'till-key-1' }))
                .rejects.toThrow(/23505[\s\S]*\(\\?"businessProfileId\\?", \\?"idempotencyKey\\?"\)=\(biz-1, till-key-1\) already exists/);
            // Another business may use the same key; so may a sale with a customer
            // (the scoped unique covers those); keyless sales are not limited.
            await order('walk-in-other-biz', { business: 'biz-2', key: 'till-key-1' });
            await order('with-customer', { customer: 'cust-1', key: 'till-key-1' });
            await order('keyless-1');
            await order('keyless-2');
        });

        test('a line must sell at least one; old rows that do not leave the check in force but unvalidated', async () => {
            const [check] = await db.$queryRawUnsafe(
                `SELECT convalidated FROM pg_constraint WHERE conname = 'ck_businessorderitem_quantity_positive'`
            );
            // line-legacy-zero was there first: the release did not fail on it.
            expect(check.convalidated).toBe(false);
            await expect(psql(`INSERT INTO "BusinessOrderItem" ("id","orderId","productId","name","unitPrice","quantity","lineTotal")
                VALUES ('line-bad-qty','legacy-1','prod-1','x',1,0,0)`)).rejects.toThrow(/ck_businessorderitem_quantity_positive/);
            await expect(psql(`INSERT INTO "BusinessOrderItem" ("id","orderId","productId","name","unitPrice","quantity","lineTotal")
                VALUES ('line-bad-qty-2','legacy-1','prod-1','x',1,-2,-2)`)).rejects.toThrow(/ck_businessorderitem_quantity_positive/);
        });

        test('a tax preset can state the currency of a flat amount, and only GHS or USDC', async () => {
            const [col] = await db.$queryRawUnsafe(
                `SELECT character_maximum_length, is_nullable FROM information_schema.columns
                 WHERE table_name = 'BusinessTaxPreset' AND column_name = 'currency'`
            );
            expect(col).toEqual({ character_maximum_length: 8, is_nullable: 'YES' });
            // The preset that was there keeps no currency: not stated, never assumed.
            const [legacy] = await db.$queryRawUnsafe(`SELECT "currency" FROM "BusinessTaxPreset" WHERE id = 'preset-legacy'`);
            expect(legacy.currency).toBeNull();
            await psql(`UPDATE "BusinessTaxPreset" SET "currency" = 'GHS' WHERE id = 'preset-legacy'`);
            await expect(psql(`UPDATE "BusinessTaxPreset" SET "currency" = 'EUR' WHERE id = 'preset-legacy'`))
                .rejects.toThrow(/ck_businesstaxpreset_currency_allowed/);
        });
    });

    describe('the money-settings revision log the installer creates', () => {
        test('the table, both indexes and the append-only trigger exist', async () => {
            const [t] = await db.$queryRawUnsafe(
                `SELECT to_regclass('"AdminMoneySettingRevision"')::text AS t`
            );
            expect(t.t).toBe('"AdminMoneySettingRevision"');
            const idx = await db.$queryRawUnsafe(
                `SELECT indexname FROM pg_indexes WHERE tablename = 'AdminMoneySettingRevision' ORDER BY 1`
            );
            expect(idx.map((r) => r.indexname)).toEqual(expect.arrayContaining([
                'AdminMoneySettingRevision_key_effectiveAt_createdAt_idx',
                'AdminMoneySettingRevision_createdAt_idx',
            ]));
            const [trg] = await db.$queryRawUnsafe(
                `SELECT tgname FROM pg_trigger WHERE tgname = 'admin_money_setting_revision_no_update'`
            );
            expect(trg.tgname).toBe('admin_money_setting_revision_no_update');
        });

        test('an integer revision is accepted and a GHS revision is stored as exact text', async () => {
            await psql(`INSERT INTO "AdminMoneySettingRevision" ("id","key","kind","valueInt","effectiveAt","adminId","reason")
                VALUES ('rev-int','payout.ttlSeconds','int',900,'2026-01-01T00:00:00Z',1,'initial')`);
            await psql(`INSERT INTO "AdminMoneySettingRevision" ("id","key","kind","valueText","effectiveAt","adminId","reason")
                VALUES ('rev-ghs','payout.minGhs','ghs','25.01','2026-01-01T00:00:00Z',1,'initial')`);
            const [row] = await db.$queryRawUnsafe(
                `SELECT "valueText" FROM "AdminMoneySettingRevision" WHERE id = 'rev-ghs'`
            );
            expect(row.valueText).toBe('25.01');
        });

        test('a row can never carry two value representations at once', async () => {
            await expect(psql(`INSERT INTO "AdminMoneySettingRevision" ("id","key","kind","valueInt","valueText","effectiveAt","adminId","reason")
                VALUES ('rev-both','x','int',1,'1.00','2026-01-01T00:00:00Z',1,'bad')`))
                .rejects.toThrow(/admin_money_setting_value_carrier_check/);
        });

        test('a GHS setting must already be canonical 2dp, because Postgres would silently round it', async () => {
            await expect(psql(`INSERT INTO "AdminMoneySettingRevision" ("id","key","kind","valueText","effectiveAt","adminId","reason")
                VALUES ('rev-sub','x','ghs','25.005','2026-01-01T00:00:00Z',1,'bad')`))
                .rejects.toThrow(/admin_money_setting_ghs_canonical_check/);
        });

        test('an existing revision cannot be rewritten in place', async () => {
            // Through the RUNTIME identity: the owner keeps administrative
            // capability by design, so the owner's own connection is not the
            // identity this invariant is about.
            await expect(runtime.$executeRawUnsafe(`UPDATE "AdminMoneySettingRevision" SET "valueInt" = 3600 WHERE id = 'rev-int'`))
                .rejects.toThrow(/append-only/);
            // The correction path is a new revision, and the history is still there.
            await psql(`INSERT INTO "AdminMoneySettingRevision" ("id","key","kind","valueInt","effectiveAt","adminId","reason")
                VALUES ('rev-int-2','payout.ttlSeconds','int',3600,'2026-02-01T00:00:00Z',1,'correction')`);
            const rows = await db.$queryRawUnsafe(
                `SELECT "valueInt" FROM "AdminMoneySettingRevision" WHERE "key" = 'payout.ttlSeconds' ORDER BY "effectiveAt"`
            );
            expect(rows.map((r) => r.valueInt)).toEqual([900, 3600]);
        });
    });

    describe('re-running the release chain', () => {
        const checks = async () => Object.fromEntries((await db.$queryRawUnsafe(
            `SELECT conname, oid::text AS oid, convalidated FROM pg_constraint
             WHERE conrelid IN ('"BusinessOrder"'::regclass, '"BusinessOrderItem"'::regclass, '"BusinessTaxPreset"'::regclass) AND contype = 'c'`
        )).map((c) => [c.conname, c]));

        test('both installers are no-ops on a database where they already ran', async () => {
            // The old zero line is corrected, so this run can validate the check.
            await psql(`UPDATE "BusinessOrderItem" SET "quantity" = 1, "lineTotal" = 6.25 WHERE id = 'line-legacy-zero'`);
            const before = await checks();

            expect(() => runInstaller('install-business-currency-overlay.js')).not.toThrow();
            expect(() => runInstaller('install-admin-money-settings-overlay.js')).not.toThrow();
            expect(await constraintNames('BusinessOrder')).toEqual([
                'ck_businessorder_amount_present',
                'ck_businessorder_currency_allowed',
                'ck_businessorder_currency_shape',
            ]);
            expect(await constraintNames('BusinessOrderItem')).toEqual([
                'ck_businessorderitem_currency_shape',
                'ck_businessorderitem_ghs_line_exact',
                'ck_businessorderitem_quantity_positive',
            ]);
            // No constraint was dropped and added again (which re-checks every
            // row under an exclusive lock): each is the very same object.
            const after = await checks();
            expect(Object.keys(after).sort()).toEqual(Object.keys(before).sort());
            for (const name of Object.keys(before)) expect(after[name].oid).toBe(before[name].oid);
            // The quantity check is validated now that no old row breaks it.
            expect(before.ck_businessorderitem_quantity_positive.convalidated).toBe(false);
            expect(after.ck_businessorderitem_quantity_positive.convalidated).toBe(true);
            // The rows written between the two runs are all still there.
            const [lines] = await db.$queryRawUnsafe(`SELECT count(*)::int AS n FROM "BusinessOrderItem"`);
            expect(lines.n).toBe(4);
            const [row] = await db.$queryRawUnsafe(
                `SELECT count(*)::int AS n FROM "AdminMoneySettingRevision"`
            );
            expect(row.n).toBe(3);
            // That re-run compared every constraint's stored body with the one
            // Postgres words from this release on a temporary copy: they matched,
            // or it would have stopped. No probe table is left behind.
            const [probe] = await db.$queryRawUnsafe(`SELECT to_regclass('azm_constraint_probe')::text AS t`);
            expect(probe.t).toBeNull();
        }, 120000);

        test('a same-named constraint with another body stops the release, and nothing is changed', async () => {
            const defOf = async () => (await db.$queryRawUnsafe(
                `SELECT pg_get_constraintdef(oid) AS def FROM pg_constraint WHERE conname = 'ck_businessorder_currency_allowed'`
            ))[0].def;
            const original = await defOf();
            // Someone widened it by hand, under the same name.
            await psql(`ALTER TABLE "BusinessOrder" DROP CONSTRAINT ck_businessorder_currency_allowed`);
            await psql(`ALTER TABLE "BusinessOrder" ADD CONSTRAINT ck_businessorder_currency_allowed CHECK ("currency" IS NULL OR "currency" IN ('GHS', 'USDC', 'EUR'))`);
            const widened = await defOf();
            try {
                let failure;
                try { runInstaller('install-business-currency-overlay.js'); } catch (error) { failure = error; }
                expect(failure).toBeDefined();
                expect(String(failure.stdout) + String(failure.stderr)).toMatch(/ck_businessorder_currency_allowed exists with another definition/);
                // It was neither replaced nor dropped.
                expect(await defOf()).toBe(widened);
            } finally {
                await psql(`ALTER TABLE "BusinessOrder" DROP CONSTRAINT ck_businessorder_currency_allowed`);
                await psql(`ALTER TABLE "BusinessOrder" ADD CONSTRAINT ck_businessorder_currency_allowed CHECK ("currency" IS NULL OR "currency" IN ('GHS', 'USDC'))`);
            }
            expect(await defOf()).toBe(original);
            expect(() => runInstaller('install-business-currency-overlay.js')).not.toThrow();
        }, 120000);

        test('the walk-in key index was built concurrently and is valid', async () => {
            const [index] = await db.$queryRawUnsafe(
                `SELECT i.indisvalid AS valid, i.indisunique AS "unique" FROM pg_index i
                 WHERE i.indexrelid = to_regclass('"BusinessOrder_walkIn_businessProfileId_idempotencyKey_key"')`
            );
            expect(index).toEqual({ valid: true, unique: true });
        });
    });

    describe('money-settings database hardening', () => {
        // A restricted RUNTIME identity, holding ordinary DML rights including
        // TRUNCATE, proves the append-only guard is the trigger and not merely a
        // missing privilege.
        test('a GHS value must be canonical two decimals: integer and one-decimal forms are refused', async () => {
            const insert = (id, valueText) => psql(`INSERT INTO "AdminMoneySettingRevision" ("id","key","kind","valueText","effectiveAt","adminId","reason")
                VALUES ('${id}','hardening.ghs','ghs','${valueText}','2026-01-01T00:00:00Z',1,'probe')`);

            for (const bad of ['25', '25.1', '25.005', '25.010', '.50', '25,00', ' 25.00']) {
                await expect(insert(`bad-${bad.replace(/\W/g, 'x')}`, bad))
                    .rejects.toThrow(/admin_money_setting_ghs_canonical_check/);
            }
            await expect(insert('good-ghs', '25.00')).resolves.toBeGreaterThan(0);
            const [row] = await db.$queryRawUnsafe(
                `SELECT "valueText" FROM "AdminMoneySettingRevision" WHERE id = 'good-ghs'`);
            expect(row.valueText).toBe('25.00');
        });

        test('the runtime identity can append but cannot delete or truncate history', async () => {
            // Appending is what the service does, and it works.
            await expect(runtime.$executeRawUnsafe(
                `INSERT INTO "AdminMoneySettingRevision" ("id","key","kind","valueInt","effectiveAt","adminId","reason")
                 VALUES ('runtime-ok','hardening.int','int',5,'2026-01-01T00:00:00Z',1,'runtime append')`
            )).resolves.toBeGreaterThan(0);

            // Every destructive path is refused by the trigger, even though the
            // role holds DELETE and TRUNCATE privileges.
            await expect(runtime.$executeRawUnsafe(
                `DELETE FROM "AdminMoneySettingRevision" WHERE id = 'runtime-ok'`)).rejects.toThrow(/append-only/);
            await expect(runtime.$executeRawUnsafe(
                `UPDATE "AdminMoneySettingRevision" SET "valueInt" = 9 WHERE id = 'runtime-ok'`)).rejects.toThrow(/append-only/);
            await expect(runtime.$executeRawUnsafe('TRUNCATE "AdminMoneySettingRevision"')).rejects.toThrow(/append-only/);

            // History survived every attempt.
            const [row] = await db.$queryRawUnsafe(
                `SELECT "valueInt" FROM "AdminMoneySettingRevision" WHERE id = 'runtime-ok'`);
            expect(row.valueInt).toBe(5);
        });

        test('re-running the installer keeps the STRICTER constraint, it does not silently keep a looser one', async () => {
            runInstaller('install-admin-money-settings-overlay.js');
            await expect(psql(`INSERT INTO "AdminMoneySettingRevision" ("id","key","kind","valueText","effectiveAt","adminId","reason")
                VALUES ('post-rerun','hardening.ghs2','ghs','25','2026-01-01T00:00:00Z',1,'probe')`))
                .rejects.toThrow(/admin_money_setting_ghs_canonical_check/);
            const triggers = await db.$queryRawUnsafe(
                `SELECT tgname FROM pg_trigger WHERE tgrelid = '"AdminMoneySettingRevision"'::regclass AND NOT tgisinternal ORDER BY 1`);
            expect(triggers.map((t) => t.tgname)).toEqual([
                'admin_money_setting_revision_no_delete',
                'admin_money_setting_revision_no_truncate',
                'admin_money_setting_revision_no_update',
            ]);
        }, 120000);
    });
});
