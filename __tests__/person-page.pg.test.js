/**
 * Finding one person and reading everything under them, over HTTP on real
 * PostgreSQL.
 *
 * WHAT THIS PROVES
 *   • an Azaman ID however it is typed, a username, an email, a phone number, a
 *     name or a number off somebody's screen leads to the person;
 *   • the support desk finds by a whole email or phone only, sees them in part,
 *     and never sees a balance, an address of a phone or what else was done;
 *   • what may be wrong is said from the records, the worst first;
 *   • opening a person is written down once a look, and nothing is shown when
 *     it cannot be;
 *   • support writes first, once however often it is sent;
 *   • signing out everywhere works for somebody one is helping, never for an
 *     administrator, and is written down.
 */
const run = process.env.TEST_DATABASE_URL ? describe : describe.skip;
jest.mock('../src/config/logger', () => ({ info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() }));

run('one person and everything under them (real PostgreSQL)', () => {
    const express = require('express');
    const request = require('supertest');
    const { signAccessToken } = require('../services/authTokenService');
    const { proofFor } = require('./helpers/adminProof');
    const TAG = 'onep';
    const HOUR = 60 * 60 * 1000;
    let db; let app; let notices; let seq = 0;
    let lead; let agent; let ama; let shop;

    const person = (tag, over = {}) => {
        seq += 1;
        return db.user.create({ data: { username: `${TAG}_${tag}${seq}`, displayName: `${tag} ${seq}`, email: `${TAG}.${tag}${seq}@t.test`, password: 'x', ...over } });
    };
    const adminToken = (user) => signAccessToken(user, { door: 'ADMIN' });
    const deskToken = (user) => signAccessToken(user, { scope: 'support' });
    const get = (path, token) => request(app).get(path).set('authorization', `Bearer ${token}`);
    const post = (path, token, body = {}) => request(app).post(path).set('authorization', `Bearer ${token}`).send(body);
    const find = async (q, token, base = '/api/admin/people/find') => (await get(`${base}?q=${encodeURIComponent(q)}`, token)).body.people;
    const codes = (page) => page.mayBeWrong.map((w) => w.code);

    const cleanup = async () => {
        const mine = { in: (await db.user.findMany({ where: { username: { startsWith: TAG } }, select: { id: true } })).map((u) => u.id) };
        const shops = { in: (await db.businessProfile.findMany({ where: { userId: mine }, select: { id: true } })).map((b) => b.id) };
        await db.supportConversation.deleteMany({ where: { userId: mine } });
        await db.outsidePayment.deleteMany({ where: { business: shops } });
        await db.reservation.deleteMany({ where: { businessProfileId: shops } });
        await db.businessOrder.deleteMany({ where: { businessProfileId: shops } });
        await db.businessProfile.deleteMany({ where: { id: shops } });
        await db.supportAgent.deleteMany({ where: { userId: mine } });
        await db.accountEvent.deleteMany({ where: { userId: mine } });
        await db.auditLog.deleteMany({ where: { actorId: mine } });
        await db.adminRoleAssignment.deleteMany({ where: { userId: mine } });
        await db.refreshToken.deleteMany({ where: { userId: mine } });
        await db.user.deleteMany({ where: { id: mine } });
    };

    beforeAll(() => {
        const { PrismaClient } = require('@prisma/client');
        db = new PrismaClient({ datasources: { db: { url: process.env.TEST_DATABASE_URL } } });
        app = express();
        app.set('prisma', db);
        app.set('notificationService', { sendNotification: async (n) => { notices.push(n); } });
        app.use(express.json());
        app.use('/api/support', require('../routes/supportRoutes'));
        app.use('/api/support-desk', require('../routes/supportDeskRoutes'));
        app.use('/api/admin', require('../routes/adminRoutes'));
    });
    beforeEach(async () => {
        await cleanup();
        notices = [];
        lead = await person('lead', { role: 'ADMIN' });
        await db.adminRoleAssignment.create({ data: { userId: lead.id, role: 'SUPER_ADMIN', assignedBy: null } });
        agent = await person('esi');
        await db.supportAgent.create({ data: { userId: agent.id, switchedOn: true, switchedUntil: new Date(Date.now() + 10 * HOUR) } });
        ama = await person('ama', { azamanId: 'AZM-000098765', phoneNumber: '+233244119988', nativeGhsBalance: '12.50', legalName: 'Ama Papers' });
        const owner = await person('owner');
        shop = await db.businessProfile.create({ data: { userId: owner.id, bizId: `ONEP${seq}X9`, businessName: 'Kejetia Cloth', category: 'RETAIL' } });
    });
    afterAll(async () => { await cleanup(); await db.$disconnect(); });

    const order = (over = {}) => db.businessOrder.create({
        data: { businessProfileId: shop.id, customerId: ama.id, orderRef: `ONEP-${seq += 1}`, title: 'Six yards', status: 'AWAITING_PAYMENT', currency: 'GHS', amountGhs: '240.00', ...over },
    });

    test('whatever they have at hand leads to them', async () => {
        const token = adminToken(lead);
        const bought = await order();
        const conversation = await db.supportConversation.create({ data: { userId: ama.id, kind: 'PROBLEM', topic: 'ORDER' } });
        for (const q of ['AZM-000098765', 'azm98765', '98765', ama.username, `@${ama.username}`, ama.username.toUpperCase(), ama.displayName,
            ama.email, '0244119988', '+233 24 411 9988', 'Ama Papers', bought.orderRef, bought.orderRef.toLowerCase(), `S-${1000 + conversation.number}`]) {
            const [first] = await find(q, token);
            expect([q, first?.id]).toEqual([q, ama.id]);
        }
        expect((await find(bought.orderRef, token))[0]).toMatchObject({ by: { what: 'ORDER', reference: bought.orderRef }, email: ama.email });
        expect((await find(shop.bizId, token))[0]).toMatchObject({ id: shop.userId, by: { what: 'BUSINESS' } });
        expect(await find('a', token)).toEqual([]);
        expect(await find('nobody-is-called-this', token)).toEqual([]);
    });

    test('the desk needs the whole email or phone, and sees them in part', async () => {
        const token = deskToken(agent);
        const at = '/api/support-desk/find';
        expect(await find('onep.ama', token, at)).toEqual([]);
        expect(await find('24411998', token, at)).toEqual([]);
        expect(await find('Ama Papers', token, at)).toEqual([]);
        for (const q of [ama.email, '0244119988', ama.azamanId]) {
            const [first] = await find(q, token, at);
            expect(first).toMatchObject({ id: ama.id, phoneNumber: '•••• 988', contactsInPart: true });
            expect(first.email).toBe('o•••@t.test');
        }
        // Their sign-in opens the desk and nothing else.
        expect((await get(`/api/admin/people/${ama.id}`, token)).status).toBeGreaterThanOrEqual(401);
        expect((await get('/api/support-desk/find?q=ama', adminToken(ama))).status).toBe(403);
    });

    test('everything under them, and what may be wrong, the worst first', async () => {
        const waits = await order();
        const owed = await order();
        await order({ status: 'CANCELLED', cancelReason: 'UNPAID_TIMEOUT', cancelledAt: new Date() });
        const old = new Date(Date.now() - HOUR);
        const pay = (billId, over) => db.outsidePayment.create({ data: { kind: 'ORDER', billId, business: shop.id, owner: shop.userId, payer: ama.id, amount: '240.00', status: 'WAITING', createdAt: old, updatedAt: old, ...over } });
        await pay(waits.id);
        await pay(owed.id, { status: 'CONFIRMED', received: '240.00', refundState: 'OWED', refundAmount: '40.00', refundOwedAt: old });
        await db.reservation.create({
            data: { reservationRef: `ONEPSTAY${seq += 1}`, businessProfileId: shop.id, customerId: ama.id, status: 'CONFIRMED', startDatetime: new Date(), endDatetime: new Date(Date.now() + 24 * HOUR), amountUsdc: 0, currency: 'GHS', amountGhs: '300.00' },
        });
        await db.refreshToken.create({ data: { id: `onep-${seq += 1}`, userId: ama.id, expiresAt: new Date(Date.now() + HOUR), userAgent: 'Azaman (Android)', ipAddress: '10.9.8.7' } });
        const seen = { address: '10.9.8.7', device: 'Azaman (Android)', firstAt: old, at: old };
        await db.accountEvent.createMany({ data: [
            { userId: ama.id, kind: 'REFUSED', door: 'POST /api/auth/login', status: 401, times: 4, ...seen },
            { userId: ama.id, kind: 'DID', door: 'POST /api/friends/:id', status: 200, ...seen },
        ] });
        await db.user.update({ where: { id: ama.id }, data: { kycStatus: 'PENDING', discoverable: false } });

        const page = (await get(`/api/admin/people/${ama.id}`, adminToken(lead))).body;
        expect(codes(page)).toEqual(['SIGN_IN_REFUSED', 'MONEY_BACK_OWED', 'PAYMENT_NOT_ANSWERED', 'PAPERS_WAITING', 'NO_NOTICES', 'RAN_OUT', 'HIDDEN_FROM_SEARCH']);
        expect(page.mayBeWrong[0]).toMatchObject({ weight: 'STOPS', times: 4, cameInAfter: false });
        expect(page.mayBeWrong[1]).toMatchObject({ amountGhs: '40', reference: owed.orderRef, business: { name: 'Kejetia Cloth' } });
        expect(page.person).toMatchObject({ email: ama.email, phoneNumber: ama.phoneNumber, balanceGhs: '12.5', noticesReach: false, waysIn: { google: false, launcherPin: false } });
        expect(page.things.counts).toMatchObject({ ORDER: 3, STAY: 1, SEAT: 0 });
        expect(page.things.list.find((t) => t.id === waits.id)).toMatchObject({ reference: waits.orderRef, amountGhs: '240', payment: { status: 'WAITING', refund: null }, business: { name: 'Kejetia Cloth' } });
        expect(page.signedInOn).toEqual([expect.objectContaining({ address: '10.9.8.7' })]);
        expect(page.activity.events).toHaveLength(2);

        const desk = (await get(`/api/support-desk/person/${ama.id}`, deskToken(agent))).body;
        expect(codes(desk)).toEqual(codes(page));
        expect(desk.person.balanceGhs).toBeUndefined();
        expect(desk.activity.events.map((e) => e.kind)).toEqual(['REFUSED']);
        const text = JSON.stringify(desk);
        for (const secret of [ama.email, ama.phoneNumber, '10.9.8.7', 'Ama Papers', 'pinHash', 'password', 'fcmToken', 'googleId']) expect(text).not.toContain(secret);
        expect(JSON.stringify(page)).not.toMatch(/pinHash|"password"|fcmToken|googleId|Ama Papers/);
    });

    test('nothing is wrong when nothing is, and nobody is nobody', async () => {
        const page = (await get(`/api/admin/people/${ama.id}`, adminToken(lead))).body;
        expect(page).toMatchObject({ mayBeWrong: [] });
        for (const id of ['0', '-1', 'abc', '99999999999', '2147483646']) {
            expect((await get(`/api/admin/people/${id}`, adminToken(lead))).status).toBe(404);
        }
    });

    test('opening is written down once a look, and nothing is shown when it cannot be', async () => {
        const opened = () => db.auditLog.findMany({ where: { action: 'OPEN_PERSON', targetId: String(ama.id) } });
        await get(`/api/support-desk/person/${ama.id}`, deskToken(agent));
        await get(`/api/support-desk/person/${ama.id}`, deskToken(agent));
        expect(await opened()).toEqual([expect.objectContaining({ actorId: agent.id, actorName: agent.username, metadata: { view: 'SUPPORT' } })]);

        const { everythingOf } = require('../services/people/person');
        const broken = new Proxy(db, { get: (t, k) => (k === 'auditLog' ? { findFirst: async () => null, create: async () => { throw new Error('full'); } } : t[k]) });
        await expect(everythingOf(broken, ama.id, { view: 'FULL', actor: lead })).rejects.toThrow('full');
    });

    test('support writes first, once, and the person reads and answers it', async () => {
        const token = deskToken(agent);
        const body = { text: 'We saw your payment did not arrive. May we help?', topic: 'PAYMENTS', sendOnceId: 'one' };
        const first = await post(`/api/support-desk/person/${ama.id}/write`, token, body);
        const again = await post(`/api/support-desk/person/${ama.id}/write`, token, body);
        expect([first.status, again.status]).toEqual([201, 200]);
        const { id } = first.body.conversation;
        expect(again.body.conversation.id).toBe(id);
        expect(first.body.conversation).toMatchObject({ status: 'WAITING', topic: 'PAYMENTS', assignedTo: { id: agent.id } });
        expect(notices).toEqual([expect.objectContaining({ userId: ama.id })]);
        expect(JSON.stringify(notices)).not.toContain('arrive');

        const mine = (await get(`/api/support/${id}`, signAccessToken(ama))).body;
        expect(mine.messages).toEqual([expect.objectContaining({ fromSupport: true, text: body.text })]);
        const answered = await post(`/api/support/${id}/messages`, signAccessToken(ama), { text: 'Yes please', sendOnceId: 'r1' });
        expect(answered.status).toBe(201);
        expect(await db.supportConversation.findUnique({ where: { id } })).toMatchObject({ status: 'OPEN', assignedToId: agent.id });
        expect((await post(`/api/support-desk/person/${agent.id}/write`, token, { ...body, sendOnceId: 'two' })).body.code).toBe('OWN_CONVERSATION');
        expect((await post('/api/support-desk/person/2147483646/write', token, { ...body, sendOnceId: 'three' })).status).toBe(404);
    });

    test('signing out everywhere: for somebody one is helping, never an administrator', async () => {
        const phone = () => db.refreshToken.create({ data: { id: `onep-${seq += 1}`, userId: ama.id, expiresAt: new Date(Date.now() + HOUR) } });
        await phone();
        const token = deskToken(agent);
        expect((await post(`/api/support-desk/person/${ama.id}/sign-out`, token)).body.code).toBe('NOT_HELPING');
        await post(`/api/support-desk/person/${ama.id}/write`, token, { text: 'Hello', sendOnceId: 'x' });
        expect((await post(`/api/support-desk/person/${ama.id}/sign-out`, token)).body).toMatchObject({ success: true, signedOut: 1 });
        expect(await db.refreshToken.count({ where: { userId: ama.id, revokedAt: null } })).toBe(0);

        const other = await person('other', { role: 'ADMIN' });
        const proof = proofFor(lead);
        const byAdmin = (id) => post(`/api/admin/people/${id}/sign-out`, adminToken(lead)).set(proof);
        expect((await post(`/api/admin/people/${ama.id}/sign-out`, adminToken(lead))).status).toBeGreaterThanOrEqual(401);
        expect((await byAdmin(other.id)).body.code).toBe('IS_ADMIN');
        expect((await byAdmin(lead.id)).body.code).toBe('YOURSELF');
        await phone();
        expect((await byAdmin(ama.id)).body.signedOut).toBe(1);
        expect(await db.auditLog.count({ where: { action: 'SIGN_OUT_EVERYWHERE', targetId: String(ama.id) } })).toBe(2);
    });
});
