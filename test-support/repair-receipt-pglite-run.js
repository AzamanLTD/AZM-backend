'use strict';
/**
 * Runs the repair journal, receipt and correction migrations, exactly as written,
 * on an in-memory PostgreSQL engine and prints what they allow. A child process
 * of __tests__/repair-receipt.test.js; it never connects to a database.
 */
const fs = require('node:fs');
const path = require('node:path');

const migration = (name) => fs.readFileSync(path.join(__dirname, '../prisma/migrations', name, 'migration.sql'), 'utf8');

(async () => {
    const { PGlite } = await import('@electric-sql/pglite');
    const db = new PGlite();
    await db.exec('CREATE TABLE "VehicleMaintenance" ("id" TEXT PRIMARY KEY, "costGhs" DECIMAL(20,8))');
    await db.exec(migration('20261221192000_vehicle_repair_journal'));
    await db.exec(migration('20261221210000_private_repair_receipts'));
    await db.exec(`INSERT INTO "VehicleMaintenance" VALUES ('m', 103, 3);
        INSERT INTO "VehicleRepairEvent" ("maintenanceId","revision","action","actorId","actor","amountGhs","workshop")
            VALUES ('m',1,'QUOTE',52,'ama',120.50,'Workshop'), ('m',2,'APPROVE',1,'owner',NULL,NULL), ('m',3,'COMPLETE',1,'owner',103,NULL);
        INSERT INTO "VehicleRepairReceipt" ("maintenanceId","revision","uploadedBy","sealedImage") VALUES ('m',1,52,'first');`);
    const stored = async () => {
        const rows = [];
        for (const table of ['VehicleMaintenance', 'VehicleRepairEvent', 'VehicleRepairReceipt']) {
            rows.push((await db.query(`SELECT * FROM "${table}" ORDER BY 1, 2`)).rows);
        }
        return rows;
    };
    const correct = (revision, version, reason) => db.query(`INSERT INTO "VehicleRepairReceiptCorrection"
        ("maintenanceId","revision","version","reason","correctedBy","actor","sealedImage") VALUES ('m',$1,$2,$3,1,'owner','right')`,
    [revision, version, reason]);
    const refusal = (...row) => correct(...row).then(() => 'accepted', (error) => error.code);

    const before = await stored();
    await db.exec(migration('20261221220000_repair_receipt_corrections'));
    const afterMigration = await stored();
    await correct(1, 2, 'Wrong bus');
    await correct(1, 3, 'Wrong page');
    const refused = {
        repeated: await refusal(1, 3, 'Again'), first: await refusal(1, 1, 'Over the original'),
        blank: await refusal(1, 4, '  '), orphan: await refusal(3, 2, 'No receipt there'),
    };
    const afterCorrections = await stored();
    const versions = (await db.query('SELECT "version" FROM "VehicleRepairReceiptCorrection" ORDER BY 1')).rows.map((r) => r.version);
    const columns = (await db.query(`SELECT column_name FROM information_schema.columns
        WHERE table_name = 'VehicleRepairReceiptCorrection' ORDER BY ordinal_position`)).rows.map((r) => r.column_name);
    console.log(`RESULT ${JSON.stringify({ before, afterMigration, afterCorrections, refused, versions, columns })}`);
    await db.close();
})().catch((error) => { console.error(error); process.exit(1); });
