'use strict';

/**
 * The notices of a business, read by its owner and by its staff, through the
 * real routes on real PostgreSQL: each member of staff sees the notices of their
 * own work, has their own "read" marks, and a table's bill reaches the waiter.
 */
const { rideWorld } = require('./helpers/ride');
const notices = require('../services/bizNotificationService');
const readers = require('../services/businessNoticeReaders');
const live = require('../src/sockets/liveChannels');
const { requestBill } = require('../services/dineInBillRequestService');

const run = process.env.TEST_DATABASE_URL ? describe : describe.skip;

run('notices of a business for its staff (PostgreSQL)', () => {
    const w = rideWorld();
    let owner; let biz; let clerk; let cook; let emitted;
    const PATH = '/api/business/notifications';
    beforeAll(w.start, 120000);
    afterAll(async () => { notices.setSocketIO(null); await w.stop(); }, 120000);
    beforeEach(async () => {
        emitted = [];
        notices.setSocketIO({ to: (room) => ({ emit: (event, payload) => emitted.push({ room, event, payload }) }) });
        ({ owner, biz } = await w.company('Chop House'));
        const before = { noticesReadAt: new Date(Date.now() - 60 * 60 * 1000) };
        clerk = await w.staff(biz, ['notifications.view', 'reservations.view', 'orders.manage'], before);
        cook = await w.staff(biz, ['notifications.view', 'restaurant.kitchen.view'], before);
    });
    const add = (type, title, metadata = {}, minutesAgo = 5) => w.db.businessNotification.create({
        data: { businessProfileId: biz.id, type, title, body: 'x', metadata, createdAt: new Date(Date.now() - minutesAgo * 60 * 1000) },
    });
    const titles = (res) => res.body.notifications.map((row) => row.title);
    const seedAll = async () => {
        await add('RESERVATION_NEW', 'booking', {}, 9);
        await add('BUSINESS_UPDATE', 'an order asks', { opens: 'ORDER' }, 8);
        await add('BUSINESS_UPDATE', 'a chat', { opens: 'CUSTOMER_CHAT' }, 7);
        await add('PAYMENT_TO_CHECK', 'a stay was paid', { kind: 'STAY' }, 6);
        await add('ORDER_SETTLED', 'money came in', {}, 5);
        await add('KYB_STATUS_CHANGED', 'papers refused', {}, 4);
        await add('BUSINESS_UPDATE', 'somebody by name', { opens: 'PERSON' }, 3);
        return add('NEW_ORDER', 'order', {}, 2);
    };

    test('the owner sees all; staff see the notices of their own work; no work here, no notices', async () => {
        await seedAll();
        const all = await w.get(owner, PATH);
        expect([titles(all).length, all.body.unreadCount]).toEqual([8, 8]);
        const mine = await w.get(clerk, PATH);
        expect(titles(mine)).toEqual(['order', 'an order asks', 'booking']);
        expect(mine.body.unreadCount).toBe(3);
        expect(mine.body.notifications[0]).toMatchObject({ isRead: false });
        expect(mine.body.notifications[0].reads).toBeUndefined();
        expect((await w.get(clerk, `${PATH}/unread-count`)).body).toEqual({ success: true, count: 3 });
        for (const path of [PATH, `${PATH}/unread-count`]) expect((await w.get(cook, path)).status).toBe(403);
        expect((await w.get(await w.person(), PATH)).status).toBe(403);
    });

    test('pages of staff hold only their own, and nobody reads past their right by a cursor or an id', async () => {
        await seedAll();
        const first = await w.get(clerk, `${PATH}?limit=2`);
        expect([titles(first), first.body.hasMore]).toEqual([['order', 'an order asks'], true]);
        const next = await w.get(clerk, `${PATH}?limit=2&cursor=${first.body.nextCursor}`);
        expect([titles(next), next.body.hasMore]).toEqual([['booking'], false]);
        const papers = await w.db.businessNotification.findFirst({ where: { businessProfileId: biz.id, type: 'KYB_STATUS_CHANGED' } });
        expect((await w.get(clerk, `${PATH}?cursor=${papers.id}`)).status).toBe(400);
        const res = await w.post(clerk, `${PATH}/read/${papers.id}`, {});
        expect(res.status).toBe(404);
        expect(JSON.stringify(res.body)).not.toContain('papers');
    });

    test('reading is each person\'s own: one, then all, and the owner still has theirs', async () => {
        const newest = await seedAll();
        const other = await w.staff(biz, ['notifications.view', 'orders.view'], { noticesReadAt: new Date(0) });
        expect((await w.post(clerk, `${PATH}/read/${newest.id}`, {})).body.notification).toMatchObject({ id: newest.id, isRead: true });
        expect((await w.post(clerk, `${PATH}/read/${newest.id}`, {})).status).toBe(200); // twice is once
        expect((await w.get(clerk, `${PATH}/unread-count`)).body.count).toBe(2);
        expect(titles(await w.get(clerk, `${PATH}?unreadOnly=true`))).toEqual(['an order asks', 'booking']);
        expect((await w.get(clerk, PATH)).body.notifications.map((r) => r.isRead)).toEqual([true, false, false]);

        expect((await w.post(clerk, `${PATH}/read-all`, {})).body).toMatchObject({ success: true, updated: 2 });
        expect((await w.get(clerk, `${PATH}/unread-count`)).body.count).toBe(0);
        expect(await w.db.businessNoticeRead.count({ where: { employeeId: clerk.employee.id } })).toBe(0);
        expect((await w.get(other, `${PATH}/unread-count`)).body.count).toBe(1);
        expect((await w.get(owner, `${PATH}/unread-count`)).body.count).toBe(8);
        await add('NEW_ORDER', 'later', {}, -0.01);
        expect((await w.get(clerk, `${PATH}/unread-count`)).body.count).toBe(1);
        // The owner's reading leaves the staff's alone.
        await w.post(owner, `${PATH}/read-all`, {});
        expect((await w.get(other, `${PATH}/unread-count`)).body.count).toBe(2);
    });

    test('a right taken away, a paused or ended job, and a new person', async () => {
        await seedAll();
        const set = (data) => w.db.businessEmployee.update({ where: { id: clerk.employee.id }, data });
        await set({ permissions: ['notifications.view', 'orders.manage'] });
        expect(titles(await w.get(clerk, PATH))).toEqual(['order', 'an order asks']);
        await set({ permissions: ['orders.manage'] }); // without the right to see notices at all
        expect((await w.get(clerk, PATH)).status).toBe(403);
        await set({ permissions: ['*'], status: 'SUSPENDED' });
        expect((await w.get(clerk, PATH)).status).toBe(403);
        // Somebody who starts today does not begin with a pile of old ones.
        const fresh = await w.staff(biz, ['notifications.view', 'orders.manage']);
        const res = await w.get(fresh, PATH);
        expect([titles(res).length, res.body.unreadCount]).toEqual([2, 0]);
    });

    test('the filter and the rule for one notice always agree', async () => {
        await seedAll();
        for (const type of Object.keys(readers.BY_TYPE)) await add(type, type);
        for (const opens of [...Object.keys(readers.BY_OPENS), 'PERSON', 'NOWHERE']) await add('BUSINESS_UPDATE', opens, { opens });
        for (const kind of [...Object.keys(readers.BY_BILL), 'ORDER', 'toString']) await add('PAYMENT_TO_CHECK', kind, { kind });
        const all = await w.db.businessNotification.findMany({ where: { businessProfileId: biz.id } });
        const rights = ['*', 'orders.view', 'orders.manage', 'finance.view', 'reservations.manage', 'transit.counter.sell', 'restaurant.floor.serve', 'shifts.approve_swap', 'customers.messages', 'invoices.manage', 'settings.manage'];
        for (const right of rights) {
            const held = ['notifications.view', right];
            const filter = readers.noticeFilter(held);
            const found = filter ? await w.db.businessNotification.findMany({ where: { businessProfileId: biz.id, ...filter } }) : [];
            expect(found.map((r) => r.id).sort()).toEqual(all.filter((r) => readers.maySee(held, r)).map((r) => r.id).sort());
        }
    });

    test('a table asks for its bill: the staff who serve see it at once, and the waiter\'s phone buzzes', async () => {
        const waiter = await w.staff(biz, ['notifications.view', 'restaurant.floor.serve'], { noticesReadAt: new Date(0) });
        const second = await w.staff(biz, ['notifications.view', 'restaurant.floor.serve']);
        const guest = await w.person();
        const location = await w.db.businessLocation.create({ data: { businessProfileId: biz.id, label: 'Osu', address: 'Oxford Street' } });
        const table = await w.db.businessTable.create({ data: { locationId: location.id, label: 'Table 4' } });
        const start = new Date(Date.now() - 60 * 60 * 1000);
        for (const member of [waiter, second]) {
            await w.db.shift.create({
                data: {
                    businessProfileId: biz.id, employeeId: member.employee.id, userId: member.id, shiftDate: start, startTime: start,
                    endTime: new Date(Date.now() + 60 * 60 * 1000), clockInTime: start, status: 'CLOCKED_IN',
                },
            });
        }
        const tabFor = (over) => w.db.dineInTab.create({
            data: { businessProfileId: biz.id, customerId: guest.id, locationId: location.id, tableId: table.id, status: 'OPEN', ...over },
        });
        const buzzed = [];
        const spy = jest.spyOn(live, 'emitUser').mockImplementation((userId, event, payload) => buzzed.push({ userId, event, text: payload.text }));
        try {
            const tab = await tabFor({ waiterUserId: waiter.id });
            await requestBill(w.db, { tabId: tab.id, customerId: guest.id });
            expect(buzzed).toEqual([{ userId: waiter.id, event: 'waiter_bill_asked', text: 'Table 4 would like the bill' }]);
            expect(emitted.filter((e) => e.event === 'biz_notification').map((e) => e.room).sort())
                .toEqual([owner.id, waiter.id, second.id].map((id) => `user_${id}`).sort());
            expect(titles(await w.get(waiter, PATH))).toEqual(['Table 4 asks for the bill']);

            // Nobody looks after this one yet: everybody on duty hears it.
            await w.db.dineInTab.update({ where: { id: tab.id }, data: { status: 'CANCELLED' } });
            buzzed.length = 0;
            const alone = await tabFor({});
            await requestBill(w.db, { tabId: alone.id, customerId: guest.id });
            expect(buzzed.map((b) => b.userId).sort()).toEqual([waiter.id, second.id].sort());
        } finally { spy.mockRestore(); }
    });
});
