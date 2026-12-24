'use strict';

/**
 * The account customers pay a business into, on real PostgreSQL and the real
 * routes: the name is looked up, never typed; what may go live at once; who is
 * asked for proof; and that the approved account stays in use meanwhile.
 */
const express = require('express');
const jwt = require('jsonwebtoken');
const request = require('supertest');
const { PrismaClient } = require('@prisma/client');
const { seedUser, seedBusiness, TEST_PASSWORD } = require('./helpers/factories');

const url = process.env.TEST_DATABASE_URL;
const run = url ? describe : describe.skip;
const PASSWORD = TEST_PASSWORD || 'TestPass1!secure';

run('a receiving account, by its looked-up name (PostgreSQL)', () => {
    let db; let app; let receiving; let shop;
    let owner; let biz; let stranger; let admin;
    let names; let asked; let notices;
    const key = process.env.ENCRYPTION_KEY;

    const truncate = () => db.$executeRawUnsafe(
        'TRUNCATE TABLE "User", "BusinessProfile", "ShopReceivingAccount", "ShopPaymentActivity", "AttemptLimit" RESTART IDENTITY CASCADE');

    beforeAll(() => {
        process.env.ENCRYPTION_KEY = key || 'ab'.repeat(32);
        db = new PrismaClient();
        receiving = require('../services/receivingAccount');
        shop = require('../services/shopReceipts');
        app = express();
        app.use(express.json());
        app.set('prisma', db);
        app.set('notificationService', { sendNotification: async (n) => { notices.push(n); } });
        app.set('moolreNameLookup', {
            isOn: () => names.on !== false,
            banks: async () => [{ code: '300304', name: 'GCB Bank' }],
            nameOn: async (to) => { asked.push(to); if (names.fault) throw names.fault; return names[to.receiver] ?? null; },
        });
        app.use('/api', require('../middleware/testingBusinessMoney').testingBusinessMoney());
        app.use('/api/external-payments', require('../routes/externalPaymentRoutes'));
    });
    afterAll(async () => {
        await truncate();
        await db.$disconnect();
        if (key === undefined) delete process.env.ENCRYPTION_KEY;
    });
    beforeEach(async () => {
        await truncate();
        receiving.forgetKept();
        names = { '0240000001': 'MAKOLA TRADING CO', '0240000002': 'KOFI M', '0240000003': 'EFUA B' };
        asked = []; notices = [];
        const seeded = await seedBusiness(db, { owner: { availableBalance: 0, legalName: 'Kofi Mensah' } });
        owner = seeded.owner;
        biz = await db.businessProfile.update({ where: { id: seeded.biz.id }, data: { businessName: 'Makola Trading Company', kybStatus: 'VERIFIED' } });
        stranger = await seedUser(db, { availableBalance: 0 });
        admin = await seedUser(db, { availableBalance: 0, role: 'ADMIN' });
    });

    const token = (user) => jwt.sign({ id: user.id, role: user.role, tokenVersion: user.tokenVersion ?? 0 }, process.env.JWT_SECRET, { expiresIn: '10m' });
    const call = (method, path, body, user = owner) => request(app)[method](`/api/external-payments/shop${path}`)
        .set('Authorization', `Bearer ${token(user)}`).send(body);
    const check = (accountNumber, user, more = {}) => call('post', `/business/${biz.id}/method/check`, { channel: 'MOMO', network: 'MTN', accountNumber, ...more }, user);
    const save = (body, user) => call('put', `/business/${biz.id}/method`, { password: PASSWORD, ...body }, user);
    const row = () => db.shopReceivingAccount.findUnique({ where: { business: biz.id } });
    const inUse = async () => { const r = await row(); return r?.approved ? require('../services/externalPaymentStore').read(r.details) : null; };
    const queue = () => db.$transaction((tx) => shop.queue(tx));
    const decide = (revision, approved) => db.$transaction((tx) => shop.approve(tx, admin.id, biz.id, revision, approved));
    // Notices go out after the answer.
    const told = async (count) => {
        for (let i = 0; i < 100 && notices.length < count; i += 1) await new Promise((resolve) => { setTimeout(resolve, 50); });
        return notices;
    };

    test("the business's own name goes live at once, with proof, and the owner is told", async () => {
        const found = await check('+233 24 000 0001');
        expect(found.body).toMatchObject({
            success: true, name: 'MAKOLA TRADING CO', match: 'BUSINESS', liveAtOnce: true, question: null, provider: 'MTN MoMo', accountNumber: '0240000001',
        });
        expect(found.body.checkToken).not.toContain('MAKOLA');
        const { checkToken } = found.body;
        expect((await save({ checkToken, password: undefined })).body.code).toBe('PASSWORD_REQUIRED');
        expect((await save({ checkToken, password: 'wrong' })).body.code).toBe('PASSWORD_INVALID');
        expect(await row()).toBeNull();

        const saved = await save({ checkToken });
        expect(saved.body).toMatchObject({ success: true, approved: true, waitingForAzaman: false, account: { accountName: 'MAKOLA TRADING CO', match: 'BUSINESS' } });
        expect(await inUse()).toMatchObject({ channel: 'MOMO', provider: 'MTN MoMo', accountName: 'MAKOLA TRADING CO', accountNumber: '0240000001' });
        expect((await row()).details).not.toContain('MAKOLA');
        expect(await told(1)).toHaveLength(1);
        expect(notices[0]).toMatchObject({ userId: owner.id, category: 'SECURITY_ACCOUNT' });
        expect(notices[0].body).toContain('••••0001');
        expect(notices[0].body).not.toContain('0240000001');
        const log = await db.shopPaymentActivity.findMany({ where: { business: biz.id }, orderBy: { id: 'asc' } });
        expect(log.map((l) => [l.action, l.reason])).toEqual([['NAME_CHECK', 'BUSINESS'], ['OWNER_AUTHORISED', 'BUSINESS'], ['APPROVED_BY_NAME', 'BUSINESS']]);
    });

    test("the owner's verified name counts; an unverified owner's or business's does not", async () => {
        expect((await check('0240000002')).body).toMatchObject({ name: 'KOFI M', match: 'OWNER', liveAtOnce: true });
        await db.user.update({ where: { id: owner.id }, data: { kycStatus: 'UNVERIFIED' } });
        expect((await check('0240000002')).body).toMatchObject({ match: 'DIFFERENT', liveAtOnce: false });
        await db.businessProfile.update({ where: { id: biz.id }, data: { kybStatus: 'PENDING' } });
        expect((await check('0240000001')).body).toMatchObject({ match: 'BUSINESS', liveAtOnce: false });
    });

    test('a different name is asked about, waits for Azaman, and the old account stays in use', async () => {
        await save({ checkToken: (await check('0240000001')).body.checkToken });
        const found = (await check('0240000003')).body;
        expect(found).toMatchObject({ match: 'DIFFERENT', liveAtOnce: false });
        expect(found.question).toBe('This number belongs to EFUA B. Your business is Makola Trading Company. Customers will see this name when they pay. Use this number?');
        const refused = await save({ checkToken: found.checkToken });
        expect(refused.status).toBe(409);
        expect(refused.body).toMatchObject({ code: 'DIFFERENT_NAME', accountName: 'EFUA B', businessName: 'Makola Trading Company' });

        const saved = await save({ checkToken: found.checkToken, acceptDifferentName: true });
        expect(saved.body).toMatchObject({ approved: false, waitingForAzaman: true });
        expect((await inUse()).accountName).toBe('MAKOLA TRADING CO');
        const mine = (await call('get', `/business/${biz.id}`)).body.account;
        expect(mine).toMatchObject({ approved: true, details: { accountName: 'MAKOLA TRADING CO' }, waiting: { details: { accountName: 'EFUA B', match: 'DIFFERENT' } } });

        const { accounts } = await queue();
        expect(accounts[0]).toMatchObject({ approved: false, revision: saved.body.revision, method: { accountName: 'EFUA B' }, check: { match: 'DIFFERENT' }, replaces: { accountName: 'MAKOLA TRADING CO' } });
        expect(accounts[1]).toMatchObject({ approved: true, method: { accountName: 'MAKOLA TRADING CO' } });
        await decide(saved.body.revision, true);
        expect((await inUse()).accountName).toBe('EFUA B');
        expect((await row()).pendingDetails).toBeNull();
    });

    test('refusing the waiting account leaves the one in use alone', async () => {
        await save({ checkToken: (await check('0240000001')).body.checkToken });
        const { revision } = (await save({ checkToken: (await check('0240000003')).body.checkToken, acceptDifferentName: true })).body;
        await decide(revision, false);
        expect((await inUse()).accountName).toBe('MAKOLA TRADING CO');
        await expect(decide(revision, true)).rejects.toMatchObject({ status: 409 });
    });

    test('the name in the request is never used, and a token is only for its owner, business and time', async () => {
        const { checkToken } = (await check('0240000001')).body;
        expect((await save({ checkToken, accountName: 'EFUA B' })).status).toBe(400);
        expect((await save({ checkToken: `${checkToken.slice(0, -6)}AAAAAA` })).body.code).toBe('CHECK_AGAIN');
        const other = await seedBusiness(db, { owner: { availableBalance: 0 } });
        const theirs = await call('put', `/business/${other.biz.id}/method`, { password: PASSWORD, checkToken }, other.owner);
        expect(theirs.body.code).toBe('CHECK_AGAIN');
        const now = jest.spyOn(Date, 'now').mockReturnValue(Date.now() + 16 * 60 * 1000);
        try {
            await expect(receiving.readyToSave(db, { userId: owner.id, business: biz.id, checkToken })).rejects.toMatchObject({ code: 'CHECK_AGAIN', status: 409 });
        } finally { now.mockRestore(); }
        expect(await row()).toBeNull();
    });

    test('only the owner asks, a few times a day, even at once; the same number again is not asked twice', async () => {
        expect((await check('0240000001', stranger)).status).toBe(403);
        await db.businessEmployee.create({ data: { businessProfileId: biz.id, userId: stranger.id, status: 'ACTIVE', role: 'MANAGER', permissions: ['*'] } });
        expect((await check('0240000001', stranger)).status).toBe(403);
        expect(asked).toHaveLength(0);
        await check('0240000001');
        await check('0240000001');
        expect(asked).toHaveLength(1);
        const many = await Promise.all(Array.from({ length: 12 }, (_, i) => check(`02400001${String(i).padStart(2, '0')}`)));
        expect(asked).toHaveLength(receiving.TRIES.person);
        expect(many.filter((r) => r.status === 404)).toHaveLength(receiving.TRIES.person - 1);
        const over = many.find((r) => r.status === 200).body;
        expect(over).toMatchObject({ match: 'UNCHECKED', reason: 'LIMIT', name: null, liveAtOnce: false });
    });

    test('nothing is asked when the tries cannot be counted', async () => {
        const { AttemptLimitStore } = require('../services/attemptLimitStore');
        const count = jest.spyOn(AttemptLimitStore.prototype, 'count').mockRejectedValue(new Error('down'));
        try {
            expect((await check('0240000001')).body).toMatchObject({ match: 'UNCHECKED', reason: 'LIMIT' });
            expect(asked).toHaveLength(0);
        } finally { count.mockRestore(); }
    });

    test('unknown number, service down, service off', async () => {
        expect(await check('0240009999')).toMatchObject({ status: 404, body: { code: 'ACCOUNT_NOT_FOUND' } });
        expect((await check('12345678')).body.code).toBe('NUMBER_INVALID');
        const { NameLookupUnavailable } = require('../services/moolreNameLookup');
        names.fault = new NameLookupUnavailable('NO_ANSWER');
        const down = (await check('0240000001')).body;
        expect(down).toMatchObject({ success: true, name: null, match: 'UNCHECKED', reason: 'UNAVAILABLE' });
        expect((await save({ checkToken: down.checkToken })).body).toMatchObject({ approved: false, waitingForAzaman: true, account: { accountName: null } });
        expect((await queue()).accounts[0]).toMatchObject({ method: { accountName: 'Name not checked' }, check: { match: 'UNCHECKED' } });
        names.on = false;
        expect((await check('0240000002')).body).toMatchObject({ match: 'UNCHECKED', reason: 'OFF' });
    });

    test('a bank is chosen from the list', async () => {
        expect((await call('get', '/banks')).body).toMatchObject({ on: true, banks: [{ code: '300304', name: 'GCB Bank' }] });
        names['1234567890'] = 'Makola Trading Co Ltd';
        const body = { channel: 'BANK', bankCode: '300304', accountNumber: '1234567890' };
        expect((await call('post', `/business/${biz.id}/method/check`, body)).body).toMatchObject({ match: 'BUSINESS', provider: 'GCB Bank' });
        expect((await call('post', `/business/${biz.id}/method/check`, { ...body, bankCode: '9' })).body.code).toBe('BANK_UNKNOWN');
    });

    test('the owner takes the account away, with proof', async () => {
        await save({ checkToken: (await check('0240000001')).body.checkToken });
        expect((await call('delete', `/business/${biz.id}/method`, {})).body.code).toBe('PASSWORD_REQUIRED');
        expect((await call('delete', `/business/${biz.id}/method`, { password: PASSWORD })).body).toMatchObject({ success: true, removed: true });
        expect(await row()).toBeNull();
        expect((await call('delete', `/business/${biz.id}/method`, { password: PASSWORD }, stranger)).status).toBe(403);
    });

    test('the app unlock PIN is proof too, with its own tries', async () => {
        await db.user.update({ where: { id: owner.id }, data: { pinHash: await require('bcryptjs').hash('482913', 4) } });
        const { checkToken } = (await check('0240000001')).body;
        expect((await save({ checkToken, password: undefined, pin: '000000' })).body.code).toBe('PIN_INVALID');
        expect((await save({ checkToken, password: undefined, pin: '482913' })).body.approved).toBe(true);
    });

    test("an older portal's typed name still waits for Azaman, and never replaces the account in use", async () => {
        const typed = { channel: 'MOMO', provider: 'MTN', accountName: 'Anything Typed', accountNumber: '0240000009' };
        const first = await call('put', `/business/${biz.id}/method`, typed);
        expect(first.body).toMatchObject({ success: true, approved: false });
        await decide(first.body.revision, true);
        expect(await inUse()).toMatchObject({ accountName: 'Anything Typed' });
        const second = await call('put', `/business/${biz.id}/method`, { ...typed, accountName: 'Another' });
        expect((await inUse()).accountName).toBe('Anything Typed');
        expect((await queue()).accounts[0]).toMatchObject({ revision: second.body.revision, check: { match: 'TYPED' } });
        expect((await told(2)).map((n) => n.userId)).toEqual([owner.id, owner.id]);
    });

    test('a testing business asks nothing', async () => {
        await db.businessProfile.update({ where: { id: biz.id }, data: { isTesting: true, kybStatus: 'PENDING' } });
        expect(await check('0240000001')).toMatchObject({ status: 403, body: { code: 'TESTING_BUSINESS_NO_MONEY' } });
        expect(asked).toHaveLength(0);
    });
});
