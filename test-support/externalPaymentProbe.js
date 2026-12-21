'use strict';

// This process owns a disposable in-memory Postgres instance. No connection
// string, production auth or provider is used.
const { randomBytes } = require('node:crypto');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { PGlite } = require('@electric-sql/pglite');
const express = require('express');
const request = require('supertest');
const sharp = require('sharp');
process.env.ENCRYPTION_KEY = randomBytes(32).toString('hex');
const guard = require.resolve('../middleware/banGuardMiddleware');
require.cache[guard] = { exports: { protectActive: (req, res, next) => {
    req.user = { id: Number(req.headers.actor) };
    next();
} } };
const routes = require('../routes/externalPaymentRoutes');

function client(db) {
    const query = (parts, ...params) => db.query(
        parts.reduce((sql, part, i) => sql + (i ? '$' + i : '') + part, ''), params);
    return {
        $transaction: fn => db.transaction(tx => fn(client(tx))),
        $queryRaw: async (...args) => (await query(...args)).rows,
        $executeRaw: async (...args) => (await query(...args)).affectedRows,
    };
}

async function run(db) {
    await db.exec(`
        CREATE TABLE "User" (id integer PRIMARY KEY, username text);
        CREATE TABLE "Friendship" (id text PRIMARY KEY, "requesterId" integer, "addresseeId" integer, status text);
        INSERT INTO "User" VALUES (1,'Ama'),(2,'Ato'),(3,'Kojo');
        INSERT INTO "Friendship" VALUES ('f',1,2,'ACCEPTED'),('g',1,3,'ACCEPTED');`);
    await db.exec(fs.readFileSync(path.join(__dirname,
        '../prisma/migrations/20261220230000_external_payment_records/migration.sql'), 'utf8'));
    const app = express();
    const notices = [];
    app.set('notificationService', { sendNotification: async msg => notices.push(msg) });
    app.set('prisma', client(db));
    app.use(express.json(), routes);
    const as = (id, method, url) => request(app)[method](url).set('actor', String(id));
    const pay = { friendshipId: 'f', clientRequestId: 'record-0000001', amount: '23.40', description: 'Lunch', kind: 'SEND' };
    const create = (actor, data = pay) => as(actor, 'post', '/').send(data);
    const method = { channel: 'MOMO', provider: 'Provider', accountName: 'Ato', accountNumber: '0000000001' };
    await create(3).expect(404);
    await create(1).expect(409);
    await as(2, 'put', '/method').send(method).expect(200);
    await as(1, 'get', '/method').expect(200, { success: true, method: null });
    const first = (await create(1).expect(200)).body.record;
    assert.equal(first.role, 'PAYER');
    assert.equal(first.otherName, 'Ato');
    assert.deepEqual(first.destination, method);
    assert.equal((await create(1).expect(200)).body.record.id, first.id);
    await create(1, { ...pay, amount: '23.41' }).expect(409);
    const url = '/' + first.id;
    await as(3, 'get', url).expect(404);
    const inbox = (await as(2, 'get', '/?friendshipId=f').expect(200)).body.records;
    assert.equal(inbox[0].role, 'RECIPIENT');
    assert.equal(inbox[0].destination, undefined);
    assert.deepEqual((await as(3, 'get', '/').expect(200)).body.records, []);
    const confirm = { version: 2, type: 'CONFIRM', received: '23.40' };
    await as(2, 'post', url + '/review').send(confirm).expect(409);
    const picture = sharp({ create: { width: 2, height: 2, channels: 3, background: 'blue' } });
    const image = await picture.clone().withMetadata().png().toBuffer();
    assert.ok((await sharp(image).metadata()).exif);
    const upload = (actor, target, data = image) => as(actor, 'post', target + '/proof')
        .field({ version: '1', sender: 'Ama', amount: '23.40', reference: 'test-reference', paidAt: '2026-12-20T12:00:00Z' })
        .attach('receipt', data, { filename: 'receipt.png', contentType: 'image/png' });
    await upload(1, url, Buffer.from('invalid')).expect(400);
    await upload(2, url).expect(404);
    assert.equal((await upload(1, url).expect(200)).body.record.status, 'AWAITING_RECIPIENT');
    await upload(1, url).expect(409);
    await as(3, 'get', url + '/proof').expect(404);
    const receipt = await as(2, 'get', url + '/proof').expect(200);
    assert.match(receipt.headers['cache-control'], /no-store/);
    assert.deepEqual(receipt.body, await picture.png().toBuffer());
    assert.equal((await sharp(receipt.body).metadata()).exif, undefined);
    await as(1, 'post', url + '/review').send(confirm).expect(404);
    await as(2, 'post', url + '/review').send({ ...confirm, received: '22' }).expect(400);
    const races = await Promise.all([confirm, confirm].map(body => as(2, 'post', url + '/review').send(body)));
    assert.deepEqual(races.map(r => r.status).sort(), [200, 409]);
    assert.equal((await create(1)).body.record.status, 'RECIPIENT_CONFIRMED');
    assert.deepEqual(notices.map(n => n.userId), [2, 2, 1]);
    assert.ok(notices.every(n => n.actionPayload.route === '/payment-requests'));
    assert.equal(JSON.stringify(notices).includes(method.accountNumber), false);
    const rows = await db.query('SELECT * FROM "ExternalPaymentEvent" ORDER BY version');
    assert.equal(rows.rows.length, 3);
    assert.match(rows.rows[1].receipt, /^enc:/);
    assert.equal(JSON.stringify(rows.rows).includes(image.toString('base64')), false);
    const ask = (await create(2, { ...pay, kind: 'REQUEST' }).expect(200)).body.record;
    assert.equal(ask.role, 'RECIPIENT');
    const next = '/' + ask.id;
    await as(2, 'put', '/method').send({ ...method, accountNumber: '0000000002' }).expect(200);
    assert.equal((await as(1, 'get', next).expect(200)).body.record.destination, null);
    // The payer might have paid the original instructions before rotation.
    await upload(1, next).expect(200);
    const dispute = { type: 'DISPUTE', reason: 'LESS', received: '20', version: 2 };
    const result = (await as(2, 'post', next + '/review').send(dispute).expect(200)).body.record;
    assert.equal(result.dispute.received, '20.00');
    assert.equal(result.status, 'DISPUTED');
    const third = (await create(1, { ...pay, clientRequestId: 'record-0000003' }).expect(200)).body.record;
    await as(2, 'delete', '/method').expect(200);
    assert.equal((await as(1, 'get', '/' + third.id).expect(200)).body.record.destination, null);
    await create(1, { ...pay, clientRequestId: 'record-0000004' }).expect(409);
    await as(2, 'get', url + '/proof').expect(200);
    await db.exec("UPDATE \"Friendship\" SET status='BLOCKED' WHERE id='f'");
    await as(1, 'get', url + '/proof').expect(404);
    await as(2, 'get', next).expect(404);
    delete process.env.ENCRYPTION_KEY;
    await as(2, 'put', '/method').send(method).expect(503);
}

const db = new PGlite();
run(db).finally(() => db.close()).catch(err => { console.error(err); process.exitCode = 1; });
