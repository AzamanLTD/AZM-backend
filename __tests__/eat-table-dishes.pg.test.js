/**
 * Dishes at a table (real PostgreSQL, real routes): choices and a note from the
 * guest and from the waiter, taking a wrong dish off, holding a course, and a
 * menu section that moves to another branch.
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

run('dishes at a table (real PostgreSQL)', () => {
    let db;
    let eat;
    beforeAll(async () => {
        db = new PrismaClient();
        eat = restaurantWorld(db, 'dishes');
        await eat.clean();
        await eat.start();
    });
    afterEach(() => eat.clean());
    afterAll(() => eat.stop());

    const LARGE_EGG = { Size: 'Large', Extras: ['Egg'] };
    async function seated(r, guest) {
        const qr = await eat.get(r.owner, `/business-os/restaurant/tables/${r.t1.id}/qr`);
        const joined = await eat.post(guest, `/dine-in/tables/${qr.body.qr.token}/join`, {});
        expect(joined.status).toBe(201);
        return joined.body.tab.id;
    }
    const guestAdds = (guest, tabId, body) => eat.post(guest, `/dine-in/tabs/${tabId}/customer-items`, body);
    const waiterAdds = (who, tabId, body) => eat.post(who, `/dine-in/floor/tabs/${tabId}/items`, body);
    const lines = (tabId) => db.dineInTabItem.findMany({ where: { dineInTabId: tabId }, orderBy: { addedAt: 'asc' } });
    const bump = (r, ticket) => eat.post(r.owner, `/business-os/restaurant/kds/${ticket.id}/bump`, {});
    const takeOff = (who, tabId, line, reason) => eat.post(who, `/dine-in/floor/tabs/${tabId}/lines/${line.id}/remove`, { reason });

    describe('choices and a note', () => {
        test('the guest and the waiter pay for the same dish what a pickup pays, and the kitchen reads the same words', async () => {
            const r = await eat.restaurant();
            const guest = await eat.user('g');
            const waiter = await eat.staff(r.profile, 'WAITER');
            const pickup = await eat.post(guest, `/storefront/${r.profile.id}/checkout`, {
                items: [{ productId: r.jollof.id, quantity: 2, variants: LARGE_EGG }], currency: 'GHS', paymentMode: 'DIRECT', fulfilment: 'PICKUP',
            });
            const sold = await db.businessOrderItem.findFirst({ where: { orderId: pickup.body.data.order.id } });
            const tabId = await seated(r, guest);
            const dish = { productId: r.jollof.id, quantity: 2, selection: LARGE_EGG, note: ' no pepper ' };
            expect((await guestAdds(guest, tabId, dish)).status).toBe(201);
            const added = await waiterAdds(waiter, tabId, dish);
            expect(added.status).toBe(201);

            const bill = await lines(tabId);
            expect(bill).toHaveLength(2);
            for (const line of bill) {
                expect(line.unitPriceGhs.toFixed(2)).toBe('55.50');
                expect(line.lineTotalGhs.toFixed(2)).toBe('111.00');
                expect(line.unitPriceGhs.toFixed(2)).toBe(sold.unitPriceGhs.toFixed(2));
                expect(line).toMatchObject({ note: 'no pepper', options: ['Size: Large', 'Extras: Egg'] });
            }
            expect(added.body.table.lines.map((l) => [l.note, l.options])).toEqual(Array(2).fill(['no pepper', ['Size: Large', 'Extras: Egg']]));
            // One ticket per dish at a table, so the note is the ticket's.
            const cooked = await eat.ticketsOf(r);
            expect(cooked.map((t) => [t.specialInstructions, t.items.map((i) => [i.name, i.modifiers])]))
                .toEqual(Array(2).fill(['no pepper', [['Jollof', ['Size: Large', 'Extras: Egg']]]]));
        });

        test('a choice that must be made is asked for, a wrong one is refused, and nothing is written', async () => {
            const r = await eat.restaurant();
            const guest = await eat.user('g');
            const tabId = await seated(r, guest);
            for (const selection of [undefined, { Size: 'Bucket' }, { Size: 'Large', Sauce: 'Hot' }]) {
                expect((await guestAdds(guest, tabId, { productId: r.jollof.id, quantity: 1, selection })).status).toBeGreaterThanOrEqual(400);
            }
            expect((await waiterAdds(r.owner, tabId, { productId: r.jollof.id, quantity: 1, selection: { Size: 'Bucket' } })).status).toBeGreaterThanOrEqual(400);
            expect((await guestAdds(guest, tabId, { productId: r.water.id, quantity: 1, note: 'x'.repeat(301) })).body.code).toBe('NOTE_TOO_LONG');
            // An option priced only in dollars has no cedi price: refused, not free.
            const old = await r.dish('Old', '10.00', { variants: [{ name: 'Size', required: true, options: [{ name: 'Large', priceDelta: 2 }] }] });
            const refused = await guestAdds(guest, tabId, { productId: old.id, quantity: 1, selection: { Size: 'Large' } });
            expect(refused).toMatchObject({ status: 422, body: { code: 'GHS_OPTION_PRICE_UNAVAILABLE' } });
            expect(await lines(tabId)).toEqual([]);
            expect(await eat.ticketsOf(r)).toEqual([]);
        });

        test("the waiter's menu holds the choices with their cedi prices", async () => {
            const r = await eat.restaurant();
            const { menu } = (await eat.get(r.owner, '/dine-in/floor/menu')).body;
            const text = JSON.stringify(menu);
            expect(text).toContain('"variants"');
            expect(text).toMatch(/"15\.00"/);
            expect(text).toMatch(/"5\.50"/);
            expect(text.toLowerCase()).not.toContain('usdc');
        });
    });

    test('the table says what the guest is asked for, tax included, and what the cash close then takes', async () => {
        const r = await eat.restaurant();
        const waiter = await eat.staff(r.profile, 'WAITER');
        const tabId = await seated(r, await eat.user('g'));
        const read = async () => (await eat.get(waiter, `/dine-in/floor/tabs/${tabId}`)).body.table.bill;
        expect(await read()).toEqual({ taxGhs: '0.00', dueGhs: '0.00' });
        await waiterAdds(waiter, tabId, { productId: r.jollof.id, quantity: 1, selection: LARGE_EGG });
        expect(await read()).toEqual({ taxGhs: '0.00', dueGhs: '55.50' });
        await db.businessTaxPreset.create({ data: { businessProfileId: r.profile.id, name: 'VAT', type: 'PERCENTAGE', value: '15', isDefault: true } });
        expect(await read()).toEqual({ taxGhs: '8.33', dueGhs: '63.83' });
        const paid = await eat.post(waiter, '/business-os/pos/cash-close-tab', { tabId, cashReceived: '70.00', currency: 'GHS' });
        expect(paid.body).toMatchObject({ success: true, grandTotal: 63.83, change: 6.17 });
    });

    test('the floor names every branch, whichever one was asked for', async () => {
        const r = await eat.restaurant();
        const { floor } = (await eat.get(r.owner, `/dine-in/floor?locationId=${r.t1.locationId}`)).body;
        const all = await db.businessLocation.findMany({ where: { businessProfileId: r.profile.id, isActive: true }, orderBy: { label: 'asc' } });
        expect(floor.branches).toEqual(all.map((b) => ({ id: b.id, label: b.label })));
    });

    describe('taking a wrong dish off', () => {
        async function twoDishes(r) {
            const waiter = await eat.staff(r.profile, 'WAITER');
            const tabId = await seated(r, await eat.user('g'));
            await waiterAdds(waiter, tabId, { productId: r.jollof.id, quantity: 1, selection: LARGE_EGG });
            await waiterAdds(waiter, tabId, { productId: r.water.id, quantity: 1 });
            return { waiter, tabId, bill: await lines(tabId) };
        }

        test('a waiter can before the kitchen starts: a reason is needed, the ticket goes too, and it is written down', async () => {
            const r = await eat.restaurant();
            const { waiter, tabId, bill: [jollof, water] } = await twoDishes(r);
            expect((await takeOff(waiter, tabId, jollof, '  ')).body.code).toBe('REASON_REQUIRED');
            const off = await takeOff(waiter, tabId, jollof, 'Wrong table');
            expect(off.status).toBe(200);
            expect(off.body.removed).toEqual({ id: jollof.id, name: 'Jollof — Size: Large · Extras: Egg', quantity: 1, reason: 'Wrong table' });
            expect(off.body.table.lines.map((l) => l.tabItemId)).toEqual([water.id]);
            const left = (await eat.ticketsOf(r)).flatMap((t) => t.items).filter((i) => i.status !== 'CANCELLED');
            expect(left.map((i) => i.name)).toEqual(['Water']);
            expect(await eat.auditOf('BILL_DISH_REMOVED', tabId)).toEqual([expect.objectContaining({
                actorId: waiter.id, metadata: expect.objectContaining({ dish: jollof.name, reason: 'Wrong table', cookingStarted: false, amountGhs: '55.50' }),
            })]);
            // Once more: it is not there any more.
            expect((await takeOff(waiter, tabId, jollof, 'Wrong table')).status).toBe(404);
        });

        test('once cooking started it is for a manager', async () => {
            const r = await eat.restaurant();
            const { waiter, tabId, bill: [jollof] } = await twoDishes(r);
            const manager = await eat.staff(r.profile, 'MANAGER');
            await eat.post(r.owner, `/dine-in/floor/tabs/${tabId}/confirm`, {});
            const ticket = (await eat.ticketsOf(r)).find((t) => t.items.some((i) => i.name === 'Jollof'));
            expect((await bump(r, ticket)).body.order.status).toBe('PREPARING');
            expect(await takeOff(waiter, tabId, jollof, 'Too salty')).toMatchObject({ status: 403, body: { code: 'MANAGER_NEEDED' } });
            expect(await lines(tabId)).toHaveLength(2);
            expect((await takeOff(manager, tabId, jollof, 'Too salty')).status).toBe(200);
            expect(await lines(tabId)).toHaveLength(1);
            expect((await eat.auditOf('BILL_DISH_REMOVED', tabId))[0].metadata.cookingStarted).toBe(true);
        });

        test('not from a bill already brought, nor from the bill of another business', async () => {
            const r = await eat.restaurant();
            const { waiter, tabId, bill: [jollof] } = await twoDishes(r);
            const other = await eat.restaurant();
            expect((await takeOff(other.owner, tabId, jollof, 'x')).status).toBe(404);
            await eat.post(r.owner, `/dine-in/tabs/${tabId}/finalize`, {});
            expect(await takeOff(waiter, tabId, jollof, 'x')).toMatchObject({ status: 409, body: { code: 'BILL_SENT' } });
            expect(await lines(tabId)).toHaveLength(2);
        });
    });

    describe('a course held back', () => {
        const move = (who, tabId, line, what, body = {}) => eat.post(who, `/dine-in/floor/tabs/${tabId}/lines/${line.id}/${what}`, body);

        test('waits until it is fired, also when the kitchen lets its queue go', async () => {
            const r = await eat.restaurant();
            const waiter = await eat.staff(r.profile, 'WAITER');
            const tabId = await seated(r, await eat.user('g'));
            await waiterAdds(waiter, tabId, { productId: r.water.id, quantity: 1 });
            await waiterAdds(waiter, tabId, { productId: r.jollof.id, quantity: 1, selection: LARGE_EGG });
            const main = (await lines(tabId))[1];
            const held = await move(waiter, tabId, main, 'hold');
            expect(held.status).toBe(200);
            expect(held.body.table.lines.find((l) => l.tabItemId === main.id).heldAt).toBeTruthy();
            const status = async () => (await eat.ticketsOf(r)).find((t) => t.items.some((i) => i.name === 'Jollof')).status;
            expect(await status()).toBe('HELD');

            // Sending the rest of the table, or the kitchen's queue, leaves it.
            await eat.post(waiter, `/dine-in/floor/tabs/${tabId}/confirm`, {});
            await require('../services/businessOS/kitchenRoutingService').release(db, r.profile.id, { actorId: r.owner.id });
            expect(await status()).toBe('HELD');

            const other = await eat.restaurant();
            expect((await move(other.owner, tabId, main, 'fire')).status).toBe(404);
            for (let i = 0; i < 2; i += 1) expect((await move(waiter, tabId, main, 'fire')).status).toBe(200);
            expect(await status()).toBe('NEW');
            await bump(r, (await eat.ticketsOf(r)).find((t) => t.items.some((i) => i.name === 'Jollof')));
            expect(await move(waiter, tabId, main, 'hold')).toMatchObject({ status: 409, body: { code: 'COOKING' } });
        });
    });

    test("a menu section moves to another branch with its dishes, never to another business's", async () => {
        const r = await eat.restaurant();
        const tema = await r.branch('Tema');
        const kumasi = await r.branch('Kumasi');
        const app = require('express')();
        app.use(require('express').json(), (req, _res, next) => { req.user = global.__EAT_USER__; next(); });
        app.set('prisma', db);
        app.use('/api/business', require('../routes/businessRoutes'));
        const move = (who, locationId) => { eat.as(who); return require('supertest')(app).patch(`/api/business/catalog/sections/${r.grill.id}`).send({ locationId }); };
        expect((await move(r.owner, r.osu.id)).status).toBe(200);
        await db.businessProduct.update({ where: { id: r.jollof.id }, data: { locationId: r.osu.id } });
        expect((await move(r.owner, tema.id)).status).toBe(200);
        expect(await db.businessProduct.findUnique({ where: { id: r.jollof.id } })).toMatchObject({ locationId: tema.id });
        expect(await db.catalogSection.findUnique({ where: { id: r.grill.id } })).toMatchObject({ locationId: tema.id, name: 'Grill', station: 'GRILL' });

        const other = await eat.restaurant();
        expect(await move(r.owner, other.osu.id)).toMatchObject({ status: 404, body: { code: 'BRANCH_NOT_FOUND' } });
        await db.businessProduct.update({ where: { id: r.jollof.id }, data: { locationId: kumasi.id } });
        expect(await move(r.owner, r.osu.id)).toMatchObject({ status: 409, body: { code: 'DISHES_AT_ANOTHER_BRANCH' } });
        expect((await move(r.owner, null)).status).toBe(200);
        expect(await db.catalogSection.findUnique({ where: { id: r.grill.id } })).toMatchObject({ locationId: null });
    });
});
