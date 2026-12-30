/**
 * Table bookings, the waiting list, two branches kept apart, a dish that is out
 * for today, and a delivery that keeps its address (real PostgreSQL, real
 * routes).
 */
jest.mock('../middleware/authMiddleware', () => {
    const protect = (req, _res, next) => { req.user = global.__EAT_USER__; next(); };
    return { protect, optionalAuth: protect, adminOnly: (_req, _res, next) => next() };
});
jest.mock('../middleware/banGuardMiddleware', () => ({
    ...jest.requireActual('../middleware/banGuardMiddleware'), protectActive: (req, _res, next) => { req.user = global.__EAT_USER__; next(); },
}));

const { PrismaClient } = require('@prisma/client');
const { restaurantWorld } = require('./helpers/restaurant');
const soldOut = require('../services/soldOutService');

const run = process.env.TEST_DATABASE_URL ? describe : describe.skip;

run('bookings and the queue (real PostgreSQL)', () => {
    let db;
    let eat;
    beforeAll(async () => {
        db = new PrismaClient();
        eat = restaurantWorld(db, 'queue');
        await eat.clean();
        await eat.start();
    });
    afterEach(() => eat.clean());
    afterAll(() => eat.stop());

    const dayFrom = (days) => new Date(Date.now() + days * 86400000).toISOString().slice(0, 10);
    /** A restaurant that is open all week, with a second branch that has one table. */
    async function open(extra) {
        const r = await eat.restaurant(extra);
        const tema = await r.branch('Tema');
        const t9 = await db.businessTable.create({ data: { locationId: tema.id, label: 'T9' } });
        await db.availabilityRule.create({ data: { businessProfileId: r.profile.id, dayOfWeek: [], startTime: '08:00', endTime: '22:00' } });
        return { ...r, tema, t9 };
    }
    const book = (r, guest, at, extra = {}) => eat.post(guest, '/dine-in/bookings', { bizId: r.profile.bizId, startsAt: at, partySize: 2, ...extra });
    const notices = (person, title) => eat.until(async () => (await eat.noticesOf(person)).filter((n) => n.title === title));

    describe('table bookings', () => {
        test("the owner's notice opens the booking; the guest hears once that it is confirmed, and that it is cancelled", async () => {
            const r = await open();
            const guest = await eat.user('g');
            const made = await book(r, guest, `${dayFrom(3)}T12:00:00.000Z`);
            expect(made.status).toBe(201);
            const { id, ref } = made.body.booking;
            const [told] = await notices(r.owner, 'New table booking');
            expect(told.body).toContain(ref);
            expect(JSON.stringify(told)).toContain('TABLE_BOOKING');
            expect(JSON.stringify(told)).toContain(id);

            const chef = await eat.staff(r.profile, 'CHEF');
            expect((await eat.post(chef, `/dine-in/bookings/business/${id}/confirm`, {})).status).toBe(403);
            const other = await eat.restaurant();
            expect((await eat.post(other.owner, `/dine-in/bookings/business/${id}/confirm`, {})).status).toBe(404);

            for (let i = 0; i < 2; i += 1) {
                const confirmed = await eat.post(r.owner, `/dine-in/bookings/business/${id}/confirm`, {});
                expect(confirmed).toMatchObject({ status: 200, body: { success: true, guestTold: true, booking: { status: 'BOOKED' } } });
                expect(confirmed.body.booking.confirmedAt).toBeTruthy();
            }
            const heard = await notices(guest, 'Your table is confirmed');
            expect(heard).toHaveLength(1);
            expect(heard[0].body).toContain(ref);

            expect((await eat.post(r.owner, `/dine-in/bookings/business/${id}/cancel`, {})).body).toMatchObject({ guestTold: true, booking: { status: 'CANCELLED' } });
            expect(await notices(guest, 'Your table booking was cancelled')).toHaveLength(1);
            expect((await eat.post(r.owner, `/dine-in/bookings/business/${id}/confirm`, {})).status).toBe(409);
        });

        test('a booking taken by phone says that nobody was told, and a guest who cancels tells the restaurant', async () => {
            const r = await open();
            const byPhone = await eat.post(r.owner, '/dine-in/bookings/business', { startsAt: `${dayFrom(1)}T12:00:00.000Z`, partySize: 2, guestName: 'Ama', phone: '0240000000' });
            expect((await eat.post(r.owner, `/dine-in/bookings/business/${byPhone.body.booking.id}/confirm`, {})).body.guestTold).toBe(false);
            const guest = await eat.user('g');
            const { id } = (await book(r, guest, `${dayFrom(2)}T12:00:00.000Z`)).body.booking;
            expect((await eat.post(guest, `/dine-in/bookings/${id}/cancel`, {})).status).toBe(200);
            expect(await notices(r.owner, 'Table booking cancelled')).toHaveLength(1);
            expect(await eat.noticesOf(guest)).toEqual([]);
        });

        test('staff read today or a coming day, for one branch or for all', async () => {
            const r = await open();
            const at = (days, locationId) => eat.post(r.owner, '/dine-in/bookings/business', {
                startsAt: `${dayFrom(days)}T23:30:00.000Z`, partySize: 2, guestName: `d${days}`, locationId,
            });
            const today = (await at(0, r.osu.id)).body.booking;
            const osu = (await at(5, r.osu.id)).body.booking;
            const tema = (await at(5, r.tema.id)).body.booking;
            const list = async (query) => (await eat.get(r.owner, `/dine-in/bookings/business${query}`)).body.bookings.map((b) => b.id);
            expect(await list('')).toEqual([today.id]);
            expect((await list(`?date=${dayFrom(5)}`)).sort()).toEqual([osu.id, tema.id].sort());
            expect(await list(`?date=${dayFrom(5)}&locationId=${r.tema.id}`)).toEqual([tema.id]);
            expect(await list(`?date=${dayFrom(5)}&locationId=${r.osu.id}`)).toEqual([osu.id]);
        });

        test('every answer names the coming days that wait for a yes; what staff wrote down does not wait', async () => {
            const r = await open();
            const guests = await Promise.all(['a', 'b', 'c'].map((n) => eat.user(n)));
            const first = (await book(r, guests[0], `${dayFrom(2)}T12:00:00.000Z`)).body.booking;
            await book(r, guests[1], `${dayFrom(4)}T12:00:00.000Z`);
            await book(r, guests[2], `${dayFrom(4)}T18:00:00.000Z`);
            const phone = await eat.post(r.owner, '/dine-in/bookings/business', { startsAt: `${dayFrom(2)}T15:00:00.000Z`, partySize: 2, guestName: 'Ama' });
            expect(phone.body.booking.confirmedAt).toBeTruthy();
            const waiting = async (query = '') => (await eat.get(r.owner, `/dine-in/bookings/business${query}`)).body.toConfirm;
            expect(await waiting()).toEqual([{ date: dayFrom(2), count: 1 }, { date: dayFrom(4), count: 2 }]);
            expect(await waiting(`?locationId=${r.tema.id}`)).toEqual([]);
            await eat.post(r.owner, `/dine-in/bookings/business/${first.id}/confirm`, {});
            expect(await waiting()).toEqual([{ date: dayFrom(4), count: 2 }]);
            const other = await eat.restaurant();
            expect((await eat.get(other.owner, '/dine-in/bookings/business')).body.toConfirm).toEqual([]);
        });
    });

    describe('the waiting list', () => {
        const join = async (r, guest, locationId) => (await eat.post(guest, '/dine-in/bookings/waitlist', { bizId: r.profile.bizId, partySize: 3, locationId })).body.entry;
        const move = (r, id, body) => eat.patch(r.owner, `/business-os/restaurant/waitlist/${id}`, body);
        const queue = async (r, query = '') => (await eat.get(r.owner, `/business-os/restaurant/waitlist${query}`)).body.data.map((e) => e.id);

        test('"your table is ready" reaches the guest once, and shows in the app', async () => {
            const r = await open();
            const guest = await eat.user('g');
            const { id } = await join(r, guest);
            for (let i = 0; i < 2; i += 1) expect((await move(r, id, { status: 'NOTIFIED' })).status).toBe(200);
            const heard = await notices(guest, 'Your table is ready');
            expect(heard).toHaveLength(1);
            expect(heard[0].body).toContain('party of 3');
            expect((await eat.get(guest, '/dine-in/bookings/waitlist/me')).body.entries).toEqual([expect.objectContaining({ id, called: true, status: 'NOTIFIED' })]);
            // Still to be seated, so still in the queue.
            expect(await queue(r)).toEqual([id]);

            // No answer: called again a while later.
            await db.restaurantWaitlistEntry.update({ where: { id }, data: { notifiedAt: new Date(Date.now() - 5 * 60000) } });
            expect((await move(r, id, { status: 'NOTIFIED' })).body).toEqual({ success: true, guestTold: true });
            // The guest gives up after the call; nobody calls them any more.
            expect((await eat.post(guest, `/dine-in/bookings/waitlist/${id}/leave`, {})).status).toBe(200);
            expect(await move(r, id, { status: 'NOTIFIED' })).toMatchObject({ status: 409, body: { code: 'WAITLIST_NOT_OPEN' } });
            expect(await queue(r)).toEqual([]);
        });

        test('a party without an account is called by staff, and says so', async () => {
            const r = await open();
            const added = await eat.post(r.owner, '/business-os/restaurant/waitlist', { partyName: 'Kofi', partySize: 2 });
            expect((await move(r, added.body.data.id, { status: 'NOTIFIED' })).body).toEqual({ success: true, guestTold: false });
        });

        test('a waiting party sits down: their table opens on their own phone, and they leave the queue', async () => {
            const r = await open();
            const guest = await eat.user('g');
            const { id } = await join(r, guest);
            const seat = (person, tableId, entry = id) => eat.post(person, `/business-os/restaurant/waitlist/${entry}/seat`, { tableId });
            const chef = await eat.staff(r.profile, 'CHEF');
            const other = await eat.restaurant();
            expect((await seat(chef, r.t9.id)).status).toBe(403);
            expect((await seat(other.owner, r.t9.id)).status).toBe(404);
            expect(await seat(r.owner)).toMatchObject({ status: 400, body: { code: 'TABLE_NEEDED' } });

            const sat = await seat(r.owner, r.t9.id);
            expect(sat.status).toBe(200);
            expect(await db.dineInTab.findUnique({ where: { id: sat.body.tabId } })).toMatchObject({ customerId: guest.id, tableId: r.t9.id, partySize: 3, currency: 'GHS' });
            expect(await queue(r)).toEqual([]);
            expect(await seat(r.owner, r.t9.id)).toMatchObject({ status: 409, body: { code: 'WAITLIST_NOT_OPEN' } });

            // The table is taken now: the next party stays in the queue.
            const kofi = (await eat.post(r.owner, '/business-os/restaurant/waitlist', { partyName: 'Kofi', partySize: 2 })).body.data;
            expect((await seat(r.owner, r.t9.id, kofi.id)).status).toBeGreaterThanOrEqual(400);
            expect(await queue(r)).toEqual([kofi.id]);
        });

        test('each branch has its own queue', async () => {
            const r = await open();
            const other = await eat.restaurant();
            const [a, b, c] = [await eat.user('a'), await eat.user('b'), await eat.user('c')];
            const osu = await join(r, a, r.osu.id);
            const tema = await join(r, b, r.tema.id);
            expect(tema).toMatchObject({ locationId: r.tema.id, position: 1 });
            expect(await queue(r, `?locationId=${r.osu.id}`)).toEqual([osu.id]);
            expect(await queue(r, `?locationId=${r.tema.id}`)).toEqual([tema.id]);
            expect(await queue(r)).toEqual([osu.id, tema.id]);
            expect((await eat.post(c, '/dine-in/bookings/waitlist', { bizId: r.profile.bizId, partySize: 3, locationId: other.osu.id })).status).toBe(404);
        });
    });

    test('the floor and the kitchen of one branch leave out the other, and keep what names no branch', async () => {
        const r = await open();
        const seat = async (table) => (await eat.post(r.owner, '/dine-in/floor/tabs', { tableId: table.id, walkIn: true, guestCount: 2 })).body.table.tabId;
        const osu = await seat(r.t1);
        const tema = await seat(r.t9);
        for (const id of [osu, tema]) await eat.post(r.owner, `/dine-in/floor/tabs/${id}/items`, { productId: r.water.id, quantity: 1 });
        const floor = async (query) => (await eat.get(r.owner, `/dine-in/floor${query}`)).body.floor.tables.map((t) => t.tabId).sort();
        expect(await floor('')).toEqual([osu, tema].sort());
        expect(await floor(`?locationId=${r.tema.id}`)).toEqual([tema]);
        const kitchen = async (locationId) => JSON.stringify((await eat.get(r.owner, `/business-os/restaurant/kds?locationId=${locationId}`)).body);
        const ticket = async (tabId) => (await eat.ticketsOf(r)).find((t) => t.dineInTabId === tabId).id;
        expect(await kitchen(r.osu.id)).toContain(await ticket(osu));
        expect(await kitchen(r.osu.id)).not.toContain(await ticket(tema));
        await db.kitchenOrder.update({ where: { id: await ticket(tema) }, data: { locationId: null } });
        expect(await kitchen(r.osu.id)).toContain(await ticket(tema));
        const tables = (await eat.get(r.owner, `/business-os/restaurant/tables?locationId=${r.tema.id}`)).body.tables;
        expect(tables.map((t) => t.label)).toEqual(['T9']);
    });

    describe('sold out', () => {
        const toggle = (who, body) => eat.post(who, '/business-os/restaurant/toggle-86', body);
        const dish = (id) => db.businessProduct.findUnique({ where: { id } });

        test('for today comes back when the day is over in Accra; without a day it stays out', async () => {
            const r = await eat.restaurant();
            const out = await toggle(r.owner, { productId: r.water.id, is86ed: true, until: 'TODAY' });
            const midnight = new Date(`${dayFrom(1)}T00:00:00.000Z`);
            expect(out.body.product).toMatchObject({ isAvailable: false, soldOutUntil: midnight.toISOString() });
            await toggle(r.owner, { productId: r.jollof.id, is86ed: true });

            const putBack = (now) => soldOut.putBackDue(db, { businessProfileId: r.profile.id, now });
            expect(await putBack(new Date(midnight.getTime() - 1))).toBe(0);
            expect(await dish(r.water.id)).toMatchObject({ isAvailable: false });
            expect([await putBack(midnight), await putBack(midnight)]).toEqual([1, 0]);
            expect(await dish(r.water.id)).toMatchObject({ isAvailable: true, soldOutUntil: null });
            expect(await dish(r.jollof.id)).toMatchObject({ isAvailable: false, soldOutUntil: null });

            // Staff who open the list on the next day see it back too.
            await toggle(r.owner, { productId: r.water.id, is86ed: true, until: 'TODAY' });
            await db.businessProduct.update({ where: { id: r.water.id }, data: { soldOutUntil: new Date(Date.now() - 1000) } });
            const list = await eat.get(r.owner, '/business-os/restaurant/86ed-items');
            expect(list.body.items.map((i) => i.id)).toEqual([r.jollof.id]);
            expect((await toggle(r.owner, { productId: r.water.id, is86ed: true, until: 'SOON' })).status).toBe(400);
        });

        test("a shop's keeper may use the switch, for their own shop only", async () => {
            const shop = await eat.restaurant({ category: 'RETAIL' });
            const keeper = await eat.user('k');
            await db.businessEmployee.create({ data: { businessProfileId: shop.profile.id, userId: keeper.id, role: 'CASHIER', permissions: ['retail.manage'] } });
            expect((await toggle(keeper, { productId: shop.water.id, is86ed: true })).status).toBe(200);
            const other = await eat.restaurant();
            expect((await toggle(keeper, { productId: other.water.id, is86ed: true })).status).toBe(404);
            await db.businessEmployee.updateMany({ where: { userId: keeper.id }, data: { permissions: ['orders.view'] } });
            expect((await toggle(keeper, { productId: shop.water.id, is86ed: false })).status).toBe(403);
        });
    });

    describe('how the food reaches the customer', () => {
        const order = (r, guest, body = {}, line = {}) => eat.post(guest, `/storefront/${r.profile.id}/checkout`, {
            items: [{ productId: r.water.id, quantity: 1, ...line }], currency: 'GHS', paymentMode: 'DIRECT', ...body,
        });
        const shown = async (r, id) => (await eat.get(r.owner, '/business-os/shop/orders')).body.orders.find((o) => o.id === id);

        test('a restaurant can serve tables alone without taking pickup or delivery orders', async () => {
            const r = await eat.restaurant();
            const guest = await eat.user('g');
            const waiter = await eat.staff(r.profile, 'WAITER');
            const settings = '/business-os/shop/fulfilment-settings';
            const store = `/storefront/${r.profile.id}`;
            const off = { pickup: false, delivery: false };
            expect((await eat.patch(waiter, settings, off)).status).toBe(403);
            expect((await eat.patch(r.owner, settings, { delivery: false })).status).toBe(200);
            expect(await eat.patch(r.owner, settings, { pickup: false })).toMatchObject({ status: 200, body: { options: off } });
            expect((await eat.get(waiter, settings)).body.options).toEqual(off);
            expect((await eat.get(null, store + '/fulfilment-options')).body.options).toEqual(off);
            expect(await order(r, guest)).toMatchObject({ status: 409, body: { code: 'PICKUP_UNAVAILABLE' } });
            expect(await order(r, guest, { deliveryNotes: 'High Street' }))
                .toMatchObject({ status: 409, body: { code: 'DELIVERY_UNAVAILABLE' } });
            for (const fulfilment of ['PICKUP', 'DELIVERY']) {
                const result = await eat.post(guest, store + '/order', { productId: r.water.id, currency: 'GHS', fulfilment });
                expect(result).toMatchObject({ status: 409, body: { code: fulfilment + '_UNAVAILABLE' } });
            }
            expect(await db.businessOrder.count({ where: { businessProfileId: r.profile.id } })).toBe(0);

            const qr = await eat.get(r.owner, `/business-os/restaurant/tables/${r.t1.id}/qr`);
            const joined = await eat.post(guest, `/dine-in/tables/${qr.body.qr.token}/join`, {});
            expect(joined.status).toBe(201);
            const dish = await eat.post(guest, `/dine-in/tabs/${joined.body.tab.id}/customer-items`, {
                productId: r.water.id, quantity: 1,
            });
            expect(dish.status).toBe(201);

            await db.businessProfile.update({ where: { id: r.profile.id }, data: { selfServiceDineIn: false } });
            expect((await eat.get(null, store + '/fulfilment-options')).body.options).toEqual(off);
            expect(await order(r, guest)).toMatchObject({ status: 409, body: { code: 'PICKUP_UNAVAILABLE' } });
            expect((await eat.patch(r.owner, settings, { pickup: true })).status).toBe(200);
            expect(await eat.patch(r.owner, settings, off)).toMatchObject({ status: 409, body: { code: 'DINE_IN_REQUIRED' } });
            expect((await order(r, guest)).status).toBe(201);
        });

        test('an order that names no way but holds an address is a delivery, and staff read each part apart', async () => {
            const r = await eat.restaurant();
            const guest = await eat.user('g');
            const typed = await order(r, guest, { deliveryNotes: '12 Oxford Street, Osu', customerNotes: 'Ring twice' });
            expect(typed.status).toBe(201);
            expect(await shown(r, typed.body.data.order.id)).toMatchObject({
                fulfilment: 'DELIVERY', deliveryAddress: expect.objectContaining({ line1: '12 Oxford Street, Osu' }), deliveryNotes: null, customerNotes: 'Ring twice',
            });
            const address = await db.customerAddress.create({ data: { userId: guest.id, line1: '5 Ring Road' } });
            const saved = await order(r, guest, { addressId: address.id, deliveryNotes: 'Blue gate' });
            expect(await shown(r, saved.body.data.order.id)).toMatchObject({
                fulfilment: 'DELIVERY', deliveryAddress: expect.objectContaining({ line1: '5 Ring Road' }), deliveryNotes: 'Blue gate', customerNotes: null,
            });
        });

        test('one marked as a delivery without an address is refused, and nothing is stored', async () => {
            const r = await eat.restaurant();
            const guest = await eat.user('g');
            expect(await order(r, guest, {}, { notes: 'Delivery' })).toMatchObject({ status: 400, body: { code: 'ADDRESS_REQUIRED' } });
            expect(await db.businessOrder.count({ where: { businessProfileId: r.profile.id } })).toBe(0);
            // A restaurant that does not deliver says so.
            await db.businessProfile.update({ where: { id: r.profile.id }, data: { businessMeta: { shopFulfilment: { delivery: false } } } });
            expect(await order(r, guest, { deliveryNotes: '12 Oxford Street' })).toMatchObject({ status: 409, body: { code: 'DELIVERY_UNAVAILABLE' } });
        });

        test('with nothing about a delivery in it, it is a pickup', async () => {
            const r = await eat.restaurant();
            const res = await order(r, await eat.user('g'));
            expect(await shown(r, res.body.data.order.id)).toMatchObject({ fulfilment: 'PICKUP', deliveryAddress: null });
        });
    });
});
