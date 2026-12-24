'use strict';
/**
 * Runs the story offers migration, exactly as written, on an in-memory
 * PostgreSQL engine and prints what it accepts. A child process of
 * __tests__/story-offers.test.js; it never connects to a database.
 */
const fs = require('node:fs');
const path = require('node:path');

const MIGRATION = path.join(__dirname, '../prisma/migrations/20261225000000_story_offers/migration.sql');

(async () => {
    const { PGlite } = await import('@electric-sql/pglite');
    const db = new PGlite();
    await db.exec(`CREATE TABLE "Story" ("id" INTEGER PRIMARY KEY); INSERT INTO "Story" VALUES (1);
        CREATE TABLE "BusinessProduct" ("id" TEXT PRIMARY KEY); INSERT INTO "BusinessProduct" VALUES ('p'), ('q');
        CREATE TABLE "HotelRoom" ("id" TEXT PRIMARY KEY); INSERT INTO "HotelRoom" VALUES ('r');
        CREATE TABLE "TransitTrip" ("id" TEXT PRIMARY KEY); INSERT INTO "TransitTrip" VALUES ('t');`);
    await db.exec(fs.readFileSync(MIGRATION, 'utf8'));

    let seq = 0;
    const add = (position, productId = null, roomId = null, tripId = null, storyId = 1) => db.query(
        'INSERT INTO "StoryOffer" ("id", "storyId", "position", "productId", "roomId", "tripId") VALUES ($1, $2, $3, $4, $5, $6)',
        [`o${seq += 1}`, storyId, position, productId, roomId, tripId],
    ).then(() => 'accepted', (error) => error.code);
    const count = async (table) => (await db.query(`SELECT count(*)::int AS n FROM "${table}"`)).rows[0].n;

    const result = {
        product: await add(0, 'p'), room: await add(1, null, 'r'), trip: await add(2, null, null, 't'),
        nothing: await add(3), two: await add(3, 'q', 'r'), sixth: await add(5, 'q'),
        samePlace: await add(0, 'q'), sameProduct: await add(3, 'p'), noStory: await add(0, 'q', null, null, 9),
    };
    await db.exec(`DELETE FROM "BusinessProduct" WHERE "id" = 'p'`);
    result.afterProductDeleted = await count('StoryOffer');
    await db.exec('DELETE FROM "Story"');
    result.afterStoryDeleted = await count('StoryOffer');
    result.untouched = await count('BusinessProduct');
    console.log(`RESULT ${JSON.stringify(result)}`);
    await db.close();
})().catch((error) => { console.error(error); process.exit(1); });
