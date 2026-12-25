/**
 * The chats of a business, shared by everybody there who may answer, on real
 * PostgreSQL: whose words are whose, what still waits for an answer, one
 * message per try, long chats in parts, and somebody who works at two places.
 */
const { peopleWorld } = require('./helpers/peopleWorld');
const { BusinessDirectMessageService } = require('../services/businessOS/businessDirectMessageService');

const url = process.env.TEST_DATABASE_URL;
if (!url) console.warn('[shared-customer-chats] TEST_DATABASE_URL not set — skipping.');
const run = url ? describe : describe.skip;
const RIGHT = { permissions: ['customers.messages'] };

run('the chats of a business (real PostgreSQL)', () => {
    const w = peopleWorld('sharedchat');
    beforeAll(w.start);
    beforeEach(w.clean);
    afterAll(w.stop);

    const service = () => new BusinessDirectMessageService(w.db, w.app.get('socketio'), w.app);
    const settle = () => new Promise((r) => { setTimeout(r, 120); });

    async function world() {
        const { owner, biz } = await w.business();
        const esi = await w.staff(biz, 'MANAGER', RIGHT);
        const kofi = await w.staff(biz, 'CHEF', { permissions: ['restaurant.kitchen.view'] });
        const customer = await w.user('customer');
        await w.db.user.update({ where: { id: customer.id }, data: { displayName: 'Abena' } });
        await w.db.user.update({ where: { id: esi.user.id }, data: { displayName: 'Esi' } });
        const write = (text) => service().guestOpensThread({ user: customer, businessProfileId: biz.id, ownerId: owner.id ?? owner.user.id, text });
        const say = (user, text, more = {}) => service().send({ user, businessId: biz.id, userId: customer.id, text, ...more });
        const inbox = async (user) => (await service().businessInbox({ user, advisoryBusinessId: biz.id })).conversations;
        const thread = (user, more = {}) => service().thread({ user, businessId: biz.id, userId: customer.id, ...more });
        return { owner: owner.user ?? owner, biz, esi: esi.user, kofi: kofi.user, customer, write, say, inbox, thread };
    }

    test('a colleague’s answer is the shop’s, with their name, and the customer never sees who', async () => {
        const { owner, esi, customer, write, say, thread } = await world();
        await write('Is it open?');
        await say(esi, 'Yes, until eight');
        expect((await thread(owner)).messages.map((m) => [m.senderType, m.by])).toEqual([['user', null], ['business', 'Esi']]);
        expect((await thread(esi)).messages.map((m) => [m.senderType, m.by])).toEqual([['user', null], ['business', null]]);
        const seen = (await thread(customer)).messages;
        expect(seen.map((m) => m.senderType)).toEqual(['user', 'business']);
        expect(JSON.stringify(seen)).not.toContain('Esi');
    });

    test('what waits is what the customer wrote since anybody answered', async () => {
        const { owner, esi, write, say, inbox } = await world();
        await write('One');
        await write('Two');
        expect((await inbox(owner))[0]).toMatchObject({ unreadCount: 2, lastMessagePreview: 'Two', user: { name: 'Abena' } });
        await say(esi, 'Here I am');
        expect((await inbox(owner))[0].unreadCount).toBe(0);
        await write('Three');
        expect((await inbox(esi))[0].unreadCount).toBe(1);
    });

    test('the same try again writes nothing new and tells nobody again', async () => {
        const { esi, write, say, thread } = await world();
        await write('Hello');
        const first = await say(esi, 'Good morning', { localId: 'try-1' });
        await settle();
        w.emitted.length = 0;
        const again = await say(esi, 'Good morning', { localId: 'try-1' });
        await settle();
        expect(again.message.id).toBe(first.message.id);
        expect((await thread(esi)).messages).toHaveLength(2);
        expect(w.emitted).toEqual([]);
        await expect(say(esi, 'x', { localId: 'x'.repeat(101) })).rejects.toMatchObject({ status: 400 });
    });

    test('everybody who shares the inbox sees it move, nobody else', async () => {
        const { owner, biz, esi, kofi, customer, write, say } = await world();
        const moved = () => w.emitted.filter((e) => e.event === 'customer_chat_changed').map((e) => e.room).sort();
        await write('Hello');
        await settle();
        expect(moved()).toEqual([`user_${owner.id}`, `user_${esi.id}`].sort());
        expect(w.emitted.find((e) => e.event === 'customer_chat_changed').payload).toEqual({ businessId: biz.id, customerId: customer.id });
        w.emitted.length = 0;
        await say(esi, 'Hi');
        await settle();
        expect(moved()).toEqual([`user_${owner.id}`]);
        expect(moved()).not.toContain(`user_${kofi.id}`);
    });

    test('a long chat is read in parts, the newest first', async () => {
        const { esi, write, thread } = await world();
        for (const text of ['1', '2', '3', '4', '5']) await write(text);
        const last = await thread(esi, { limit: '2' });
        expect(last).toMatchObject({ more: true });
        expect(last.messages.map((m) => m.text)).toEqual(['4', '5']);
        const older = await thread(esi, { limit: '3', before: last.messages[0].createdAt.toISOString() });
        expect(older.messages.map((m) => m.text)).toEqual(['1', '2', '3']);
        expect(older.more).toBe(false);
        expect((await thread(esi)).messages).toHaveLength(5);
        await expect(thread(esi, { limit: '101' })).rejects.toMatchObject({ status: 400 });
        await expect(thread(esi, { before: 'yesterday' })).rejects.toMatchObject({ status: 400 });
    });

    test('somebody who works at two places answers at both, and at no third', async () => {
        const one = await world();
        const two = await w.business();
        const three = await w.business();
        await w.db.businessEmployee.create({ data: { businessProfileId: two.biz.id, userId: one.esi.id, role: 'MANAGER', status: 'ACTIVE', ...RIGHT } });
        await one.write('To the first');
        await service().guestOpensThread({ user: one.customer, businessProfileId: two.biz.id, ownerId: (two.owner.user ?? two.owner).id, text: 'To the second' });

        expect((await one.inbox(one.esi))[0].lastMessagePreview).toBe('To the first');
        const second = await service().businessInbox({ user: one.esi, advisoryBusinessId: two.biz.id });
        expect(second.conversations.map((c) => c.lastMessagePreview)).toEqual(['To the second']);
        await service().send({ user: one.esi, businessId: two.biz.id, userId: one.customer.id, text: 'From the second' });
        await expect(service().businessInbox({ user: one.esi, advisoryBusinessId: three.biz.id })).rejects.toMatchObject({ status: 403, code: 'FORBIDDEN' });
        // Working in the kitchen of the first opens no chat of it.
        await expect(one.inbox(one.kofi)).rejects.toMatchObject({ code: 'MESSAGES_PERMISSION_REQUIRED' });
        await expect(one.thread(one.kofi)).rejects.toMatchObject({ status: 403 });
    });
});
