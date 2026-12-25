/**
 * One dish, one ticket (real PostgreSQL, real routes).
 *
 * A pickup or a delivery the restaurant accepts, food sold at the till and a
 * dish on a table's bill each make exactly one kitchen ticket, with the choices
 * and the note, however often it is sent and whoever sends it.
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

const run = process.env.TEST_DATABASE_URL ? describe : describe.skip;

run('one dish, one ticket (real PostgreSQL)', () => {
    let db;
    let eat;
    beforeAll(async () => {
        db = new PrismaClient();
        eat = restaurantWorld(db, 'tickets');
        await eat.clean();
        await eat.start();
    });
    afterEach(() => eat.clean());
    afterAll(() => eat.stop());

    const jollofLarge = (r, extra = {}) => ({ productId: r.jollof.id, quantity: 2, variants: { Size: 'Large', Extras: ['Egg'] }, ...extra });
    async function placed(r, guest, body = {}) {
        const res = await eat.post(guest, `/storefront/${r.profile.id}/checkout`, {
            items: [jollofLarge(r, { notes: 'no pepper' }), { productId: r.water.id, quantity: 1 }],
            currency: 'GHS', paymentMode: 'DIRECT', customerNotes: 'I am allergic to nuts', fulfilment: 'PICKUP', ...body,
        });
        expect(res.status).toBe(201);
        return res.body.data.order.id;
    }
    const stage = (r, id, name) => eat.post(r.owner, `/business-os/shop/orders/${id}/stage`, { stage: name });

    test('accepting an order sends it to the kitchen once, with the choices and both notes', async () => {
        const r = await eat.restaurant();
        const guest = await eat.user('g');
        const orderId = await placed(r, guest);
        expect(await eat.ticketsOf(r)).toEqual([]);

        // Two members of staff tap Accept.
        const taps = [await stage(r, orderId, 'ACCEPTED'), await stage(r, orderId, 'ACCEPTED')];
        expect(taps.map((t) => t.status)).toEqual([200, 409]);

        const [ticket, ...more] = await eat.ticketsOf(r);
        expect(more).toEqual([]);
        expect(ticket).toMatchObject({ businessOrderId: orderId, status: 'NEW', locationId: r.osu.id, specialInstructions: 'I am allergic to nuts' });
        expect(ticket.items.map((i) => [i.name, i.quantity, i.modifiers, i.station]).sort()).toEqual([
            ['Jollof', 2, ['Size: Large', 'Extras: Egg', 'Note: no pepper'], 'GRILL'],
            ['Water', 1, [], 'HOT'],
        ]);
        expect(eat.io.sent.filter((e) => e.event === 'kds_new_order')).toHaveLength(1);

        // Sent once more by hand, from an older counter: the same ticket.
        const again = await eat.post(r.owner, '/business-os/restaurant/kds', { businessOrderId: orderId, items: [{ productId: r.jollof.id, quantity: 2 }] });
        expect(again.status).toBe(201);
        expect(again.body.order.id).toBe(ticket.id);
        expect(await eat.ticketsOf(r)).toHaveLength(1);
    });

    test('ready in the kitchen makes a pickup ready and a delivery packed; a handed over order leaves the board', async () => {
        const r = await eat.restaurant();
        const guest = await eat.user('g');
        const address = await db.customerAddress.create({ data: { userId: guest.id, line1: '12 Oxford St' } });
        const pickup = await placed(r, guest);
        const delivery = await placed(r, guest, { fulfilment: 'DELIVERY', addressId: address.id, customerNotes: null });
        for (const id of [pickup, delivery]) expect((await stage(r, id, 'ACCEPTED')).status).toBe(200);
        for (const ticket of await eat.ticketsOf(r)) {
            for (const status of ['PREPARING', 'READY']) {
                expect((await eat.post(r.owner, `/business-os/restaurant/kds/${ticket.id}/bump`, {})).body.order.status).toBe(status);
            }
        }
        const stageOf = async (id) => (await db.businessOrder.findUnique({ where: { id } })).shopStage;
        expect([await stageOf(pickup), await stageOf(delivery)]).toEqual(['READY', 'PACKED']);

        // An order called off is not cooked, and is no longer on the board.
        const third = await placed(r, guest);
        await stage(r, third, 'ACCEPTED');
        await db.businessOrder.update({ where: { id: third }, data: { status: 'CANCELLED' } });
        const board = await eat.get(r.owner, '/business-os/restaurant/kds');
        const shown = JSON.stringify(board.body);
        expect(shown).not.toContain(third);
        expect(shown).toContain(pickup);
    });

    test('staff packing an order by hand finish its ticket', async () => {
        const r = await eat.restaurant();
        const orderId = await placed(r, await eat.user('g'));
        await stage(r, orderId, 'ACCEPTED');
        expect((await stage(r, orderId, 'READY')).status).toBe(200);
        expect((await eat.ticketsOf(r))[0]).toMatchObject({ status: 'READY' });
        expect((await eat.ticketsOf(r))[0].items.every((i) => i.status === 'READY')).toBe(true);
    });

    test('a shop that sells no food gets no ticket', async () => {
        const r = await eat.restaurant({ category: 'RETAIL' });
        const res = await eat.post(await eat.user('g'), `/storefront/${r.profile.id}/checkout`, {
            items: [{ productId: r.water.id, quantity: 1 }], currency: 'GHS', paymentMode: 'DIRECT',
        });
        expect((await stage(r, res.body.data.order.id, 'ACCEPTED')).status).toBe(200);
        expect(await eat.ticketsOf(r)).toEqual([]);
    });

    test('a till sale of food makes its ticket in the same step, with options at their cedi price', async () => {
        const r = await eat.restaurant();
        const sale = {
            items: [{ productId: r.jollof.id, quantity: 2, selection: { Size: 'Large', Extras: ['Egg'] }, note: 'no pepper' }],
            paymentMethod: 'CASH', cashGiven: '120.00', idempotencyKey: `till-${Date.now()}`, locationId: r.osu.id,
        };
        const sold = await eat.post(r.owner, '/business-os/pos/order', sale);
        expect(sold.status).toBe(201);
        expect(JSON.stringify(sold.body)).toContain('111'); // 2 x (35 + 15 + 5.50)
        const [ticket] = await eat.ticketsOf(r);
        expect(sold.body.kitchenTicket).toEqual({ id: ticket.id, ticketNumber: ticket.ticketNumber, status: 'NEW' });
        expect(ticket.items).toEqual([expect.objectContaining({ name: 'Jollof', quantity: 2, modifiers: ['Size: Large', 'Extras: Egg', 'Note: no pepper'] })]);

        // The till did not hear the answer and sends the sale again.
        const again = await eat.post(r.owner, '/business-os/pos/order', sale);
        expect(again.status).toBe(200);
        expect(again.body.kitchenTicket.id).toBe(ticket.id);
        expect(await eat.ticketsOf(r)).toHaveLength(1);

        // An option the dish does not have is refused, and nothing is cooked.
        const wrong = await eat.post(r.owner, '/business-os/pos/order', {
            ...sale, idempotencyKey: `till-x-${Date.now()}`, items: [{ productId: r.jollof.id, quantity: 1, selection: { Size: 'Huge' } }],
        });
        expect(wrong.status).toBeGreaterThanOrEqual(400);
        expect(await eat.ticketsOf(r)).toHaveLength(1);
    });

    describe('an older counter that sends the same round a second time', () => {
        const secondTicket = (r, waiter, extra = {}) => eat.post(waiter, '/business-os/restaurant/kds', {
            locationId: r.osu.id, tableNumber: 'T1', serverName: 'Kofi', specialInstructions: 'birthday table',
            items: [{ productId: r.jollof.id, quantity: 2 }, { productId: r.water.id, quantity: 1 }], ...extra,
        });
        async function round(r) {
            const tab = await eat.post(r.owner, '/dine-in/tabs', { walkIn: true, guestLabel: 'Ama', currency: 'GHS', locationId: r.osu.id, tableId: r.t1.id });
            expect(tab.status).toBe(201);
            for (const [product, quantity] of [[r.jollof, 2], [r.water, 1]]) {
                expect((await eat.post(r.owner, `/dine-in/tabs/${tab.body.id}/items`, { productId: product.id, quantity })).status).toBe(200);
            }
            return tab.body.id;
        }

        test.each([['CONFIRM', 'PENDING'], ['AUTO', 'NEW']])('routing %s: the dishes are cooked once', async (kitchenRouting, first) => {
            const r = await eat.restaurant();
            expect((await eat.as(r.owner), await require('supertest')(eat.app).put('/api/business-os/restaurant/kitchen/settings').send({ kitchenRouting })).status).toBe(200);
            await round(r);
            const before = await eat.ticketsOf(r);
            expect(before.map((t) => t.status)).toEqual([first, first]);

            for (let i = 0; i < 2; i += 1) {
                const sent = await secondTicket(r, r.owner);
                expect(sent.status).toBe(201);
                expect(before.map((t) => t.id)).toContain(sent.body.order.id);
                expect(Number.isInteger(sent.body.order.ticketNumber)).toBe(true);
            }
            const after = await eat.ticketsOf(r);
            expect(after.map((t) => t.id).sort()).toEqual(before.map((t) => t.id).sort());
            // Sending means "to the kitchen": what waited for a waiter is confirmed, and the note is there.
            expect(after.map((t) => [t.status, t.specialInstructions])).toEqual([['NEW', 'birthday table'], ['NEW', 'birthday table']]);
        });

        test('a ticket of its own is still possible when no bill holds the dishes', async () => {
            const r = await eat.restaurant();
            const sent = await secondTicket(r, r.owner, { tableNumber: 'No table' });
            expect(sent.status).toBe(201);
            expect(await eat.ticketsOf(r)).toHaveLength(1);
        });
    });

    test('a branch sees its own tickets and those of no branch', async () => {
        const r = await eat.restaurant();
        const labone = await r.branch('Labone');
        const guest = await eat.user('g');
        await stage(r, await placed(r, guest), 'ACCEPTED'); // two branches: nobody said which one cooks it
        await eat.post(r.owner, '/business-os/pos/order', {
            items: [{ productId: r.water.id, quantity: 1 }], paymentMethod: 'CASH', cashGiven: '4.00', idempotencyKey: `b-${Date.now()}`, locationId: r.osu.id,
        });
        const seen = async (id) => (await eat.get(r.owner, `/business-os/restaurant/kds?locationId=${id}`)).body;
        const ids = (body) => (body.board || body.kds || body).allOrders.map((o) => o.locationId).sort();
        expect(ids(await seen(labone.id))).toEqual([null]);
        expect(ids(await seen(r.osu.id))).toEqual([null, r.osu.id].sort());
    });
});
