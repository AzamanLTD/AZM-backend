/**
 * GET /api/security/data-export/file: the whole of a person's data, as a file.
 * The plan is read against prisma/schema.prisma, so a column that does not
 * exist, a secret, or a new table nobody decided about fails here.
 */
const { PassThrough } = require('stream');
const { createStore, SCHEMA } = require('../test-support/storeRewardsPrismaStub');
const { CLASSIFICATION } = require('../services/accountDeletion/erasurePlan');
const { SECTIONS, LEFT_OUT, ACCOUNT, NOT_INCLUDED, ownTrade } = require('../services/dataExport/dataPlan');
const { readAccount, writeDataFile, PAGE } = require('../services/dataExport/dataFile');
const controller = require('../controllers/dataExportController');

const NOW = new Date('2026-12-24T10:00:00Z');
const section = (key) => SECTIONS.find((s) => s.key === key);
const known = SECTIONS.filter((s) => SCHEMA[s.model]);

const people = [
    { id: 1, username: 'ama', email: 'ama@example.test', isDeleted: false },
    { id: 2, username: 'kofi', email: 'kofi@example.test', phoneNumber: '0000000002', legalName: 'Kofi Private', isDeleted: false },
    { id: 3, username: 'esi', email: 'esi@example.test', isDeleted: false },
];
const dm = (id, senderId, receiverId, content, more = {}) => ({
    id, senderId, receiverId, content, messageType: 'TEXT', createdAt: NOW, editedAt: null, deletedAt: null, expiresAt: null, isRead: true, forwardedFromUser: null, ...more,
});

async function fileOf(prisma, userId) {
    let text = '';
    await writeDataFile(prisma, userId, await readAccount(prisma, userId), NOW, async (t) => { text += t; });
    return { text, file: JSON.parse(text) };
}

describe('the plan against the schema', () => {
    const problems = (model, select, at) => Object.entries(select).flatMap(([column, value]) => {
        const field = SCHEMA[model].fields[column];
        if (!field) return [`${at}: ${model}.${column} does not exist`];
        if (value === true) return SCHEMA[field.type] ? [`${at}: ${column} is a relation, name its columns`] : [];
        return problems(field.type, value.select, `${at}.${column}`);
    });

    test('every column it reads exists, and no relation is taken whole', () => {
        expect(known.flatMap((s) => problems(s.model, s.select, s.key))).toEqual([]);
        expect(problems('User', ACCOUNT, 'account')).toEqual([]);
        expect(known.filter((s) => !s.noId && !SCHEMA[s.model].fields[s.id]).map((s) => s.key)).toEqual([]);
    });

    test('only a list marked whenPresent may name a table that is not in the schema', () => {
        expect(SECTIONS.filter((s) => !SCHEMA[s.model] && !s.whenPresent).map((s) => s.model)).toEqual([]);
    });

    test('every table that holds a person\'s data is in the file or left out with a reason', () => {
        const decided = new Set(['User', ...SECTIONS.map((s) => s.model), ...Object.keys(LEFT_OUT)]);
        expect(Object.keys(CLASSIFICATION).filter((n) => !decided.has(n))).toEqual([]);
        for (const why of Object.values(LEFT_OUT)) expect(why.length).toBeGreaterThan(10);
        expect(Object.keys(LEFT_OUT).filter((n) => SECTIONS.some((s) => s.model === n))).toEqual([]);
    });

    test('no list name is used twice, or hides a heading of the file', () => {
        const names = ['file', 'exportedAt', 'notIncluded', 'account', 'complete', ...SECTIONS.map((s) => s.key)];
        expect(new Set(names).size).toBe(names.length);
    });

    test('no secret is ever read', () => {
        const secret = /password|secret|pinHash|pinCode|codeHash|tokenHash|^token$|idNumber|idImage|selfie|fcmToken|phoneHash|editedContent|e2eeEnvelope|Ciphertext|Enc$|Hmac|adminNotes|failedLogin|lockedUntil|riskTier/i;
        const names = (select) => Object.entries(select).flatMap(([k, v]) => (v === true ? [k] : names(v.select)));
        expect([...known.flatMap((s) => names(s.select)), ...names(ACCOUNT)].filter((n) => secret.test(n))).toEqual([]);
    });

    test('another person is read by username and nothing else', () => {
        const others = (model, select) => Object.entries(select).flatMap(([k, v]) => {
            if (v === true) return [];
            const { type } = SCHEMA[model].fields[k];
            return type === 'User' ? [Object.keys(v.select).join()] : others(type, v.select);
        });
        expect([...new Set(known.flatMap((s) => others(s.model, s.select)))]).toEqual(['username']);
    });

    test('every list is bound to the person asking', () => {
        for (const s of SECTIONS) {
            const filter = (u) => JSON.stringify(s.where(u, NOW));
            expect(filter(987654)).toContain('987654');
            expect(filter(987654)).not.toBe(filter(987655));
        }
    });
});

describe('what the file says', () => {
    test('all messages to and from the person, however many, once each', async () => {
        const rows = Array.from({ length: PAGE * 2 + 7 }, (_, i) => dm(`m${String(i).padStart(5, '0')}`, i % 2 ? 1 : 2, i % 2 ? 2 : 1, `text ${i}`));
        const { file } = await fileOf(createStore({ user: people, directMessage: rows }), 1);
        expect(file.directMessages).toHaveLength(rows.length);
        expect(new Set(file.directMessages.map((m) => m.content)).size).toBe(rows.length);
        expect(file.directMessages[1]).toMatchObject({ sender: 'ama', receiver: 'kofi', content: 'text 1' });
        expect(file.complete).toBe(true);
    });

    test('a list that ends exactly on a page is whole and not repeated', async () => {
        const rows = Array.from({ length: PAGE }, (_, i) => dm(`m${String(i).padStart(5, '0')}`, 1, 2, `text ${i}`));
        const { file } = await fileOf(createStore({ user: people, directMessage: rows }), 1);
        expect(file.directMessages).toHaveLength(PAGE);
    });

    test('a buyer gets their own cart terms without internal links or staff details', async () => {
        const item = { name: 'Tee', quantity: 2, unitGhs: '50.00', variants: { Size: 'L' } };
        const { file, text } = await fileOf(createStore({
            user: people,
            cartOffer: [
                { id: 'quote-secret', customerId: 1, offeredById: 2, messageId: 'msg-secret', signature: 'digest-secret',
                    items: [{ ...item, productId: 'sku-secret', extra: 'unused-secret' }], offeredTotalGhs: '90.00' },
                { id: 'other', customerId: 2, offeredById: 1, items: [{ name: 'Other cart' }] },
            ],
        }), 1);
        expect(file.cartOffers).toHaveLength(1);
        expect(file.cartOffers[0].items).toEqual([item]);
        expect(file.cartOffers[0]).not.toHaveProperty('offeredById');
        expect(String(file.cartOffers[0].offeredTotalGhs)).toBe('90.00');
        expect(text).not.toMatch(/-secret|Other cart/);
    });

    test('nothing deleted, disappeared, or between two other people', async () => {
        const { text, file } = await fileOf(createStore({
            user: people,
            directMessage: [
                dm('a', 1, 2, 'kept'),
                dm('b', 2, 1, 'was deleted', { deletedAt: NOW }),
                dm('c', 2, 1, 'has disappeared', { expiresAt: new Date(NOW.getTime() - 1) }),
                dm('d', 2, 1, 'still here', { expiresAt: new Date(NOW.getTime() + 60000), forwardedFromUser: 'esi' }),
                dm('e', 2, 3, 'not yours'),
            ],
        }), 1);
        expect(file.directMessages.map((m) => m.content)).toEqual(['kept', 'still here']);
        expect(file.directMessages[1].forwarded).toBe(true);
        expect(text).not.toMatch(/was deleted|has disappeared|not yours|esi/);
    });

    test('other people appear by username, never by phone, email or legal name', async () => {
        const { text, file } = await fileOf(createStore({
            user: people,
            friendship: [{ id: 'f1', requesterId: 2, addresseeId: 1, status: 'ACCEPTED', message: 'hi', localNicknames: { 1: 'Chairman', 2: 'what kofi calls ama' }, createdAt: NOW }],
            contact: [{ id: 'c1', userId: 1, savedUserId: 2, nickname: 'Work', createdAt: NOW }],
        }), 1);
        expect(file.friends).toEqual([expect.objectContaining({ person: 'kofi', requestedBy: 'THEM', nicknameYouGave: 'Chairman' })]);
        expect(file.contacts).toEqual([{ nickname: 'Work', createdAt: NOW.toISOString(), savedUser: 'kofi' }]);
        expect(text).not.toMatch(/kofi@|0000000002|Kofi Private|what kofi calls ama/);
    });

    test('someone the person was blocked by is not shown, only the blocks they made', async () => {
        const { file } = await fileOf(createStore({
            user: people,
            userBlock: [{ id: 'b1', blockerId: 1, blockedId: 2, createdAt: NOW }, { id: 'b2', blockerId: 3, blockedId: 1, createdAt: NOW }],
            friendship: [{ id: 'f1', requesterId: 3, addresseeId: 1, status: 'BLOCKED', createdAt: NOW }],
        }), 1);
        expect(file.blocked).toEqual([{ createdAt: NOW.toISOString(), blocked: 'kofi' }]);
        expect(file.friends).toEqual([]);
    });

    test('a signed-in device is listed without the id that is its refresh token', async () => {
        const { text, file } = await fileOf(createStore({
            user: people, refreshToken: [{ id: 'live-refresh-token', userId: 1, userAgent: 'Chrome', ipAddress: '1.2.3.4', createdAt: NOW, expiresAt: NOW, revokedAt: null }],
        }), 1);
        expect(file.devices).toHaveLength(1);
        expect(text).not.toContain('live-refresh-token');
    });

    test('it opens by saying what is not in it, and an empty list is an empty list', async () => {
        const { file } = await fileOf(createStore({ user: people }), 1);
        expect(file.notIncluded).toEqual([...NOT_INCLUDED]);
        expect(file.account.email).toBe('ama@example.test');
        expect(file.orders).toEqual([]);
        expect(file.stayBookings).toEqual([]);
    });

    test('orders and bookings carry the business by name, and money as it is stored', () => {
        for (const key of ['orders', 'stayBookings', 'rideBookings']) {
            expect(section(key).select).toMatchObject({ amountGhs: true, businessProfile: { select: { businessName: true } } });
        }
        expect(Object.keys(section('orders').select.items.select)).toContain('quantity');
        // Notes a business keeps about a guest are not told to the guest here.
        expect(section('stayBookings').select.businessNotes).toBeUndefined();
        expect(section('invoices').select.businessNote).toBeUndefined();
    });

    test('a trade shows each side its own payment details and nobody else\'s', () => {
        const trade = { userId: 1, vendorId: 2, buyerPaymentDetails: 'buyer', vendorPaymentDetails: 'vendor', proofUrl: 'p', senderFiatName: 'n', amountFiat: 5 };
        expect(ownTrade(trade, 1)).toEqual({ userId: 1, vendorId: 2, buyerPaymentDetails: 'buyer', proofUrl: 'p', senderFiatName: 'n', amountFiat: 5 });
        expect(ownTrade(trade, 2)).toEqual({ userId: 1, vendorId: 2, vendorPaymentDetails: 'vendor', amountFiat: 5 });
    });
});

describe('the download', () => {
    function answer() {
        const res = new PassThrough();
        const headers = {};
        let body = '';
        res.on('data', (chunk) => { body += chunk; });
        return Object.assign(res, {
            statusCode: 200, headersSent: false, headers,
            text: () => body,
            set(h) { Object.assign(headers, h); return res; },
            removeHeader(n) { delete headers[n]; },
            status(c) { res.statusCode = c; return res; },
            json(b) { res.sent = b; return res; },
            write(...a) { res.headersSent = true; return PassThrough.prototype.write.apply(res, a); },
        });
    }
    const request = (prisma, id = 1) => ({ user: { id }, app: { get: (k) => (k === 'prisma' ? prisma : null) } });

    test('is a JSON attachment nobody caches, and its owner is told', async () => {
        const prisma = createStore({ user: people });
        const res = answer();
        await controller.downloadUserData(request(prisma), res);
        await new Promise((r) => setImmediate(r));
        expect(res.headers['Content-Disposition']).toMatch(/^attachment; filename="azaman-data-\d{4}-\d\d-\d\d\.json"$/);
        expect(res.headers['Cache-Control']).toBe('private, no-store');
        expect(JSON.parse(res.text()).complete).toBe(true);
        expect(prisma.tables.notification).toEqual([expect.objectContaining({ userId: 1, title: 'Your data was downloaded', category: 'SECURITY_ACCOUNT' })]);
    });

    test('a read that fails part of the way breaks the download and tells nobody it worked', async () => {
        const prisma = createStore({ user: people });
        prisma.directMessage.findMany = async () => { throw new Error('database gone'); };
        const res = answer();
        await controller.downloadUserData(request(prisma), res);
        expect(res.destroyed).toBe(true);
        expect(() => JSON.parse(res.text())).toThrow();
        expect(prisma.tables.notification).toEqual([]);
    });

    test('a failure before anything was sent is an ordinary error, not a file', async () => {
        const prisma = createStore({ user: people });
        prisma.user.findUnique = async () => { throw new Error('database gone'); };
        const res = answer();
        await controller.downloadUserData(request(prisma), res);
        expect(res.statusCode).toBe(500);
        expect(res.sent.success).toBe(false);
        expect(res.headers['Content-Disposition']).toBeUndefined();
    });

    test('a second download while the first is running is refused, and a later one is not', async () => {
        const prisma = createStore({ user: people });
        let go;
        const real = prisma.user.findUnique;
        prisma.user.findUnique = async (a) => { await new Promise((r) => { go = r; }); return real(a); };
        const first = controller.downloadUserData(request(prisma), answer());
        const second = answer();
        await controller.downloadUserData(request(prisma), second);
        expect(second.statusCode).toBe(429);
        expect(second.sent.code).toBe('EXPORT_RUNNING');
        prisma.user.findUnique = real;
        go();
        await first;
        const third = answer();
        await controller.downloadUserData(request(prisma), third);
        expect(third.statusCode).toBe(200);
    });

    test('a reader who leaves stops the work', async () => {
        const prisma = createStore({ user: people });
        const res = answer();
        const read = prisma.contact.findMany;
        prisma.contact.findMany = async (a) => { res.destroy(); return read(a); };
        const later = jest.spyOn(prisma.directMessage, 'findMany');
        await controller.downloadUserData(request(prisma), res);
        expect(later).not.toHaveBeenCalled();
        expect(prisma.tables.notification).toEqual([]);
    });
});

describe('the summary installed apps read', () => {
    test('no longer carries the other side\'s payment details or a payer\'s phone number', async () => {
        const empty = { findMany: async () => [] };
        const prisma = {
            user: { findUnique: async () => ({ id: 1 }) },
            ...Object.fromEntries(['refreshToken', 'contact', 'savingsDeposit', 'withdrawal', 'savingsGoal', 'savedMomoAccount', 'smartEscrow', 'employeeFeedback', 'vendorAchievement'].map((m) => [m, empty])),
            supportConversation: empty,
            supportAgent: { findUnique: async () => null },
            transactionHistory: { findMany: async () => [{ id: 't', amountGhs: 5, payerMsisdn: '0000000002', initiatedByUserId: 2, metadata: { name: 'Kofi Private' } }] },
            trade: { findMany: async () => [{ id: 9, userId: 1, vendorId: 2, vendorPaymentDetails: { number: '0000000002' }, buyerPaymentDetails: { number: 'mine' } }] },
        };
        const res = { status() { return this; }, json(b) { this.body = b; return this; } };
        await controller.exportUserData({ user: { id: 1 }, query: {}, app: { get: () => prisma } }, res);
        expect(res.body.data.transactions).toEqual([{ id: 't', amountGhs: 5 }]);
        expect(res.body.data.trades).toEqual([{ id: 9, userId: 1, vendorId: 2, buyerPaymentDetails: { number: 'mine' } }]);
    });
});
