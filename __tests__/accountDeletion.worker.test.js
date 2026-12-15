/**
 * The worker: it does nothing unless an admin has switched deletion on; with the
 * dry run on it only reports; with the dry run off it erases accounts whose
 * grace period has ended, once, and holds back any that something blocks.
 */
jest.mock('../src/config/logger', () => ({ info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() }));

const AccountDeletionWorker = require('../workers/accountDeletionWorker');
const { NOW, DAY, store, dueRequest, person, financialRows } = require('../test-support/accountDeletionFixtures');
const { createNotifier } = require('../services/accountDeletion/notices');

const setting = (over = {}) => ({ id: 1, enabled: true, dryRun: false, graceDays: 30, armedById: null, armedAt: null, updatedById: 1, updatedAt: NOW, ...over });

function build({ s = setting(), requests = [dueRequest()], seed = {} } = {}) {
    const prisma = store({
        accountDeletionSetting: s ? [s] : [],
        accountDeletionRequest: requests,
        refreshToken: [{ id: 'r1', userId: 10 }],
        ...financialRows(),
        ...seed,
    });
    const notifier = { requested: jest.fn(), cancelled: jest.fn(), erased: jest.fn(async () => {}), blocked: jest.fn(async () => {}) };
    const worker = new AccountDeletionWorker(prisma, { notifier, now: () => NOW });
    return { prisma, notifier, worker };
}

describe('switched off', () => {
    test.each([
        ['no setting row', null],
        ['enabled false', setting({ enabled: false })],
    ])('%s: nothing is read, reported or erased', async (_n, s) => {
        const { prisma, worker } = build({ s });
        const before = JSON.stringify(prisma.tables);
        expect(await worker.tick()).toEqual({ skipped: 'disabled' });
        expect(JSON.stringify(prisma.tables)).toBe(before);
    });

    test('a setting that cannot be read means do nothing', async () => {
        const { prisma, worker } = build();
        prisma.accountDeletionSetting.findUnique = async () => { throw new Error('db down'); };
        const before = JSON.stringify(prisma.tables);
        expect(await worker.tick()).toEqual({ skipped: 'setting-unreadable' });
        expect(JSON.stringify(prisma.tables)).toBe(before);
    });

    test('a database without the tables is the same as off', async () => {
        const { prisma, worker } = build();
        prisma.accountDeletionSetting.findUnique = async () => { throw Object.assign(new Error('x'), { code: 'P2021' }); };
        expect(await worker.tick()).toEqual({ skipped: 'disabled' });
    });
});

describe('dry run on (the default): checks and reports, erases nothing', () => {
    test('stores a report and leaves every account and every row as it was', async () => {
        const { prisma, notifier, worker } = build({ s: setting({ dryRun: true }) });
        const usersBefore = JSON.stringify(prisma.tables.user);
        const tokensBefore = JSON.stringify(prisma.tables.refreshToken);
        const res = await worker.tick();
        expect(res).toMatchObject({ dryRun: true, looked: 1, reported: 1, erased: 0 });
        expect(JSON.stringify(prisma.tables.user)).toBe(usersBefore);
        expect(JSON.stringify(prisma.tables.refreshToken)).toBe(tokensBefore);
        const r = prisma.tables.accountDeletionRequest[0];
        expect(r.status).toBe('PENDING');
        expect(r.activeKey).toBe('10');
        expect(r.dryRunReport).toMatchObject({ wouldErase: true, blockers: [], statements: { refreshToken: 1 }, forfeits: ['azmPoints'], forfeitAcknowledged: true });
        // what the person was last told is not touched by a dry run
        expect(r.lastBlockers).toBeNull();
        expect(r.nextAttemptAt).toEqual(new Date(NOW.getTime() + DAY));
        expect(notifier.erased).not.toHaveBeenCalled();
        expect(prisma.tables.auditLog).toHaveLength(0);
    });

    test('says what blocks, by code and count only', async () => {
        const { prisma, worker } = build({ s: setting({ dryRun: true }), seed: { user: [person(10, { availableBalance: '2' }), person(11)] } });
        await worker.tick();
        expect(prisma.tables.accountDeletionRequest[0].dryRunReport).toMatchObject({ wouldErase: false, blockers: [{ code: 'WALLET_BALANCE', count: null }] });
    });

    test('looks again only after a day', async () => {
        const { worker } = build({ s: setting({ dryRun: true }) });
        expect((await worker.tick()).reported).toBe(1);
        expect((await worker.tick()).looked).toBe(0);
    });
});

describe('dry run off: erases', () => {
    test('erases a due request once, sends the closing notice to the address it had, and keeps the money rows', async () => {
        const { prisma, notifier, worker } = build();
        const finance = JSON.stringify([prisma.tables.withdrawal, prisma.tables.transactionHistory, prisma.tables.trade]);
        const res = await worker.tick();
        expect(res).toMatchObject({ dryRun: false, looked: 1, erased: 1 });
        expect(prisma.tables.user.find((u) => u.id === 10)).toMatchObject({ isDeleted: true, email: 'ER-aaaaaaaaaaaaaaaaaaaaaaaa@azaman.deleted' });
        expect(prisma.tables.accountDeletionRequest[0]).toMatchObject({ status: 'COMPLETED', activeKey: null });
        expect(prisma.tables.refreshToken).toHaveLength(0);
        expect(JSON.stringify([prisma.tables.withdrawal, prisma.tables.transactionHistory, prisma.tables.trade])).toBe(finance);
        expect(notifier.erased).toHaveBeenCalledWith({ email: 'ama10@example.com' });
        // running again finds nothing to do
        expect((await worker.tick()).looked).toBe(0);
        expect(prisma.tables.auditLog.filter((a) => a.action === 'ACCOUNT_DELETION_ERASED')).toHaveLength(1);
    });

    test('does not touch a request still inside its grace period, a cancelled one, or one already claimed', async () => {
        const { prisma, worker } = build({
            requests: [
                dueRequest({ id: 'a', scheduledFor: new Date(NOW.getTime() + DAY) }),
                dueRequest({ id: 'b', userId: 11, activeKey: null, erasureRef: 'ER-bbbbbbbbbbbbbbbbbbbbbbbb', status: 'CANCELLED' }),
                dueRequest({ id: 'c', userId: 11, activeKey: '11', erasureRef: 'ER-cccccccccccccccccccccccc', status: 'PROCESSING', processingStartedAt: new Date(NOW.getTime() - 60000) }),
            ],
        });
        const res = await worker.tick();
        expect(res.looked).toBe(0);
        expect(prisma.tables.user.every((u) => u.isDeleted === false)).toBe(true);
    });

    test('a request the person cancelled while it was due is never erased', async () => {
        const { prisma, worker } = build();
        prisma.tables.accountDeletionRequest[0].status = 'CANCELLED';
        prisma.tables.accountDeletionRequest[0].activeKey = null;
        expect((await worker.tick()).looked).toBe(0);
        expect(prisma.tables.user.find((u) => u.id === 10).isDeleted).toBe(false);
    });

    test('two workers racing for one request: exactly one erases', async () => {
        const { prisma } = build();
        const w1 = new AccountDeletionWorker(prisma, { now: () => NOW });
        const w2 = new AccountDeletionWorker(prisma, { now: () => NOW });
        const [a, b] = await Promise.all([w1.tick(), w2.tick()]);
        expect(a.erased + b.erased).toBe(1);
        expect(prisma.tables.auditLog.filter((x) => x.action === 'ACCOUNT_DELETION_ERASED')).toHaveLength(1);
    });

    test('a blocker found at the last moment holds the request back, tells the person once, and erases nothing', async () => {
        const { prisma, notifier, worker } = build({ seed: { user: [person(10, { availableBalance: '9' }), person(11)] } });
        const before = JSON.stringify(prisma.tables.user);
        const res = await worker.tick();
        expect(res).toMatchObject({ blocked: 1, erased: 0 });
        expect(JSON.stringify(prisma.tables.user)).toBe(before);
        const r = prisma.tables.accountDeletionRequest[0];
        expect(r).toMatchObject({ status: 'PENDING', activeKey: '10', attempts: 0, processingStartedAt: null }); // a blocker is not a failure
        expect(r.lastBlockers.map((b) => b.code)).toEqual(['WALLET_BALANCE']);
        expect(r.nextAttemptAt).toEqual(new Date(NOW.getTime() + DAY));
        expect(notifier.blocked).toHaveBeenCalledTimes(1);
        // a day later, still blocked: tried again, not announced again
        const later = new AccountDeletionWorker(prisma, { notifier, now: () => new Date(NOW.getTime() + DAY + 1000) });
        expect((await later.tick()).blocked).toBe(1);
        expect(notifier.blocked).toHaveBeenCalledTimes(1);
        // the balance is cleared: it goes ahead
        prisma.tables.user.find((u) => u.id === 10).availableBalance = 0;
        const final = new AccountDeletionWorker(prisma, { notifier, now: () => new Date(NOW.getTime() + 2 * DAY + 2000) });
        expect((await final.tick()).erased).toBe(1);
    });

    test('a failure is recorded as a code, the request goes back to waiting, and nothing is erased', async () => {
        const { prisma, worker } = build();
        prisma.businessBookmark.deleteMany = async () => { throw Object.assign(new Error('violates foreign key, key (userId)=(10) ama10@example.com'), { code: 'P2003' }); };
        const before = JSON.stringify(prisma.tables.user);
        const res = await worker.tick();
        expect(res.failed).toBe(1);
        expect(JSON.stringify(prisma.tables.user)).toBe(before);
        expect(prisma.tables.refreshToken).toHaveLength(1);
        const r = prisma.tables.accountDeletionRequest[0];
        expect(r).toMatchObject({ status: 'PENDING', activeKey: '10', lastError: 'P2003', attempts: 1, processingStartedAt: null });
        expect(JSON.stringify(r)).not.toMatch(/ama10@example/);
        expect(r.nextAttemptAt).toEqual(new Date(NOW.getTime() + DAY));
    });

    test('a claim whose worker died is put back after 30 minutes, and erased on the next pass', async () => {
        const { prisma, worker } = build({ requests: [dueRequest({ status: 'PROCESSING', processingStartedAt: new Date(NOW.getTime() - 31 * 60000) })] });
        const res = await worker.tick();
        expect(res.erased).toBe(1);
        expect(prisma.tables.accountDeletionRequest[0].status).toBe('COMPLETED');
    });

    test('a claim that is only minutes old is left alone', async () => {
        const { prisma, worker } = build({ requests: [dueRequest({ status: 'PROCESSING', processingStartedAt: new Date(NOW.getTime() - 5 * 60000) })] });
        expect((await worker.tick()).looked).toBe(0);
        expect(prisma.tables.accountDeletionRequest[0].status).toBe('PROCESSING');
    });

    test('a failing notice never undoes the erasure', async () => {
        const { prisma, notifier, worker } = build();
        notifier.erased.mockRejectedValue(new Error('smtp down'));
        expect((await worker.tick()).erased).toBe(1);
        expect(prisma.tables.user.find((u) => u.id === 10).isDeleted).toBe(true);
    });

    test('at most 20 are taken in one pass', async () => {
        const many = Array.from({ length: 25 }, (_, i) => dueRequest({ id: `q${i}`, userId: 100 + i, activeKey: String(100 + i), erasureRef: `ER-${String(i).padStart(24, '0')}` }));
        const { prisma, worker } = build({ requests: many, seed: { user: many.map((r) => person(r.userId, { email: `u${r.userId}@example.com`, username: `u${r.userId}`, googleId: null, influencerCode: null, azamanId: null })) } });
        const res = await worker.tick();
        expect(res.looked).toBe(20);
        expect(prisma.tables.accountDeletionRequest.filter((r) => r.status === 'COMPLETED')).toHaveLength(20);
    });
});

describe('after a dry run, the first real run still tells a blocked person once', () => {
    test('the dry run leaves lastBlockers alone, so the real run announces the block', async () => {
        const { prisma, notifier } = build({ s: setting({ dryRun: true }), seed: { user: [person(10, { availableBalance: '9' }), person(11)] } });
        await new AccountDeletionWorker(prisma, { notifier, now: () => NOW }).tick();
        expect(notifier.blocked).not.toHaveBeenCalled();
        prisma.tables.accountDeletionSetting[0].dryRun = false;
        await new AccountDeletionWorker(prisma, { notifier, now: () => new Date(NOW.getTime() + DAY + 1000) }).tick();
        expect(notifier.blocked).toHaveBeenCalledTimes(1);
    });
});

describe('a request that keeps failing', () => {
    const failing = (n) => {
        const b = build({ requests: [dueRequest({ attempts: n })] });
        b.prisma.businessBookmark.deleteMany = async () => { throw Object.assign(new Error('x'), { code: 'P2003' }); };
        return b;
    };

    test('is reported once when it reaches the alert count, and again at the limit', async () => {
        const logger = require('../src/config/logger');
        const alert = failing(4);
        await alert.worker.tick();
        expect(alert.prisma.tables.auditLog.map((a) => a.action)).toEqual(['ACCOUNT_DELETION_RETRY_ALERT']);
        expect(logger.error).toHaveBeenCalledWith(expect.objectContaining({ failures: 5 }), expect.stringContaining('ALERT'));
        const limit = failing(29);
        await limit.worker.tick();
        expect(limit.prisma.tables.auditLog.map((a) => a.action)).toEqual(['ACCOUNT_DELETION_RETRY_LIMIT']);
        const quiet = failing(1);
        await quiet.worker.tick();
        expect(quiet.prisma.tables.auditLog).toHaveLength(0);
    });

    test('stops being picked up after the limit: an admin has to look', async () => {
        const { prisma, worker } = build({ requests: [dueRequest({ attempts: 30, lastError: 'P2003' })] });
        expect((await worker.tick()).looked).toBe(0);
        expect(prisma.tables.user.find((u) => u.id === 10).isDeleted).toBe(false);
    });
});

describe('a switch changed while the worker was mid-way', () => {
    test('the erasure re-reads it: held, the claim released, nothing erased, no failure counted', async () => {
        const { prisma, worker } = build();
        // The tick read the switch as live; an admin turned it off before the transaction began.
        const real = prisma.accountDeletionSetting.findUnique.bind(prisma.accountDeletionSetting);
        let reads = 0;
        prisma.accountDeletionSetting.findUnique = async (a) => { reads += 1; const row = await real(a); return reads > 1 ? { ...row, enabled: false } : row; };
        const res = await worker.tick();
        expect(res).toMatchObject({ held: 1, erased: 0 });
        expect(prisma.tables.user.find((u) => u.id === 10).isDeleted).toBe(false);
        expect(prisma.tables.accountDeletionRequest[0]).toMatchObject({ status: 'PENDING', processingStartedAt: null, attempts: 0 });
    });
});

describe('sessions end at erasure', () => {
    test('the live sockets of an erased person are closed, and a failing close never undoes the erasure', async () => {
        const { prisma } = build();
        const disconnectUser = jest.fn(async () => { throw new Error('socket server away'); });
        const worker = new AccountDeletionWorker(prisma, { now: () => NOW, disconnectUser });
        expect((await worker.tick()).erased).toBe(1);
        expect(disconnectUser).toHaveBeenCalledWith(10);
        expect(prisma.tables.user.find((u) => u.id === 10).isDeleted).toBe(true);
        expect(prisma.tables.refreshToken.filter((t) => t.userId === 10)).toHaveLength(0);
        expect(prisma.tables.user.find((u) => u.id === 10).tokenVersion).toBe(4);
    });

    test('the server wires the closer to the socket rooms', () => {
        const fs = require('fs'); const path = require('path');
        const index = fs.readFileSync(path.join(__dirname, '..', 'src', 'workers', 'index.js'), 'utf8');
        expect(index).toMatch(/disconnectUser:[^\n]*io\.in\(`user_\$\{userId\}`\)\.disconnectSockets\(true\)/);
    });
});

describe('the notices go through the existing services', () => {
    test('asked: an in-app notice and an email; erased: email only; a failing service is swallowed', async () => {
        const notificationService = { sendNotification: jest.fn(async () => {}) };
        const emailService = { send: jest.fn(async () => ({ success: true, provider: 'mock' })) };
        const n = createNotifier({ notificationService, emailService });
        await n.requested({ userId: 10, email: 'a@example.com', scheduledFor: NOW });
        // dry run on: no date is promised
        await n.requested({ userId: 10, email: 'a@example.com', scheduledFor: null });
        const bodies = emailService.send.mock.calls.map((c) => c[0].text);
        expect(bodies[0]).toMatch(/will be deleted on 2026-12-20/);
        expect(bodies[1]).not.toMatch(/\d{4}-\d{2}-\d{2}/);
        expect(bodies[1]).toMatch(/not switched on yet/);
        notificationService.sendNotification.mockClear();
        emailService.send.mockClear();
        await n.requested({ userId: 10, email: 'a@example.com', scheduledFor: NOW });
        expect(notificationService.sendNotification).toHaveBeenCalledWith(expect.objectContaining({ userId: 10, category: 'SECURITY_ACCOUNT', actionPayload: expect.objectContaining({ route: '/settings/delete-account' }) }));
        expect(emailService.send).toHaveBeenCalledWith(expect.objectContaining({ to: 'a@example.com' }));
        notificationService.sendNotification.mockClear();
        await n.erased({ email: 'a@example.com' });
        expect(notificationService.sendNotification).not.toHaveBeenCalled();
        emailService.send.mockRejectedValue(new Error('down'));
        await expect(n.cancelled({ userId: 10, email: 'a@example.com' })).resolves.toBeUndefined();
        await expect(createNotifier({}).requested({ userId: 1, email: 'a@example.com', scheduledFor: NOW })).resolves.toBeUndefined();
    });
});

describe('wiring', () => {
    const fs = require('fs');
    const path = require('path');
    const index = fs.readFileSync(path.join(__dirname, '..', 'src', 'workers', 'index.js'), 'utf8');

    test('the worker is registered hourly through the shared scheduler, and reports disabled in tests', () => {
        expect(index).toMatch(/register\('account-deletion', '17 \* \* \* \*', \(\) => accountDeletionWorker\.tick\(\)\)/);
        expect(index).toMatch(/accountDeletionWorker: IS_TEST_ENV \? 'disabled_in_test' : 'running'/);
    });

    test('nothing outside the worker and its tests can erase: the erasure entry point has one caller', () => {
        const root = path.join(__dirname, '..');
        const callers = [];
        const walk = (dir) => {
            for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
                if (['node_modules', '.git', '__tests__', 'docs', 'coverage'].includes(e.name)) continue;
                const p = path.join(dir, e.name);
                if (e.isDirectory()) walk(p);
                else if (e.name.endsWith('.js') && /\beraseAccount\b/.test(fs.readFileSync(p, 'utf8'))) callers.push(path.relative(root, p).replace(/\\/g, '/'));
            }
        };
        walk(root);
        expect(callers.sort()).toEqual(['services/accountDeletion/erasureService.js', 'workers/accountDeletionWorker.js']);
    });
});
