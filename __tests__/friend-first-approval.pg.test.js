'use strict';

// A single-connection in-memory engine cannot show which writer held the
// friendship first. Use the CI test database, never the application schema.
const { randomUUID } = require('node:crypto');
const { readFileSync } = require('node:fs');
const path = require('node:path');
const { Client } = require('pg');

const url = process.env.TEST_DATABASE_URL && new URL(process.env.TEST_DATABASE_URL);
const local = url && ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname)
    && url.pathname === '/azm_test';
const suite = local ? describe : describe.skip;
const sql = file => readFileSync(path.resolve(__dirname, '..', file), 'utf8');

suite('First approval across two PostgreSQL sessions', () => {
    const schema = 'approval_' + randomUUID().replaceAll('-', '');
    let owner, writer, created = false;
    const check = async () => Object.fromEntries(
        (await owner.query(sql('infra/check-friend-approval.sql'))).rows.map(row => [row.guard_name, row.ready]));
    let initial;
    const connect = async () => {
        const db = new Client({
            host: url.hostname === '[::1]' ? '::1' : url.hostname,
            port: Number(url.port || 5432), database: 'azm_test',
            user: decodeURIComponent(url.username), password: decodeURIComponent(url.password),
            ssl: false, connectionTimeoutMillis: 5000, statement_timeout: 10000,
        });
        await db.connect();
        return db;
    };
    beforeAll(async () => {
        owner = await connect();
        writer = await connect();
        await owner.query('CREATE SCHEMA ' + schema);
        created = true;
        for (const db of [owner, writer]) {
            await db.query('SET search_path TO ' + schema);
        }
        await owner.query(sql('test-support/friend-approval-fixture.sql'));
        await owner.query(sql('prisma/migrations/20270106113000_friend_encryption_consent/migration.sql'));
        initial = await check();
        await owner.query('CREATE UNIQUE INDEX "E2EEDevice_one_active_per_user" ON "E2EEDevice" ("userId") WHERE "isActive"');
        await owner.query(sql('prisma/migrations/20270106120000_friend_first_approval/migration.sql'));
    }, 30000);

    afterAll(async () => {
        try {
            await writer?.end();
            if (created) await owner.query('DROP SCHEMA ' + schema + ' CASCADE');
        } finally {
            await owner?.end();
        }
    }, 20000);

    const approve = async sender => {
        await owner.query(`SELECT id FROM "Friendship" WHERE id = 'first' FOR UPDATE`);
        await owner.query(`INSERT INTO "FriendEncryptionConsent"
            SELECT 'first', a."enrollmentId", b."enrollmentId", $1, $2, now()
            FROM "E2EEDevice" a, "E2EEDevice" b WHERE a."userId" = 1 AND b."userId" = 2`,
        [sender === 1, sender === 2]);
    };

    const write = sender => writer.query(`INSERT INTO "DirectMessage"
        (id, "friendshipId", "senderId", content) VALUES ('sample', 'first', $1, 'ordinary')`, [sender]);

    // Ask PostgreSQL for the actual blocking relationship. A fixed delay
    // could let a test pass without the second session ever trying to write.
    async function expectBlocked(holder, waiter) {
        const deadline = Date.now() + 5000;
        while (Date.now() < deadline) {
            const check = await holder.query(
                'SELECT pg_backend_pid() = ANY(pg_blocking_pids($1)) AS blocked', [waiter.processID]);
            if (check.rows[0].blocked) return;
            await new Promise(resolve => setTimeout(resolve, 20));
        }
        throw new Error('No conflicting friendship lock was observed');
    }

    afterEach(async () => {
        if (!created) return;
        await Promise.all([owner.query('ROLLBACK'), writer.query('ROLLBACK')]);
        await owner.query(`DELETE FROM ${schema}."DirectMessage"; DELETE FROM ${schema}."FriendEncryptionConsent"`);
    });

    test('the read-only check detects the original guard and a missing active-device index', async () => {
        expect(initial).toMatchObject({ first_sender_approval: false, one_active_device: false });
        await owner.query('BEGIN READ ONLY');
        expect(await check()).toEqual({
            direct_message_private_guard: true, first_sender_approval: true,
            one_active_device: true, require_friend_consent: true, rotate_friend_enrollment: true,
        });
        await owner.query('COMMIT');
        await owner.query('BEGIN');
        await owner.query('ALTER TABLE "DirectMessage" DISABLE TRIGGER direct_message_private_guard');
        expect((await check()).direct_message_private_guard).toBe(false);
        await owner.query('ROLLBACK');
    });

    test.each([
        ['a different name alone', null],
        ['an ordinary non-unique index', 'INDEX ON "E2EEDevice" ("userId") WHERE "isActive"'],
        ['an unfiltered unique index', 'UNIQUE INDEX ON "E2EEDevice" ("userId")'],
        ['an inverted predicate', 'UNIQUE INDEX ON "E2EEDevice" ("userId") WHERE NOT "isActive"'],
        ['the wrong key', 'UNIQUE INDEX ON "E2EEDevice" ("deviceId") WHERE "isActive"'],
        ['a composite key', 'UNIQUE INDEX ON "E2EEDevice" ("userId", "deviceId") WHERE "isActive"'],
        ['another table', 'UNIQUE INDEX ON "Friendship" (id)'],
    ])('the active-device check refuses %s even when a different index enforces uniqueness', async (_, definition) => {
        await owner.query('BEGIN');
        try {
            await owner.query('ALTER INDEX "E2EEDevice_one_active_per_user" RENAME TO alternate_device_guard');
            if (definition) {
                await owner.query('CREATE ' + definition.replace('INDEX ON', 'INDEX "E2EEDevice_one_active_per_user" ON'));
            }
            expect((await check()).one_active_device).toBe(false);
        } finally {
            await owner.query('ROLLBACK');
        }
        expect((await check()).one_active_device).toBe(true);
    });

    test.each([1, 2])('sender %i cannot finish a pending plain write after approval commits', async sender => {
        await owner.query('BEGIN ISOLATION LEVEL READ COMMITTED');
        await approve(sender);
        const pending = write(sender).then(() => null, error => error);
        await expectBlocked(owner, writer);
        await owner.query('COMMIT');
        expect(await pending).toMatchObject({ code: '23514', message: 'E2EE_REQUIRED' });
        expect((await owner.query('SELECT id FROM "DirectMessage"')).rows).toEqual([]);
        expect((await write(sender === 1 ? 2 : 1)).rowCount).toBe(1);
    }, 15000);

    test('rolling back approval releases the waiting writer', async () => {
        await owner.query('BEGIN ISOLATION LEVEL READ COMMITTED');
        await approve(1);
        const pending = write(1).then(result => result.rowCount, error => error);
        await expectBlocked(owner, writer);
        await owner.query('ROLLBACK');
        expect(await pending).toBe(1);
    }, 15000);

    test('a writer that holds the lock first finishes before the approval', async () => {
        await writer.query('BEGIN ISOLATION LEVEL READ COMMITTED');
        await write(1);
        await owner.query('BEGIN ISOLATION LEVEL READ COMMITTED');
        const pending = approve(1).then(() => 'approved', error => error);
        await expectBlocked(writer, owner);
        await writer.query('COMMIT');
        expect(await pending).toBe('approved');
        await owner.query('COMMIT');
        await expect(writer.query(`UPDATE "DirectMessage" SET content = 'changed' WHERE id = 'sample'`))
            .rejects.toMatchObject({ code: '23514', message: 'E2EE_REQUIRED' });
        expect((await writer.query('SELECT content FROM "DirectMessage"')).rows).toEqual([{ content: 'ordinary' }]);
    }, 15000);
});
