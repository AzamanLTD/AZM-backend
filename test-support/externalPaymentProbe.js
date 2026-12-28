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

const income = [];
const password = randomBytes(16).toString('hex');
const passwordHash = require('bcryptjs').hashSync(password, 4);
function client(db) {
    const query = (parts, ...params) => db.query(
        parts.reduce((sql, part, i) => sql + (i ? '$' + i : '') + part, ''), params);
    return {
        user: { findUnique: async () => ({ password: passwordHash }) },
        $transaction: fn => db.transaction(tx => fn(client(tx))),
        $queryRaw: async (...args) => (await query(...args)).rows,
        $executeRaw: async (...args) => (await query(...args)).affectedRows,
        // The shop's income book is written through Prisma; here it is only counted.
        businessProfile: { findUnique: async ({where}) => (await db.query('SELECT * FROM "BusinessProfile" WHERE id=$1',[where.id])).rows[0] },
        orderExpirySetting: { findMany: async () => [] },
        businessLedgerEntry: { findFirst: async () => null, create: async ({ data }) => { income.push(data); } },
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
    const participants = fs.readFileSync(path.join(__dirname,
        '../prisma/migrations/20261227180000_payment_participants/migration.sql'), 'utf8');
    const app = express();
    const notices = [];
    app.set('notificationService', { sendNotification: async msg => notices.push(msg) });
    app.set('prisma', client(db));
    app.use(express.json(), routes);
    const as = (id, method, url) => request(app)[method](url).set('actor', String(id));
    const pay = { friendshipId: 'f', clientRequestId: 'record-0000001', amount: '23.40', description: 'Lunch', kind: 'SEND' };
    const create = (actor, data = pay) => as(actor, 'post', '/').send(data);
    const method = { channel: 'MOMO', provider: 'MTN', accountName: 'Ato', accountNumber: '0000000001' };
    await create(3).expect(404);
    await create(1).expect(409);
    await as(2, 'put', '/method').send(method).expect(401);
    await as(2, 'put', '/method').send({ ...method, password: 'wrong' }).expect(401);
    await as(2, 'get', '/method').expect(200, { success: true, method: null });
    await as(2, 'put', '/method').send({ ...method, password }).expect(503);
    app.set('momoNameLookupService', { mode: 'LIVE', resolveName: async ({provider, phoneNumber}) =>
        ({ok: true, name: 'Ato', msisdn: phoneNumber, provider}) });
    await as(2, 'put', '/method').send({ ...method, password, accountName: 'Wrong' }).expect(409);
    await as(2, 'get', '/method').expect(200, { success: true, method: null });
    assert.equal(notices.length, 0);
    await as(2, 'put', '/method').send({ ...method, password, totpToken: '' }).expect(200);
    assert.equal(notices.length, 1);
    assert.equal(notices[0].userId, 2);
    assert.equal(JSON.stringify(notices).includes(password), false);
    assert.equal(JSON.stringify(notices).includes(method.accountNumber), false);
    notices.length = 0;
    await as(1, 'get', '/method').expect(200, { success: true, method: null });
    const first = (await create(1).expect(200)).body.record;
    const { verifyPaymentParticipants } = require('../infra/lib/verifyPaymentParticipants');
    await assert.rejects(verifyPaymentParticipants(db), /20261227180000_payment_participants/);
    await db.exec(participants);
    await verifyPaymentParticipants(db);
    await db.exec('ALTER TABLE "ExternalPayment" DISABLE TRIGGER payment_participants_on_insert');
    await assert.rejects(verifyPaymentParticipants(db), /missing or incomplete/);
    await db.exec('ALTER TABLE "ExternalPayment" ENABLE TRIGGER payment_participants_on_insert');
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
    await as(1, 'post', url + '/proof').field({ version: '1', sender: 'Ama', amount: '23.40',
        reference: 'early', paidAt: new Date(Date.now() + 3600000).toISOString() })
        .attach('receipt', image, { filename: 'receipt.png', contentType: 'image/png' }).expect(400);
    assert.equal((await as(1, 'get', url)).body.record.status, 'AWAITING_PROOF');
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
    await as(2, 'put', '/method').send({ ...method, password, accountNumber: '0000000002' }).expect(200);
    assert.equal((await as(1, 'get', next).expect(200)).body.record.destination, null);
    // The payer might have paid the original instructions before rotation.
    await upload(1, next).expect(200);
    const dispute = { type: 'DISPUTE', reason: 'LESS', received: '20', version: 2 };
    const result = (await as(2, 'post', next + '/review').send(dispute).expect(200)).body.record;
    assert.equal(result.dispute.received, '20.00');
    assert.equal(result.status, 'DISPUTED');
    const third = (await create(1, { ...pay, clientRequestId: 'record-0000003' }).expect(200)).body.record;
    await as(2, 'delete', '/method').expect(401);
    assert.equal((await as(2, 'get', '/method').expect(200)).body.method.accountNumber, '0000000002');
    await as(2, 'delete', '/method').send({ password }).expect(200);
    assert.equal(notices.at(-1).userId, 2);
    assert.match(notices.at(-1).body, /removed/);
    assert.equal((await as(1, 'get', '/' + third.id).expect(200)).body.record.destination, null);
    await create(1, { ...pay, clientRequestId: 'record-0000004' }).expect(409);
    await as(2, 'get', url + '/proof').expect(200);
    // Existing payments must survive both a block and actual removal.
    const personalHistory = async actor => (await as(actor, 'get', '/').expect(200)).body.records;
    await db.exec("UPDATE \"Friendship\" SET status='BLOCKED' WHERE id='f'");
    await as(1, 'get', url + '/proof').expect(404);
    await as(2, 'get', next).expect(404);
    assert.equal((await personalHistory(2)).filter(record => record.archived).length, 3);
    await db.exec(`DELETE FROM "Friendship" WHERE id='f'`);
    for (const actor of [1, 2]) {
        const archived = await personalHistory(actor);
        assert.equal(archived.length, 3);
        const paid = archived.find(record => record.id === first.id);
        assert.equal(paid.status, 'RECIPIENT_CONFIRMED');
        assert.equal(paid.amount, '23.40');
        assert.equal(paid.role, actor === 1 ? 'PAYER' : 'RECIPIENT');
        assert.equal(paid.archived, true);
        for (const field of ['proof', 'destination', 'otherName', 'friendshipId', 'dispute']) {
            assert.equal(field in paid, false);
        }
        assert.equal((await as(actor,'get','/?friendshipId=f').expect(200)).body.records.length, 0);
        await as(actor, 'get', url + '/proof').expect(404);
    }
    assert.equal((await personalHistory(3)).length, 0);
    await create(1).expect(404);
    assert.equal((await db.query('SELECT count(*)::int AS n FROM "ExternalPaymentEvent" WHERE receipt IS NOT NULL')).rows[0].n, 2);
    await db.exec(`INSERT INTO "Friendship" VALUES ('new',1,2,'ACCEPTED')`);
    await as(1, 'get', url).expect(404);
    assert.equal((await personalHistory(1)).every(record => record.archived), true);
    await db.exec(`
      CREATE TABLE "BusinessProfile"(id text PRIMARY KEY,"userId" int,"businessName" text,"bizId" text,"isTesting" boolean NOT NULL DEFAULT false);
      CREATE TABLE "BusinessLocation"(id text PRIMARY KEY,"businessProfileId" text,"isActive" boolean,label text);
      CREATE TABLE "BusinessEmployee"(id text PRIMARY KEY,"userId" int,"businessProfileId" text,status text);
      CREATE TABLE "BusinessOrder"(id text PRIMARY KEY,"businessProfileId" text,"customerId" int,"orderRef" text,
         "amountGhs" numeric(20,2),status text,"productId" text,currency text,"paymentMode" text,"escrowId" text,"createdAt" timestamp,title text DEFAULT 'Shirt');
      CREATE TABLE "BusinessProduct"(id text,"businessProfileId" text,"locationId" text);
      CREATE TABLE "BusinessOrderItem"("orderId" text,"productId" text);
      INSERT INTO "BusinessProfile" VALUES ('biz',2,'Shop','B01');
      INSERT INTO "BusinessLocation" VALUES ('a','biz',true,'A'),('b','biz',true,'B');
      INSERT INTO "BusinessEmployee" VALUES ('staff',3,'biz','ACTIVE');
      INSERT INTO "BusinessOrder" SELECT x,'biz',1,x,23.40,'AWAITING_PAYMENT',NULL,'GHS','DIRECT',NULL,now()
        FROM unnest(ARRAY['one','two','three','four']) x;`);
    await db.exec(fs.readFileSync(path.join(__dirname,'../prisma/migrations/20261220234000_shop_receipts/migration.sql'),'utf8'));
    await db.exec(fs.readFileSync(path.join(__dirname,'../prisma/migrations/20261221120000_shop_order_quotes/migration.sql'),'utf8'));
    await db.exec(fs.readFileSync(path.join(__dirname,'../prisma/migrations/20261225090000_receiving_account_check/migration.sql'),'utf8'));
    await db.exec(fs.readFileSync(path.join(__dirname,'../prisma/migrations/20261225100000_outside_payments/migration.sql'),'utf8'));
    await db.exec(fs.readFileSync(path.join(__dirname,'../prisma/migrations/20261225110000_item_hold_and_refunds/migration.sql'),'utf8'));
    await db.exec(fs.readFileSync(path.join(__dirname,'../prisma/migrations/20261225120000_payment_history/migration.sql'),'utf8'));
    await db.exec(`CREATE TYPE "BizNotifType" AS ENUM ('ORDER_PLACED')`);
    await db.exec(fs.readFileSync(path.join(__dirname,'../prisma/migrations/20261225130000_payments_to_check/migration.sql'),'utf8'));
    await db.exec('ALTER TABLE "BusinessOrder" ADD COLUMN "expiresAt" timestamp, ADD COLUMN "cancelReason" text, ADD COLUMN "cancelledAt" timestamp, ADD COLUMN "locationId" text; ALTER TABLE "BusinessLocation" ADD COLUMN "createdAt" timestamp;');
    await db.exec(fs.readFileSync(path.join(__dirname,'../prisma/migrations/20261227210000_shop_acceptance/migration.sql'),'utf8'));
    const {ORDER}=require('../services/outsidePayments/orders');
    const bill=()=>ORDER.load(client(db),'one',{lock:false});
    assert.equal((await bill()).blocked,null); // existing order
    await db.query('UPDATE "BusinessOrder" SET "awaitingShop"=true,"heldUntil"=now(),"expiresAt"=now() WHERE id=$1',['one']);
    assert.equal((await bill()).blocked?.code,'WAITING_FOR_SHOP');
    const shop=require('../services/shopReceipts');
    const base='/shop/business/biz';
    const order='/shop/orders/one';
    const accept={amount:'23.40',outlet:'a'};
    const grant={employee:'staff',outlet:'a',grant:true};
    await as(3,'put',base+'/method').send(method).expect(403);
    await as(2,'post',order+'/accept').send({...accept,amount:'21'}).expect(409);
    assert.equal((await bill()).blocked?.code,'WAITING_FOR_SHOP');
    await as(2,'post',order+'/accept').send(accept).expect(200);
    assert.equal((await bill()).blocked,null);
    const windowOf=async()=> (await db.query('SELECT "expiresAt","heldUntil" FROM "BusinessOrder" WHERE id=$1',['one'])).rows[0];
    const window=await windowOf();
    assert.ok(window.expiresAt>Date.now()+23*3600000);
    assert.ok(window.heldUntil>Date.now()+240000);
    await as(2,'post',order+'/accept').send(accept).expect(409);
    assert.deepEqual(await windowOf(),window);
    // The current staff action works without a branch or a receipt. A later
    // legacy action cannot give the same buyer another payment window.
    await db.query('UPDATE "BusinessOrder" SET "awaitingShop"=true WHERE id=$1',['two']);
    const hold=require('../services/itemHold');
    assert.equal(await hold.acceptRequest(client(db),'two','other'),0);
    assert.equal(await hold.acceptRequest(client(db),'two','biz'),1);
    assert.equal(await hold.acceptRequest(client(db),'two','biz'),0);
    assert.equal((await ORDER.load(client(db),'two',{lock:false})).blocked,null);
    assert.equal((await as(1,'get',order).expect(200)).body.waiting,true);
    const {revision}= (await as(2,'put',base+'/method').send(method).expect(200)).body;
    assert.equal((await as(1,'get',order)).body.waiting,true);
    await client(db).$transaction(tx=>shop.approve(tx,4,'biz',revision,true));
    assert.equal((await as(1,'get','/shop/orders/two')).body.waiting,true);
    await as(2,'post','/shop/orders/two/quote').send({...accept,version:0,total:'21.00'}).expect(409);
    await as(2,'post','/shop/orders/two/accept').send({...accept,outlet:'b'}).expect(200);
    assert.deepEqual((await as(1,'get',order)).body.record.destination,method);
    await as(2,'put',base+'/grant').send(grant).expect(200);
    await as(3,'get','/shop/orders/two').expect(403);
    await as(3,'put',base+'/grant').send({...grant,outlet:'b'}).expect(403);
    assert.equal((await as(3,'get',base).expect(200)).body.orders.length,1);
    await as(2,'get',base).expect(200);
    const submit=()=>as(1,'post',order+'/proof').field({revision,version:'1',sender:'Ama',amount:'23.40',
      reference:'shop-reference',paidAt:'2026-01-01T12:00:00Z'}).attach('receipt',image,'proof.png');
    const beforeProof=notices.length;
    const submitted=(await submit().expect(200)).body;
    assert.equal(submitted.record.status,'AWAITING_RECIPIENT');
    assert.equal(submitted.shopNotice,undefined);
    const history = (await as(1,'get','/shop/records').expect(200)).body.records;
    assert.equal(history.length,1);
    assert.equal(history[0].status,'AWAITING_RECIPIENT');
    assert.equal(history[0].amount,'23.40');
    assert.ok(!JSON.stringify(history).includes('shop-reference'));
    assert.deepEqual((await as(2,'get','/shop/records').expect(200)).body.records,[]);
    assert.deepEqual((await as(1,'get','/shop/records?cursor=one').expect(200)).body.records,[]);
    await submit().expect(409);
    // The owner and this outlet's reviewer each hear once, never the buyer.
    assert.deepEqual(notices.slice(beforeProof).map(n=>n.userId),[2,3]);
    assert.ok(notices.slice(beforeProof).every(n=>!/23\.40|shop-reference|0000000001/.test(JSON.stringify(n))));
    await as(3,'get',order+'/proof').expect(200);
    await as(2,'put',base+'/grant').send({...grant,grant:false}).expect(200);
    await as(3,'get',order+'/proof').expect(403);
    await as(3,'post',order+'/review').send({...confirm,checkedExternally:true}).expect(403);
    await as(2,'post',order+'/review').send(confirm).expect(400);
    await as(2,'post',order+'/review').send({type:'DISPUTE',version:2}).expect(400);
    await as(2,'put',base+'/grant').send(grant).expect(200);
    const beforeReview=notices.length;
    await as(3,'post',order+'/review').send({...confirm,checkedExternally:true}).expect(200);
    assert.deepEqual(notices.slice(beforeReview).map(n=>[n.userId,n.actionPayload.route]),[[1,'/my-orders']]);
    assert.match(notices.at(-1).body,/confirmed/);
    // Carried over to the record every kind of bill shares, with one income line.
    const shared=(await db.query('SELECT status,received::text AS received FROM "OutsidePayment" WHERE "billId"=$1',['one'])).rows;
    assert.deepEqual(shared,[{status:'CONFIRMED',received:'23.40'}]);
    // What the older routes write is in the bill's chain too.
    const chain=(await db.query('SELECT a.hash,a."prevHash",azm_payment_entry_hash(a) AS own FROM "ShopPaymentActivity" a WHERE chain=$1 ORDER BY place',['ORDER:one'])).rows;
    assert.ok(chain.length>=3);
    chain.forEach((entry,i)=>{ assert.equal(entry.hash,entry.own); assert.equal(entry.prevHash,i ? chain[i-1].hash : null); });
    assert.deepEqual(income.map(e=>[e.sourceType,e.sourceId,String(e.amountGhs)]),[['ORDER_OUTSIDE','one','23.4']]);
    const audit=(await as(2,'get',order+'/history').expect(200)).body.history.at(-1);
    assert.equal(audit.actor,3);
    assert.equal(audit.employee,'staff');
    assert.equal(audit.outlet,'a');
    assert.equal(audit.orderId,'one');
    assert.ok(audit.created);
    assert.equal((await shop.queue(client(db))).accounts[0].method.channel,'MOMO');
    const outside=require('../services/outsidePayments');
    const requestOrder={ kind:'ORDER', id:'three' };
    await db.query('UPDATE "BusinessOrder" SET "awaitingShop"=true WHERE id=$1',['three']);
    const pending=(await outside.read(client(db),{user:1},requestOrder)).payment;
    assert.equal(pending.details,null);
    assert.equal(pending.payAtBusiness,false);
    assert.equal(pending.blocked.code,'WAITING_FOR_SHOP');
    assert.ok(!pending.next.includes('SEND_PROOF'));
    await assert.rejects(outside.sendProof(client(db),{user:1},{
        ...requestOrder, proof:'DETAILS', input:{version:0,revision,amount:'23.40',transactionId:'EARLY'}
    }), e=>e.code==='WAITING_FOR_SHOP');
    const thirdShop='/shop/orders/three';
    await as(2,'post',thirdShop+'/accept').send(accept).expect(200);
    await as(1,'post',thirdShop+'/proof').field({revision,version:'1',sender:'Ama',amount:'24.00',
      reference:'another-transfer',paidAt:'2026-01-01T12:00:00Z'}).attach('receipt',image,'proof.png').expect(200);
    await as(2,'post',thirdShop+'/review').send({...confirm,checkedExternally:true}).expect(400);
    await as(2,'post',thirdShop+'/review').send({version:2,type:'DISPUTE',reason:'MORE',received:'24.00'}).expect(200);
    assert.equal((await as(1,'get',thirdShop)).body.record.dispute.received,'24.00');
    assert.equal(notices.at(-1).userId,1);
    assert.match(notices.at(-1).body,/reported an issue/);
    await as(1,'get',thirdShop+'/history').expect(403);
    await as(3,'put',base+'/method').send(method).expect(403);
    await db.query('UPDATE "BusinessOrder" SET "awaitingShop"=true WHERE id=$1',['four']);
    const fourth='/shop/orders/four';
    const offer={...accept,version:0,total:'22.75'};
    await as(3,'post',fourth+'/quote').send(offer).expect(403);
    const sentQuote=await as(2,'post',fourth+'/quote').send(offer).expect(200);
    assert.equal(sentQuote.body.quoteRecipient,undefined);
    assert.equal((await ORDER.load(client(db),'four',{lock:false})).blocked.code,'PRICE_OFFERED');
    assert.equal(notices.at(-1).userId,1);
    assert.deepEqual(notices.at(-1).actionPayload,{action:'VIEW_SHOP_QUOTE',route:'/my-orders'});
    assert.equal(JSON.stringify(notices.at(-1)).includes(offer.total),false);
    await as(2,'post',fourth+'/accept').send(accept).expect(409);
    await as(2,'post',fourth+'/quote').send({...offer,version:1,total:'19.99'}).expect(200);
    const waiting=(await as(1,'get',fourth).expect(200)).body;
    assert.equal(waiting.quote.discount,'3.41');
    assert.equal(waiting.record,undefined);
    assert.equal(waiting.title,'Shirt');
    const merchant=(await as(2,'get',base).expect(200)).body.orders.find(o=>o.id==='four');
    assert.equal(merchant.quote.version,2);
    assert.equal(merchant.quote.total,'19.99');
    const reply=(version,decision)=>as(1,'post',fourth+'/quote/decision').send({version,decision});
    await reply(1,'ACCEPTED').expect(409);
    await reply(2,'DECLINED').expect(200);
    assert.equal((await ORDER.load(client(db),'four',{lock:false})).blocked.code,'WAITING_FOR_SHOP');
    await reply(2,'ACCEPTED').expect(409);
    await as(2,'post',fourth+'/quote').send({...offer,version:2,total:'18.99'}).expect(200);
    // An outlet can close while the customer is looking at a quote. A
    // refused acceptance must roll back the decision and activity entry.
    await db.query('UPDATE "BusinessLocation" SET "isActive"=false WHERE id=$1',['a']);
    await reply(3,'ACCEPTED').expect(403);
    assert.equal((await as(1,'get',fourth).expect(200)).body.quote.status,'SENT');
    assert.equal((await db.query('SELECT * FROM "ShopPaymentActivity" WHERE "orderId"=$1 AND action=$2',
        ['four','QUOTE_ACCEPTED'])).rows.length,0);
    await db.query('UPDATE "BusinessLocation" SET "isActive"=true WHERE id=$1',['a']);
    await reply(3,'ACCEPTED').expect(200);
    assert.equal((await ORDER.load(client(db),'four',{lock:false})).blocked,null);
    await reply(3,'ACCEPTED').expect(409);
    const agreed=(await as(1,'get',fourth).expect(200)).body.record;
    assert.equal(agreed.amount,'18.99');
    assert.deepEqual(agreed.destination,method);
    assert.equal(agreed.status,'AWAITING_PROOF');
    assert.deepEqual((await db.query('SELECT decision FROM "ShopOrderQuote" ORDER BY version')).rows.map(q=>q.decision),
        ['SUPERSEDED','DECLINED','ACCEPTED']);
    // A new account waits for Azaman. Until it is approved customers still see
    // the approved one; afterwards what this order showed no longer applies.
    const replacement=(await as(2,'put',base+'/method').send({...method,accountNumber:'0000000009'}).expect(200)).body;
    assert.equal(replacement.approved,false);
    assert.deepEqual((await as(1,'get',fourth).expect(200)).body.record.destination,method);
    assert.equal((await as(1,'get',fourth)).body.record.destination.check,undefined);
    await client(db).$transaction(tx=>shop.approve(tx,4,'biz',replacement.revision,true));
    assert.equal(notices.filter(n=>n.actionPayload.action==='VIEW_SHOP_QUOTE').length,3);
    const paused=(await as(1,'get',fourth).expect(200)).body;
    assert.equal(paused.quote.status,'ACCEPTED');
    assert.equal(paused.record,undefined);
    assert.equal((await as(1,'get','/shop/orders/two')).body.waiting,true);
    await assert.rejects(client(db).$transaction(tx=>shop.approve(tx,4,'biz',revision,true)));
    assert.equal((await db.query('SELECT status FROM "BusinessOrder" WHERE id=\'one\'')).rows[0].status,'AWAITING_PAYMENT');
    // Model the empty tables produced by Prisma db push in both CI workflows.
    const { paymentGuardsSql } = require('./ciPaymentGuards');
    await db.exec(`
        CREATE SCHEMA ci_guard;
        SET search_path TO ci_guard;
        CREATE TABLE "Friendship" (id text PRIMARY KEY, "requesterId" integer, "addresseeId" integer, status text);
        CREATE TABLE "ExternalPayment" ("friendshipId" text, "creatorId" integer,
            "requesterId" integer NOT NULL, "addresseeId" integer NOT NULL);
        CREATE TABLE "BusinessOrder" ("awaitingShop" boolean, "shopAcceptedAt" timestamptz);
        INSERT INTO "Friendship" VALUES ('pair', 1, 2, 'ACCEPTED');
    `);
    await assert.rejects(verifyPaymentParticipants(db), /missing or incomplete/);
    await db.exec(paymentGuardsSql());
    await verifyPaymentParticipants(db);
    const inserted = await db.query(`INSERT INTO "ExternalPayment" ("friendshipId", "creatorId")
        VALUES ('pair', 1) RETURNING "requesterId", "addresseeId"`);
    assert.deepEqual(inserted.rows, [{ requesterId: 1, addresseeId: 2 }]);
    await assert.rejects(db.query(`INSERT INTO "ExternalPayment" ("friendshipId", "creatorId")
        VALUES ('pair', 3)`), /payment_participants/);
    await assert.rejects(db.query('INSERT INTO "BusinessOrder" VALUES (true, now())'), /shop_acceptance_state/);
    await db.exec('RESET search_path');
    delete process.env.ENCRYPTION_KEY;
    await as(2, 'put', '/method').send(method).expect(503);
}

const db = new PGlite();
run(db).finally(() => db.close()).catch(err => { console.error(err); process.exitCode = 1; });
