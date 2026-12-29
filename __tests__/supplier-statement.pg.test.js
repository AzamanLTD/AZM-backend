'use strict';

const { randomUUID } = require('node:crypto');
const express = require('express');
const request = require('supertest');
const { PrismaClient } = require('@prisma/client');
jest.mock('../middleware/authMiddleware', () => ({ protect(req, res, next) {
    req.user = { id: Number(req.get('x-member')), role: 'USER' };
    next();
} }));
jest.mock('../middleware/banGuardMiddleware', () => ({ protectActive: (req, res, next) => next() }));
jest.mock('../src/config/logger', () => ({ info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() }));
const router = require('../routes/businessOSRoutes');
const run = process.env.TEST_DATABASE_URL ? describe : describe.skip;

run('supplier statements in PostgreSQL', () => {
    const tag = randomUUID().slice(0, 10);
    const app = express();
    const shops = [];
    let db;
    beforeAll(async () => {
        db = new PrismaClient({ datasourceUrl: process.env.TEST_DATABASE_URL });
        app.use(express.json());
        app.set('prisma', db);
        app.use(router);
        for (const i of [1, 2]) {
            const name = 'statement' + tag + i;
            const user = await db.user.create({ data: { username: name, email: name + '@example.test', password: 'x' } });
            const shop = await db.businessProfile.create({ data: {
                userId: user.id, bizId: 'BIZ-STAT-' + user.id, businessName: name, category: 'RETAIL',
            } });
            const supplier = await db.supplier.create({ data: { businessProfileId: shop.id, name } });
            shops.push({ user, shop, supplier });
        }
    });
    afterAll(async () => {
        for (const { supplier, shop, user } of shops) {
            await db.supplierStatementEntry.deleteMany({ where: { supplierId: supplier.id } });
            await db.businessProfile.delete({ where: { id: shop.id } });
            await db.user.delete({ where: { id: user.id } });
        }
        await db.$disconnect();
    });
    beforeEach(async () => {
        await db.supplierStatementEntry.deleteMany({ where: { supplierId: shops[0].supplier.id } });
    });
    function call(method, business = 0, member = 0) {
        const r = request(app)[method]('/retail/suppliers/' + shops[0].supplier.id + '/statement')
            .set('x-member', String(shops[member].user.id));
        return business === null ? r : r.set('x-azaman-business', shops[business].shop.id);
    }
    const invoice = () => ({ requestId: randomUUID(), amountGhs: '12.35', kind: 'INVOICE', reference: 'Bill A', expectedOutstandingGhs: '0.00' });
    const pay = ref => ({ ...invoice(), kind: 'PAYMENT', reference: ref, amountGhs: '10.05', expectedOutstandingGhs: '12.35' });
    const write = data => call('post').send(data);

    test('both reads and writes require a selected workplace, membership and its own supplier', async () => {
        for (const method of ['get', 'post']) {
            await call(method, null).expect(403);
            await call(method, 1).expect(403);
            const other = call(method, 1, 1);
            if (method === 'post') other.send(invoice());
            await other.expect(404);
        }
    });
    test('retries, reused references and competing payments do not double count', async () => {
        const first = invoice();
        const saved = await write(first).expect(200);
        expect((await write(first).expect(200)).body.entry).toEqual(saved.body.entry);
        await write({ ...first, amountGhs: '8.00' }).expect(409);
        await write({ ...invoice(), reference: ' bill   a ' }).expect(409);
        await write({ ...pay('excess'), amountGhs: '12.36' }).expect(409);
        const results = await Promise.all(['R1','R2'].map(ref => write(pay(ref))));
        expect(results.map(r => r.status).sort()).toEqual([200, 409]);
        const { body } = await call('get').expect(200);
        expect(body.statement).toMatchObject({ billedGhs: '12.35', paidGhs: '10.05', outstandingGhs: '2.30', hasMore: false });
        expect(body.statement.entries).toHaveLength(2);
        await request(app).delete('/retail/suppliers/' + shops[0].supplier.id)
            .set('x-member', String(shops[0].user.id)).set('x-azaman-business', shops[0].shop.id).expect(409);
    });
    test('the same request recorded concurrently produces a single receipt', async () => {
        const input = invoice();
        const [a, b] = await Promise.all([write(input).expect(200), write(input).expect(200)]);
        expect(a.body.entry.id).toEqual(b.body.entry.id);
        const { body } = await call('get').expect(200);
        expect(body.statement.entries).toHaveLength(1);
        expect(body.statement.outstandingGhs).toBe('12.35');
        await write({ ...pay('close'), amountGhs: '12.35' }).expect(200);
        expect((await call('get')).body.statement.outstandingGhs).toBe('0.00');
    });

    test('rejects ambiguous, negative, excessive and sub-pesewa amounts', async () => {
        for (const amountGhs of [null, 1, '1e2', '-1', '0.00', '1.001', '10000000000']) {
            await write({ ...invoice(), amountGhs }).expect(400);
        }
    });
    test('older invoices count even when only fifty are returned', async () => {
        await db.supplierStatementEntry.createMany({ data: Array.from({ length: 53 }, (_, i) => ({
            supplierId: shops[0].supplier.id, kind: 'INVOICE', amountGhs: '0.10', requestId: randomUUID(),
            reference: String(i), referenceKey: String(i), createdById: shops[0].user.id,
        })) });
        const { body } = await call('get').expect(200);
        expect(body.statement.entries).toHaveLength(50);
        expect(body.statement).toMatchObject({ outstandingGhs: '5.30', hasMore: true });
    });
});
