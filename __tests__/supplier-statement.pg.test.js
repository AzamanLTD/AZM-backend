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

    test('a reviewed invoice or payment requires both valid totals or neither', async () => {
        const first = invoice();
        for (const partial of [
            { expectedBilledGhs: '0.00' }, { expectedPaidGhs: '0.00' },
            { expectedBilledGhs: '0.00', expectedPaidGhs: null },
            { expectedBilledGhs: '1.00', expectedPaidGhs: 1 },
            { expectedBilledGhs: '0.001', expectedPaidGhs: '0.001' },
            { expectedBilledGhs: '1.00', expectedPaidGhs: '0.99' },
            { expectedBilledGhs: '999999999999999999999999.99', expectedPaidGhs: '999999999999999999999999.98' },
        ]) {
            const result = await write({ ...first, ...partial }).expect(400);
            expect(result.body.code).toBe('INVALID_STATEMENT_ENTRY');
        }
        expect((await call('get').expect(200)).body.statement.entries).toEqual([]);
        await write({ ...first, expectedBilledGhs: '0', expectedPaidGhs: '0.0' }).expect(200);
        await write(pay('legacy')).expect(200);
    });

    test('equal new invoice and payment invalidate a review but preserve the original receipt', async () => {
        const first = { ...invoice(), expectedBilledGhs: '0.00', expectedPaidGhs: '0.00' };
        const saved = (await write(first).expect(200)).body.entry;
        const stale = { ...pay('late'), expectedBilledGhs: '12.35', expectedPaidGhs: '0.00' };
        await write({ ...stale, requestId: randomUUID(), reference: 'paid' }).expect(200);
        await write({ ...invoice(), reference: 'Bill B', amountGhs: '10.05', expectedOutstandingGhs: '2.30' }).expect(200);
        expect((await write(stale).expect(409)).body.code).toBe('BALANCE_CHANGED');
        expect((await write(first).expect(200)).body.entry).toEqual(saved);
        const current = (await call('get').expect(200)).body.statement;
        expect(current).toMatchObject({ outstandingGhs: '12.35', billedGhs: '22.40', paidGhs: '10.05' });
        expect(current.entries).toHaveLength(3);
        await write({ ...stale, expectedBilledGhs: '22.40', expectedPaidGhs: '10.05' }).expect(200);
    });

    // The second owner is also employed at the first business. Requests use
    // its explicit header so no rights from the owned business can transfer.
    const employ = () => db.businessEmployee.create({ data: {
        businessProfileId: shops[0].shop.id, userId: shops[1].user.id, permissions: ['retail.manage'],
    } });

    test.each(['older page', 'new payment', 'lost receipt'])(
        'a revocation after middleware denies the %s before accessing the statement',
        async scenario => {
            const employee = await employ();
            const other = new PrismaClient({ datasourceUrl: process.env.TEST_DATABASE_URL });
            const first = invoice();
            const overlay = (source, methods) => new Proxy({}, {
                get: (_target, key) => Object.hasOwn(methods, key) ? methods[key] : source[key],
            });
            let revoked = false;
            try {
                const saved = (await call('post', 0, 1).send(first).expect(200)).body.entry;
                // Commit on a separate connection precisely as the statement
                // obtains its supplier lock, after the route accepted the job.
                app.set('prisma', overlay(db, {
                    $transaction: (work, options) => db.$transaction(tx => work(overlay(tx, {
                        $queryRaw: async (...args) => {
                            const result = await tx.$queryRaw(...args);
                            if (!revoked && String(args[0]).includes('FROM "Supplier"')) {
                                await other.businessEmployee.update({
                                    where: { id: employee.id }, data: scenario === 'lost receipt'
                                        ? { status: 'SUSPENDED' } : { permissions: ['retail.view'] },
                                });
                                revoked = true;
                            }
                            return result;
                        },
                    })), options),
                }));
                const action = scenario === 'older page'
                    ? call('get', 0, 1).query({ cursor: saved.id })
                    : call('post', 0, 1).send(scenario === 'lost receipt' ? first : pay('late'));
                const response = await action.expect(403);
                expect(revoked).toBe(true);
                expect(response.body.code).toBe('SUPPLIER_ACCESS');
                expect(response.body).not.toHaveProperty('entry');
                expect(response.body).not.toHaveProperty('statement');
                expect(await db.supplierStatementEntry.count({ where: { supplierId: shops[0].supplier.id } })).toBe(1);
            } finally {
                app.set('prisma', db);
                await other.$disconnect();
                await db.businessEmployee.delete({ where: { id: employee.id } });
            }
        },
    );

    test('business-wide active rights cover supplier history while outlet grants and suspended shops do not', async () => {
        const employee = await employ();
        const businessProfileId = employee.businessProfileId;
        const role = await db.businessRole.create({ data: {
            businessProfileId, key: 'BOOKS', label: 'Supplier accounts', permissions: ['retail.manage'],
        } });
        try {
            const outlet = await db.businessLocation.create({ data: {
                businessProfileId, label: 'Shop floor', address: 'Accra', latitude: 5.56, longitude: -0.18,
            } });
            const grant = await db.employeeRoleAssignment.create({ data: {
                businessProfileId, employeeId: employee.id, roleId: role.id, locationId: outlet.id,
            } });
            const change = data => db.employeeRoleAssignment.update({ where: { id: grant.id }, data });
            const denied = async () => {
                await call('get', 0, 1).expect(403);
                await call('post', 0, 1).send(invoice()).expect(403);
            };
            await denied();
            await change({ locationId: null, revokes: ['retail.manage'] });
            await denied();
            await change({ revokes: [], expiresAt: new Date(Date.now() - 1000) });
            await denied();
            await change({ expiresAt: null });
            await call('post', 0, 1).send(invoice()).expect(200);
            expect((await call('get', 0, 1).expect(200)).body.statement.outstandingGhs).toBe('12.35');
            await db.businessProfile.update({ where: { id: businessProfileId }, data: { isSuspended: true } });
            await denied();
            await call('get').expect(403);
            await write(pay('payment')).expect(403);
        } finally {
            await db.businessProfile.update({ where: { id: businessProfileId }, data: { isSuspended: false } });
            await db.businessEmployee.delete({ where: { id: employee.id } });
            await db.businessRole.delete({ where: { id: role.id } });
        }
    });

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
    test('tied timestamps page once in order and a newer payment updates every page balance', async () => {
        const supplierId = shops[0].supplier.id;
        const entries = Array.from({ length: 102 }, (_, i) => ({
            id: randomUUID(), supplierId, kind: 'INVOICE', amountGhs: '0.25', requestId: randomUUID(),
            reference: String(i), referenceKey: String(i), createdById: shops[0].user.id,
            createdAt: new Date(i < 100 ? '2020-01-02T00:00:00Z' : '2020-01-01T00:00:00Z'),
        }));
        await db.supplierStatementEntry.createMany({ data: entries });
        const ordered = await db.supplierStatementEntry.findMany({
            where: { supplierId }, orderBy: [{ createdAt: 'desc' }, { id: 'desc' }], select: { id: true },
        });
        const page = async cursor => (await call('get').query(cursor ? { cursor } : {})
            .expect('Cache-Control', 'no-store').expect(200)).body.statement;
        const first = await page();
        expect(first).toMatchObject({
            hasMore: true, nextCursor: ordered[49].id, billedGhs: '25.50', paidGhs: '0.00', outstandingGhs: '25.50',
        });
        await write({ ...pay('late'), expectedOutstandingGhs: '25.50' }).expect(200);
        const second = await page(first.nextCursor);
        const last = await page(second.nextCursor);
        expect(second).toMatchObject({ hasMore: true, nextCursor: ordered[99].id });
        expect(last).toMatchObject({ hasMore: false, nextCursor: null });
        for (const value of [second, last]) {
            expect(value).toMatchObject({ supplierId, billedGhs: '25.50', paidGhs: '10.05', outstandingGhs: '15.45' });
        }
        expect([first, second, last].flatMap(s => s.entries.map(row => row.id))).toEqual(ordered.map(row => row.id));
        expect(await page(first.nextCursor)).toEqual(second);
        const finalFifty = await page(ordered[51].id);
        expect(finalFifty.entries).toHaveLength(50);
        expect(finalFifty).toMatchObject({ hasMore: false, nextCursor: null });
        expect((await page(ordered[101].id)).entries).toEqual([]);
    });

    test('an unknown or foreign cursor cannot jump statements or bypass workplace access', async () => {
        const mine = (await write(invoice()).expect(200)).body.entry.id;
        const foreign = await db.supplierStatementEntry.create({ data: {
            supplierId: shops[1].supplier.id, kind: 'INVOICE', amountGhs: '1.00', requestId: randomUUID(),
            reference: 'Elsewhere', referenceKey: 'elsewhere', createdById: shops[1].user.id,
        } });
        for (const cursor of ['', 'invalid', randomUUID(), foreign.id, [mine, mine]]) {
            const response = await call('get').query({ cursor }).expect(400);
            expect(response.body).toMatchObject({ success: false, code: 'INVALID_STATEMENT_CURSOR' });
            expect(response.body.statement).toBeUndefined();
        }
        await call('get', null).query({ cursor: mine }).expect(403);
        await call('get', 1).query({ cursor: mine }).expect(403);
        await call('get', 1, 1).query({ cursor: mine }).expect(404);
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
