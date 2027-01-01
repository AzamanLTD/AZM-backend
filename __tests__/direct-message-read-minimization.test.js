// =============================================================================
// What a direct chat read gives away about edited and deleted messages.
//
// Reading a chat returned whole rows: the text an edit replaced, and the text
// and media of deleted messages. Replies also kept a copy of the text they
// quote. The real routes and controller run; sign-in and Prisma are stand-ins.
// =============================================================================

jest.mock('../src/config/logger', () => ({ info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() }));
jest.mock('../utils/firebaseService', () => ({ sendPushNotification: jest.fn(async () => {}) }));
jest.mock('../middleware/authMiddleware', () => {
    const protect = (req, res, next) => { req.user = { id: Number(req.get('x-user')) }; next(); };
    return new Proxy({ protect }, { get: (t, k) => t[k] || ((req, res, next) => next()) });
});

const express = require('express');
const request = require('supertest');

const AMA = 1;
const KOJO = 2;
const STRANGER = 3;
const CHAT = 'chat-1';

let rows;
let reads;
let app;

// Every content column filled, and one the controller has never heard of.
const row = (id, over = {}) => ({
    id, localId: `local-${id}`, friendshipId: CHAT, senderId: AMA, receiverId: KOJO,
    content: `text of ${id}`, messageType: 'TEXT', metadata: null, isRead: false,
    mediaUrl: null, mediaType: null, mediaMimeType: null, mediaSize: null, mediaDuration: null,
    mediaWaveformPeaks: null, linkPreview: null, status: 'sent', editedAt: null, editedContent: null,
    deletedAt: null, reactions: {}, forwardedFromId: null, forwardedFromUser: null,
    replyToId: null, replyToText: null, replyToSenderName: null,
    stickerAssetPath: null, stickerIsAnimated: null, disappearAfterSeconds: null, expiresAt: null,
    isPinned: false, isStarred: false, pinnedAt: null,
    createdAt: new Date(Date.now() - 60000 + rows.length * 1000),
    ...over,
});
const add = (id, over) => { rows.push(row(id, over)); };

const matches = (m, where) => Object.entries(where).every(([key, want]) => {
    if (key === 'OR') return want.some((w) => matches(m, w));
    if (want && want.in) return want.in.includes(m[key]);
    return m[key] === want;
});
const pick = (m, select) => (select ? Object.fromEntries(Object.keys(select).map((k) => [k, m[k]])) : { ...m });

const prisma = {
    friendship: {
        findUnique: async ({ where }) => (where.id === CHAT
            ? { requesterId: AMA, addresseeId: KOJO, status: 'ACCEPTED' } : null),
    },
    directMessage: {
        findMany: async (args) => {
            reads.push(args);
            const found = rows.filter((m) => matches(m, args.where));
            if (args.orderBy) found.sort((a, b) => b.createdAt - a.createdAt);
            const start = args.skip || 0;
            return found.slice(start, args.take ? start + args.take : undefined).map((m) => ({
                ...pick(m, args.select),
                ...(args.include?.sender ? { sender: { id: m.senderId, username: 'ama', profilePictureUrl: null } } : {}),
            }));
        },
        count: async ({ where }) => rows.filter((m) => matches(m, where)).length,
        findUnique: async ({ where }) => { const m = rows.find((x) => x.id === where.id); return m ? { ...m } : null; },
        update: async ({ where, data }) => ({ ...Object.assign(rows.find((x) => x.id === where.id), data) }),
    },
};

beforeEach(() => {
    rows = [];
    reads = [];
    app = express();
    app.use(express.json());
    app.set('prisma', prisma);
    app.use('/api/friends', require('../routes/friendRoutes'));
});

const read = async (user = KOJO, query = '') => {
    const res = await request(app).get(`/api/friends/chat/${CHAT}/messages${query}`).set('x-user', String(user));
    expect(res.status).toBe(200);
    return { body: res.body, raw: res.text, byId: Object.fromEntries(res.body.messages.map((m) => [m.id, m])) };
};

describe('reading a direct chat', () => {
    test.each([['author', AMA], ['friend', KOJO]])('an edited message gives the %s its new text only', async (_, user) => {
        add('m1', { content: 'new words', editedContent: 'SECRET before', editedAt: new Date() });
        const { raw, byId } = await read(user);
        expect(byId.m1.content).toBe('new words');
        expect(byId.m1.editedAt).toBeTruthy();
        expect(byId.m1).not.toHaveProperty('editedContent');
        expect(raw).not.toContain('SECRET');
    });

    test.each([['author', AMA], ['friend', KOJO]])('a deleted message keeps its place for the %s and carries nothing', async (_, user) => {
        add('m1', {
            deletedAt: new Date(), editedAt: new Date(), messageType: 'IMAGE',
            content: 'SECRET text', editedContent: 'SECRET older', mediaUrl: 'https://cdn.example/SECRET.jpg',
            mediaType: 'SECRET', mediaMimeType: 'SECRET', mediaSize: 987654, mediaDuration: 876543,
            mediaWaveformPeaks: [765432], linkPreview: { title: 'SECRET' }, metadata: { note: 'SECRET' },
            stickerAssetPath: 'SECRET.webp', forwardedFromId: 'SECRET', forwardedFromUser: 'SECRET',
            replyToId: 'SECRET', replyToText: 'SECRET', replyToSenderName: 'SECRET',
            reactions: { SECRET: [KOJO] }, columnAddedLater: 'SECRET',
        });
        const { body, raw, byId } = await read(user);
        expect(raw).not.toMatch(/SECRET|987654|876543|765432/);
        expect(byId.m1).toMatchObject({
            id: 'm1', localId: 'local-m1', senderId: AMA, receiverId: KOJO, messageType: 'IMAGE', content: '',
            sender: { id: AMA, username: 'ama' },
        });
        expect(byId.m1.deletedAt).toBeTruthy();
        expect(byId.m1.createdAt).toBeTruthy();
        expect(body.total).toBe(1);
    });

    test('an ordinary message still arrives whole, in order', async () => {
        add('m1', { messageType: 'IMAGE', mediaUrl: 'https://cdn.example/a.jpg', mediaSize: 12, reactions: { x: [KOJO] } });
        add('m2', { linkPreview: { title: 'Shop' }, metadata: { status: 'PAID' } });
        const { body } = await read();
        const { editedContent: _a, ...first } = JSON.parse(JSON.stringify(rows[0]));
        const { editedContent: _b, ...second } = JSON.parse(JSON.stringify(rows[1]));
        expect(body.messages).toEqual([
            { ...first, sender: { id: AMA, username: 'ama', profilePictureUrl: null, teamBadge: null } },
            { ...second, sender: { id: AMA, username: 'ama', profilePictureUrl: null, teamBadge: null } },
        ]);
        expect(reads).toHaveLength(1);
    });

    test('a stranger is still refused', async () => {
        add('m1');
        const res = await request(app).get(`/api/friends/chat/${CHAT}/messages`).set('x-user', String(STRANGER));
        expect(res.status).toBe(403);
        expect(reads).toHaveLength(0);
    });
});

describe('text quoted by a reply', () => {
    const reply = (over) => add('reply', { senderId: KOJO, receiverId: AMA, replyToId: 'm1', replyToText: 'SECRET quote', replyToSenderName: 'ama', ...over });

    test('is dropped once the quoted message is deleted, even when it is on another page', async () => {
        add('m1', { content: 'SECRET quote', deletedAt: new Date() });
        reply();
        const { body, raw, byId } = await read(KOJO, '?limit=1');
        expect(body.messages).toHaveLength(1);
        expect(raw).not.toContain('SECRET');
        expect(byId.reply).toMatchObject({ content: 'text of reply', replyToId: 'm1', replyToText: null });
    });

    test.each([
        ['pending', { expiresAt: new Date(Date.now() + 60000) }],
        ['already due', { expiresAt: new Date(0) }],
        ['timer only', { disappearAfterSeconds: 60 }],
    ])('never copies a timed original (%s) into a later page', async (_, timer) => {
        add('m1', { ...timer, content: 'SECRET edit', editedAt: new Date() });
        reply({ replyToId: 'local-m1' });
        const { raw, byId } = await read(KOJO, '?limit=1');
        expect(raw).not.toContain('SECRET');
        expect(byId.reply).toMatchObject({ content: 'text of reply', replyToId: 'local-m1', replyToText: null });
    });

    test('a retained ticket ignores a legacy timer but never its deletion', async () => {
        add('m1', { messageType: 'TICKET_LINK', content: 'Receipt', expiresAt: new Date(0) });
        reply({ replyToText: 'Receipt' });
        expect((await read()).byId.reply.replyToText).toBe('Receipt');
        rows[0].deletedAt = new Date();
        expect((await read()).byId.reply.replyToText).toBeNull();
    });

    test('ambiguous local IDs never restore a copy of timed text', async () => {
        add('m1', { localId: 'collision', expiresAt: new Date(Date.now() + 60000) });
        add('m2', { localId: 'collision', senderId: KOJO, receiverId: AMA });
        reply({ replyToId: 'collision' });
        expect((await read()).byId.reply.replyToText).toBeNull();
    });

    test('is dropped when the quoted message is gone', async () => {
        reply();
        expect((await read()).byId.reply.replyToText).toBeNull();
    });

    test('becomes the current text once the quoted message is edited', async () => {
        add('m1', { content: 'new words', editedContent: 'SECRET quote', editedAt: new Date() });
        reply();
        const { raw, byId } = await read();
        expect(byId.reply.replyToText).toBe('new words');
        expect(raw).not.toContain('SECRET');
    });

    test('stays as sent while the quoted message is unchanged', async () => {
        add('m1');
        reply({ replyToText: 'text of m1' });
        expect((await read()).byId.reply.replyToText).toBe('text of m1');
    });

    test('is matched when the reply names the quoted message by its localId', async () => {
        add('m1', { deletedAt: new Date() });
        add('m2', { content: 'kept' });
        reply({ replyToId: 'local-m1' });
        add('reply2', { replyToId: 'local-m2', replyToText: 'kept' });
        const { byId } = await read();
        expect(byId.reply.replyToText).toBeNull();
        expect(byId.reply2.replyToText).toBe('kept');
    });

    test('never brings in text from another chat', async () => {
        rows.push(row('m1', { friendshipId: 'chat-2', content: 'SECRET other chat', editedAt: new Date() }));
        reply({ replyToText: 'claimed' });
        const { raw, byId } = await read();
        expect(byId.reply.replyToText).toBeNull();
        expect(raw).not.toContain('SECRET');
    });
});

describe('answers to the author', () => {
    test('an edit answers without the replaced text, which stays stored', async () => {
        add('m1', { content: 'SECRET before' });
        const res = await request(app).put('/api/friends/chat/messages/m1/edit').set('x-user', String(AMA)).send({ newContent: 'new words' });
        expect(res.status).toBe(200);
        expect(res.body.message).toMatchObject({ id: 'm1', content: 'new words' });
        expect(res.body.message.editedAt).toBeTruthy();
        expect(res.text).not.toContain('SECRET');
        expect(rows[0].editedContent).toBe('SECRET before');
    });

    test('a deletion answers without the deleted text or media, which stay stored', async () => {
        add('m1', { content: 'SECRET text', mediaUrl: 'https://cdn.example/SECRET.jpg' });
        const res = await request(app).delete('/api/friends/chat/messages/m1').set('x-user', String(AMA));
        expect(res.status).toBe(200);
        expect(res.body.message.deletedAt).toBeTruthy();
        expect(res.text).not.toContain('SECRET');
        expect(rows[0].content).toBe('SECRET text');
    });
});
