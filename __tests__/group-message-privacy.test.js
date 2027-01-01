// =============================================================================
// What a group chat gives away about edited and deleted messages, and who may
// still act on a message.
//
// Both group message routes returned whole rows: the text an edit replaced and
// the text and media of deleted messages, which friend chats already withheld.
// Someone removed from a group could still edit and delete what they had
// written there. Queries are checked against the schema.
// =============================================================================

jest.mock('../src/config/logger', () => ({ info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() }));
const mockAs = (req, _res, next) => { req.user = { id: 2 }; next(); };
jest.mock('../middleware/authMiddleware', () => ({ protect: (...a) => mockAs(...a) }));
jest.mock('../middleware/banGuardMiddleware', () => ({ protectActive: (...a) => mockAs(...a) }));

const express = require('express');
const request = require('supertest');
const { schemaCheckedPrisma } = require('./helpers/schemaCheckedPrisma');
const { GroupChatService } = require('../services/groupChatService');
const ChatSocketService = require('../services/chatSocketService');

const [AMA, KOJO] = [1, 2];
const G = 'g1';
const now = new Date();
const row = (id, over = {}) => ({
    id, localId: `local-${id}`, groupId: G, senderId: AMA, type: 'TEXT', content: `text of ${id}`,
    mediaUrl: null, editedAt: null, editedContent: null, deletedAt: null, reactions: {},
    replyToId: null, replyToText: null, createdAt: now, isStarred: false, ...over,
});

let rows; let members; let db; let reads;

beforeEach(() => {
    reads = [];
    members = { [AMA]: 'MEMBER', [KOJO]: 'MEMBER' };
    rows = [
        row('edited', { content: 'at six', editedContent: 'at five', editedAt: now }),
        row('deleted', { type: 'IMAGE', content: 'a secret', mediaUrl: 'https://x/secret.jpg', deletedAt: now }),
        row('reply-edited', { replyToId: 'edited', replyToText: 'at five' }),
        row('reply-deleted', { replyToId: 'local-deleted', replyToText: 'a secret' }),
        row('plain'),
    ];
    const seat = async ({ where }) => {
        const userId = where.userId ?? where.groupId_userId.userId;
        return members[userId] ? { userId, role: members[userId], removedAt: null } : null;
    };
    db = schemaCheckedPrisma({
        groupMember: {
            findUnique: seat, findFirst: seat,
            findMany: async () => Object.keys(members).map((id) => ({ userId: Number(id) })),
        },
        groupMessage: {
            findMany: async (args) => {
                reads.push(args);
                const ids = args.where.OR?.flatMap((o) => (o.id || o.localId).in);
                return rows.filter((m) => !ids || ids.includes(m.id) || ids.includes(m.localId)).map((m) => ({ ...m, sender: null }));
            },
            findUnique: async ({ where }) => rows.find((m) => m.id === where.id) || null,
            update: async ({ where, data }) => Object.assign(rows.find((m) => m.id === where.id), data),
        },
    });
});

describe.each(['messages', 'messages-v2'])('GET /%s', (path) => {
    const read = async (query = '') => {
        const app = express();
        app.set('prisma', db);
        app.set('groupChatService', new GroupChatService(db, null, null));
        app.use('/api/group-chats', require('../routes/groupChatRoutes'));
        const res = await request(app).get(`/api/group-chats/${G}/${path}${query}`);
        expect(res.status).toBe(200);
        return res;
    };

    test('nothing of a deleted message or of the text an edit replaced leaves the server', async () => {
        const { body, text } = await read();
        expect(body.messages).toHaveLength(rows.length);
        expect(text).not.toMatch(/a secret|secret\.jpg|at five|editedContent/);
        const gone = body.messages.find((m) => m.id === 'deleted');
        expect(gone).toMatchObject({ content: '', type: 'IMAGE', senderId: AMA, groupId: G });
        expect(gone.deletedAt).toBeTruthy();
    });

    test('timed group words have no copied preview and retained records keep theirs', async () => {
        rows.push(
            row('timed', { expiresAt: new Date(Date.now() + 60000) }),
            row('due', { expiresAt: new Date(0), editedAt: now }),
            row('receipt', { type: 'FINANCE_MOMENT', expiresAt: new Date(0) }),
            row('answer1', { replyToId: 'timed', replyToText: 'private copy' }),
            row('answer2', { replyToId: 'local-due', replyToText: 'private copy' }),
            row('answer3', { replyToId: 'receipt', replyToText: 'receipt' }),
        );
        const { body, text } = await read();
        expect(text).not.toContain('private copy');
        const quote = (id) => body.messages.find((m) => m.id === id).replyToText;
        expect([quote('answer1'), quote('answer2'), quote('answer3')]).toEqual([null, null, 'receipt']);
    });

    test('a quote shows the current text, or none when the message is gone', async () => {
        const { body } = await read();
        const quote = (id) => body.messages.find((m) => m.id === id).replyToText;
        expect([quote('reply-edited'), quote('reply-deleted')]).toEqual(['at six', null]);
        expect(body.messages.find((m) => m.id === 'plain').content).toBe('text of plain');
    });

    test.each([['?limit=100000', 100], ['?limit=-5', 1]])('%s reads %i at most', async (query, take) => {
        await read(query);
        expect(reads[0].take).toBe(take);
    });
});

describe('acting on a group message', () => {
    const act = async (userId, event, data) => {
        const handlers = {};
        const told = [];
        const socket = {
            id: 's', user: { id: userId }, rooms: new Set(), join: () => {}, leave: () => {}, to: () => ({ emit: () => {} }),
            on: (name, fn) => { handlers[name] = fn; }, emit: (name, payload) => told.push([name, payload]),
        };
        const announced = [];
        const rooms = [];
        new ChatSocketService({ to: (to) => { rooms.push(to); return { emit: (name) => announced.push(name) }; } }, db).registerHandlers(socket);
        let answer;
        await handlers[event]({ context: 'group', contextId: G, ...data }, (reply) => { answer = reply; });
        return { told, announced, answer, rooms };
    };

    test('someone who is no longer in the group cannot edit or delete what they wrote', async () => {
        members = { [KOJO]: 'MEMBER' };
        const edit = await act(AMA, 'edit_message', { messageId: 'plain', newContent: 'changed' });
        expect(edit.told).toEqual([['edit_error', { reason: 'not_member', messageId: 'plain' }]]);
        const del = await act(AMA, 'delete_message', { messageId: 'plain' });
        expect([...edit.announced, ...del.announced]).toEqual([]);
        expect(rows.find((m) => m.id === 'plain')).toMatchObject({ content: 'text of plain', deletedAt: null });
    });

    test('a member edits and deletes their own; an admin deletes anyone\'s', async () => {
        expect((await act(AMA, 'edit_message', { messageId: 'plain', newContent: 'changed' })).announced).toEqual(['message_edited']);
        expect((await act(KOJO, 'delete_message', { messageId: 'plain' })).announced).toEqual([]);
        members[KOJO] = 'ADMIN';
        expect((await act(KOJO, 'delete_message', { messageId: 'plain' })).announced).toEqual(['message_deleted']);
    });

    test('a deleted message takes no edit and no reaction', async () => {
        expect((await act(AMA, 'edit_message', { messageId: 'deleted', newContent: 'back' })).announced).toEqual([]);
        expect((await act(KOJO, 'react_to_message', { messageId: 'deleted', emoji: '👍' })).announced).toEqual([]);
        expect((await act(KOJO, 'react_to_message', { messageId: 'plain', emoji: '👍' })).announced).toEqual(['reaction_updated']);
    });

    test('every act is answered, so a refusal is never mistaken for a change', async () => {
        const answer = async (...args) => (await act(...args)).answer;
        expect(await answer(KOJO, 'delete_message', { messageId: 'plain' })).toEqual({ ok: false, reason: 'not_allowed' });
        expect(await answer(KOJO, 'edit_message', { messageId: 'plain', newContent: 'mine now' })).toEqual({ ok: false, reason: 'gone' });
        expect(await answer(AMA, 'react_to_message', { messageId: 'deleted', emoji: '👍' })).toEqual({ ok: false, reason: 'gone' });
        expect(await answer(AMA, 'react_to_message', { messageId: 'plain', emoji: 'x' })).toEqual({ ok: false, reason: 'invalid' });
        rows.find((m) => m.id === 'plain').createdAt = new Date(Date.now() - 16 * 60 * 1000);
        expect(await answer(AMA, 'edit_message', { messageId: 'plain', newContent: 'late' })).toEqual({ ok: false, reason: 'too_old' });
        expect(await answer(AMA, 'delete_message', { messageId: 'plain' })).toEqual({ ok: true });
        // Asked twice, as after a lost answer: it is deleted, and says so.
        expect(await answer(AMA, 'delete_message', { messageId: 'plain' })).toEqual({ ok: true });
        rows = null; // the read itself fails
        expect(await answer(AMA, 'delete_message', { messageId: 'edited' })).toEqual({ ok: false, reason: 'failed' });
    });

    test('a card the server wrote is not rewritten by an edit', async () => {
        rows.push(row('card', { type: 'SUSU_EVENT' }));
        const { answer, told } = await act(AMA, 'edit_message', { messageId: 'card', newContent: 'GHS 9,000 sent' });
        expect(answer).toEqual({ ok: false, reason: 'not_allowed' });
        expect(told).toEqual([['edit_error', { reason: 'not_allowed', messageId: 'card' }]]);
        expect(rows.find((m) => m.id === 'card').content).toBe('text of card');
    });

    test('members whose chat is closed hear it too, in one emit', async () => {
        expect((await act(AMA, 'delete_message', { messageId: 'plain' })).rooms).toEqual([[`group_${G}`, `user_${AMA}`, `user_${KOJO}`]]);
    });
});
