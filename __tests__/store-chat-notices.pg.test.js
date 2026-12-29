'use strict';

/**
 * A customer's message to a shop reaches the phones of the people who can answer
 * it, and the answer reaches the customer's, with every app closed. Real
 * database, real routes.
 */
const { openShopApp } = require('./helpers/shopApp');
const { STILL_WRITING_MS } = require('../services/storeChatNotices');
const { kindOf } = require('../services/notificationChoices');

const run = process.env.TEST_DATABASE_URL ? describe : describe.skip;

run('messages between a customer and a shop', () => {
    let w;
    beforeAll(async () => {
        process.env.DATABASE_URL = process.env.TEST_DATABASE_URL;
        w = await openShopApp((app) => {
            app.use('/api/direct-messages', require('../routes/businessDirectMessageRoutes'));
            app.use('/api/business-os', require('../routes/businessOSRoutes'));
        });
    });
    afterAll(() => w.close());
    beforeEach(() => w.forget());

    const shopWithPeople = async () => {
        const { owner, biz } = await w.shop();
        await w.db.user.update({ where: { id: owner.id }, data: { displayName: 'Efua Owner' } });
        const answers = await w.staff(biz, ['customers.messages']);
        const packs = await w.staff(biz, ['orders.manage']);
        const customer = await w.user({ displayName: 'Ama' });
        const product = await w.product(biz, { name: 'Kente tote' });
        return { owner, biz, answers, packs, customer, product };
    };
    const ask = ({ customer, biz, product }, text = 'Do you have it in red? Call 0244123456') =>
        w.call(customer, 'post', '/direct-messages/product-question', { businessId: biz.id, productId: product.id, text });
    // The last message was written this long ago.
    const older = async (biz, ms) => {
        const conv = await w.db.businessConversation.findFirst({ where: { businessProfileId: biz.id } });
        await w.db.message.updateMany({ where: { conversationId: conv.conversationId }, data: { createdAt: new Date(Date.now() - ms) } });
        return conv;
    };

    test('a question rings for the owner and for staff who answer customers, and opens the conversation', async () => {
        const s = await shopWithPeople();
        const question = await ask(s);
        expect(question.status).toBe(200);
        await w.until(() => w.notices.length >= 2);
        await w.settle();
        expect(w.notices.map((n) => n.userId).sort()).toEqual([s.owner.id, s.answers.id].sort());
        for (const n of w.notices) {
            expect(n.actionPayload).toMatchObject({
                opens: 'CUSTOMER_CHAT', customerId: s.customer.id, businessId: s.biz.id, messageId: question.body.message.id,
            });
            expect(n.body).toBe('Ama wrote to you about Kente tote. Open it to answer.');
            // What was written stays off a locked phone.
            expect(`${n.title} ${n.body}`).not.toMatch(/0244|red/);
        }
        const row = await w.db.businessNotification.findFirst({ where: { businessProfileId: s.biz.id } });
        expect(row.metadata).toMatchObject({ opens: 'CUSTOMER_CHAT', customerId: s.customer.id });
    });

    test('several messages in a row ring once; one after an answer, or later, rings again', async () => {
        const s = await shopWithPeople();
        await ask(s);
        await w.until(() => w.notices.length >= 2);
        w.forget();
        const again = (text) => w.call(s.customer, 'post', '/direct-messages/my-thread', { businessId: s.biz.id, text });
        expect((await again('And in blue?')).status).toBe(200);
        await w.settle();
        expect(w.notices).toHaveLength(0);

        await older(s.biz, STILL_WRITING_MS + 1000);
        await again('Hello?');
        await w.until(() => w.notices.length >= 2);
        expect(w.notices[0].title).toBe('New message from a customer');
    });

    test('the answer of a member of staff rings for the customer, from both answer routes', async () => {
        const s = await shopWithPeople();
        await ask(s);
        await w.until(() => w.notices.length >= 2);
        w.forget();
        const sent = await w.call(s.answers, 'post', '/direct-messages/send', { businessId: s.biz.id, userId: s.customer.id, text: 'Yes, we do' });
        expect(sent.status).toBe(200);
        await w.until(() => w.notices.length >= 1);
        await w.settle();
        expect(w.notices).toHaveLength(1);
        const [n] = w.notices;
        expect(n.userId).toBe(s.customer.id);
        expect(n.title).toBe(`${s.biz.businessName} answered you`);
        expect(n.actionPayload).toEqual({
            type: 'STORE_MESSAGE', route: '/messages', businessId: s.biz.id,
            businessName: s.biz.businessName, messageId: sent.body.message.id,
        });
        // The customer's "messages" switch decides about it.
        expect(kindOf(n.category, n.actionPayload)).toBe('messages');

        const conv = await older(s.biz, STILL_WRITING_MS + 1000);
        w.forget();
        const portal = await w.call(s.owner, 'post', `/business-os/messages/${conv.conversationId}/send`, { content: 'It is on the shelf' });
        expect(portal.status).toBe(201);
        await w.until(() => w.notices.length >= 1);
        expect(w.notices.map((x) => x.userId)).toEqual([s.customer.id]);
    });

    test('the customer sees how many answers wait, until the chat was open', async () => {
        const s = await shopWithPeople();
        const unread = async (who = s.customer) => (await w.call(who, 'get', '/direct-messages/my-unread')).body.unreadCount;
        const row = async () => (await w.call(s.customer, 'get', '/direct-messages/my-inbox')).body.conversations[0].unreadCount;
        const answer = (text) => w.call(s.owner, 'post', '/direct-messages/send', { businessId: s.biz.id, userId: s.customer.id, text });
        await ask(s);
        expect(await unread()).toBe(0);
        await answer('Yes');
        await answer('In red too');
        expect(await unread()).toBe(2);
        expect(await row()).toBe(2);
        // Reading the thread alone is no proof that somebody saw it.
        await w.call(s.customer, 'get', `/direct-messages/my-thread?businessId=${s.biz.id}`);
        expect(await unread()).toBe(2);
        // Not the business's number, and nobody else can clear it.
        expect(await unread(s.owner)).toBe(0);
        await w.call(s.answers, 'post', '/direct-messages/my-thread/read', { businessId: s.biz.id });
        expect(await unread()).toBe(2);

        const seen = await w.call(s.customer, 'post', '/direct-messages/my-thread/read', { businessId: s.biz.id });
        expect(seen.body).toEqual({ success: true, unreadCount: 0 });
        expect(await row()).toBe(0);

        // Seen and left: the next answer rings, however soon it comes.
        await w.settle();
        w.forget();
        await answer('Shall I keep one for you?');
        await w.until(() => w.notices.length >= 1);
        expect(w.notices.map((n) => n.userId)).toEqual([s.customer.id]);
        expect(await unread()).toBe(1);
        // Answering is having read.
        w.forget();
        expect((await w.call(s.customer, 'post', '/direct-messages/my-thread', { businessId: s.biz.id, text: 'Please' })).status).toBe(200);
        // The reply rings both shop recipients asynchronously. Finish that
        // delivery before the next case checks that a refusal rings nobody.
        await w.until(() => w.notices.length >= 2);
        expect(w.notices.map((n) => n.userId).sort()).toEqual([s.owner.id, s.answers.id].sort());
        expect(await unread()).toBe(0);
    });

    const answerAndOpen = async (s, text) => {
        const sent = await w.call(s.owner, 'post', '/direct-messages/send', { businessId: s.biz.id, userId: s.customer.id, text });
        expect(sent.status).toBe(200);
        const thread = await w.call(s.customer, 'get', `/direct-messages/my-thread?businessId=${s.biz.id}`);
        return thread.body.messages.find((row) => row.senderType === 'business' && row.text === text).id;
    };
    const read = (s, messageIds) => w.call(s.customer, 'post', '/direct-messages/my-thread/read', {
        businessId: s.biz.id, messageIds,
    });

    test('acknowledging the displayed reply preserves a later arrival and is safe to retry', async () => {
        const s = await shopWithPeople();
        await ask(s);
        const first = await answerAndOpen(s, 'Yes');
        const second = await answerAndOpen(s, 'In blue too');
        const now = new Date();
        await w.db.message.updateMany({ where: { id: { in: [first, second] } }, data: { createdAt: now } });
        expect((await read(s, [first])).body).toEqual({ success: true, unreadCount: 1 });
        expect((await read(s, [first])).body.unreadCount).toBe(1);
        const inbox = await w.call(s.customer, 'get', '/direct-messages/my-inbox');
        expect(inbox.body.conversations[0].unreadCount).toBe(1);
        expect((await read(s, [second])).body.unreadCount).toBe(0);
        await w.settle();
    });

    test('a supplied list cannot acknowledge another shop or another customer', async () => {
        const s = await shopWithPeople();
        const elsewhere = { ...await shopWithPeople(), customer: s.customer };
        const neighbour = { ...s, customer: await w.user() };
        for (const person of [s, elsewhere, neighbour]) expect((await ask(person)).status).toBe(200);
        const here = await answerAndOpen(s, 'Here');
        const otherShop = await answerAndOpen(elsewhere, 'Elsewhere');
        const otherCustomer = await answerAndOpen(neighbour, 'Next door');
        expect((await read(s, [otherShop, otherCustomer])).body.unreadCount).toBe(2);
        expect((await read(s, [here, otherShop, otherCustomer])).body.unreadCount).toBe(1);
        expect((await w.call(neighbour.customer, 'get', '/direct-messages/my-unread')).body.unreadCount).toBe(1);
        expect((await read(elsewhere, [otherShop])).body.unreadCount).toBe(0);
        await w.settle();
    });

    test('malformed read lists never invoke the legacy mark-all behavior', async () => {
        const s = await shopWithPeople();
        await ask(s);
        const id = await answerAndOpen(s, 'One reply');
        for (const invalid of [null, [], id, {}, [''], ['  '], [id, null], [42], Array(101).fill(id)]) {
            const response = await read(s, invalid);
            expect([response.status, response.body.code]).toEqual([400, 'INVALID_INPUT']);
        }
        expect((await w.call(s.customer, 'get', '/direct-messages/my-unread')).body.unreadCount).toBe(1);
        const legacy = await w.call(s.customer, 'post', '/direct-messages/my-thread/read', { businessId: s.biz.id });
        expect(legacy.body).toEqual({ success: true, unreadCount: 0 });
        await w.settle();
    });

    test('a refused message tells nobody', async () => {
        const s = await shopWithPeople();
        const other = await w.shop();
        expect((await w.call(s.packs, 'post', '/direct-messages/send', { businessId: s.biz.id, userId: s.customer.id, text: 'hi' })).status).toBe(403);
        expect((await ask({ ...s, biz: other.biz })).status).toBe(404);
        await w.settle();
        expect(w.notices).toHaveLength(0);
    });
});
