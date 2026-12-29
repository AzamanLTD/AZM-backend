// Runs the delivery migration and the service's permission and locking
// queries on an in-memory PostgreSQL engine. No sockets or external database.
'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { recordDirectDelivery } = require('../services/chat/directDelivery');
const { sessionHandle } = require('../services/sessionHandle');

async function run() {
    const { PGlite } = await import('@electric-sql/pglite');
    const sql = new PGlite();
    try {
        await sql.exec(`
            CREATE TABLE "User" ("id" int PRIMARY KEY);
            INSERT INTO "User" VALUES (2), (7), (8);
            CREATE TABLE "RefreshToken" ("id" text PRIMARY KEY, "userId" int, "door" text,
                "expiresAt" timestamp DEFAULT now() + interval '1 day', "revokedAt" timestamp);
            CREATE TABLE "Friendship" ("id" text PRIMARY KEY, "requesterId" int, "addresseeId" int,
                "status" text, "disappearAfterSeconds" int);
            CREATE TABLE "DirectMessage" ("id" text PRIMARY KEY, "friendshipId" text, "senderId" int, "receiverId" int,
                "messageType" text DEFAULT 'TEXT', "deletedAt" timestamp, "expiresAt" timestamp, "disappearAfterSeconds" int,
                "mediaUrl" text, "linkPreview" jsonb, "metadata" jsonb, "replyToId" text, "forwardedFromId" text, "forwardedFromUser" text);
            INSERT INTO "Friendship" VALUES ('f', 2, 7, 'ACCEPTED'), ('g', 9, 7, 'ACCEPTED');
            INSERT INTO "DirectMessage" ("id", "friendshipId", "senderId", "receiverId")
                VALUES ('a', 'f', 2, 7), ('b', 'f', 7, 2), ('c', 'g', 9, 7),
                       ('d', 'f', 2, 7), ('e', 'f', 2, 7), ('i', 'f', 2, 7), ('z', 'f', 2, 7),
                       ('p', 'f', 2, 7), ('m', 'f', 2, 7);
            UPDATE "DirectMessage" SET "expiresAt" = now() WHERE id = 'e';
            UPDATE "DirectMessage" SET "deletedAt" = now() WHERE id = 'd';
            UPDATE "DirectMessage" SET "messageType" = 'IMAGE' WHERE id = 'i';
            UPDATE "DirectMessage" SET "linkPreview" = 'null'::jsonb WHERE id = 'a';
            UPDATE "DirectMessage" SET "linkPreview" = '{"title":"Preview"}'::jsonb WHERE id = 'p';
            UPDATE "DirectMessage" SET "metadata" = '{"label":"Order"}'::jsonb WHERE id = 'm';
        `);
        await sql.exec(fs.readFileSync(path.join(__dirname,
            '../prisma/migrations/20270104173000_direct_device_delivery/migration.sql'), 'utf8'));
        for (const [device, user] of [['one', 7], ['two', 7], ['other', 8]]) {
            await sql.query('INSERT INTO "RefreshToken" ("id","userId") VALUES ($1,$2)', [device, user]);
        }

        let blocked = false;
        let hidden = false;
        const db = {
            privacyChoice: { findMany: async () => hidden ? [{ userId: 7, readMarks: false }] : [] },
            userBlock: { findMany: async () => blocked ? [{ blockerId: 2 }] : [] },
            $transaction: (fn) => sql.transaction((tx) => fn({
                userBlock: db.userBlock,
                $queryRaw: async (parts, ...args) => {
                    const statement = parts.reduce((s, part, i) => s + '$' + i + part);
                    return (await tx.query(statement, args)).rows;
                },
                directDeviceDelivery: {
                    findMany: async ({ where }) => (await tx.query(
                        'SELECT "messageId" FROM "DirectDeviceDelivery" WHERE "messageId" = ANY($1::text[])',
                        [where.messageId.in])).rows,
                    createMany: async ({ data, skipDuplicates }) => {
                        assert.equal(skipDuplicates, true);
                        for (const { messageId, deviceId, userId } of data) {
                            await tx.query('INSERT INTO "DirectDeviceDelivery" ("messageId","deviceId","userId") VALUES ($1,$2,$3) ON CONFLICT DO NOTHING',
                                [messageId, deviceId, userId]);
                        }
                    },
                },
            })),
        };
        const emitted = [];
        const io = { to: (room) => ({ emit: (event, data) => emitted.push({ room, event, data }) }) };
        const store = (device, messageIds = ['a', 'a', 'b', 'c', 'd', 'e', 'i', 'p', 'm']) =>
            recordDirectDelivery(db, io, { user: { id: 7 }, data: { sid: sessionHandle(device) } },
                { friendshipId: 'f', messageIds, deviceId: 'other', receiverId: 2 });
        const receipts = async () => (await sql.query(
            'SELECT "messageId", "deviceId" FROM "DirectDeviceDelivery" WHERE "userId" = 7')).rows
            .map((row) => row.messageId + ':' + row.deviceId).sort();

        await store('other');
        blocked = true;
        await store('one');
        blocked = false;
        await sql.exec(`UPDATE "Friendship" SET "status" = 'PENDING' WHERE id = 'f'`);
        await store('one');
        assert.deepEqual(await receipts(), []);
        await sql.exec(`UPDATE "Friendship" SET "status" = 'ACCEPTED' WHERE id = 'f'`);
        await store('one');
        await store('one');
        await store('two');
        const first = ['a:' + sessionHandle('one'), 'a:' + sessionHandle('two')].sort();
        assert.deepEqual(await receipts(), first);
        assert.deepEqual(emitted, [{ room: 'user_2', event: 'message_delivered',
            data: { id: 'a', context: 'friend', friendshipId: 'f', status: 'delivered' } }]);
        await sql.exec(`UPDATE "RefreshToken" SET "revokedAt" = now() WHERE id = 'one';
            UPDATE "RefreshToken" SET "expiresAt" = now() WHERE id = 'two';`);
        await store('one', ['z']);
        await store('two', ['z']);
        assert.deepEqual(await receipts(), first);
        await sql.query(`INSERT INTO "RefreshToken" (id, "userId", "chatDeviceId") VALUES ('renewed', 7, $1)`,
            [sessionHandle('one')]);
        hidden = true;
        await store('renewed', ['a', 'z']);
        assert.equal(emitted.length, 1);
        assert.deepEqual(await receipts(), [...first, 'z:' + sessionHandle('one')]);
        await sql.exec('DELETE FROM "User" WHERE id = 7');
        assert.deepEqual(await receipts(), []);
        assert.equal((await sql.query('SELECT id FROM "DirectMessage"')).rows.length, 9);
        console.log('Device receipts passed');
    } finally {
        await sql.close();
    }
}

run().catch((error) => { console.error(error); process.exitCode = 1; });
