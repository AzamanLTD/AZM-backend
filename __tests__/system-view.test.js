// =============================================================================
// The two reads behind the admin System page.
//   /system-health/overview   reports.view; a part that fails is null with a reason
//   /system-health/attention  any verified admin; each count needs its own right
// No secret, and no zero standing in for "not known", may leave either one.
// =============================================================================
process.env.JWT_SECRET = process.env.JWT_SECRET || 'test-only-secret-for-system-view';
jest.mock('../src/config/logger', () => ({ info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() }));

const express = require('express');
const request = require('supertest');
const { requireEffectivePermission, requireEffectiveAdminRole } = require('../middleware/requireEffectivePermission');
const { createSystemView } = require('../src/observability/systemView');
const { createAttention } = require('../src/observability/attention');
const { createProviderActivity } = require('../src/observability/providerActivity');
const { listProviders } = require('../src/observability/providers');
const { cached } = require('../src/observability/cachedRead');
const { safeError } = require('../src/observability/safeError');

const ROLES = { 1: 'FINANCE_ADMIN', 2: 'READ_ONLY_ADMIN', 3: 'SUPPORT_ADMIN' };
const OLDEST = new Date('2026-10-23T09:00:00Z');

function fakePrisma({ counts = {}, broken = [] } = {}) {
    const calls = [];
    const model = (name) => ({
        count: (args) => () => { calls.push({ name, args }); if (broken.includes(name)) throw new Error('canceling statement due to statement timeout'); return counts[name] ?? 0; },
        aggregate: ({ where, _min }) => () => {
            calls.push({ name, args: { where } });
            if (broken.includes(name)) throw new Error('relation does not exist');
            const count = counts[name] ?? 0;
            return { _count: { _all: count }, _min: { [Object.keys(_min)[0]]: count ? OLDEST : null } };
        },
    });
    const prisma = {
        calls,
        adminRoleAssignment: { findUnique: async ({ where }) => (ROLES[where.userId] ? { userId: where.userId, role: ROLES[where.userId], assignedAt: new Date('2026-02-01') } : null) },
        user: { ...model('user'), findUnique: async () => ({ role: 'ADMIN', isDeleted: false, banStatus: 'ACTIVE', createdAt: new Date('2026-01-01') }) },
        $executeRawUnsafe: (sql) => () => { calls.push({ sql }); return 0; },
        $queryRaw: (strings) => () => {
            const sql = strings.join('?');
            if (broken.includes('database')) throw new Error('down');
            if (broken.includes('size') && /pg_database_size/.test(sql)) throw new Error('statement timeout');
            return /pg_database_size/.test(sql) ? [{ size: 73400320, connections: 4, allowed: 100 }] : [{ one: 1 }];
        },
        $queryRawUnsafe: async (sql) => {
            if (broken.includes('reconciliation')) throw new Error('relation "ReconciliationException" does not exist');
            if (/GROUP BY/.test(sql)) return [];
            if (/FILTER/.test(sql)) return [{ open: 3n, total: 9n, oldest_open: OLDEST }];
            return [{ count: 1 }];
        },
        // The array form: each read runs inside the one short transaction.
        $transaction: async (reads) => reads.map((run) => run()),
    };
    for (const name of ['businessOrder', 'reservation', 'transitBooking', 'directMessage', 'webhookDelivery', 'withdrawal', 'trade', 'escrowDispute', 'supportConversation', 'businessProfile', 'vendorApplication', 'adminWarRoomAlert', 'accountDeletionRequest']) prisma[name] = model(name);
    return prisma;
}

const sockets = new Map([
    ['a', { user: { id: 5, role: 'USER' } }], ['b', { user: { id: 5, role: 'USER' } }],
    ['c', { user: { id: 6, role: 'VENDOR' } }], ['d', { user: { id: 1, role: 'ADMIN' } }], ['e', {}],
]);

function serve(prisma, settings = {}) {
    const app = express();
    app.set('prisma', prisma);
    app.set('socketio', { of: () => ({ sockets }) });
    app.set('wsBridge', { wsClients: new Map([['6', new Set()], ['9', new Set()]]) });
    app.set('redisStatus', () => 'connected');
    app.set('scheduler', { getJobStatus: () => ({ mode: 'distributed', scheduling: true, jobs: [] }) });
    for (const [key, value] of Object.entries(settings)) app.set(key, value);
    app.use((req, _res, next) => { req.user = { id: Number(req.get('x-user')), role: 'ADMIN' }; next(); });
    app.get('/overview', requireEffectivePermission('reports.view'), createSystemView().getOverview);
    app.get('/attention', requireEffectiveAdminRole(), createAttention().getAttention);
    return app;
}
const get = (app, path, user) => request(app).get(path).set('x-user', String(user));

describe('GET /system-health/overview', () => {
    test('needs reports.view', async () => {
        const res = await get(serve(fakePrisma()), '/overview', 1);
        expect(res.status).toBe(403);
        expect(res.body.requiredPermissions).toEqual(['reports.view']);
    });

    test('gives every part of the system in one answer', async () => {
        const prisma = fakePrisma({ counts: { businessOrder: 12, user: 4, webhookDelivery: 2 } });
        const res = await get(serve(prisma), '/overview', 2);
        expect(res.status).toBe(200);
        expect(res.headers['cache-control']).toBe('private, no-store');
        const { data } = res.body;
        expect(data.server).toMatchObject({ node: process.version, uptimeSeconds: expect.any(Number), memory: { rssBytes: expect.any(Number) } });
        expect(data.database).toMatchObject({ reachable: true, pingMillis: expect.any(Number), details: { value: { sizeBytes: 73400320, connections: 4, maxConnections: 100 } } });
        expect(data.queue.value).toMatchObject({ waiting: 2, failedLastDay: 2 });
        expect(data.jobs.value).toMatchObject({ mode: 'distributed', scheduling: true });
        expect(data.activity.value.items.find((item) => item.key === 'orders')).toMatchObject({ today: 12, yesterdayByNow: 12, reason: null });
        expect(data.cache).toEqual({ state: 'connected' });
        // Person 5 is on two screens and person 6 on two connections: three people, one admin.
        expect(data.connected.value).toEqual({ people: 3, admins: 1 });
    });

    test('every database read is stopped by the database itself after a short time', async () => {
        const prisma = fakePrisma();
        await get(serve(prisma), '/overview', 2);
        expect(prisma.calls.filter((call) => call.sql).every((call) => /^SET LOCAL statement_timeout = \d+$/.test(call.sql))).toBe(true);
        expect(prisma.calls.filter((call) => call.sql).length).toBeGreaterThanOrEqual(8);
    });

    test('the shared size sample has a bounded budget and can fail independently', async () => {
        const prisma = fakePrisma({ broken: ['size'] });
        const { body } = await get(serve(prisma), '/overview', 2);
        expect(body.data.database).toMatchObject({
            reachable: true, details: { value: null, reason: 'The database did not say.' },
        });
        expect(body.data.activity.value.items.every(item => item.reason === null)).toBe(true);
        expect(body.data.queue.reason).toBeNull();
        const limits = prisma.calls.filter(call => call.sql).map(call => call.sql);
        expect(limits.filter(s => s === 'SET LOCAL statement_timeout = 3000')).toHaveLength(2);
        expect(limits.filter(s => s === 'SET LOCAL statement_timeout = 1500')).toHaveLength(limits.length - 2);
    });

    test('request figures say why they are missing instead of showing zero', async () => {
        const res = await get(serve(fakePrisma()), '/overview', 2);
        expect(res.body.data.requests).toEqual({ value: null, reason: expect.stringContaining('OPERATIONS_ENABLED') });
    });

    test('one count that fails is unknown; the others still answer', async () => {
        const res = await get(serve(fakePrisma({ counts: { reservation: 3 }, broken: ['businessOrder'] })), '/overview', 2);
        const items = Object.fromEntries(res.body.data.activity.value.items.map((item) => [item.key, item]));
        expect(items.orders).toMatchObject({ today: null, yesterdayByNow: null, reason: expect.any(String) });
        expect(items.bookings).toMatchObject({ today: 3, reason: null });
        expect(JSON.stringify(res.body)).not.toMatch(/statement timeout/);
    });

    test('with the database down it still answers, and counts nothing', async () => {
        const res = await get(serve(fakePrisma({ broken: ['database'] })), '/overview', 2);
        expect(res.status).toBe(200);
        expect(res.body.data.database).toMatchObject({ reachable: false, pingMillis: null, details: { value: null } });
        expect(res.body.data.activity).toEqual({ value: null, reason: 'The database did not answer.' });
        expect(res.body.data.server.uptimeSeconds).toEqual(expect.any(Number));
    });

    test('parts that did not start are unknown, not zero', async () => {
        const res = await get(serve(fakePrisma(), { socketio: undefined, scheduler: undefined }), '/overview', 2);
        expect(res.body.data.connected).toEqual({ value: null, reason: expect.any(String) });
        expect(res.body.data.jobs).toEqual({ value: null, reason: expect.any(String) });
    });

    test('asking again within a few seconds does not ask the database again', async () => {
        const prisma = fakePrisma();
        const app = serve(prisma);
        await Promise.all([get(app, '/overview', 2), get(app, '/overview', 2)]);
        const asked = prisma.calls.length;
        await get(app, '/overview', 2);
        expect(prisma.calls.length).toBe(asked);
    });
});

describe('GET /system-health/attention', () => {
    const byKey = (res) => Object.fromEntries(res.body.data.items.map((item) => [item.key, item]));

    test('counts each queue with its oldest item', async () => {
        const res = await get(serve(fakePrisma({ counts: { withdrawal: 1, trade: 2 } })), '/attention', 4);
        expect(res.status).toBe(200);
        const items = byKey(res);
        expect(items).not.toHaveProperty('vendors');
        expect(items.withdrawals).toMatchObject({ allowed: true, count: 1, stuck: 1, oldestAt: OLDEST.toISOString() });
        expect(items.tradeDisputes).toMatchObject({ count: 2 });
        expect(items.reconciliation).toMatchObject({ count: 3, stuckDeposits: 1 });
        expect(items.escrowDisputes).toMatchObject({ count: 0, oldestAt: null, reason: null });
    });

    test('an admin gets counts only for the work their role may open', async () => {
        const prisma = fakePrisma({ counts: { withdrawal: 1, trade: 2, user: 6 } });
        const support = byKey(await get(serve(prisma), '/attention', 3));
        expect(support.withdrawals).toMatchObject({ allowed: false, needs: 'withdrawals.review', count: null });
        expect(support.reconciliation).toMatchObject({ allowed: false, count: null });
        expect(support.tradeDisputes).toMatchObject({ allowed: true, count: 2 });
        expect(prisma.calls.some((call) => call.name === 'withdrawal')).toBe(false);
        const finance = byKey(await get(serve(prisma), '/attention', 1));
        expect(finance.withdrawals).toMatchObject({ allowed: true, count: 1 });
        expect(finance.tradeDisputes).toMatchObject({ allowed: false, count: null });
    });

    test('uses fewer bounded transactions and reuses only permitted counts across callers', async () => {
        const db = fakePrisma({ counts: { trade: 3, user: 2, businessProfile: 5, accountDeletionRequest: 1 } });
        const app = serve(db);
        const run = jest.spyOn(db, '$transaction');
        const first = byKey(await get(app, '/attention', 4));
        expect(first.identity.count).toBe(2);
        expect(first.businesses.count).toBe(5);
        expect(first.deletions).toMatchObject({ count: 1, oldestAt: OLDEST.toISOString() });
        expect(first.tradeDisputes.count).toBe(3);
        const sizes = run.mock.calls.map(([reads]) => reads.length - 1);
        expect(sizes.filter(n => n > 1)).toEqual([2, 3]);
        const readsBefore = run.mock.calls.length;
        const next = byKey(await get(app, '/attention', 1));
        expect(next.tradeDisputes).toMatchObject({ allowed: false, count: null });
        expect(run.mock.calls).toHaveLength(readsBefore);
    });

    test('does not query inaccessible batch members and isolates a missing user queue', async () => {
        const db = fakePrisma({ counts: { businessProfile: 4 }, broken: ['user'] });
        const app = serve(db);
        await get(app, '/attention', 1);
        expect(db.calls.filter(row => ['user', 'businessProfile', 'accountDeletionRequest'].includes(row.name))).toEqual([]);
        const result = byKey(await get(app, '/attention', 4));
        expect(result.identity).toMatchObject({ count: null, reason: 'This queue could not be counted.' });
        expect(result.businesses.count).toBe(4);
        expect(result.deletions.count).toBe(0);
    });

    test('skips the operator breakdown and does not turn a missing result into a zero', async () => {
        const db = fakePrisma();
        const read = jest.spyOn(db, '$queryRawUnsafe');
        read.mockResolvedValueOnce([]);
        const result = byKey(await get(serve(db), '/attention', 4));
        expect(result.reconciliation.count).toBeNull();
        expect(read.mock.calls.some(([sql]) => /GROUP BY|QUARANTINE/.test(sql))).toBe(false);
    });

    test('does not retry individual reads after a pool timeout', async () => {
        const db = fakePrisma();
        const run = db.$transaction;
        db.$transaction = jest.fn(async reads => {
            if (reads.length > 2) throw Object.assign(new Error('pool timeout'), { code: 'P2024' });
            return run(reads);
        });
        const result = byKey(await get(serve(db), '/attention', 4));
        expect(result.tradeDisputes.count).toBeNull();
        expect(result.businesses.count).toBeNull();
        expect(result.identity.count).toBeNull();
        expect(result.support.count).toBe(0);
        expect(db.calls.some(row => ['trade', 'escrowDispute', 'businessProfile', 'user'].includes(row.name))).toBe(false);
    });

    test('a queue that cannot be read is unknown and the rest still answer', async () => {
        const items = byKey(await get(serve(fakePrisma({ counts: { trade: 2 }, broken: ['escrowDispute', 'reconciliation'] })), '/attention', 4));
        expect(items.escrowDisputes).toMatchObject({ allowed: true, count: null, reason: 'This queue could not be counted.' });
        expect(items.reconciliation.count).toBeNull();
        expect(items.tradeDisputes.count).toBe(2);
    });

    test('reports are unknown, not zero, on a server that does not have them', async () => {
        const items = byKey(await get(serve(fakePrisma()), '/attention', 4));
        expect(items.reports).toMatchObject({ available: false, count: null, reason: expect.stringContaining('not in this version') });
    });
});

describe('the outside services', () => {
    const NAMES = ['MOOLRE_WEBHOOK_SECRET', 'MOOLRE_API_USER', 'MOOLRE_API_KEY', 'MOOLRE_PROVIDER', 'MOOLRE_ENV', 'RESEND_API_KEY', 'SENDGRID_API_KEY', 'SENTRY_DSN', 'KYC_PROVIDER', 'DOJAH_APP_ID', 'DOJAH_PRIVATE_KEY', 'DOJAH_SECRET_KEY', 'DOJAH_SANDBOX_BASE_URL', 'DOJAH_BASE_URL', 'CLOUDINARY_CLOUD_NAME', 'CLOUDINARY_API_KEY', 'CLOUDINARY_API_SECRET'];
    const before = Object.fromEntries(NAMES.map((name) => [name, process.env[name]]));
    beforeEach(() => NAMES.forEach((name) => { delete process.env[name]; }));
    afterAll(() => NAMES.forEach((name) => { if (before[name] === undefined) delete process.env[name]; else process.env[name] = before[name]; }));
    const read = async (deps) => Object.fromEntries((await listProviders(deps)).items.map((item) => [item.key, item]));

    test('nothing set up: each says so and none claims to work', async () => {
        const items = await read();
        for (const key of ['collections', 'payouts', 'moolreMessages', 'email', 'storage', 'identity', 'errors']) {
            expect(items[key]).toMatchObject({ configured: false, state: 'not_set_up', lastSuccessAt: null, reason: expect.any(String) });
        }
        expect(items.maps).toMatchObject({ configured: null, state: 'unknown' });
    });

    test('no key or setting value is ever in the answer', async () => {
        NAMES.forEach((name) => { process.env[name] = `value-of-${name}`; });
        Object.assign(process.env, { MOOLRE_PROVIDER: 'LIVE', MOOLRE_ENV: 'production', KYC_PROVIDER: 'dojah' });
        const text = JSON.stringify(await listProviders());
        expect(text).not.toMatch(/value-of-/);
        expect(JSON.parse(text).items.find((item) => item.key === 'collections')).toMatchObject({ configured: true, mode: 'live', service: 'Moolre', state: 'unused' });
    });

    test('SMS is judged by the SMS service itself', async () => {
        const smsService = { provider: 'moolre', unlockDeliverability: () => ({ available: false, reason: 'OTP_STORE_UNAVAILABLE' }) };
        expect((await read({ smsService })).sms).toMatchObject({ configured: false, service: 'Moolre', reason: expect.stringContaining('Redis') });
        smsService.unlockDeliverability = () => ({ available: true, reason: null });
        expect((await read({ smsService })).sms).toMatchObject({ configured: true, mode: 'live' });
    });

    test('working or failing follows whichever happened last', async () => {
        process.env.RESEND_API_KEY = 'x';
        let time = Date.parse('2026-12-24T10:00:00Z');
        const record = createProviderActivity(() => time);
        await record.observe('email', async () => ({ success: true }));
        expect((await read({ record })).email).toMatchObject({ state: 'working', lastFailureAt: null });
        time += 1000;
        const refusal = new Error('Resend API error 403: ama.k@example.com may not use re_9f8e7d6c5b4a39281706');
        await expect(record.observe('email', async () => { throw refusal; })).rejects.toBe(refusal);
        const { email } = await read({ record });
        expect(email.state).toBe('failing');
        expect(email.lastError).toMatch(/^Resend API error 403/);
        expect(email.lastError).not.toMatch(/ama|re_9f8e/);
    });

    test('news from Moolre: accepted, refused with a plain reason, and strangers not counted', async () => {
        const { verifyMoolreCallback, sign } = require('../src/services/moolreWebhookAuth');
        process.env.MOOLRE_WEBHOOK_SECRET = 'wallet-secret-9f8e7d6c5b4a';
        const rawBody = '{"code":"WHT00"}';
        const t = Math.floor(Date.now() / 1000);
        const call = (headers) => verifyMoolreCallback({ headers, rawBody, body: JSON.parse(rawBody), secret: process.env.MOOLRE_WEBHOOK_SECRET, nodeEnv: 'production' });

        expect(call({}).ok).toBe(false);
        expect((await read()).moolreMessages).toMatchObject({ configured: true, service: 'Moolre', state: 'unused' });

        expect(call({ 'x-moolre-signature': `t=${t},v1=${sign(process.env.MOOLRE_WEBHOOK_SECRET, t, rawBody)}` }).ok).toBe(true);
        expect((await read()).moolreMessages).toMatchObject({ state: 'working', lastFailureAt: null, lastError: null });

        expect(call({ 'x-moolre-signature': `t=${t},v1=${sign('an older secret', t, rawBody)}` }).ok).toBe(false);
        const refused = (await read()).moolreMessages;
        expect(refused).toMatchObject({ lastError: expect.stringContaining('signing secret') });
        expect(refused.lastFailureAt).not.toBeNull();
        expect(JSON.stringify(refused)).not.toMatch(/wallet-secret|v1=/);
    });

    test('a pretend delivery is not a success', async () => {
        const record = createProviderActivity();
        await record.observe('sms', async () => ({ success: true, mocked: true }));
        expect(record.read('sms')).toBeNull();
        await record.observe('sms', async () => ({ success: false, message: 'Sender not approved' }));
        expect(record.read('sms')).toMatchObject({ successes: 0, failures: 1, lastError: 'Sender not approved' });
    });

    test('only the affected provider can clear a payout warning', async () => {
        Object.assign(process.env, { MOOLRE_API_USER: 'u', MOOLRE_API_KEY: 'k', MOOLRE_PROVIDER: 'LIVE' });
        const rows = { first: { healthy: true, lastFailureAt: '2026-12-01T00:00:00Z' },
            other: { healthy: true, lastSuccessAt: '2026-12-02T00:00:00Z' } };
        const failover = { getHealthStatus: async () => rows };
        const status = async () => (await read({ failover })).payouts;
        expect(await status()).toMatchObject({ state: 'failing', lastSuccessAt: null });
        rows.first.lastSuccessAt = '2026-12-03T00:00:00Z';
        expect((await status()).state).toBe('working');
        rows.first = { healthy: true, lastSuccessAt: 'not recorded' };
        expect((await status()).state).toBe('unknown');
        rows.first = { healthy: false };
        expect((await status()).state).toBe('failing');
        failover.getHealthStatus = async () => { throw new Error('private details'); };
        expect(await status()).toMatchObject({ state: 'unknown', reason: 'Payout health could not be checked.' });
    });

    test('money out reads the payout service record', async () => {
        Object.assign(process.env, { MOOLRE_API_USER: 'u', MOOLRE_API_KEY: 'k', MOOLRE_PROVIDER: 'LIVE' });
        const failover = { getHealthStatus: async () => ({ moolre: { lastSuccessAt: '2026-12-20T00:00:00.000Z', lastFailureAt: '2026-12-21T00:00:00.000Z', lastError: 'timeout to 0244123456' } }) };
        const { payouts } = await read({ failover });
        expect(payouts).toMatchObject({ mode: 'sandbox', state: 'failing', lastFailureAt: '2026-12-21T00:00:00.000Z' });
        expect(payouts.lastError).not.toMatch(/0244/);
    });
});

describe('helpers', () => {
    test('cached shares one answer, and a failure is not kept', async () => {
        let time = 0;
        const work = jest.fn().mockRejectedValueOnce(new Error('no')).mockResolvedValue('yes');
        const read = cached(1000, work, () => time);
        await expect(read()).rejects.toThrow('no');
        await expect(Promise.all([read(), read()])).resolves.toEqual(['yes', 'yes']);
        expect(work).toHaveBeenCalledTimes(2);
        time = 1000;
        await read();
        expect(work).toHaveBeenCalledTimes(3);
    });

    test('a shown reason is short and carries no address, key or phone number', () => {
        expect(safeError(null)).toBeNull();
        expect(safeError(new Error('connect ECONNREFUSED 10.1.2.3:6379'))).toBe('connect ECONNREFUSED [address]');
        expect(safeError('failed at https://user:pw@api.example.com/x?key=1')).toBe('failed at [address]');
        expect(safeError('x'.repeat(500)).length).toBe(160);
    });
});
