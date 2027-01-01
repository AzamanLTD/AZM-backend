'use strict';

const { PGlite } = require('@electric-sql/pglite');
const { Prisma } = require('@prisma/client');
const completedCartPurchases = require('../services/completedCartPurchases');

(async () => {
    const db = new PGlite();
    const prisma = { $queryRaw: async (strings, ...values) => {
        const q = Prisma.sql(strings, ...values);
        return (await db.query(q.text, q.values)).rows;
    } };
    const count = () => completedCartPurchases(prisma, { businessProfileId: 'shop', customerId: 42 });
    try {
        await db.exec(`
            CREATE TABLE "BusinessOrder" (
                "orderRef" text PRIMARY KEY, "businessProfileId" text DEFAULT 'shop',
                "customerId" int DEFAULT 42, currency text DEFAULT 'GHS',
                "amountGhs" numeric(20,2) DEFAULT 12.50, status text DEFAULT 'COMPLETED',
                "completedAt" timestamp DEFAULT now(), "paymentMode" text DEFAULT 'DIRECT',
                "shopStage" text DEFAULT 'HANDED_OVER', "escrowId" text
            );
            CREATE TABLE "SmartEscrow" (
                id text PRIMARY KEY, "payerId" int, status text, currency text, "amountGhs" numeric(20,2)
            );
            INSERT INTO "BusinessOrder" ("orderRef", "businessProfileId", "customerId", status, "shopStage") VALUES
                ('POS-cashier', 'shop', 42, 'COMPLETED', 'HANDED_OVER'),
                ('other-shop', 'other', 42, 'COMPLETED', 'HANDED_OVER'),
                ('other-member', 'shop', 43, 'COMPLETED', 'HANDED_OVER'),
                ('refunded', 'shop', 42, 'REFUNDED', 'HANDED_OVER'),
                ('not-collected', 'shop', 42, 'COMPLETED', 'READY');
            INSERT INTO "SmartEscrow" VALUES
                ('short', 42, 'SETTLED', 'GHS', 12.49),
                ('wrong-payer', 43, 'SETTLED', 'GHS', 12.50),
                ('wrong-currency', 42, 'SETTLED', 'USD', 12.50),
                ('dispute', 42, 'DISPUTED', 'GHS', 12.50),
                ('unknown', 42, 'SETTLED', 'GHS', null);
            INSERT INTO "BusinessOrder" ("orderRef", "paymentMode", "escrowId")
                SELECT id, 'ESCROW', id FROM "SmartEscrow";
        `);
        const ineligible = await count();
        await db.exec(`INSERT INTO "BusinessOrder" ("orderRef") VALUES ('AZM-1');`);
        const direct = await count();
        await db.exec(`UPDATE "SmartEscrow" SET "amountGhs" = 12.50 WHERE id = 'short';`);
        const settled = await count();
        await db.exec(`UPDATE "BusinessOrder" SET "paymentMode" = null WHERE "orderRef" = 'short';`);
        const legacy = await count();
        console.log(JSON.stringify({ ineligible, direct, settled, legacy }));
    } finally {
        await db.close();
    }
})().catch(err => { console.error(err); process.exitCode = 1; });
