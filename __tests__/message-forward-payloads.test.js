// =============================================================================
// POST /api/messages/forward keeps what was forwarded.
//
// Forwarding copied some of a message and announced it where nobody listened:
//   - voice notes lost their length and waveform, stickers their picture, and
//     anything forwarded out of a group into a friend chat became plain TEXT
//     (a group message keeps its type in `type`, not `messageType`);
//   - an edited message was sent on as the text from before the edit;
//   - transfers, bills, tickets and Susu events were copied as real cards;
//   - live updates used an app setting, rooms and event names that do not exist.
//
// The Prisma stub checks every query against the schema; no database is used.
// =============================================================================

jest.mock('../src/config/logger', () => ({ info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() }));

const { forwardMessage } = require('../controllers/messageActionController');
const { schemaCheckedPrisma } = require('./helpers/schemaCheckedPrisma');

const ME = 1;
const FRIEND = 2;
const OTHER = 3;
const STRANGER = 99;

const PREVIEW = { url: 'https://azaman.me/business/BIZ-SHOP01?product=p1', title: 'Clay bowl', siteName: 'Azaman Marketplace' };
const media = (kind, mime, extra = {}) => ({
    content: 'caption', mediaUrl: `https://media.example/${kind}`, mediaType: kind, mediaMimeType: mime, mediaSize: 2048, ...extra,
});
const PAYLOADS = {
    TEXT: { content: 'hello' },
    LINK: { content: PREVIEW.url, mediaUrl: PREVIEW.url, mediaType: 'LINK', linkPreview: PREVIEW },
    IMAGE: media('image', 'image/jpeg'),
    VIDEO: media('video', 'video/mp4', { mediaDuration: 14 }),
    AUDIO: media('audio', 'audio/mp4', { content: '', mediaDuration: 7, mediaWaveformPeaks: [1, 5, 3] }),
    DOCUMENT: media('document', 'application/pdf'),
    STICKER: { content: '', stickerAssetPath: 'assets/stickers/wave.json', stickerIsAnimated: true },
};

// A stored row as Prisma returns it: unset columns are null.
const EMPTY = {
    id: 'src', content: '', metadata: null, mediaUrl: null, mediaType: null, mediaMimeType: null, mediaSize: null,
    mediaDuration: null, mediaWaveformPeaks: null, linkPreview: null, stickerAssetPath: null, stickerIsAnimated: null,
    editedAt: null, editedContent: null, deletedAt: null, expiresAt: null, senderId: ME,
};
const SOURCES = {
    direct: (type, fields) => ({ ...EMPTY, friendshipId: 'f-src', receiverId: OTHER, messageType: type, ...fields }),
    group: (type, fields) => ({ ...EMPTY, groupId: 'g-src', type, ...fields }),
    trade: (type, fields) => ({ ...EMPTY, conversationId: 'c-src', tradeId: 7, messageType: type, e2eeEnvelope: null, ...fields }),
};

async function forward({ from = 'direct', to = 'direct', type = 'TEXT', fields = {}, user = ME, memberOf = ['g-src', 'g-dst'], friendStatus = 'ACCEPTED', encryptionRequired = false, encryptionConsent = null, body = {}, handlers = {} }) {
    const source = SOURCES[from](type, fields);
    const emitted = [];
    const channel = (rooms) => ({
        to: (room) => channel([...rooms, room]),
        emit: (event, payload) => emitted.push({ rooms, event, payload }),
    });
    const stored = async ({ data }) => ({ id: 'new', ...data, sender: { id: ME, username: 'ama', profilePictureUrl: null } });
    const db = schemaCheckedPrisma({
        directMessage: { findUnique: async () => (from === 'direct' ? source : null), create: stored },
        groupMessage: { findUnique: async () => (from === 'group' ? source : null), create: stored },
        message: { findUnique: async () => (from === 'trade' ? source : null) },
        trade: { findUnique: async () => ({ id: 7, userId: ME, vendorId: OTHER }) },
        groupMember: {
            findFirst: async ({ where }) => (where.userId === ME && where.removedAt === null && memberOf.includes(where.groupId) ? { id: 'mem' } : null),
        },
        friendship: {
            findFirst: async ({ where, select }) => {
                const mine = where.OR.some((o) => [ME, FRIEND].includes(o.requesterId ?? o.addresseeId));
                return mine && where.status === friendStatus ? {
                    id: 'f-dst', requesterId: FRIEND, addresseeId: ME, encryptionRequired,
                    encryptionConsent: select?.encryptionConsent?.select?.addresseeApproved ? encryptionConsent : null,
                } : null;
            },
        },
        groupChat: { findUnique: async () => ({ disappearAfterSeconds: null }) },
        ...handlers,
    });
    const settings = { prisma: db, socketio: channel([]) };
    const out = { status: 200, body: null };
    const res = { status(c) { out.status = c; return this; }, json(b) { out.body = b; return this; } };
    await forwardMessage({
        app: { get: (name) => settings[name] },
        user: { id: user, username: 'ama' },
        body: { messageId: 'src', fromContext: from, toContext: to, toConversationId: to === 'group' ? 'g-dst' : 'f-dst', ...body },
    }, res);
    const creates = db.calls.filter((c) => c.method === 'create');
    return { ...out, creates, row: creates[0]?.args.data, emitted, calls: db.calls };
}

const ROUTES = [['direct', 'direct'], ['direct', 'group'], ['group', 'direct'], ['group', 'group']];

describe.each(ROUTES)('%s to %s', (from, to) => {
    test.each(['BoysClub-30', 'ResistanceDog-27'])('forwarding %s preserves the pack and motion',async id=>{
        const fields={content:'',stickerAssetPath:'assets/stickers/packs/'+id+'.tgs',stickerIsAnimated:true};
        const {status,creates,row}=await forward({from,to,type:'STICKER',fields});
        expect(status).toBe(200);
        expect(creates).toHaveLength(1);
        expect(row).toMatchObject(fields);
    });
    test.each(Object.keys(PAYLOADS))('%s keeps its type and every field it had', async (type) => {
        const { status, creates, row } = await forward({ from, to, type, fields: PAYLOADS[type] });
        expect(status).toBe(200);
        expect(creates).toHaveLength(1);
        expect(creates[0].model).toBe(to === 'direct' ? 'directMessage' : 'groupMessage');
        expect(row).toMatchObject({ ...PAYLOADS[type], [to === 'direct' ? 'messageType' : 'type']: type, senderId: ME });
        expect(row).toMatchObject(to === 'direct'
            ? { friendshipId: 'f-dst', receiverId: FRIEND, forwardedFromId: 'src' }
            : { groupId: 'g-dst', metadata: { forwarded: true, forwardedFromId: 'src', mentionsV1: [] } });
        // Unset columns are left out, never written as a JSON null.
        expect(Object.values(row)).not.toContain(null);
    });

    test('the source metadata is not copied', async () => {
        const { status, row } = await forward({ from, to, fields: { content: 'see this', metadata: { transferId: 't1', amount: '50' } } });
        expect(status).toBe(200);
        expect(JSON.stringify(row)).not.toContain('transferId');
    });

    test('an edited message goes out as it reads now, not as it read before the edit', async () => {
        const { row } = await forward({ from, to, fields: { content: 'new words', editedContent: 'old words', editedAt: new Date() } });
        expect(row.content).toBe('new words');
        expect(JSON.stringify(row)).not.toContain('old words');
    });
});

describe('events and records stay in their own chat', () => {
    const refused = ({ status, body, creates, emitted }) => {
        expect(status).toBe(400);
        expect(body.code).toBe('MESSAGE_NOT_FORWARDABLE');
        expect(creates).toHaveLength(0);
        expect(emitted).toHaveLength(0);
    };
    const EVENTS = [
        ...['TRANSFER_SENT', 'TRANSFER_REQUEST', 'TRANSFER_COMPLETED', 'TRANSFER_DECLINED', 'BILL_PAY_REQUEST', 'TICKET_LINK', 'SYSTEM'].map((t) => ['direct', t]),
        ...['SYSTEM', 'SUSU_EVENT', 'VOUCH_REQUEST', 'FINANCE_MOMENT', 'SOMETHING_NEW', 'transfer_sent'].map((t) => ['group', t]),
        ...['PAYMENT_TRANSFER', 'MONEY_REQUEST', 'ESCROW_TICKET', 'IMAGE_PROOF', 'SYSTEM_URGENCY', 'ADMIN_INTERVENTION', 'TICKET_LINK'].map((t) => ['trade', t]),
    ];

    test.each(EVENTS.flatMap(([from, type]) => [[from, type, 'direct'], [from, type, 'group']]))('a %s %s is not forwarded to a %s chat', async (from, type, to) => {
        refused(await forward({ from, to, type, fields: { content: 'Sent 50', mediaUrl: 'https://media.example/x', metadata: { transferId: 't1' } } }));
    });

    test.each(['TIME_EXTENSION_REQUEST', 'TIME_EXTENSION_GRANTED'])('a trade %s stored as text is not forwarded', async (type) => {
        refused(await forward({ from: 'trade', to: 'group', fields: { content: JSON.stringify({ type, addedMinutes: 10 }) } }));
    });

    test('an encrypted message is not forwarded as an empty one', async () => {
        refused(await forward({ from: 'trade', fields: { e2eeEnvelope: { v: 1 } } }));
    });

    test.each(['TEXT', 'LINK', 'IMAGE', 'VIDEO', 'AUDIO', 'DOCUMENT', 'STICKER'])('a %s with nothing in it is not forwarded', async (type) => {
        refused(await forward({ from: 'group', type }));
    });

    test('ordinary trade text still forwards', async () => {
        const { status, row } = await forward({ from: 'trade', fields: { content: 'on my way' } });
        expect(status).toBe(200);
        expect(row).toMatchObject({ messageType: 'TEXT', content: 'on my way' });
    });
});

describe('access', () => {
    test.each([
        ['someone outside the source friend chat', { from: 'direct', user: STRANGER }, 404],
        ['someone outside the source group', { from: 'group', memberOf: ['g-dst'] }, 404],
        ['someone outside the source trade', { from: 'trade', user: STRANGER }, 404],
        ['someone outside the target group', { to: 'group', memberOf: ['g-src'] }, 403],
        ['a target awaiting the peer approval', { to: 'direct', encryptionConsent: { addresseeApproved: true } }, 409],
        ['a private target', { to: 'direct', encryptionRequired: true }, 409],
        ['a private source', { from: 'direct', fields: { content: 'hidden', metadata: { e2ee: {} } } }, 400],
        ['a friendship that is not accepted', { to: 'direct', friendStatus: 'BLOCKED' }, 403],
        ['a deleted message', { fields: { content: 'x', deletedAt: new Date() } }, 400],
        ['a disappearing message past its time', { fields: { content: 'x', expiresAt: new Date(Date.now() - 1000) } }, 404],
        ['an unknown context', { body: { fromContext: 'ticket' } }, 400],
    ])('%s is refused and nothing is stored', async (_what, options, expected) => {
        const { status, creates, emitted } = await forward({ fields: { content: 'hello' }, ...options });
        expect(status).toBe(expected);
        expect(creates).toHaveLength(0);
        expect(emitted).toHaveLength(0);
    });

    test('an event the caller cannot see answers 404, not that it is an event', async () => {
        const { status, body } = await forward({ type: 'TRANSFER_SENT', user: STRANGER });
        expect(status).toBe(404);
        expect(body.code).toBeUndefined();
    });
});

describe('delivery', () => {
    test("the app's name for a friend chat, 'friend', works at both ends", async () => {
        const { status, row } = await forward({ fields: { content: 'hi' }, body: { fromContext: 'friend', toContext: 'friend' } });
        expect(status).toBe(200);
        expect(row.friendshipId).toBe('f-dst');
    });

    test('a friend chat hears it once, in the rooms and event the app listens to', async () => {
        const { emitted, calls } = await forward({ type: 'AUDIO', fields: PAYLOADS.AUDIO });
        expect(emitted).toHaveLength(1);
        expect(emitted[0]).toMatchObject({
            rooms: [`user_${FRIEND}`, 'friend_chat_f-dst'],
            event: 'friend_message',
            payload: { id: 'new', messageType: 'AUDIO', mediaDuration: 7, mediaWaveformPeaks: [1, 5, 3], sender: { username: 'ama' } },
        });
        expect(calls.some((c) => c.model === 'friendship' && c.method === 'update')).toBe(true);
    });

    test('a group hears it in the room and event the app listens to', async () => {
        const { emitted, calls } = await forward({ to: 'group', type: 'LINK', fields: PAYLOADS.LINK });
        expect(emitted).toEqual([{
            rooms: ['group_g-dst'],
            event: 'new_group_message',
            payload: expect.objectContaining({ id: 'new', type: 'LINK', linkPreview: PREVIEW }),
        }]);
        expect(calls.some((c) => c.model === 'groupChat' && c.method === 'update')).toBe(true);
    });

    test('a stored copy answers success even when the live update fails', async () => {
        const { status, creates } = await forward({
            to: 'group', fields: { content: 'hi' },
            handlers: { groupChat: { findUnique: async () => null, update: async () => { throw new Error('down'); } } },
        });
        expect(status).toBe(200);
        expect(creates).toHaveLength(1);
    });
});
