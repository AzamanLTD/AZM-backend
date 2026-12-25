// =============================================================================
// What a message, a profile and a group may show to other people: files that
// were uploaded to Azaman, and link cards the server made itself.
// =============================================================================
Object.assign(process.env, { CLOUDINARY_CLOUD_NAME: 'azm-test', CLOUDINARY_API_KEY: 'k', CLOUDINARY_API_SECRET: 's', JWT_SECRET: 'outside-addresses' });
jest.mock('../src/config/logger', () => ({ info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() }));

const { isOurMedia, inOurStore, mayCarry } = require('../services/ourMedia');
const { previewFor } = require('../services/messagePreview');
const { checkOrdinaryMessage } = require('../services/ordinaryChatMessage');
const { GroupChatService } = require('../services/groupChatService');
const profile = require('../controllers/profileController');
const tickets = require('../controllers/ticketController');
const dms = require('../controllers/directMessageController');

const OURS = 'https://res.cloudinary.com/azm-test/image/upload/v1/azaman/chat/images/a.jpg';
const ELSEWHERE = [
    'https://tracker.example/a.jpg',
    'http://res.cloudinary.com/azm-test/image/upload/v1/a.jpg',
    'https://res.cloudinary.com/someone-else/image/upload/v1/a.jpg',
    'https://res.cloudinary.com/azm-test/image/fetch/https://tracker.example/a.jpg',
    'https://res.cloudinary.com/azm-test/../x/image/upload/a.jpg',
    'https://res.cloudinary.com.tracker.example/azm-test/image/upload/v1/a.jpg',
    'https://me@res.cloudinary.com/azm-test/image/upload/v1/a.jpg',
    'https://tracker.example/uploads/a.jpg',
    '//tracker.example/uploads/a.jpg', '/uploads/../a.jpg', '/uploads//tracker.example', 'javascript:alert(1)', 'data:image/png;base64,AA',
];

afterEach(() => { delete process.env.SERVER_BASE_URL; process.env.NODE_ENV = 'test'; });

test('only our own store and our own server are ours', () => {
    process.env.SERVER_BASE_URL = 'https://api.azaman.test';
    expect(ELSEWHERE.filter(isOurMedia)).toEqual([]);
    expect([OURS, 'https://api.azaman.test/uploads/chat/a.jpg', '/uploads/chat/a.jpg', 'http://localhost:3000/uploads/a.jpg'].filter((a) => !isOurMedia(a))).toEqual([]);
    process.env.NODE_ENV = 'production';
    expect(isOurMedia('http://localhost:3000/uploads/a.jpg')).toBe(false);
});

test('the file an address names is read from it, whatever way it is shown', () => {
    expect(inOurStore(OURS)).toEqual({ resourceType: 'image', publicId: 'azaman/chat/images/a', format: 'jpg' });
    expect(inOurStore('https://res.cloudinary.com/azm-test/image/upload/w_300,c_fill/v12/azaman-kyb/b.png').publicId).toBe('azaman-kyb/b');
    expect(inOurStore('https://res.cloudinary.com/azm-test/raw/upload/v1/x/c.pdf')).toEqual({ resourceType: 'raw', publicId: 'x/c.pdf', format: null });
});

test('a chat message with an outside file is refused; a link message may name the page it links to', () => {
    for (const mediaUrl of ELSEWHERE) {
        for (const type of ['IMAGE', 'VIDEO', 'AUDIO', 'DOCUMENT', 'TEXT']) {
            expect(checkOrdinaryMessage({ type, content: 'look', mediaUrl })).toMatchObject({ ok: false, code: 'OUTSIDE_ADDRESS' });
        }
    }
    expect(checkOrdinaryMessage({ type: 'IMAGE', mediaUrl: OURS })).toEqual({ ok: true, type: 'IMAGE' });
    const link = 'https://news.example/today';
    expect(mayCarry({ type: 'LINK', content: `see ${link}`, mediaUrl: link })).toBe(true);
    expect(mayCarry({ type: 'LINK', content: 'see https://azaman.tech', mediaUrl: link })).toBe(false);
    expect(mayCarry({ type: 'LINK', content: 'javascript:x', mediaUrl: 'javascript:x' })).toBe(false);
});

describe('link cards', () => {
    const page = { url: 'https://news.example/today', title: 'The real title', description: 'Words', image: 'https://news.example/p.jpg', favicon: null, siteName: 'news', status: 'OK' };
    const service = { fetch: jest.fn(async () => page) };
    const lie = { url: page.url, title: 'You have won', image: 'https://tracker.example/p.jpg' };
    beforeEach(() => service.fetch.mockClear());

    test('the server makes the card; what the phone says about the page is not used', async () => {
        const card = await previewFor({}, { type: 'TEXT', content: `look ${page.url}.`, linkPreview: lie }, service);
        expect(service.fetch).toHaveBeenCalledWith(page.url);
        expect(card).toMatchObject({ title: 'The real title', url: page.url });
        // The picture is asked for through our own store.
        expect(card.image).toMatch(/^https:\/\/res\.cloudinary\.com\/azm-test\/image\/fetch\/s--[\w-]+--\/https:\/\/news\.example\/p\.jpg/);
    });

    test('a card without a link in the message is dropped', async () => {
        expect(await previewFor({}, { type: 'TEXT', content: 'hello', linkPreview: lie }, service)).toBeNull();
        expect(await previewFor({}, { type: 'TEXT', content: page.url }, service)).toBeNull(); // none was asked for
        expect(service.fetch).not.toHaveBeenCalled();
    });

    test('a page that cannot be read gives a plain link', async () => {
        const broken = { fetch: async () => { throw new Error('no'); } };
        expect(await previewFor({}, { type: 'LINK', content: page.url }, broken)).toBeNull();
    });

    test('the app keeps the words of a card for our own pages, never an outside picture', async () => {
        const link = 'https://azaman.tech/business/BIZ-1?product=p1';
        const card = (image, more = {}) => previewFor({}, { type: 'LINK', content: link, mediaUrl: link, linkPreview: { title: 'Kente bag', image, ...more } }, service);
        expect(await card(OURS)).toMatchObject({ url: link, title: 'Kente bag', image: OURS });
        expect((await card('https://tracker.example/p.jpg', { extra: 'x' }))).toEqual({
            url: link, title: 'Kente bag', description: null, image: null, favicon: null, siteName: null, status: 'OK',
        });
        for (const near of ['https://azaman.tech.example/x', 'https://azaman.tech@tracker.example/x', 'http://azaman.tech/x']) {
            service.fetch.mockClear();
            await previewFor({}, { type: 'LINK', content: near, linkPreview: lie }, service);
            expect(service.fetch).toHaveBeenCalled();
        }
    });
});

// ── Through the routes ──────────────────────────────────────────────────────

const answer = () => { const res = { status(c) { this.code = c; return this; }, json(b) { this.body = b; return this; } }; return res; };
const requestOf = (prisma, body, more = {}) => ({ user: { id: 1 }, body, params: { id: 't1' }, prisma, app: { get: (n) => (n === 'prisma' ? prisma : undefined) }, ...more });

test('a profile takes no outside picture, and keeps the one it has when it is sent back', async () => {
    const google = 'https://lh3.googleusercontent.example/me';
    const update = jest.fn(async ({ data }) => data);
    const prisma = { user: { findUnique: async () => ({ profilePictureUrl: google }), update } };
    const send = async (profilePictureUrl) => { const res = answer(); await profile.updateProfile(requestOf(prisma, { profilePictureUrl }), res); return [res.code, res.body.code]; };
    expect(await send('https://tracker.example/me.jpg')).toEqual([400, 'OUTSIDE_ADDRESS']);
    expect(await send({ url: OURS })).toEqual([400, 'OUTSIDE_ADDRESS']);
    expect(update).not.toHaveBeenCalled();
    expect([await send(google), await send(OURS), await send(null)]).toEqual([[200, undefined], [200, undefined], [200, undefined]]);
});

test('a ticket message takes no outside file', async () => {
    const create = jest.fn();
    const prisma = {
        ticket: { findUnique: async () => ({ id: 't1', creatorId: 1, counterpartyId: 2, status: 'OPEN' }) },
        ticketMessage: { create, findFirst: async () => null, findUnique: async () => null },
    };
    const res = answer();
    await tickets.sendTicketMessage(requestOf(prisma, { type: 'IMAGE', mediaUrl: 'https://tracker.example/a.jpg' }), res);
    expect([res.code, res.body.code]).toEqual([400, 'OUTSIDE_ADDRESS']);
    expect(create).not.toHaveBeenCalled();
});

test('a card sent after the message is made by the server from the message itself', async () => {
    const update = jest.fn(async () => ({}));
    const prisma = {
        directMessage: { findUnique: async () => ({ id: 'm', senderId: 1, receiverId: 2, messageType: 'TEXT', content: 'https://news.example/today' }), update },
        userBlock: { findFirst: async () => null, findMany: async () => [], count: async () => 0 },
    };
    const service = { fetch: async (url) => ({ url, title: 'The real title', image: null, favicon: null, status: 'OK' }) };
    const res = answer();
    await dms.updateLinkPreview(requestOf(prisma, { linkPreview: { title: 'You have won' } }, {
        params: { messageId: 'm' }, app: { get: (n) => ({ prisma, linkPreviewService: service })[n] },
    }), res);
    expect(res.body.linkPreview.title).toBe('The real title');
    expect(update.mock.calls[0][0].data.linkPreview.title).toBe('The real title');
});

test('a group takes no outside picture', async () => {
    const svc = new GroupChatService({ $transaction: async () => { throw new Error('not reached'); } }, null);
    await expect(svc.createGroup({ creatorId: 1, name: 'Us', avatarUrl: 'https://tracker.example/g.jpg' }))
        .rejects.toThrow('An address of another website cannot be used here.');
});
