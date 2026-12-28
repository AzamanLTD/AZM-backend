/**
 * Who is on Azaman's team, what each may do, and that every strong act is kept
 * with a name and a reason. Over HTTP on real PostgreSQL.
 */
const run = process.env.TEST_DATABASE_URL ? describe : describe.skip;
const { installPaymentHistory, removePaymentHistory } = require('./helpers/paymentHistoryDatabase');
jest.mock('../src/config/logger', () => ({ info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() }));
jest.mock('uuid', () => ({ v4: () => require('node:crypto').randomUUID() }));

run('the Azaman team (real PostgreSQL)', () => {
    const bcrypt = require('bcryptjs');
    const express = require('express');
    const jwt = require('jsonwebtoken');
    const request = require('supertest');
    const { proofFor } = require('./helpers/adminProof');
    const TAG = 'team-power';
    const PASSWORD = 'correct horse';
    let db;
    let app;
    let seq = 0;
    let hash;
    let notices;
    let lead;

    const person = (over = {}) => {
        seq += 1;
        return db.user.create({ data: { username: `${TAG}-${seq}`, email: `${TAG}-${seq}@example.com`, password: hash, ...over } });
    };
    const onTeam = async (role, over = {}) => {
        const user = await person({ role: 'ADMIN', ...over });
        await db.adminRoleAssignment.create({ data: { userId: user.id, role, assignedBy: null } });
        return user;
    };
    const call = async (user, method, url, body) => {
        const live = await db.user.findUnique({ where: { id: user.id }, select: { tokenVersion: true, role: true } });
        const token = jwt.sign({ id: user.id, username: user.username, ...live }, process.env.JWT_SECRET);
        const req = request(app)[method](url).set('Authorization', `Bearer ${token}`).set(proofFor({ id: user.id, ...live }));
        return body === undefined ? req : req.send(body);
    };
    const shop = (owner, over = {}) => {
        seq += 1;
        return db.businessProfile.create({ data: { userId: owner.id, bizId: `BIZ-TP-${Date.now()}-${seq}`, businessName: `Power Shop ${seq}`, category: 'RETAIL', kybStatus: 'PENDING', ...over } });
    };
    const kept = (action, targetId) => db.auditLog.findMany({ where: { action, targetId: String(targetId) } });

    const cleanup = async () => {
        const people = (await db.user.findMany({ where: { username: { startsWith: TAG } }, select: { id: true } })).map((u) => u.id);
        const among = { in: people };
        await db.adminRoleAssignment.deleteMany({});
        await db.auditLog.deleteMany({ where: { actorId: among } });
        await db.adminSettingsAuditLog.deleteMany({ where: { adminId: among } });
        await db.$executeRaw`DELETE FROM "OutsidePayment" WHERE payer=ANY(${people})`;
        await db.businessInvoice.deleteMany({ where: { businessProfile: { userId: among } } });
        await db.businessProfile.deleteMany({ where: { userId: among } });
        await db.refreshToken.deleteMany({ where: { userId: among } });
        await db.user.deleteMany({ where: { id: among } });
    };

    beforeAll(async () => {
        process.env.ENCRYPTION_KEY = process.env.ENCRYPTION_KEY || 'ab'.repeat(32);
        process.env.JWT_SECRET = process.env.JWT_SECRET || 'test-only-secret-for-the-team';
        const { PrismaClient } = require('@prisma/client');
        db = new PrismaClient();
        await installPaymentHistory(db);
        hash = await bcrypt.hash(PASSWORD, 4);
        app = express();
        app.set('prisma', db);
        app.set('socketio', { to: () => ({ emit: () => {} }) });
        app.set('notificationService', { sendNotification: async (n) => { notices.push(n); } });
        app.use(express.json());
        app.use('/api/admin', require('../routes/adminRoutes'));
        app.use('/api/admin/rbac', require('../routes/adminRbacRoutes'));
        app.use('/api/admin/storefront', require('../routes/adminStorefrontRoutes'));
        app.use('/api/qr', require('../routes/qrRoutes'));
    });
    beforeEach(async () => {
        await cleanup();
        notices = [];
        lead = await onTeam('SUPER_ADMIN');
    });
    afterAll(async () => { await cleanup(); await removePaymentHistory(db); await db.$disconnect(); });

    describe('joining and leaving', () => {
        const add = (who, body) => call(who, 'post', '/api/admin/rbac/admins', { password: PASSWORD, reason: 'Joins the support desk.', ...body });

        test('one step gives exactly one job, ends old sessions and is kept with its reason', async () => {
            const helper = await person();
            await db.refreshToken.create({ data: { id: `${TAG}-r1`, userId: helper.id, expiresAt: new Date(Date.now() + 1e8) } });
            const res = await add(lead, { userId: helper.id, role: 'SUPPORT_ADMIN' });
            expect([res.status, res.body.admin]).toEqual([201, { id: helper.id, username: helper.username, effectiveRole: 'SUPPORT_ADMIN', job: 'Support' }]);
            const after = await db.user.findUnique({ where: { id: helper.id } });
            expect([after.role, after.tokenVersion]).toEqual(['ADMIN', helper.tokenVersion + 1]);
            expect((await db.refreshToken.findUnique({ where: { id: `${TAG}-r1` } })).revokedAt).not.toBeNull();
            expect((await kept('RBAC_ADD_ADMIN', helper.id))[0]).toMatchObject({
                actorId: lead.id, actorName: lead.username, metadata: { reason: 'Joins the support desk.', newEffectiveRole: 'SUPPORT_ADMIN', oldRole: 'USER' },
            });
            expect(notices).toEqual([expect.objectContaining({ userId: helper.id, title: 'You are now on the Azaman team' })]);
            // The job is real: support may ban, and may not touch how the app works.
            expect((await call(helper, 'get', '/api/admin/version-gate')).status).toBe(403);
        });

        test('nobody but the leader, and never without the second step or a reason', async () => {
            const helper = await person();
            const money = await onTeam('FINANCE_ADMIN');
            const old = await person({ role: 'ADMIN' });
            for (const who of [money, old]) expect((await add(who, { userId: helper.id, role: 'READ_ONLY_ADMIN' })).body.code).toBe('RBAC_SUPER_ADMIN_REQUIRED');
            expect((await add(lead, { userId: helper.id, role: 'READ_ONLY_ADMIN', password: undefined })).body.code).toBe('PASSWORD_REQUIRED');
            expect((await add(lead, { userId: helper.id, role: 'READ_ONLY_ADMIN', password: 'wrong' })).status).toBe(401);
            expect((await add(lead, { userId: helper.id, role: 'READ_ONLY_ADMIN', reason: ' ' })).body.code).toBe('REASON_NEEDED');
            expect((await add(lead, { userId: helper.id, role: 'KING' })).body.code).toBe('RBAC_INVALID_ROLE');
            expect((await add(lead, { userId: lead.id, role: 'READ_ONLY_ADMIN' })).body.code).toBe('RBAC_SELF_MANAGEMENT_FORBIDDEN');
            expect((await add(lead, { userId: money.id, role: 'READ_ONLY_ADMIN' })).body.code).toBe('ALREADY_ADMIN');
            const google = await onTeam('SUPER_ADMIN', { password: '' });
            expect((await add(google, { userId: helper.id, role: 'READ_ONLY_ADMIN' })).body.code).toBe('PASSWORD_NOT_SET');
            expect((await db.user.findUnique({ where: { id: helper.id } })).role).toBe('USER');
        });

        test('changing a job and leaving also ask for the second step, and leaving ends the sessions', async () => {
            const helper = await onTeam('SUPPORT_ADMIN');
            await db.refreshToken.create({ data: { id: `${TAG}-r2`, userId: helper.id, expiresAt: new Date(Date.now() + 1e8) } });
            const url = `/api/admin/rbac/admins/${helper.id}`;
            for (const path of ['role', 'deprovision']) expect((await call(lead, 'post', `${url}/${path}`, { role: 'READ_ONLY_ADMIN' })).body.code).toBe('PASSWORD_REQUIRED');
            expect((await call(lead, 'post', `${url}/role`, { role: 'DEVELOPER_ADMIN', password: PASSWORD, reason: 'Moves to the servers.' })).status).toBe(200);
            expect((await kept('RBAC_ASSIGN_ADMIN_ROLE', helper.id))[0].metadata).toMatchObject({ oldEffectiveRole: 'SUPPORT_ADMIN', newEffectiveRole: 'DEVELOPER_ADMIN', reason: 'Moves to the servers.' });
            expect((await call(lead, 'post', `${url}/deprovision`, { password: PASSWORD, reason: 'Left the company.' })).status).toBe(200);
            expect((await db.refreshToken.findUnique({ where: { id: `${TAG}-r2` } })).revokedAt).not.toBeNull();
            expect((await kept('RBAC_DEPROVISION_ADMIN', helper.id))[0].metadata.reason).toBe('Left the company.');
        });

        test('the older role change cannot make or remove an administrator once somebody leads the team', async () => {
            const [helper, old] = [await person(), await person({ role: 'ADMIN' })];
            const change = (user, role) => call(lead, 'post', `/api/admin/users/${user.id}/role`, { role, reason: 'Sells phones.' });
            expect((await change(helper, 'ADMIN')).body.code).toBe('USE_AZAMAN_TEAM');
            expect((await change(old, 'USER')).body.code).toBe('USE_AZAMAN_TEAM');
            expect((await change(helper, 'VENDOR')).status).toBe(400);
            expect(await db.user.findUnique({ where: { id: helper.id } })).toMatchObject({ role: 'USER' });
            expect(await kept('CHANGE_ROLE', helper.id)).toHaveLength(0);
            const legacy = await person({ role: 'VENDOR' });
            expect((await change(legacy, 'USER')).status).toBe(200);
            expect((await kept('CHANGE_ROLE', legacy.id))[0]).toMatchObject({ actorId: lead.id, metadata: { from: 'VENDOR', to: 'USER', reason: 'Sells phones.' } });
            // Before anybody leads it, it works as it always did, and is kept.
            await db.adminRoleAssignment.deleteMany({});
            expect((await change(helper, 'ADMIN')).status).toBe(200);
            const recorded = await kept('CHANGE_ROLE', helper.id);
            expect(recorded).toHaveLength(1);
            expect(recorded[0]).toMatchObject({ actorId: lead.id, metadata: { from: 'USER', to: 'ADMIN' } });
        });

        test('a developer sees the servers and nothing about money or people', async () => {
            const dev = await onTeam('DEVELOPER_ADMIN');
            expect((await call(dev, 'get', '/api/admin/system-health/traces')).status).not.toBe(403);
            for (const url of ['/system-health', '/stats', '/outside-payments/totals', '/users', '/business-kyb', '/kyc/pending', '/outside-payments/problems', '/shop-accounts', '/reports']) {
                expect([url, (await call(dev, 'get', `/api/admin${url}`)).status]).toEqual([url, 403]);
            }
        });

        test('the list says who has which job, who gave it, and whether anybody leads the team', async () => {
            const helper = await person();
            await add(lead, { userId: helper.id, role: 'FINANCE_ADMIN' });
            const old = await person({ role: 'ADMIN' });
            const { admins } = (await call(lead, 'get', '/api/admin/rbac/admins')).body;
            expect(admins.find((a) => a.id === helper.id)).toMatchObject({ effectiveRole: 'FINANCE_ADMIN', twoStepOn: false, assignment: { assignedByName: lead.username } });
            expect(admins.find((a) => a.id === old.id)).toMatchObject({ legacyFullAdmin: true, assignment: null });
            expect((await call(old, 'get', '/api/admin/rbac/admins')).body.teamHasLeader).toBe(true);
            await db.adminRoleAssignment.deleteMany({});
            expect((await call(old, 'get', '/api/admin/rbac/admins')).body.teamHasLeader).toBe(false);
        });

        test('every job says in plain words what it can and cannot do', () => {
            const { ADMIN_ROLES } = require('../controllers/adminRbacController');
            for (const job of Object.values(ADMIN_ROLES)) {
                expect(job.can.length).toBeGreaterThan(0);
                expect(job.job).toMatch(/^[A-Z][a-z ]+$/);
            }
        });
    });

    describe('every strong act is kept', () => {
        test('a business with no papers needs a written reason, and a verification can be taken back', async () => {
            const owner = await person();
            const biz = await shop(owner);
            const url = `/api/admin/business-kyb/${biz.bizId}`;
            expect((await call(lead, 'post', `${url}/approve`, {})).body.code).toBe('REASON_NEEDED');
            expect((await call(lead, 'post', `${url}/approve`, { reason: 'We visited the shop in Osu.' })).status).toBe(200);
            expect((await kept('VERIFY_BUSINESS', biz.bizId))[0]).toMatchObject({ actorId: lead.id, metadata: { papers: 0, reason: 'We visited the shop in Osu.' } });
            const back = await call(lead, 'post', `${url}/reject`, { reason: 'The shop is closed.' });
            expect(back.body).toEqual({ success: true, takenBack: true });
            expect(await db.businessProfile.findUnique({ where: { id: biz.id } })).toMatchObject({ kybStatus: 'REJECTED', isVerified: false, verifiedAt: null });
            expect((await kept('TAKE_BACK_VERIFICATION', biz.bizId))[0].metadata.reason).toBe('The shop is closed.');
        });

        test('one paper, a shop page, a printed code, the lowest app version, a removed business', async () => {
            const owner = await person();
            const biz = await shop(owner);
            const paper = await db.businessVerificationDocument.create({ data: { businessProfileId: biz.id, documentType: 'BUSINESS_REGISTRATION_CERT', documentUrl: 'https://example.com/p.jpg' } });
            await call(lead, 'post', `/api/admin/business-kyb/${paper.id}/review`, { status: 'REJECTED', reviewNotes: 'Too dark to read' });
            expect((await kept('REFUSE_BUSINESS_PAPER', biz.bizId))[0].metadata).toMatchObject({ from: 'PENDING', to: 'REJECTED', reason: 'Too dark to read' });

            await call(lead, 'patch', `/api/admin/storefront/${biz.id}/disable`, { reason: 'Copies another shop.' });
            await call(lead, 'patch', `/api/admin/storefront/${biz.id}/enable`, {});
            expect((await kept('SWITCH_OFF_SHOP_PAGE', biz.bizId))[0].metadata.reason).toBe('Copies another shop.');
            expect(await kept('SWITCH_ON_SHOP_PAGE', biz.bizId)).toHaveLength(1);

            const made = await call(lead, 'post', '/api/qr/campaigns', { name: `${TAG} poster ${Date.now()}`, destinationUrl: 'https://azaman.tech/a' });
            const { id } = made.body.campaign;
            await call(lead, 'patch', `/api/qr/campaigns/${id}`, { destinationUrl: 'https://azaman.tech/b' });
            await call(lead, 'delete', `/api/qr/campaigns/${id}`);
            expect((await kept('CHANGE_QR_CODE', id))[0].metadata).toMatchObject({ before: { to: 'https://azaman.tech/a' }, after: { to: 'https://azaman.tech/b' } });
            expect([(await kept('ADD_QR_CODE', id)).length, (await kept('DELETE_QR_CODE', id)).length]).toEqual([1, 1]);

            await db.globalSettings.upsert({ where: { id: 1 }, create: { id: 1 }, update: {} });
            const { minAppVersion } = await db.globalSettings.findUnique({ where: { id: 1 } });
            await call(lead, 'put', '/api/admin/version-gate', { minAppVersion: '0.0.7' });
            await db.globalSettings.update({ where: { id: 1 }, data: { minAppVersion } });
            const gate = await db.auditLog.findFirst({ where: { action: 'CHANGE_LOWEST_APP_VERSION', actorId: lead.id } });
            expect(gate.metadata).toMatchObject({ before: { minAppVersion }, after: { minAppVersion: '0.0.7' } });

            expect((await call(lead, 'delete', `/api/admin/businesses/${biz.bizId}`, { reason: 'Asked by the owner.' })).status).toBe(200);
            expect((await kept('DELETE_BUSINESS', biz.bizId))[0].metadata).toMatchObject({ businessName: biz.businessName, reason: 'Asked by the owner.' });
        });

        test('an act that cannot be kept does not happen', async () => {
            const biz = await shop(await person());
            const real = db.$transaction.bind(db);
            const spy = jest.spyOn(db, '$transaction').mockImplementation((work, options) => (typeof work !== 'function' ? real(work, options)
                : real((tx) => work(new Proxy(tx, { get: (t, k) => (k === 'auditLog' ? { create: async () => { throw new Error('no log'); } } : t[k]) })), options)));
            const res = await call(lead, 'patch', `/api/admin/storefront/${biz.id}/disable`, {});
            spy.mockRestore();
            expect(res.status).toBe(400);
            expect((await db.businessProfile.findUnique({ where: { id: biz.id } })).storefrontDisabled).toBe(false);
        });
    });

    test('the audit log is found by words, days and person, across both logs', async () => {
        const helper = await person();
        const old = new Date('2026-01-05T10:00:00Z');
        await db.auditLog.create({ data: { actorId: lead.id, actorName: lead.username, action: 'BAN_USER', targetType: 'USER', targetId: String(helper.id), metadata: { reason: 'Insults 100% of the time' } } });
        await db.auditLog.create({ data: { actorId: lead.id, actorName: lead.username, action: 'BAN_USER', targetType: 'USER', targetId: String(helper.id), metadata: { reason: 'Older' }, createdAt: old } });
        await db.auditLog.create({ data: { actorId: lead.id, action: 'OTHER', targetType: 'ORDER', targetId: String(helper.id) } });
        await db.adminSettingsAuditLog.create({ data: { adminId: lead.id, adminName: lead.username, action: 'UPDATE_SETTINGS', targetType: 'USER_RISK_TIER', targetId: String(helper.id), changes: { tier: { old: 'LOW', new: 'HIGH' } } } });
        const find = async (q) => (await call(lead, 'get', `/api/admin/audit-log/search?${new URLSearchParams(q)}`)).body;
        const names = async (q) => (await find(q)).rows.map((r) => r.action);
        const mine = { by: lead.id };
        expect(await names({ ...mine, q: 'ban user' })).toEqual(['BAN_USER', 'BAN_USER']);
        expect(await names({ ...mine, q: '100% insults' })).toEqual(['BAN_USER']);
        expect(await names({ ...mine, q: 'nothing_like this' })).toEqual([]);
        expect(await names({ about: helper.id })).toEqual(['UPDATE_SETTINGS', 'BAN_USER', 'BAN_USER']);
        expect(await names({ about: helper.id, from: '2026-01-05', to: '2026-01-05' })).toEqual(['BAN_USER']);
        expect((await find({ about: helper.id })).rows[0]).toMatchObject({ log: 'SETTINGS', actorName: lead.username, details: { tier: { new: 'HIGH' } } });
        for (const q of [{ from: 'soon' }, { from: '2026-02-02', to: '2026-02-01' }, { by: 'ama' }]) expect((await find(q)).code).toBe('INVALID_SEARCH');
        const page = (await call(lead, 'get', `/api/admin/users/${helper.id}/detail`)).body.data;
        expect(page.recentActions.map((r) => r.action)).toEqual(['UPDATE_SETTINGS', 'BAN_USER', 'BAN_USER']);
    });

    test('a business is found by its owner and its kind; contact details only for a role that may see them', async () => {
        const owner = await person({ displayName: 'Kwabena Findme', phoneNumber: '+233247770001' });
        const biz = await shop(owner);
        const money = await onTeam('FINANCE_ADMIN');
        const found = async (who, q, path = 'businesses') => {
            const { body } = await call(who, 'get', `/api/admin/${path}?${new URLSearchParams(q)}`);
            return (body.businesses ?? body.data ?? body.data?.businesses).map((b) => b.bizId).includes(biz.bizId);
        };
        for (const q of ['findme', owner.email, '024 777 0001', '+233 24 777 0001', biz.businessName]) expect([q, await found(lead, { q })]).toEqual([q, true]);
        expect(await found(lead, { q: 'findme', category: 'fuel' })).toBe(false);
        expect(await found(money, { q: 'findme' })).toBe(true);
        expect(await found(money, { q: '0247770001' })).toBe(false);
        expect(await found(money, { q: owner.email })).toBe(false);
    });

    test('a list of people and of businesses carries a face for each row, and a person is found by name or Azaman ID', async () => {
        const who = await person({ displayName: 'Efua Team Power', azamanId: 'AZM-990000417', profilePictureUrl: 'https://res.cloudinary.com/x/image/upload/a.jpg' });
        const biz = await shop(who, { logoUrl: 'https://res.cloudinary.com/x/image/upload/l.jpg' });
        for (const words of ['efua team', 'AZM-990000417', ' azm-990 000417 ']) {
            const found = await call(lead, 'get', `/api/admin/users?search=${encodeURIComponent(words)}`);
            expect(found.body.data.users.map((u) => [u.id, u.displayName, u.azamanId, u.profilePictureUrl]))
                .toEqual([[who.id, 'Efua Team Power', 'AZM-990000417', 'https://res.cloudinary.com/x/image/upload/a.jpg']]);
        }
        const list = await call(lead, 'get', `/api/admin/businesses?q=${encodeURIComponent(biz.businessName)}`);
        expect(list.body.businesses).toEqual([expect.objectContaining({ bizId: biz.bizId, logoUrl: 'https://res.cloudinary.com/x/image/upload/l.jpg', category: 'RETAIL' })]);
    });

    test('a payment the shop says did not come is counted, listed and waits on the to-do list', async () => {
        const [owner, customer] = [await person(), await person()];
        const biz = await shop(owner);
        const bill = await db.businessInvoice.create({ data: {
            invoiceRef: `TP-${Date.now()}`, businessProfileId: biz.id, customerId: customer.id, subtotalUsdc: 0, billTotalUsdc: 0, subtotalGhs: 45, billTotalGhs: 45, currency: 'GHS', status: 'SENT',
        } });
        const totals = require('../services/outsidePayments/totals');
        const before = (await totals.confirmedTotals(db)).problems;
        await db.$executeRaw`INSERT INTO "OutsidePayment"(id,kind,"billId",business,owner,payer,amount,status) VALUES (${`${TAG}-p`},'INVOICE',${bill.id},${biz.id},${owner.id},${customer.id},45,'PROBLEM')`;
        const { seal } = require('../services/outsidePayments/record');
        await db.$executeRaw`INSERT INTO "OutsidePaymentAttempt"(id,"paymentId",business,number,proof,due,method,status,reason,note,"reviewedAt")
            VALUES (${`${TAG}-a`},${`${TAG}-p`},${biz.id},1,'DETAILS',45,'MOMO','PROBLEM','NOT_RECEIVED',${seal('Nothing on my phone')},now()-interval '3 hours')`;
        const after = (await totals.confirmedTotals(db)).problems;
        expect([after.payments - before.payments, Number(after.amountGhs) - Number(before.amountGhs)]).toEqual([1, 45]);
        const res = await call(lead, 'get', '/api/admin/outside-payments/problems');
        const row = res.body.problems.find((p) => p.billId === bill.id);
        expect(row).toMatchObject({
            kind: 'INVOICE', reference: bill.invoiceRef, settled: false, amountGhs: '45.00', openForHours: 3,
            answer: { reason: 'NOT_RECEIVED', note: 'Nothing on my phone' }, business: { bizId: biz.bizId }, customer: { username: customer.username },
        });
        expect((await call(lead, 'get', `/api/admin/outside-payments/INVOICE/${bill.id}/history`)).status).toBe(200);
        const { createAttention } = require('../src/observability/attention');
        const items = await new Promise((resolve, reject) => {
            createAttention({ ttl: 0 }).getAttention({ app, user: lead, effectiveAdminRole: 'SUPER_ADMIN' }, { set() {}, json: (b) => resolve(b.data.items) }).catch(reject);
        });
        for (const key of ['shopSaysNotPaid', 'refundsOwed', 'support', 'receivingAccounts', 'reports']) {
            expect([key, items.find((i) => i.key === key)]).toEqual([key, expect.objectContaining({ allowed: true, reason: null, count: expect.any(Number) })]);
        }
        expect(items.find((i) => i.key === 'shopSaysNotPaid').count).toBeGreaterThan(0);
    });
});
