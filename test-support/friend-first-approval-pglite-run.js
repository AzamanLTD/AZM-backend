'use strict';

// One disposable in-memory engine. Exercise the exact migrations against
// the columns read by their triggers, without a connection string or seeds.
const fs = require('node:fs');
const path = require('node:path');
const { direct } = require('../services/chat/transactionRecords');

const sql = name => fs.readFileSync(path.join(__dirname, '../prisma/migrations', name, 'migration.sql'), 'utf8');

async function verify(db) {
    await db.exec(`
        CREATE TABLE "Friendship" (
            id text PRIMARY KEY, "requesterId" integer, "addresseeId" integer, status text
        );
        CREATE TABLE "E2EEDevice" (
            "userId" integer, "deviceId" text, "identityPublicKey" text, "signingPublicKey" text, "isActive" boolean
        );
        CREATE TABLE "DirectMessage" (
            id text PRIMARY KEY, "friendshipId" text REFERENCES "Friendship"(id),
            "senderId" integer, "messageType" text DEFAULT 'TEXT', content text DEFAULT '',
            "editedContent" text, "replyToId" text, "replyToText" text, "replyToSenderName" text,
            "mediaUrl" text, "linkPreview" jsonb, "stickerAssetPath" text, "forwardedFromId" text,
            "forwardedFromUser" text, "deletedAt" timestamp, metadata jsonb, "isRead" boolean
        );
        INSERT INTO "Friendship" VALUES ('first', 1, 2, 'ACCEPTED'), ('second', 1, 3, 'ACCEPTED');
        INSERT INTO "E2EEDevice" VALUES (1, 'phone1', 'a', 'b', true), (2, 'phone2', 'c', 'd', true);
    `);
    const migration = sql('20270106120000_friend_first_approval');
    const missing = await db.exec(migration).then(() => 'installed', err => err.message);
    await db.exec(sql('20270106113000_friend_encryption_consent'));
    const send = (id, sender, thread = 'first', type = 'TEXT', content = 'words', metadata = null) =>
        db.query('INSERT INTO "DirectMessage" (id, "friendshipId", "senderId", "messageType", content, metadata) VALUES ($1,$2,$3,$4,$5,$6)',
            [id, thread, sender, type, content, metadata]);
    const check = task => task.then(() => 'stored', err => [err.code, err.message]);
    await send('before', 1);
    await db.exec(`
        INSERT INTO "FriendEncryptionConsent"
            SELECT 'first', a."enrollmentId", b."enrollmentId", true, false, now()
            FROM "E2EEDevice" a, "E2EEDevice" b WHERE a."userId" = 1 AND b."userId" = 2;
        INSERT INTO "FriendEncryptionConsent" VALUES ('second', 'other1', 'other2', false, true, now());
    `);
    await db.exec(migration);
    await db.exec(migration);
    const result = { missing };
    result.requester = await check(send('blocked1', 1));
    result.addressee = await check(send('blocked2', 3, 'second'));
    result.unconfirmed = await check(send('peer', 2));
    result.otherChat = await check(send('other', 1, 'second'));
    result.edit = await check(db.query(`UPDATE "DirectMessage" SET content = 'altered' WHERE id = 'before'`));
    result.preview = await check(db.query(`UPDATE "DirectMessage" SET "linkPreview" = '{}' WHERE id = 'before'`));
    const envelope = JSON.stringify({ e2ee: { v: 1, ct: 'opaque' } });
    result.premature = await check(send('early', 2, 'first', 'TEXT', '', envelope));
    await db.exec(`
        UPDATE "DirectMessage" SET "isRead" = true WHERE id = 'before';
        UPDATE "DirectMessage" SET "deletedAt" = now(), content = '' WHERE id = 'before';
    `);
    for (const type of direct) await send(type, 1, 'first', type, 'record');
    await db.exec(`
        UPDATE "FriendEncryptionConsent" SET "addresseeApproved" = true WHERE "friendshipId" = 'first';
        UPDATE "Friendship" SET "encryptionRequired" = true WHERE id = 'first';
    `);
    result.mutual = await check(send('mutual', 2));
    result.envelope = await check(send('confirmed', 1, 'first', 'TEXT', '', envelope));
    await db.exec(`UPDATE "E2EEDevice" SET "isActive" = false WHERE "userId" = 2`);
    result.retiredDevice = await check(send('retired', 1, 'first', 'TEXT', '', envelope));
    result.cleanup = (await db.query(`SELECT "isRead", content, "deletedAt" IS NOT NULL AS deleted
        FROM "DirectMessage" WHERE id = 'before'`)).rows[0];
    result.records = (await db.query(`SELECT "messageType" FROM "DirectMessage" WHERE content = 'record'`)).rows.map(row => row.messageType);
    return result;
}

(async () => {
    const { PGlite } = await import('@electric-sql/pglite');
    const db = new PGlite();
    try {
        console.log('RESULT ' + JSON.stringify(await verify(db)));
    } finally {
        await db.close();
    }
})().catch(err => {
    console.error(err);
    process.exitCode = 1;
});
