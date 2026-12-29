'use strict';

const fs = require('node:fs');
const path = require('node:path');
const assert = require('node:assert/strict');
const { PGlite } = require('@electric-sql/pglite');

async function verify() {
    const db = new PGlite();
    try {
        await db.exec(`CREATE TABLE "Story" ("businessProfileId" text, "expiresAt" timestamp);
            INSERT INTO "Story" VALUES (NULL, '2030-01-01');`);
        for (const name of ['20270103122000_stay_event_dates', '20270103153000_stay_event_location']) {
            const file = path.join(__dirname, '../prisma/migrations', name, 'migration.sql');
            await db.exec(fs.readFileSync(file, 'utf8'));
        }
        assert.equal((await db.query('SELECT "eventLocation" FROM "Story"')).rows[0].eventLocation, null);
        await assert.rejects(db.exec(`UPDATE "Story" SET "eventLocation" = 'Hall'`), { code: '23514' });
        const insert = place => db.query(`INSERT INTO "Story"
            ("businessProfileId", "eventStartsAt", "eventEndsAt", "expiresAt", "eventLocation")
            VALUES ('hotel', '2030-01-01', '2030-01-02', '2030-01-02', $1)`, [place]);
        await insert(null);
        await insert('Roof garden');
        for (const place of ['', '   ', 'Hall\nWest', ' West']) {
            await assert.rejects(insert(place), { code: '23514' });
        }
        await assert.rejects(insert('x'.repeat(121)), { code: '22001' });
    } finally {
        await db.close();
    }
}

verify().catch(error => { console.error(error); process.exitCode = 1; });
