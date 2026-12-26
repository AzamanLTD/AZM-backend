/**
 * The support desk on real PostgreSQL, through the real routes and the real
 * sign-in checks. Push is recorded instead of sent.
 *
 * WHAT THIS PROVES
 *   • a conversation is kept once however often the form is sent, is numbered,
 *     and reaches the person on shift with the fewest unanswered ones;
 *   • with nobody on, it waits, the person is told when someone is next on,
 *     and it is given out when a shift starts;
 *   • two servers handing out at the same moment give each conversation to one
 *     person;
 *   • when a shift ends, unanswered ones go back and answered ones stay;
 *   • nobody reads another person's conversation, links another person's
 *     payment or sees a staff note; nobody handles their own at the desk;
 *   • a suspended account can still write; the limits hold;
 *   • an answer never hides a message the staff member has not seen;
 *   • notices carry none of the words;
 *   • only an admin who may change roles chooses support people and shifts, and
 *     each change is recorded once.
 */
const request = require('supertest');
const express = require('express');

const { PrismaClient } = require('@prisma/client');

const url = process.env.TEST_DATABASE_URL;
if (!url) console.warn('[support-desk] TEST_DATABASE_URL not set — skipping.');
const run = url ? describe : describe.skip;

run('the support desk (real PostgreSQL)', () => {
    const { signAccessToken } = require('../services/authTokenService');
    const { proofFor } = require('./helpers/adminProof');
    const { handOut } = require('../services/support/routing');
    const conversations = require('../services/support/conversations');
    const { LIMITS } = require('../services/support/rules');
    const NAME = 'supportdesk';
    const HOUR = 60 * 60 * 1000;
    let db;
    let app;
    let notices;
    let seq = 0;

    beforeAll(() => {
        db = new PrismaClient({ datasources: { db: { url } } });
        app = express();
        app.use(express.json());
        app.set('prisma', db);
        app.set('notificationService', { sendNotification: async (notice) => { notices.push(notice); } });
        app.use('/api/support', require('../routes/supportRoutes'));
        app.use('/api/support-desk', require('../routes/supportDeskRoutes'));
        app.use('/api/admin', require('../routes/adminRoutes'));
        app.get('/api/export', require('../middleware/authMiddleware').protect, require('../controllers/dataExportController').exportUserData);
    });

    async function cleanup() {
        const ids = (await db.user.findMany({ where: { username: { startsWith: NAME } }, select: { id: true } })).map((u) => u.id);
        const mine = { in: ids };
        await db.supportConversation.deleteMany({ where: { userId: mine } });
        await db.supportAgent.deleteMany({ where: { userId: mine } });
        await db.auditLog.deleteMany({ where: { actorId: mine } });
        await db.adminRoleAssignment.deleteMany({ where: { userId: mine } });
        await db.transactionHistory.deleteMany({ where: { userId: mine } });
        await db.user.deleteMany({ where: { id: mine } });
    }
    beforeEach(async () => { await cleanup(); notices = []; });
    afterAll(async () => { await cleanup(); await db.$disconnect(); });

    async function seedUser(tag, over = {}) {
        seq += 1;
        return db.user.create({
            data: {
                username: `${NAME}_${tag}${seq}`, displayName: `${tag} ${seq}`, email: `${NAME}-${tag}${seq}@t.test`, password: 'x',
                azamanId: `AZM-7${String(10000000 + seq)}`, ...over,
            },
        });
    }
    /** A support person; `on` by hand for the next hours unless said otherwise. */
    async function seedAgent(tag, { on = true, shifts = [] } = {}) {
        const user = await seedUser(tag);
        await db.supportAgent.create({
            data: {
                userId: user.id, shifts: { create: shifts },
                ...(on ? { switchedOn: true, switchedUntil: new Date(Date.now() + 10 * HOUR) } : {}),
            },
        });
        return user;
    }
    const removeSwitch = (user) => db.supportAgent.update({ where: { userId: user.id }, data: { switchedOn: null, switchedUntil: null } });

    const send = (method, path, token) => (body) => request(app)[method](path).set('authorization', `Bearer ${token}`).send(body);
    const appOf = (user) => {
        const token = signAccessToken(user, { door: 'ADMIN' });
        return {
            open: (body = {}) => send('post', '/api/support', token)({ kind: 'PROBLEM', topic: 'PAYMENTS', text: 'My money is missing', sendOnceId: `o${seq += 1}`, ...body }),
            write: (id, body = {}) => send('post', `/api/support/${id}/messages`, token)({ text: 'Any news?', sendOnceId: `w${seq += 1}`, ...body }),
            read: (id) => send('get', `/api/support/${id}`, token)(),
            list: (query = '') => send('get', `/api/support${query}`, token)(),
            export: () => send('get', '/api/export', token)(),
        };
    };
    const deskOf = (user) => {
        const token = user.role === 'ADMIN' ? signAccessToken(user, { door: 'ADMIN' }) : signAccessToken(user, { scope: 'support' });
        const at = (id) => `/api/support-desk/conversations/${id}`;
        return {
            me: () => send('get', '/api/support-desk/me', token)(),
            on: (on) => send('put', '/api/support-desk/me/on', token)({ on }),
            list: (view, query = '') => send('get', `/api/support-desk/conversations?view=${view}${query}`, token)(),
            read: (id) => send('get', at(id), token)(),
            answer: (id, body = {}) => send('post', `${at(id)}/replies`, token)({ text: 'We are on it', sendOnceId: `a${seq += 1}`, ...body }),
            note: (id, body = {}) => send('post', `${at(id)}/notes`, token)({ text: 'Secret note', sendOnceId: `n${seq += 1}`, ...body }),
            handOver: (id, toUserId) => send('post', `${at(id)}/hand-over`, token)({ toUserId }),
            status: (id, status) => send('patch', `${at(id)}/status`, token)({ status }),
        };
    };
    const stored = (id) => db.supportConversation.findUnique({ where: { id } });
    const opened = async (user, body) => (await appOf(user).open(body)).body.conversation.id;

    describe('writing', () => {
        test('a conversation is numbered, kept once, and shown back', async () => {
            const kofi = await seedUser('kofi');
            const [first, again] = await Promise.all([appOf(kofi).open({ sendOnceId: 'same' }), appOf(kofi).open({ sendOnceId: 'same' })]);
            expect([first.status, again.status].sort()).toEqual([200, 201]);
            expect(first.body.conversation.id).toBe(again.body.conversation.id);
            expect(first.body.conversation).toMatchObject({ reference: expect.stringMatching(/^S-\d{4,}$/), status: 'NEW', kind: 'PROBLEM', topic: 'PAYMENTS', unread: false });
            expect(first.body.messages).toEqual([expect.objectContaining({ text: 'My money is missing', fromSupport: false, seenBySupport: false })]);
            expect((await appOf(kofi).list()).body.conversations).toHaveLength(1);
        });

        test('a message is kept once too', async () => {
            const kofi = await seedUser('kofi');
            const id = await opened(kofi);
            const sends = await Promise.all([1, 2, 3].map(() => appOf(kofi).write(id, { sendOnceId: 'same' })));
            expect(sends.map((r) => r.status).sort()).toEqual([200, 200, 201]);
            expect((await appOf(kofi).read(id)).body.messages).toHaveLength(2);
        });

        test('what cannot be used is refused and nothing is kept', async () => {
            const kofi = await seedUser('kofi');
            for (const [body, code] of [
                [{ kind: 'PRAISE' }, 'INVALID_KIND'], [{ topic: 'x' }, 'INVALID_TOPIC'], [{ text: '  ' }, 'TEXT_REQUIRED'],
                [{ text: 'x'.repeat(4001) }, 'TEXT_TOO_LONG'], [{ sendOnceId: '' }, 'INVALID_SEND_ID'],
                [{ imageUrl: 'https://elsewhere.test/a.png' }, 'INVALID_IMAGE'], [{ link: { type: 'toString', id: '1' } }, 'INVALID_LINK'],
            ]) {
                const res = await appOf(kofi).open(body);
                expect([res.status, res.body.code]).toEqual([400, code]);
            }
            expect(await db.supportConversation.count({ where: { userId: kofi.id } })).toBe(0);
        });

        test('only the person who wrote it can read it or write in it', async () => {
            const [kofi, ama] = [await seedUser('kofi'), await seedUser('ama')];
            const id = await opened(kofi);
            expect((await appOf(ama).read(id)).status).toBe(404);
            expect((await appOf(ama).write(id)).status).toBe(404);
            expect((await appOf(ama).list()).body.conversations).toEqual([]);
        });

        test('a payment can be linked by the person it belongs to, and nobody else', async () => {
            const [kofi, ama, esi] = [await seedUser('kofi'), await seedUser('ama'), await seedAgent('esi')];
            const payment = await db.transactionHistory.create({ data: { userId: kofi.id, type: 'DEPOSIT_FIAT', amountUsdc: 0, amountGhs: '25.50', status: 'PENDING' } });
            const link = { type: 'PAYMENT', id: payment.id };
            expect((await appOf(ama).open({ link })).body.code).toBe('LINK_NOT_FOUND');
            const id = await opened(kofi, { link });
            expect((await deskOf(esi).read(id)).body.conversation.link).toMatchObject({ type: 'PAYMENT', amount: '25.5', currency: 'GHS', status: 'PENDING' });
        });

        test('a suspended account can still write to support', async () => {
            const kofi = await seedUser('kofi', { banStatus: 'BANNED_INDEF' });
            const res = await appOf(kofi).open({ topic: 'ACCOUNT', text: 'Why am I suspended?' });
            expect(res.status).toBe(201);
            expect((await appOf(kofi).write(res.body.conversation.id)).status).toBe(201);
            expect((await appOf(kofi).export()).body.code).toBe('BANNED');
        });

        test('the limits hold, also for sends at the same moment, and repeats still answer', async () => {
            const kofi = await seedUser('kofi');
            const opens = await Promise.all(Array.from({ length: LIMITS.conversationsPerDay + 2 }, (_, i) => appOf(kofi).open({ sendOnceId: `l${i}` })));
            expect(opens.filter((r) => r.status === 201)).toHaveLength(LIMITS.conversationsPerDay);
            expect(opens.filter((r) => r.status === 429 && r.body.code === 'SUPPORT_LIMIT')).toHaveLength(2);
            const kept = opens.findIndex((r) => r.status === 201);
            expect((await appOf(kofi).open({ sendOnceId: `l${kept}` })).status).toBe(200);

            const { id } = opens[kept].body.conversation;
            const left = LIMITS.messagesPerHour - LIMITS.conversationsPerDay;
            for (let i = 0; i < left; i += 1) expect((await appOf(kofi).write(id)).status).toBe(201);
            expect((await appOf(kofi).write(id)).status).toBe(429);
            const later = await conversations.writeMessage(db, kofi.id, id, { text: 'Later', sendOnceId: 'later' }, { now: new Date(Date.now() + 2 * HOUR) });
            expect(later.created).toBe(true);
        });
    });

    describe('giving out', () => {
        test('to the person on with the fewest unanswered ones', async () => {
            const [esi, yaw, off] = [await seedAgent('esi'), await seedAgent('yaw'), await seedAgent('off', { on: false })];
            const kofi = await seedUser('kofi');
            for (let i = 0; i < 4; i += 1) await opened(kofi);
            const held = async (user) => db.supportConversation.count({ where: { userId: kofi.id, assignedToId: user.id } });
            expect([await held(esi), await held(yaw), await held(off)]).toEqual([2, 2, 0]);
            expect(notices.map((n) => n.userId).sort()).toEqual([esi.id, esi.id, yaw.id, yaw.id].sort());
        });

        test('nobody is given their own', async () => {
            const esi = await seedAgent('esi');
            const id = await opened(esi);
            expect((await stored(id)).assignedToId).toBeNull();
            const yaw = await seedAgent('yaw');
            await handOut(db);
            expect((await stored(id)).assignedToId).toBe(yaw.id);
        });

        test('with nobody on it waits, says when, and goes out when the shift starts', async () => {
            const monday = [{ day: 1, startMinute: 9 * 60, endMinute: 17 * 60 }];
            const [esi, kofi] = [await seedAgent('esi', { on: false, shifts: monday }), await seedUser('kofi')];
            const sunday = new Date('2026-12-27T20:00:00Z');
            const { conversation, desk } = await conversations.openConversation(db, kofi.id,
                { kind: 'PROBLEM', topic: 'OTHER', text: 'Hello', sendOnceId: 's' }, { now: sunday });
            expect(desk).toEqual({ someoneOn: false, nextOnAt: new Date('2026-12-28T09:00:00Z') });
            await handOut(db, { now: new Date('2026-12-28T08:59:00Z') });
            expect((await stored(conversation.id)).assignedToId).toBeNull();
            await handOut(db, { now: new Date('2026-12-28T09:00:00Z') });
            expect((await stored(conversation.id)).assignedToId).toBe(esi.id);
        });

        test('nothing is promised when no shift says', async () => {
            const kofi = await seedUser('kofi');
            expect((await appOf(kofi).open()).body.desk).toEqual({ someoneOn: false, nextOnAt: null });
            await seedAgent('esi');
            expect((await appOf(kofi).list()).body.desk).toEqual({ someoneOn: true, nextOnAt: null });
        });

        test('servers handing out at the same moment give each one once', async () => {
            const kofi = await seedUser('kofi');
            for (let i = 0; i < 5; i += 1) await opened(kofi);
            const agents = [await seedAgent('esi'), await seedAgent('yaw')];
            const second = new PrismaClient({ datasources: { db: { url } } });
            const told = [];
            const notificationService = { sendNotification: async (n) => told.push(n.userId) };
            const rounds = await Promise.all([db, second, db, second].map((server) => handOut(server, { notificationService })));
            await second.$disconnect();
            const given = rounds.flatMap((round) => [...round]);
            expect(given.reduce((sum, [, count]) => sum + count, 0)).toBe(5);
            const loads = await Promise.all(agents.map((a) => db.supportConversation.count({ where: { userId: kofi.id, assignedToId: a.id } })));
            expect(loads.sort()).toEqual([2, 3]);
            expect(told.sort()).toEqual(agents.map((a) => a.id).sort());
        });

        test('when their time is over, unanswered ones go back and answered ones stay', async () => {
            const [esi, kofi] = [await seedAgent('esi'), await seedUser('kofi')];
            const [answered, unanswered] = [await opened(kofi), await opened(kofi)];
            await deskOf(esi).read(answered);
            await deskOf(esi).answer(answered);
            await appOf(kofi).write(answered);
            await removeSwitch(esi);
            await handOut(db);
            expect((await stored(answered)).assignedToId).toBe(esi.id);
            expect(await stored(unanswered)).toMatchObject({ assignedToId: null, status: 'NEW' });
        });

        test('a solved one that is written in again is owed an answer, by someone who is on', async () => {
            const [esi, kofi] = [await seedAgent('esi'), await seedUser('kofi')];
            const id = await opened(kofi);
            await deskOf(esi).read(id);
            await deskOf(esi).answer(id, { status: 'SOLVED' });
            await removeSwitch(esi);
            const yaw = await seedAgent('yaw');
            await appOf(kofi).write(id);
            expect(await stored(id)).toMatchObject({ status: 'OPEN', assignedToId: yaw.id });
        });

        test('everything someone has goes back when they lose the right or the account', async () => {
            const [esi, yaw, kofi] = [await seedAgent('esi'), await seedAgent('yaw'), await seedUser('kofi')];
            const ids = [await opened(kofi), await opened(kofi)];
            for (const id of ids) {
                const holder = (await stored(id)).assignedToId === esi.id ? esi : yaw;
                await deskOf(holder).read(id);
                await deskOf(holder).answer(id);
            }
            await db.supportAgent.delete({ where: { userId: esi.id } });
            await db.user.update({ where: { id: yaw.id }, data: { banStatus: 'BANNED_INDEF' } });
            await handOut(db);
            for (const id of ids) expect((await stored(id)).assignedToId).toBeNull();
        });
    });

    describe('answering', () => {
        test('the person sees the answer and that they were read; the notice quotes nothing', async () => {
            const [esi, kofi] = [await seedAgent('esi'), await seedUser('kofi')];
            const id = await opened(kofi);
            expect((await appOf(kofi).read(id)).body.messages[0].seenBySupport).toBe(false);
            await deskOf(esi).read(id);
            notices = [];
            const sent = await deskOf(esi).answer(id, { text: 'Your money arrived', sendOnceId: 'one' });
            expect([sent.status, sent.body.conversation.status]).toEqual([201, 'WAITING']);
            expect((await deskOf(esi).answer(id, { text: 'Your money arrived', sendOnceId: 'one' })).status).toBe(200);

            const { body } = await appOf(kofi).list();
            expect(body.conversations[0]).toMatchObject({ unread: true, lastMessage: { fromSupport: true, text: 'Your money arrived' } });
            const read = (await appOf(kofi).read(id)).body;
            expect(read.messages).toHaveLength(2);
            expect(read.messages[0].seenBySupport).toBe(true);
            expect((await appOf(kofi).list()).body.conversations[0].unread).toBe(false);

            expect(notices).toEqual([expect.objectContaining({ userId: kofi.id, actionPayload: { action: 'OPEN_SUPPORT', route: `/support/${id}`, conversationId: id } })]);
            expect(JSON.stringify(notices)).not.toContain('money');
        });

        test('notes and staff names never reach the person', async () => {
            const [esi, kofi] = [await seedAgent('esi'), await seedUser('kofi')];
            const id = await opened(kofi);
            await deskOf(esi).note(id);
            notices = [];
            await deskOf(esi).answer(id);
            expect((await deskOf(esi).read(id)).body.messages.map((m) => m.from)).toEqual(['PERSON', 'NOTE', 'SUPPORT']);
            for (const answer of [await appOf(kofi).read(id), await appOf(kofi).list(), await appOf(kofi).export()]) {
                expect(answer.status).toBe(200);
                expect(answer.text).toContain('We are on it');
                expect(answer.text).not.toContain('Secret note');
                expect(answer.text).not.toContain(esi.username);
            }
        });

        test('a message that came in meanwhile stays open, and cannot be closed unread', async () => {
            const [esi, kofi] = [await seedAgent('esi'), await seedUser('kofi')];
            const id = await opened(kofi);
            await deskOf(esi).read(id);
            await appOf(kofi).write(id, { text: 'One more thing' });
            expect((await deskOf(esi).status(id, 'SOLVED')).body.code).toBe('NEW_MESSAGE');
            await deskOf(esi).answer(id, { status: 'SOLVED' });
            expect((await stored(id)).status).toBe('OPEN');
            await deskOf(esi).read(id);
            expect((await deskOf(esi).status(id, 'SOLVED')).body.conversation.status).toBe('SOLVED');
            expect(await stored(id)).toMatchObject({ waitingSince: null });
        });

        test('only the one who has it answers or closes it; taking it over is recorded', async () => {
            const [esi, kofi] = [await seedAgent('esi'), await seedUser('kofi')];
            const id = await opened(kofi);
            const yaw = await seedAgent('yaw');
            expect((await deskOf(yaw).answer(id)).body.code).toBe('HELD_BY_ANOTHER');
            expect((await deskOf(yaw).status(id, 'SOLVED')).body.code).toBe('HELD_BY_ANOTHER');
            expect((await deskOf(yaw).handOver(id, yaw.id)).body.conversation.assignedTo.id).toBe(yaw.id);
            await deskOf(yaw).handOver(id, yaw.id);
            expect((await deskOf(yaw).answer(id)).status).toBe(201);
            const audits = await db.auditLog.findMany({ where: { targetId: id } });
            expect(audits).toEqual([expect.objectContaining({ actorId: yaw.id, action: 'HAND_OVER_SUPPORT_CONVERSATION', metadata: expect.objectContaining({ from: esi.id, to: yaw.id }) })]);
        });

        test('handed to someone who is off, it waits for them, and they are told', async () => {
            const [esi, yaw, kofi, plain] = [await seedAgent('esi'), await seedAgent('yaw', { on: false }), await seedUser('kofi'), await seedUser('plain')];
            const id = await opened(kofi);
            expect((await deskOf(esi).handOver(id, plain.id)).body.code).toBe('NOT_A_SUPPORT_PERSON');
            notices = [];
            await deskOf(esi).handOver(id, yaw.id);
            expect(notices.map((n) => n.userId)).toEqual([yaw.id]);
            await handOut(db);
            expect((await stored(id)).assignedToId).toBe(yaw.id);
            // From when they have been on, it is like any other.
            await deskOf(yaw).on(true);
            await removeSwitch(yaw);
            await handOut(db);
            expect((await stored(id)).assignedToId).toBe(esi.id);
        });

        test('nobody sees or answers their own at the desk', async () => {
            const esi = await seedAgent('esi');
            const id = await opened(esi);
            for (const res of [await deskOf(esi).read(id), await deskOf(esi).answer(id), await deskOf(esi).note(id), await deskOf(esi).handOver(id, esi.id), await deskOf(esi).status(id, 'SOLVED')]) {
                expect(res.status).toBe(404);
            }
            const mine = (await deskOf(esi).list('all')).body.conversations.filter((c) => c.person.id === esi.id);
            expect(mine).toEqual([]);
        });

        test('it cannot be left with the person before anyone answered', async () => {
            const [esi, kofi] = [await seedAgent('esi'), await seedUser('kofi')];
            const id = await opened(kofi);
            await deskOf(esi).read(id);
            expect((await deskOf(esi).status(id, 'WAITING')).body.code).toBe('NOT_ANSWERED');
        });
    });

    test('the lists: mine, waiting with the longest wait first, solved, and a search; page by page', async () => {
        const kofi = await seedUser('kofi');
        const ama = await seedUser('ama');
        const start = Date.now() - 40 * 24 * HOUR;
        const ids = [];
        for (let i = 0; i < 23; i += 1) {
            const { conversation } = await conversations.openConversation(db, (i % 2 ? kofi : ama).id,
                { kind: 'FEEDBACK', topic: 'OTHER', text: `Number ${i}`, sendOnceId: `p${i}` }, { now: new Date(start + i * 24 * HOUR) });
            ids.push(conversation.id);
        }
        const admin = await seedUser('admin', { role: 'ADMIN' });
        const desk = deskOf(admin);
        const first = (await desk.list('waiting')).body;
        const second = (await desk.list('waiting', `&cursor=${encodeURIComponent(first.nextCursor)}`)).body;
        const own = [...first.conversations, ...second.conversations].map((c) => c.id).filter((id) => ids.includes(id));
        expect(own).toEqual(ids);

        await desk.read(ids[0]);
        await desk.answer(ids[0]);
        await desk.read(ids[1]);
        await desk.status(ids[1], 'SOLVED');
        expect((await desk.list('mine')).body.conversations.map((c) => c.id)).toEqual([ids[0]]);
        expect((await desk.list('solved')).body.conversations.map((c) => c.id)).toContain(ids[1]);
        const [found] = (await desk.list('all', `&q=${first.conversations[2].reference}`)).body.conversations;
        expect(found.id).toBe(first.conversations[2].id);
        const byName = (await desk.list('all', `&q=${kofi.username}`)).body.conversations;
        expect(new Set(byName.map((c) => c.person.id))).toEqual(new Set([kofi.id]));
        expect(byName[0].person).toEqual({ id: kofi.id, azamanId: kofi.azamanId, username: kofi.username, displayName: kofi.displayName, profilePictureUrl: null });
        expect((await desk.list('nonsense')).status).toBe(400);
    });

    test('the switch: on now gives work, off now gives it back', async () => {
        const [esi, kofi] = [await seedAgent('esi', { on: false }), await seedUser('kofi')];
        const id = await opened(kofi);
        expect((await deskOf(esi).me()).body.agent.on).toBe(false);
        expect((await deskOf(esi).on(true)).body).toMatchObject({ agent: { on: true, byHand: true }, counts: { mine: 1 } });
        expect((await deskOf(esi).on(false)).body.agent.on).toBe(false);
        expect((await stored(id)).assignedToId).toBeNull();
        const admin = await seedUser('admin', { role: 'ADMIN' });
        expect((await deskOf(admin).on(true)).body.code).toBe('NOT_A_SUPPORT_PERSON');
    });

    describe('choosing support people', () => {
        const PATH = '/api/admin/support-people';
        const as = (user) => (method, path, body) => request(app)[method](`${PATH}${path}`).set('authorization', `Bearer ${signAccessToken(user, { door: 'ADMIN' })}`).set(proofFor(user)).send(body);

        test('by an admin who may change roles, once however often, and recorded once', async () => {
            const [admin, esi] = [await seedUser('admin', { role: 'ADMIN' }), await seedUser('esi')];
            const call = as(admin);
            // What an earlier suite left under the same number is not this person's.
            const older = (await db.auditLog.findMany({ where: { actorId: admin.id }, select: { id: true } })).map((a) => a.id);
            expect((await call('post', '/find', { email: esi.email })).body).toMatchObject({ person: { id: esi.id }, hasSupportRight: false });
            const gives = await Promise.all([call('post', '', { azamanId: esi.azamanId }), call('post', '', { email: esi.email })]);
            expect(gives.map((r) => r.status).sort()).toEqual([200, 201]);

            const shift = { day: 1, startMinute: 22 * 60, endMinute: 6 * 60 };
            expect((await call('post', `/${esi.id}/shifts`, shift)).status).toBe(201);
            const again = await call('post', `/${esi.id}/shifts`, shift);
            expect([again.status, again.body.person.shifts.length]).toEqual([200, 1]);
            for (const wrong of [{ ...shift, day: 7 }, { ...shift, endMinute: shift.startMinute }, { ...shift, startMinute: 1.5 }, {}]) {
                expect((await call('post', `/${esi.id}/shifts`, wrong)).body.code).toBe('INVALID_SHIFT');
            }
            const { id: shiftId } = again.body.person.shifts[0];
            expect((await call('delete', `/${esi.id}/shifts/${shiftId}`)).body.removed).toBe(true);
            expect((await call('delete', `/${esi.id}/shifts/${shiftId}`)).body.removed).toBe(false);

            expect((await call('delete', `/${esi.id}`)).body.removed).toBe(true);
            expect((await call('delete', `/${esi.id}`)).body.removed).toBe(false);
            const actions = (await db.auditLog.findMany({ where: { actorId: admin.id, id: { notIn: older } }, orderBy: { createdAt: 'asc' } })).map((a) => a.action);
            expect(actions).toEqual(['GIVE_SUPPORT_RIGHT', 'ADD_SUPPORT_SHIFT', 'REMOVE_SUPPORT_SHIFT', 'REMOVE_SUPPORT_RIGHT']);
            expect((await db.user.findUnique({ where: { id: esi.id } })).role).toBe('USER');
        });

        test('not by a support person, a support admin or anyone else', async () => {
            const [esi, plain, supportAdmin] = [await seedAgent('esi'), await seedUser('plain'), await seedUser('sadmin', { role: 'ADMIN' })];
            await db.adminRoleAssignment.create({ data: { userId: supportAdmin.id, role: 'SUPPORT_ADMIN', assignedBy: supportAdmin.id } });
            for (const user of [esi, plain, supportAdmin]) {
                expect((await as(user)('post', '', { email: plain.email })).status).toBe(403);
            }
            expect(await db.supportAgent.count({ where: { userId: plain.id } })).toBe(0);
            expect((await deskOf(supportAdmin).me()).status).toBe(200);
        });

        test('a suspended or unknown account cannot be given it', async () => {
            const [admin, banned] = [await seedUser('admin', { role: 'ADMIN' }), await seedUser('banned', { banStatus: 'BANNED_INDEF' })];
            const refused = await as(admin)('post', '', { email: banned.email });
            expect([refused.status, refused.body.code, refused.body.message]).toEqual([409, 'ACCOUNT_NOT_ACTIVE', 'This account is suspended, so it cannot join the team.']);
            expect((await as(admin)('post', '', { azamanId: 'AZM-000000001' })).status).toBe(404);
        });
    });
});
